import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BrowserCleanupError, runBrowser } from './browser.js';
import { SetupError, StaleBuild, doctorMode, findConfig, loadBrowser, loadExisting, loadProject } from './config.js';
import { checkExisting } from './existing.js';
import { readMarker, type Marker } from './marker.js';
import { CheckTimeout, CleanupError, runProject } from './project.js';
import { readRevision } from './revision.js';
import { trackSources } from './source.js';

const usage = 'Usage: wrongtree watch [check] [--json] [--interval MS] [--debounce MS] [--rerun] [--once]. ' +
  'Name the check to use --rerun. Interval: 100 to 60000 ms. Debounce: 50 to 60000 ms.';

const maxFiles = 256;
const maxBytes = 32 * 1024 * 1024;
const maxChecks = 100;
const maxEvents = 1000;
const maxSessionMs = 8 * 60 * 60 * 1000;
const maxSelfChanges = 3;
const deferMs = 30000;
const gitEveryMs = 2000;

type Options = {name:string; json:boolean; rerun:boolean; once:boolean; interval:number; debounce:number};
type Mode = ReturnType<typeof doctorMode>;
type Outcome = {exitCode:number; test?:string; reason?:string};
type Last = {verdict:string; exitCode:number; invalidated:boolean};
type Watched = {service:string; port:number; path:string; seen?:Marker; state?:string; confirmed?:string; stale:Set<string>};

class Stop {
  constructor(readonly reason:string, readonly exitCode:number, readonly cleanupComplete = true) {}
}

const verdicts:Record<number,string> = {0:'MATCH',1:'TEST_FAILED',2:'ERROR',20:'DIFFERENT',21:'CHANGED',22:'UNKNOWN',124:'TIMEOUT'};

function parse(args:string[]):Options|undefined {
  const seen = new Set<string>();
  const options:Options = {name:'default',json:false,rerun:false,once:false,interval:1000,debounce:500};
  let named = false;
  for (let i=0;i<args.length;i++) {
    const arg = args[i]!;
    if (!arg.startsWith('-')) {
      if (named || !/^[a-z][a-z0-9_-]{0,47}$/.test(arg)) return;
      options.name = arg;
      named = true;
      continue;
    }
    if (seen.has(arg)) return;
    seen.add(arg);
    if (arg==='--json') options.json = true;
    else if (arg==='--rerun') options.rerun = true;
    else if (arg==='--once') options.once = true;
    else if (arg==='--interval' || arg==='--debounce') {
      const value = args[++i];
      if (!value || !/^[1-9]\d{0,4}$/.test(value)) return;
      const ms = Number(value);
      if (ms<(arg==='--interval'?100:50) || ms>60000) return;
      options[arg==='--interval'?'interval':'debounce'] = ms;
    } else return;
  }
  return options.rerun && !named ? undefined : options;
}

function load(mode:Mode, name:string, matched?:Map<string,string>) {
  if (mode==='check') {
    const project = loadExisting(name);
    return {project,definitions:project.definitions,verify:(signal:AbortSignal):Promise<Outcome>=>
      checkExisting(project,signal,undefined,(service,instance)=>matched?.set(service,instance))};
  }
  if (mode==='browser') {
    const project = loadBrowser(name);
    return {project,definitions:[],verify:(signal:AbortSignal):Promise<Outcome>=>runBrowser(project,signal)};
  }
  const project = loadProject(name);
  return {project,definitions:[],verify:(signal:AbortSignal,quiet:boolean):Promise<Outcome>=>runProject(project,signal,quiet)};
}

// Inputs can legitimately change with a rebuild. Everything that decides what
// is launched, contacted or clicked must stay as it was when the user armed it.
function planOf({project}:ReturnType<typeof load>) {
  return JSON.stringify({...project,inputs:undefined});
}

function withinBudget(files:string[]) {
  if (new Set(files).size>maxFiles) return false;
  let total = 0;
  for (const file of files) {
    try { total += statSync(file).size; }
    catch { /* Missing inputs are reported by the tracker. */ }
  }
  return total<=maxBytes;
}

function describe(event:string, data:Record<string,unknown>, name:string, mode:Mode):string {
  switch (event) {
    case 'ready': return `Watching ${name} (${mode}, ${data.inputs} inputs). ` + (data.armed
      ? 'Rechecks are armed.' : 'Observation only: no checks will run and nothing is verified.');
    case 'invalidated': return `Evidence invalidated: ${data.reason}.`;
    case 'settled': return `Edits settled. Not verified. Next: wrongtree ${mode} ${name}`;
    case 'deferred': return `Recheck deferred: ${data.reason}.`;
    case 'service': return `${data.service}: ${data.status}${data.reason?` (${data.reason})`:''}`;
    case 'checking': return `Checking ${name}...`;
    case 'result': return `${name}: ${data.verdict}   Tests: ${data.test}${data.reason?`   (${data.reason})`:''}`;
    case 'paused': return 'Rechecks paused: inputs keep changing while checks run. Edit an input to resume.';
    default: {
      const last = data.last as Last|null;
      return `Watch stopped: ${data.reason}. Checks run: ${data.checks}. ` + (last
        ? `Last result: ${last.verdict}${last.invalidated?' (invalidated)':''}.` : 'Nothing was verified.') +
        (data.cleanupComplete?'':' Cleanup could not be confirmed. Check child processes and temporary files.');
    }
  }
}

async function session(options:Options, signal:AbortSignal):Promise<number> {
  const {name,json,rerun:armed,once,interval,debounce} = options;
  const abortCode = () => typeof signal.reason==='number' ? signal.reason : 130;
  const directory = findConfig();
  const readConfig = () => {
    try { return directory!==undefined && findConfig()===directory ? readFileSync(join(directory,'wrongtree.json')) : undefined; }
    catch { return undefined; }
  };
  const config = readConfig();
  const mode = doctorMode(name);
  let current = load(mode,name);
  const plan = planOf(current);
  const configCurrent = () => {
    const bytes = readConfig();
    return Boolean(config && bytes?.equals(config));
  };
  if (!configCurrent()) throw new SetupError('Configuration changed since loading. Review wrongtree.json and rerun.');
  if (!withinBudget(current.project.inputs)) {
    throw new SetupError(`Watch supports up to ${maxFiles} inputs and 32 MiB in total. Narrow the inputs of this check.`);
  }

  const started = performance.now();
  let sequence = 0, checks = 0, changes = 0, restarts = 0, selfChanges = 0;
  let last:Last|undefined;
  // The first armed check waits for a quiet period like any other.
  let pending = armed, announced = false, deferred = false, unavailable = false;
  let firstChange = started, lastChange = started, gitRead = started;
  let tracker = trackSources(current.project.inputs);

  const watched:Watched[] = current.definitions.flatMap(s=>s.identity
    ? [{service:s.service,port:s.port,path:s.identity.path,stale:new Set<string>()}] : []);
  const markerTimeout = 'timeoutMs' in current.project ? current.project.timeoutMs : 2000;

  function emit(event:string, data:Record<string,unknown> = {}) {
    if (sequence>=maxEvents && event!=='summary') throw new Stop('event-limit',22);
    sequence++;
    console.log(json ? JSON.stringify({schemaVersion:1,mode:'watch',sequence,event,check:name,checkMode:mode,
      elapsedMs:Math.round(performance.now()-started),...data}) : describe(event,data,name,mode));
  }

  function changed(reason:string, source = true) {
    const now = performance.now();
    lastChange = now;
    if (!pending) firstChange = now;
    pending = true;
    if (source) for (const s of watched) {
      if (s.confirmed) s.stale.add(s.confirmed);
      if (s.seen?.service===s.service) s.stale.add(s.seen.instance);
    }
    const resultInvalidated = Boolean(last && !last.invalidated);
    if (last) last.invalidated = true;
    if (announced && !resultInvalidated) return;
    announced = true;
    changes++;
    emit('invalidated',{reason,resultInvalidated});
  }

  function settle() { pending = announced = deferred = false; }

  // Start the next observation before finishing this one, leaving no gap.
  async function rotate() {
    if (!withinBudget(current.project.inputs)) throw new Stop('input-limit',22);
    const previous = tracker;
    tracker = trackSources(current.project.inputs);
    return (await previous.finish()).status;
  }

  function gitState() {
    const cache = new Map<string,string>();
    for (const s of current.definitions) {
      const wholeTree = !s.identity?.inputs.length;
      const key = JSON.stringify([s.directory,wholeTree,s.requiredFiles]);
      if (!cache.has(key)) cache.set(key,JSON.stringify(readRevision(s.directory,s.requiredFiles,wholeTree)));
    }
    return [...cache.values()].join();
  }

  async function sampleServices(initial = false) {
    const samples = await Promise.all(watched.map(s=>readMarker(s.port,s.path,markerTimeout,signal)));
    if (signal.aborted) throw new Stop('interrupted',abortCode());
    samples.forEach((sample,i)=>{
      const s = watched[i]!;
      const state = sample.ok ? 'AVAILABLE' : sample.reason;
      const before = s.seen;
      let status:string|undefined;
      if (sample.ok) {
        const {instance,build,revision,service} = sample.value;
        if (before && before.service===s.service && service===s.service && before.instance!==instance) {
          status = 'RESTARTED';
          restarts++;
        } else if (before && (before.build!==build || before.revision!==revision || before.service!==service)) status = 'IDENTITY_CHANGED';
        s.seen = sample.value;
      }
      if (!status && s.state!==state) status = sample.ok ? 'AVAILABLE' : 'UNAVAILABLE';
      s.state = state;
      if (!status) return;
      emit('service',{service:s.service,status,...(sample.ok?{}:{reason:sample.reason})});
      if (!initial) changed('service',false);
    });
  }

  async function verify() {
    if (checks>=maxChecks) throw new Stop('check-limit',22);
    settle();
    const matched=new Map<string,string>();
    let outcome:Outcome;
    try {
      const next = load(mode,name,matched);
      if (planOf(next)!==plan || !configCurrent()) throw new Stop('configuration-changed',2);
      current = next;
      emit('checking');
      checks++;
      outcome = await next.verify(signal,json);
    } catch (cause) {
      if (cause instanceof Stop) throw cause;
      if (cause instanceof BrowserCleanupError || cause instanceof CleanupError || (cause instanceof CheckTimeout && !cause.cleanupComplete)) {
        throw new Stop('cleanup-unconfirmed',signal.aborted?abortCode():2,false);
      }
      outcome = cause instanceof CheckTimeout ? {exitCode:124,reason:`${cause.stage}-timeout`}
        : {exitCode:2,reason:cause instanceof StaleBuild?'stale-build':cause instanceof SetupError?'setup':'internal'};
    }
    if (signal.aborted) throw new Stop('interrupted',abortCode());
    if (!configCurrent()) throw new Stop('configuration-changed',2);
    const source = await rotate();
    if (signal.aborted) throw new Stop('interrupted',abortCode());
    let {exitCode,reason} = outcome;
    if (exitCode===0) {
      if (source!=='STABLE') {
        exitCode = source==='CHANGED' ? 21 : 22;
        reason = source==='CHANGED' ? 'inputs-changed-during-check' : 'inputs-unavailable';
      } else if (watched.some(s=>!matched.has(s.service) || s.stale.has(matched.get(s.service)!))) {
        exitCode = 22;
        reason = 'restart-not-observed';
      } else for (const s of watched) s.confirmed=matched.get(s.service);
    }
    last = {verdict:verdicts[exitCode]??'UNKNOWN',exitCode,invalidated:false};
    emit('result',{verdict:last.verdict,test:outcome.test??'UNKNOWN',verificationExitCode:outcome.exitCode,exitCode,
      ...(reason?{reason}:{})});
    if (once) throw new Stop('once',exitCode);
    if (source==='STABLE') { selfChanges = 0; return; }
    changed('inputs-during-check');
    // A check that writes its own inputs would otherwise trigger itself forever.
    if (++selfChanges<maxSelfChanges) return;
    selfChanges = 0;
    settle();
    emit('paused',{reason:'inputs-change-during-checks'});
  }

  async function watchLoop():Promise<never> {
    await sampleServices(true);
    let git = gitState();
    emit('ready',{armed,verified:false,inputs:new Set(current.project.inputs).size,intervalMs:interval,debounceMs:debounce,
      restartAware:watched.length>0});
    for (;;) {
      const quiet = performance.now()-lastChange;
      const wait = pending ? Math.min(interval,Math.max(50,debounce-quiet)) : interval;
      try { await delay(wait,undefined,{signal}); }
      catch { throw new Stop('interrupted',abortCode()); }
      if (performance.now()-started>=maxSessionMs) throw new Stop('session-limit',22);
      if (!configCurrent()) throw new Stop('configuration-changed',2);
      const source = await rotate();
      if (source==='UNKNOWN') {
        if (!unavailable) { unavailable = true; changed('inputs-unavailable'); }
        if (once) throw new Stop('inputs-unavailable',22);
      } else {
        if (source==='CHANGED' || unavailable) changed('inputs');
        unavailable = false;
      }
      // Read Git with an observed edit. A delayed reading could discard a later restart.
      if (current.definitions.length && (source==='CHANGED' || performance.now()-gitRead>=gitEveryMs)) {
        const next = gitState();
        gitRead = performance.now();
        if (next!==git) { git = next; changed('git'); }
      }
      await sampleServices();
      if (once && !armed) throw new Stop('once',announced?21:22);
      if (!pending) continue;
      const now = performance.now();
      if (!unavailable && now-lastChange>=debounce) {
        if (armed) await verify();
        else { settle(); emit('settled',{verified:false}); }
      } else if (!deferred && now-firstChange>=deferMs) {
        deferred = true;
        emit('deferred',{reason:unavailable?'inputs-unavailable':'still-changing'});
        if (once) throw new Stop('still-changing',21);
      }
    }
  }

  try { return await watchLoop(); }
  catch (cause) {
    const stop = cause instanceof Stop ? cause
      : signal.aborted ? new Stop('interrupted',abortCode()) : new Stop('internal',2);
    if (last && stop.reason!=='once') last.invalidated=true;
    emit('summary',{reason:stop.reason,armed,checks,changes,restarts,last:last??null,
      cleanupComplete:stop.cleanupComplete,exitCode:stop.exitCode});
    return stop.exitCode;
  } finally { tracker.close(); }
}

export async function watchCommand(args:string[], controller:AbortController):Promise<number> {
  const fail = (error:string) => {
    console.error(args.includes('--json') ? JSON.stringify({schemaVersion:1,error}) : error);
    return 2;
  };
  const options = parse(args);
  if (!options) return fail(usage);
  // A closed pipe must cancel through normal cleanup, not crash with services running.
  const disconnected = () => controller.abort(2);
  process.stdout.on('error',disconnected);
  try { return await session(options,controller.signal); }
  catch (cause) {
    return fail(cause instanceof SetupError ? cause.message : 'Could not start watching. Check file access and the selected check.');
  } finally { process.stdout.off('error',disconnected); }
}
