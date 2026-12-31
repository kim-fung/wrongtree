import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, lstatSync, statSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { SetupError } from './config.js';

const windows = process.platform === 'win32';

// Run installed Node CLIs directly, including on Windows where .cmd shims
// would otherwise require a shell. Never install a missing tool on demand.
const tools = new Map([
  ['jest', 'jest/bin/jest.js'], ['vitest', 'vitest/vitest.mjs'],
  ['pnpm', 'pnpm/bin/pnpm.cjs'], ['yarn', 'yarn/bin/yarn.js'],
]);

export function localTool(name: string, cwd: string) {
  const entry = tools.get(name);
  if (!entry) return;
  for (let dir = cwd; ; dir = dirname(dir)) {
    const path = join(dir,'node_modules',entry);
    if (statSync(path,{throwIfNoEntry:false})?.isFile()) return path;
    if (existsSync(join(dir,'.git')) || dirname(dir) === dir) return;
  }
}

function windowsNpm(env: NodeJS.ProcessEnv) {
  const path = env.PATH ?? env.Path ?? '';
  const candidates = [dirname(process.execPath), ...path.split(delimiter).filter(isAbsolute)]
    .map(dir => join(dir,'node_modules','npm','bin','npm-cli.js'));
  const cli = candidates.find(file => existsSync(file));
  if (!cli) throw new SetupError('Cannot find npm-cli.js. Check the Node and npm installation or use an explicit Node test command.');
  return cli;
}

/** Checks where launch would look for a program, without starting it. */
export function programExists(name: string, cwd: string, env: NodeJS.ProcessEnv = process.env) {
  if (name === 'node' || localTool(name,cwd)) return true;
  if (windows && name === 'npm') {
    try { return Boolean(windowsNpm(env)); }
    catch { return false; }
  }
  const names = windows && !/\.[^\\/.]+$/.test(name) ? [`${name}.exe`,`${name}.com`] : [name];
  const folders = /[\\/]/.test(name) ? [cwd] : (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean);
  // lstat also finds Windows app aliases, which cannot be opened like regular files.
  return folders.some(folder => names.some(file => {
    try { return !lstatSync(resolve(cwd,folder,file)).isDirectory(); }
    catch { return false; }
  }));
}

// Signal 0 only probes. EPERM means something still exists, so it counts as alive.
function alive(id: number): boolean {
  try { process.kill(id, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

function signalGroup(pid: number, signal: NodeJS.Signals) {
  try { process.kill(-pid, signal); }
  catch { /* The following probe decides whether the group is gone. */ }
}

// Close wakes the waiter, but only the caller's full tree check can confirm cleanup.
export async function untilStopped(child: ChildProcess, closed: () => boolean,
  descendantsGone: () => boolean, deadline: number): Promise<boolean> {
  while (!closed() || !descendantsGone()) {
    const left = deadline - performance.now();
    if (left <= 0) return false;
    if (closed()) {
      // Remaining descendants have no close event on this handle.
      await delay(Math.min(20, left));
    } else {
      await new Promise<void>(resolve => {
        function wake() {
          clearTimeout(timer);
          child.off('close', wake);
          resolve();
        }
        const timer = setTimeout(wake, left);
        child.once('close', wake);
      });
    }
  }
  return true;
}

// Resolves with the PIDs taskkill reported, or undefined if it could not finish.
function taskkill(pid: number, timeout: number): Promise<number[] | undefined> {
  return new Promise(resolve => {
    let output = '';
    let killer: ChildProcess;
    const exe = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    try { killer = spawn(exe, ['/PID', String(pid), '/T', '/F'], {windowsHide:true, stdio:['ignore','pipe','pipe']}); }
    catch { resolve(undefined); return; }
    const timer = setTimeout(() => {
      killer.kill();
      killer.stdout?.destroy();
      killer.stderr?.destroy();
      killer.unref();
      resolve(undefined);
    }, timeout);
    const settle = (value: number[] | undefined) => { clearTimeout(timer); resolve(value); };
    killer.stdout?.on('data', data => { output += data; });
    killer.stderr?.on('data', data => { output += data; });
    killer.on('error', () => settle(undefined));
    killer.once('close', code => {
      // Messages are localized, but PIDs are not. The root's parent is this process.
      const pids = (output.match(/\d+/g) ?? []).map(Number).filter(id => id > 0 && id !== process.pid);
      settle(code === 0 && pids.includes(pid) ? pids : undefined);
    });
  });
}

/**
 * stop() shares its first call's result and stays within that call's shutdownMs.
 * It returns true once the root has closed and, on POSIX, its process group is gone.
 * On Windows it also requires every process reported by taskkill to be gone.
 * Descendants that leave the POSIX group, or whose Windows parent exited first, cannot be tracked.
 */
export function launch(command: string[], cwd: string, env: NodeJS.ProcessEnv, quiet: boolean) {
  let [exe, ...args] = command as [string, ...string[]];
  const tool = localTool(exe,cwd);
  if (tool) {
    args.unshift(tool);
    exe = process.execPath;
  }
  if (exe === 'node') exe = process.execPath;
  if (windows && exe === 'npm') {
    exe = process.execPath;
    args.unshift(windowsNpm(env));
  }
  const failure = () => new SetupError('Cannot start command. Check the executable and working directory.');
  let child: ChildProcess | undefined;
  try {
    child = spawn(exe, args, { cwd, env, detached: !windows, windowsHide: true,
      stdio: quiet ? 'ignore' : ['ignore', 2, 2] });
  } catch { /* Some spawn errors throw instead of emitting an error event. */ }
  const pid = child?.pid;
  let closed = false;
  let groupGone = false;
  const finished = new Promise<number | null>((resolve, reject) => {
    if (!child) { reject(failure()); return; }
    // A failed kill also emits error, but the process did start.
    child.on('error', () => { if (pid === undefined) reject(failure()); });
    child.once('close', code => {
      closed = true;
      // Never signal this group later if it is already empty: its ID can be reused.
      if (!windows && pid !== undefined) groupGone = !alive(-pid);
      resolve(code);
    });
  });
  // Callers may stop a failed launch without awaiting finished.
  void finished.catch(() => {});

  async function shutdown(shutdownMs: number): Promise<boolean> {
    if (!child || pid === undefined) return true;
    const budget = Math.max(0, shutdownMs);
    const start = performance.now();
    const deadline = start + budget;
    if (windows) {
      // The PID can belong to another process once the root has closed.
      if (closed) return true;
      const reserve = Math.min(250, budget / 5);
      const pids = await taskkill(pid, budget - reserve);
      if (!closed && (!pids || alive(pid))) child.kill('SIGKILL');
      const ended = await untilStopped(child, () => closed, () => !pids?.some(alive), deadline);
      return ended && pids !== undefined;
    }
    const gone = () => groupGone ||= !alive(-pid);
    if (closed && gone()) return true;
    signalGroup(pid, 'SIGTERM');
    if (await untilStopped(child, () => closed, gone, start + Math.min(500,budget / 2))) return true;
    signalGroup(pid, 'SIGKILL');
    return untilStopped(child, () => closed, gone, deadline);
  }

  let stopping: Promise<boolean> | undefined;
  return { finished, stop(shutdownMs: number): Promise<boolean> {
    return stopping ??= shutdown(shutdownMs).finally(() => {
      // A child that could not be stopped must not keep the CLI waiting forever.
      if (!closed) child?.unref();
    });
  }};
}
