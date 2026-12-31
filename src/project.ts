import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { checkPorts, SetupError, type Project } from './config.js';
import { assess, requestExpectations } from './verdict.js';
import { readModuleEvidence } from './modules.js';
import { trackSources } from './source.js';
import { launch } from './process.js';
import { isTypeScript, typeScriptHint } from './typescript.js';
import { interpreterEvidence, pythonTestEnv, serviceCommand } from './runtime.js';
import { foreignPythonTests, readPythonModules } from './python-modules.js';

const preload = new URL('./observe.js', import.meta.url).href;

export class CheckTimeout extends SetupError {
  cleanupComplete = true;
  constructor(readonly stage: 'startup' | 'test', readonly timeoutMs: number, detail: string) {
    super(`${stage === 'startup' ? 'Service startup' : 'Test command'} timed out after ${timeoutMs} ms. ${detail}`);
  }
}

export class CleanupError extends SetupError {
  constructor(message: string, readonly evidence?: Omit<ReturnType<typeof assess>, 'exitCode'>) {
    super(message);
  }
}

async function waitForTest(finished: Promise<number | null>, interrupted: Promise<never>,
  timeoutMs: number, stopped: Set<string>) {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const detail = stopped.size ? `Stopped services: ${[...stopped].join(', ')}. Check their logs.`
        : 'Check for a hanging test or increase timeouts.testMs.';
      reject(new CheckTimeout('test', timeoutMs, detail));
    }, timeoutMs);
  });
  try { return await Promise.race([finished, interrupted, deadline]); }
  finally { clearTimeout(timer); }
}

export async function waitForReady(dir: string, pending: Set<string>, signal: AbortSignal,
  deadline: number, startupMs: number) {
  // Bound the extra probes for slow services. Only readiness files count.
  let fastPolls = 64;
  while (pending.size) {
    signal.throwIfAborted();
    const left = deadline - performance.now();
    if (left <= 0) throw new CheckTimeout('startup',startupMs,
      `Waiting for ${[...pending].join(', ')}. Check PORT or increase timeouts.startupMs.`);
    for (const name of pending) if (existsSync(join(dir,`${name}.ready`))) pending.delete(name);
    if (!pending.size) break;
    try { await delay(Math.min(fastPolls-- > 0 ? 3 : 25,left),undefined,{signal}); }
    catch { throw signal.reason; }
  }
}

export async function runProject(project: Project, signal: AbortSignal, quiet: boolean, observed?: Set<string>) {
  const dir = mkdtempSync(join(tmpdir(),'wrongtree-run-'));
  const children: ReturnType<typeof launch>[] = [];
  const {startupMs, testMs, shutdownMs} = project.timeouts;
  let failure: unknown;
  let report: (ReturnType<typeof assess> & {python?:ReturnType<typeof interpreterEvidence>[]}) | undefined;
  let tracker: ReturnType<typeof trackSources> | undefined;
  let rejectOnAbort: (reason: Error) => void;
  const interrupted = new Promise<never>((_,reject) => {
    rejectOnAbort = reject;
  });
  const onAbort = () => rejectOnAbort(new SetupError('Check interrupted.'));
  signal.addEventListener('abort', onAbort, {once:true});
  try {
    signal.throwIfAborted();
    tracker = trackSources(project.inputs);
    project.assertCurrent();
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(WRONGTREE_|NODE_USE_ENV_PROXY$)/i.test(key)));
    if (env.NODE_OPTIONS?.includes('--use-env-proxy')) {
      throw new SetupError('Disable --use-env-proxy for observed loopback traffic.');
    }
    // A stale server on a declared port would otherwise surface as a crash in the app.
    await checkPorts(project);
    signal.throwIfAborted();
    env.WRONGTREE_ID = randomUUID();
    env.WRONGTREE_DIR = dir;
    env.WRONGTREE_PORTS = project.selected.map(s => s.port).join(',');
    if (project.selected.some(s=>s.python)) env.WRONGTREE_PYTHON='1';
    const stoppedServices = new Set<string>();
    const startup = new AbortController();
    const startupSignal = AbortSignal.any([startup.signal, signal]);
    const deadline = performance.now() + startupMs;
    for (const s of project.selected) {
      if (performance.now() >= deadline) throw new CheckTimeout('startup',startupMs,'Increase timeouts.startupMs.');
      const port = String(s.port);
      const proc = launch(serviceCommand(s,preload,project.directory), project.directory,
        {...env, PORT:port, WRONGTREE_PORT:port, WRONGTREE_SERVICE:s.service,
          WRONGTREE_ROOT:s.root, WRONGTREE_ENTRY:s.file},quiet);
      children.push(proc);
      void proc.finished.then(() => {
        stoppedServices.add(s.service);
        const hint = s.python ? ` Check CPython 3.10+, the chosen environment, ${s.python.kind} application attribute and dependencies.`
          : isTypeScript(s.file) ? ` ${typeScriptHint}` : '';
        if (s.python && existsSync(join(dir,`${s.service}.no-app`))) {
          startup.abort(new SetupError(`${basename(s.file)} has no ${s.python.kind.toUpperCase()} application named ${s.python.app}. Set python.app in wrongtree.json to its name.`));
          return;
        }
        startup.abort(new SetupError(`${s.service} stopped. Check its entry and port.${hint}`));
      }, error => startup.abort(error));
    }
    // During readiness use the signal directly so a long wait doesn't accumulate
    // a Promise.race handler for every poll.
    void interrupted.catch(() => {});
    const pending = new Set(project.selected.map(s => s.service));
    await waitForReady(dir,pending,startupSignal,deadline,startupMs);
    project.assertCurrent();
    const python=project.selected.filter(s=>s.python).map(s=>interpreterEvidence(dir,s));
    const test = launch(project.command,project.directory,{
      ...env, ...(python.length?pythonTestEnv(env):{}),
      ...(project.testRoots.length?{WRONGTREE_TEST_ROOTS:JSON.stringify(project.testRoots)}:{}), WRONGTREE_ROUTES: JSON.stringify(project.routes),
      WRONGTREE_REQUIRED: JSON.stringify(project.requiredRequests),
      NODE_OPTIONS: `${env.NODE_OPTIONS ?? ''} --import=${preload}`.trim(),
    },quiet);
    children.push(test);
    void test.finished.catch(() => {});
    const started = test.finished.catch(() => {
      throw new SetupError(`Cannot start the test command. Correct checks.${project.name}.command in wrongtree.json, or check your PATH.`);
    });
    const code = await waitForTest(started, interrupted, testMs, stoppedServices);
    // A client can finish just before the HTTP server records its response.
    const until = Date.now() + 250;
    let files = new Set(readdirSync(dir));
    while (Date.now() < until && requestExpectations(project, files).some(({id,required}) =>
      required.some(s => !files.has(`${s.service}.${id}.hit`)))) {
      await Promise.race([delay(20), interrupted]);
      files = new Set(readdirSync(dir));
    }
    const uncovered:string[]=[];
    const modules = project.selected.map(({service,python,root,file,artifactFiles}) => {
      // Scope build coverage to this service. A sibling's declared inputs
      // cannot cover a missing chunk from this build record.
      const loaded=artifactFiles?new Set<string>():observed;
      const evidence=python?readPythonModules(dir,service,root,file,loaded):readModuleEvidence(dir,service,loaded);
      if (artifactFiles && loaded) {
        for (const path of loaded) observed?.add(path);
        if ([...loaded].some(path=>!artifactFiles.has(path))) {
          if (evidence.status==='MATCH') evidence.status='UNKNOWN';
          uncovered.push(service);
        }
      }
      return {service,...evidence};
    });
    const source = await Promise.race([tracker.finish(), interrupted]);
    const foreignTest = [...files].some(file => file.startsWith('foreign-test-')) || foreignPythonTests(dir,project.testRoots);
    report = assess(project,files,code === 0,source,modules,stoppedServices,foreignTest);
    for (const name of uncovered) report.advice.push(`${name} loaded code outside its build record. Include all first-party chunks in artifact.inputs and rebuild.`);
    if (python.length) {
      report.python=python;
      if (!report.requests) report.advice.push('For Python tests call wrongtree.get on the declared local URL.');
    }
    report.advice.unshift(...tracker.diagnostics());
    for (const service of stoppedServices) report.advice.push(`${service} stopped during the check. Inspect its logs.`);
    return report;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    signal.removeEventListener('abort', onAbort);
    tracker?.close();
    const closed = await Promise.allSettled(children.map(child => child.stop(shutdownMs)));
    let clean = closed.every(result => result.status === 'fulfilled' && result.value);
    try { rmSync(dir,{recursive:true,force:true,maxRetries:4}); }
    catch { clean = false; }
    if (!clean) {
      const note = 'Cleanup could not be confirmed. Check child processes and temporary files before retrying.';
      if (failure instanceof CheckTimeout) {
        failure.cleanupComplete = false;
        failure.message += ` ${note}`;
      } else if (report) {
        // Preserve observed facts without emitting a successful verification receipt.
        const {exitCode: _exitCode, ...evidence} = report;
        throw new CleanupError(note, evidence);
      } else {
        throw new CleanupError(failure instanceof SetupError ? `${failure.message} ${note}` : note);
      }
    }
  }
}
