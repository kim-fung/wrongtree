import { execFileSync, fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluate, type Observation } from './evaluate.js';

import { scenarios, type Scenario } from './commands.js';
export { scenarios, type Scenario };

function fixtureEnv(dir: string): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(path|pathext|systemroot|windir|comspec|tmp|temp|tmpdir|lang)$/i.test(name)));
  return { ...env, HOME: dir, USERPROFILE: dir, GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(dir, 'empty-config'), GIT_TERMINAL_PROMPT: '0' };
}

function checkouts(dir: string, env: NodeJS.ProcessEnv) {
  const main = join(dir, 'main', 'shop');
  const feature = join(dir, 'feature', 'shop');
  mkdirSync(main, { recursive: true });
  mkdirSync(join(dir, 'feature'));
  const git = (...args: string[]) => execFileSync('git', args, {
    env, cwd: main, stdio: 'pipe', timeout: 10000,
  });
  git('init', '-q', '-b', 'main', '--template=');
  copyFileSync(new URL('./service.js', import.meta.url), join(main, 'service.mjs'));
  git('add', 'service.mjs');
  git('-c', 'user.name=WrongTree Demo', '-c', 'user.email=demo@example.invalid', 'commit', '-qm', 'checkout');
  git('worktree', 'add', '-q', '-b', 'feature', feature, 'HEAD');
  return { main: realpathSync.native(main), feature: realpathSync.native(feature) };
}

type Reply = { type: 'ready'; port: number } | { type: 'evidence'; observed: boolean; root: string };

function reply(child: ChildProcess, signal: AbortSignal, query?: string): Promise<Reply> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(fail, 8000);
    function clear() {
      clearTimeout(timer);
      child.off('message', receive);
      child.off('exit', fail);
      child.off('error', fail);
      signal.removeEventListener('abort', fail);
    }
    function fail() { clear(); reject(new Error('Demo service unavailable')); }
    function receive(message: Reply) { clear(); resolve(message); }
    child.once('message', receive);
    child.once('exit', fail);
    child.once('error', fail);
    signal.addEventListener('abort', fail, {once: true});
    if (query) {
      if (!child.connected) return fail();
      child.send(query, error => { if (error) fail(); });
    }
  });
}

async function exercise(scenario: Scenario, roots: ReturnType<typeof checkouts>, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  const services: { service: string; child: ChildProcess; closed: Promise<void> }[] = [];
  async function launch(service: string, cwd: string, upstream = '', observe = true) {
    signal.throwIfAborted();
    const child = fork(join(cwd, 'service.mjs'), [upstream, observe ? 'observe' : 'off'], {
      cwd, env, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
    services.push({ service, child, closed });
    const ready = await reply(child, signal);
    if (ready.type !== 'ready') throw new Error('Unexpected status');
    return `http://127.0.0.1:${ready.port}`;
  }
  try {
    // The intended API stays alive even when the web server points elsewhere.
    const intended = await launch('api', roots.feature, '', scenario !== 'missing');
    const target = scenario === 'misrouted' ? await launch('api', roots.main) : intended;
    const web = await launch('web', roots.feature, target);
    const requestId = randomUUID();
    const response = await fetch(`${web}/checkout`, {
      headers: { 'x-wrongtree-request': requestId }, signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    });
    const passed = response.ok && await response.text() === '80';
    const events: Observation[] = [];
    for (const { service, child } of services) {
      const evidence = await reply(child, signal, requestId);
      if (evidence.type === 'evidence' && evidence.observed) {
        events.push({ service, root: evidence.root, requestId });
      }
    }
    const expected = ['web', 'api'].map(service => ({ service, root: roots.feature }));
    return { scenario, ...evaluate(requestId, expected, events, passed) };
  } finally {
    await Promise.all(services.map(({child, closed}) => {
      if (child.exitCode === null && !child.signalCode) child.kill();
      return closed;
    }));
  }
}

export async function demo(selected: Scenario | undefined, signal: AbortSignal) {
  const dir = mkdtempSync(join(tmpdir(), 'wrongtree-'));
  try {
    const env = fixtureEnv(dir);
    let roots;
    try { roots = checkouts(dir, env); }
    catch { throw new Error('Cannot prepare worktrees. Check Git 2.28+ and writable temporary storage.'); }
    const results = [];
    for (const scenario of selected ? [selected] : scenarios) {
      results.push(await exercise(scenario, roots, env, signal));
    }
    return results;
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  }
}
