import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { discover, occupied, type ManagerHint } from './discovery.js';
import { isMarkerId, isMarkerPath } from './marker.js';
import { ArtifactMismatch, validateArtifact } from './artifact.js';
import { otherWorktree } from './other-worktree.js';
import { scriptsLeaveWorktree } from './package-scripts.js';

export class SetupError extends Error {}
export class StaleBuild extends SetupError {}

const filename = 'wrongtree.json';
const label = /^[a-z][a-z0-9_-]{0,47}$/;

function requireConfig(condition: unknown, message: string): asserts condition {
  if (!condition) throw new SetupError(message);
}

function object(value: unknown, fields?: string[]): Record<string, unknown> {
  requireConfig(value && typeof value === 'object' && !Array.isArray(value), 'Expected an object in wrongtree.json.');
  if (fields) requireConfig(Object.keys(value).every(k => fields.includes(k)), 'Unexpected field in wrongtree.json.');
  return value as Record<string, unknown>;
}

function text(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && !value.includes('\0');
}

function list(value: unknown, field: string): string[] {
  requireConfig(Array.isArray(value) && value.every(text), `Expected a string array for ${field}.`);
  return value;
}

function checkTimeouts(value: unknown) {
  const fields = object(value === undefined ? {} : value, ['startupMs','testMs','shutdownMs']);
  function budget(key: string, fallback: number) {
    const ms = fields[key];
    if (ms === undefined) return fallback;
    requireConfig(typeof ms === 'number' && Number.isSafeInteger(ms) && ms >= 1 && ms <= 2147483647,
      `Set timeouts.${key} to an integer from 1 to 2147483647 milliseconds.`);
    return ms;
  }
  return { startupMs: budget('startupMs', 10000), testMs: budget('testMs', 120000), shutdownMs: budget('shutdownMs', 5000) };
}

export function gitRoot(directory: string): string {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const result = execFileSync('git', ['rev-parse', '--show-toplevel'], {
    cwd: directory, env, stdio: 'pipe', timeout: 5000, encoding: 'utf8',
  });
  return realpathSync.native(result.trimEnd());
}

export function previewInit(directory = process.cwd(), inherited?: ManagerHint) {
  const {config, notes} = discover(directory,inherited);
  const wouldCreate = !occupied(directory, filename);
  if (!wouldCreate) notes.unshift('wrongtree.json already exists. init will not overwrite it.');
  return {file: filename, wouldCreate, config, notes};
}

export function initialize(directory: string, preview: ReturnType<typeof previewInit>) {
  const {config,notes} = preview;
  const {entry,port} = config.services.api;
  createConfig(directory,config);
  return {notes, message: `Created wrongtree.json with ${entry} on port ${port}.\nReview entry, port, inputs and test command, then run wrongtree doctor.`};
}

export function createConfig(directory:string,config:object) {
  try { writeFileSync(join(directory,filename), JSON.stringify(config, null, 2) + '\n', {flag: 'wx'}); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new SetupError('wrongtree.json already exists. Nothing was overwritten. Review the existing file with wrongtree doctor --all.');
    }
    throw new SetupError('Could not create wrongtree.json. Check directory permissions and free space.');
  }
}

export function findConfig() {
  let directory = process.cwd();
  while (!occupied(directory, filename)) {
    if (existsSync(join(directory,'.git')) || directory === dirname(directory)) return undefined;
    directory = dirname(directory);
  }
  return directory;
}

function readConfig() {
  const directory = findConfig();
  if (!directory) throw new SetupError('No wrongtree.json found. Preview one with wrongtree init --dry-run in your project.');
  const path = join(directory, filename);
  let data: unknown, bytes: Buffer;
  try {
    bytes = readFileSync(path);
    data = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  }
  catch { throw new SetupError('Cannot read wrongtree.json. Check permissions and JSON syntax.'); }
  const config = object(data, ['services','checks']);
  const services = object(config.services);
  const checks = object(config.checks);
  const names = Object.keys(checks).sort();
  requireConfig(names.length && names.every(n => label.test(n)),
    'Define at least one check. Use lowercase names starting with a letter, then letters, digits, _ or - (48 characters max).');
  function assertCurrent() {
    try { if (bytes.equals(readFileSync(path))) return; }
    catch { /* A removed config is stale too. */ }
    throw new SetupError('Configuration changed since loading. Review wrongtree.json and rerun.');
  }
  return {directory, path, services, checks, names, assertCurrent};
}

export function listChecks() {
  return readConfig().names;
}

type Mode='run'|'check'|'browser';
function inferMode(data:ReturnType<typeof readConfig>,name:string):Mode {
  if (!Object.hasOwn(data.checks,name)) return 'run'; // Preserve managed unknown-name diagnostics.
  const check=object(data.checks[name]);
  if (Object.hasOwn(check,'browser')) return 'browser';
  if (check.command===undefined && (check.existing!==undefined || (Array.isArray(check.services) &&
      check.services.some(key=>typeof key==='string' && Object.hasOwn(data.services,key) && object(data.services[key]).identity!==undefined)))) return 'check';
  return 'run';
}

export function doctorMode(name:string) {return inferMode(readConfig(),name);}

// Unlike a managed doctor preflight, this checks all modes without opening a
// port, starting an interpreter, contacting a marker or loading Playwright.
export function validateSetup(selected?:string) {
  const data=readConfig();
  const names=selected?[selected]:data.names;
  requireConfig(names.length<=64,'More than 64 checks. Use wrongtree doctor NAME for one check.');
  const checks=names.map(name=>{
    let mode:Mode='run';
    try {
      requireConfig(Object.hasOwn(data.checks,name),'Unknown check. Use wrongtree list.');
      mode=inferMode(data,name);
      const project=mode==='browser'?loadBrowser(name):mode==='check'?loadExisting(name):loadProject(name);
      if ('definitions' in project) for (const s of project.definitions) {
        requireConfig(s.identity?.build,`Set services.${s.service}.identity.path and identity.build before checking the running service.`);
      }
      if ('selected' in project) for (const s of project.selected) {
        requireConfig(s.root===s.actual,`${s.service}: entry belongs to another Git worktree. Review entry and root.`);
      }
      for (const path of project.inputs) {
        try { if (!statSync(path).isFile()) throw new Error(); }
        catch { throw new SetupError('A configured input is missing or is not a file. Review entry and inputs relative to wrongtree.json.'); }
      }
      project.assertCurrent();
      const note=mode==='browser'?'Review the click, browser channel, expected labels and marker before starting the browser.':
        mode==='check'?'Confirm the service is running and its identity endpoint is read-only.':
        'Review the test command and run doctor for this check to test port availability.';
      return {name,mode,valid:true,note,next:['wrongtree',mode,name]};
    } catch (error) {
      const repair=mode==='browser'?'Review the browser service names, two ports, expected builds and interaction fields.':
        mode==='check'?'Review the selected service names, ports and read-only identity settings.':
        'Review the selected service names, entry files, ports, inputs and test command.';
      return {name,mode,valid:false,note:error instanceof SetupError?error.message:'Check file access and the selected service definitions.',repair,next:null};
    }
  });
  data.assertCurrent();
  const exitCode=checks.every(c=>c.valid)?0:2;
  return {schemaVersion:1,mode:'setup',verified:false,checks,exitCode};
}

export function loadBrowser(name: string) {
  const {directory,checks,services,assertCurrent} = readConfig();
  requireConfig(Object.hasOwn(checks,name),'Unknown browser check. Try wrongtree list.');
  const check = object(checks[name],['browser']);
  requireConfig(check.browser !== undefined,'Set checks.<name>.browser for a browser check.');
  const b = object(check.browser,['web','api','page','script','request','webBuild','revision',
    'click','result','text','channel','timeoutMs']);
  function service(key: unknown) {
    requireConfig(text(key) && label.test(key) && Object.hasOwn(services,key),'Declare the browser web and api services.');
    const s=object(services[key],['port','identity','entry','root','python','artifact']);
    requireConfig(s.artifact===undefined,'Build records require a managed run. Choose a separate browser service definition.');
    const port=s.port;
    requireConfig(typeof port==='number' && Number.isInteger(port) && port>0 && port<=65535,'Set a valid browser service port.');
    return {name:key,port,origin:`http://127.0.0.1:${port}`,identity:s.identity,root:s.root,entry:s.entry};
  }
  const web=service(b.web), api=service(b.api);
  requireConfig(web.port!==api.port,'Use distinct web and API ports.');
  const marker=object(api.identity,['path','build','inputs']);
  requireConfig(isMarkerPath(marker.path) && isMarkerId(marker.build),'Set the API identity path and expected build.');
  requireConfig(isMarkerId(b.webBuild) && typeof b.revision==='string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(b.revision),
    'Set webBuild and the expected full lowercase API Git revision.');
  requireConfig((b.page==='/' || isMarkerPath(b.page)) && isMarkerPath(b.script) && isMarkerPath(b.request)
    && b.page!==b.script && b.request!==marker.path,'Use distinct local browser paths without queries or fragments.');
  requireConfig(isMarkerId(b.click) && isMarkerId(b.result) && text(b.text) && b.text.length<=256 && b.text.trim()===b.text,
    'Set click and result test IDs and the expected visible text.');
  requireConfig(b.channel===undefined || b.channel==='chrome' || b.channel==='msedge','Use chrome, msedge or omit channel.');
  const timeoutMs=b.timeoutMs===undefined ? 10000 : b.timeoutMs;
  requireConfig(typeof timeoutMs==='number' && Number.isInteger(timeoutMs) && timeoutMs>=1 && timeoutMs<=60000,
    'Use a browser timeoutMs between 1 and 60000.');
  const inputs=[join(directory,filename)];
  const roots=[web,api].map(s=>{
    requireConfig((s.root===undefined||text(s.root)) && (s.entry===undefined||text(s.entry)),'Invalid browser service root or entry.');
    if (s.entry) inputs.push(resolve(directory,s.entry));
    if (s.identity!==undefined) {
      const identity=object(s.identity,['path','build','inputs']);
      for (const file of list(identity.inputs??[],'identity.inputs')) inputs.push(resolve(directory,file));
    }
    return resolve(directory,s.root??'.');
  });
  return {directory,name,assertCurrent,inputs,roots,channel:b.channel,timeoutMs,click:b.click,result:b.result,text:b.text,
    webBuild:b.webBuild,apiBuild:marker.build,revision:b.revision,service:api.name,port:api.port,marker:marker.path,
    urls:{document:web.origin+b.page,script:web.origin+b.script,api:api.origin+b.request}};
}

function pythonSettings(value:unknown,directory:string,service:string) {
  if (value===undefined) return;
  const options=object(value,['interface','app','executable','venv']);
  const kind=options.interface;
  requireConfig(kind==='wsgi'||kind==='asgi',`Set ${service} python.interface to wsgi or asgi.`);
  const app=options.app===undefined?'app':options.app;
  requireConfig(text(app) && /^[a-zA-Z][a-zA-Z0-9_]{0,127}$/.test(app),`Set a single application attribute for ${service}.`);
  const {venv,executable}=options;
  requireConfig((venv===undefined || text(venv)) && (executable===undefined || text(executable)) &&
    (venv===undefined || executable===undefined),`Choose either python.venv or python.executable for ${service}.`);
  const prefix=venv?resolve(directory,venv):undefined;
  // Do not realpath a venv executable: POSIX installations often use symlinks.
  const command=prefix?join(prefix,process.platform==='win32'?'Scripts/python.exe':'bin/python'):
    executable?resolve(directory,executable):process.platform==='win32'?'python':'python3';
  return {kind,app,command,prefix};
}

function selection(name: string) {
  const {directory, path, services, checks, names, assertCurrent} = readConfig();
  requireConfig(Object.hasOwn(checks,name), `Unknown check. Available: ${names.join(', ')}. Try wrongtree doctor ${names[0]}.`);
  const check = object(checks[name], ['services','inputs','command','routes','timeouts','existing','requiredRequests']);
  const settings = object(check.existing === undefined ? {} : check.existing, ['intervalMs','timeoutMs']);
  const budget = (key: string, fallback: number) => {
    const value = settings[key] === undefined ? fallback : settings[key];
    requireConfig(typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 30000,
      `Set existing.${key} to an integer from 1 to 30000 milliseconds.`);
    return value;
  };
  const intervalMs = budget('intervalMs',100);
  const timeoutMs = budget('timeoutMs',2000);
  const required = list(check.services, 'services');
  requireConfig(required.length && new Set(required).size === required.length, 'Select at least one distinct service.');
  const checkInputs = list(check.inputs ?? [],'inputs').map(file => resolve(directory,file));
  const inputs = new Set([path, ...checkInputs]);
  const ports = new Set<number>();
  const definitions = required.map(service => {
    requireConfig(label.test(service) && Object.hasOwn(services,service), 'Invalid or undeclared service.');
    const {entry,port,root,identity,python,artifact} = object(services[service], ['entry','port','root','identity','python','artifact']);
    requireConfig(typeof port === 'number' && Number.isInteger(port) && port > 0 && port <= 65535 && !ports.has(port),
      `Choose a distinct port from 1 to 65535 for ${service}.`);
    ports.add(port);
    requireConfig((entry === undefined || text(entry)) && (root === undefined || text(root)), `Check entry and root for ${service}.`);
    const base = {service, port, entry, directory:resolve(directory,root ?? '.'),python:pythonSettings(python,directory,service),artifact};
    if (identity === undefined) return {...base, identity:undefined};
    const marker = object(identity,['path','build','inputs']);
    requireConfig(isMarkerPath(marker.path), `Set a local identity.path such as /__build.json for ${service}.`);
    requireConfig(marker.build === undefined || isMarkerId(marker.build), `Use a non-secret identifier for ${service} identity.build.`);
    const scope = list(marker.inputs === undefined ? [] : marker.inputs,'identity.inputs').map(file => resolve(directory,file));
    return {...base,identity:{path:marker.path,build:marker.build,inputs:scope}};
  });
  return {name,directory,check,required,definitions,inputs,checkInputs,assertCurrent,intervalMs,timeoutMs};
}

// This path never resolves a launch command or takes ownership of a port.
export function loadExisting(name: string) {
  const {directory, definitions, inputs, checkInputs, check, assertCurrent, intervalMs, timeoutMs} = selection(name);
  requireConfig(check.requiredRequests===undefined && definitions.every(s=>s.artifact===undefined),
    'Build records and requiredRequests require a managed run. Choose a separate identity check.');
  const selected = definitions.map(s => {
    const requiredFiles = new Set(checkInputs);
    if (s.entry) requiredFiles.add(resolve(directory,s.entry));
    for (const file of s.identity?.inputs ?? []) requiredFiles.add(file);
    for (const file of requiredFiles) inputs.add(file);
    return {...s,requiredFiles:[...requiredFiles].sort()};
  });
  return {name,directory,definitions:selected,inputs:[...inputs],assertCurrent,intervalMs,timeoutMs};
}

export function loadProject(name: string, override?: string[]) {
  const {directory, check, required, definitions, inputs, checkInputs, assertCurrent} = selection(name);
  const timeouts = checkTimeouts(check.timeouts);
  requireConfig(check.command !== undefined || override, 'No test command. Use wrongtree check for an existing environment.');
  const command = override ?? list(check.command, 'command');
  requireConfig(command.length && text(command[0]), 'Provide a test command after -- or in wrongtree.json.');
  const roots = new Map<string, string>();
  function resolveRoot(dir: string) {
    const canonical = realpathSync.native(dir);
    let root = roots.get(canonical);
    if (root === undefined) {
      root = gitRoot(canonical);
      roots.set(canonical, root);
    }
    return root;
  }
  const guards: Array<()=>void>=[];
  const selected = definitions.map(({service,port,entry,directory:expected,python,artifact}) => {
    requireConfig(entry, `Missing entry for ${service}. Use wrongtree check for existing services.`);
    requireConfig(Boolean(python)===entry.endsWith('.py'),`For ${service}, pair a .py entry with python.interface (wsgi or asgi).`);
    let artifactFiles:Set<string>|undefined;
    if (artifact!==undefined) {
      const spec=object(artifact,['record','inputs']);
      requireConfig(text(spec.record),'Specify artifact.record for the selected service.');
      const sources=list(spec.inputs,'artifact.inputs');
      try {
        const guard=validateArtifact(directory,{entry,inputs:sources},spec.record);
        artifactFiles=new Set(guard.files.slice(1));
        for (const file of guard.files) inputs.add(file);
        guards.push(guard.verify);
      } catch (error) {
        if (error instanceof ArtifactMismatch) throw new StaleBuild(`The build record for ${service} differs from disk. Rebuild from the intended sources.`);
        throw new SetupError(`Cannot confirm the build record for ${service}. Check the configured files and rebuild from the intended sources.`);
      }
    }
    try {
      const file = realpathSync.native(resolve(directory,entry));
      if (!statSync(file).isFile() || Boolean(python)!==file.endsWith('.py')) throw new Error();
      inputs.add(file);
      return {service, port, file, root: resolveRoot(expected), actual: resolveRoot(dirname(file)),python,artifactFiles};
    } catch { throw new SetupError(`Cannot resolve ${service}. Check services.${service}.entry and its Git root in wrongtree.json. Git must be on PATH.`); }
  });
  // A test from another checkout can pass against the right services. Inputs may belong to a
  // selected service: if that service is in the wrong worktree, the run reports DIFFERENT.
  const stay = 'another worktree of this repository. Use the copy in this worktree. Nothing was started.';
  requireConfig(!otherWorktree(directory,command.slice(1)),`The test command points into ${stay}`);
  requireConfig(!scriptsLeaveWorktree(directory,command),`A package script run by the test command points into ${stay}`);
  requireConfig(!otherWorktree(directory,checkInputs,selected.flatMap(s=>[s.root,s.actual])),`An entry in inputs points into ${stay}`);
  const rules = check.routes === undefined ? [] : check.routes;
  requireConfig(Array.isArray(rules), 'Specify routes as an array.');
  const keys = new Set<string>();
  const routes = rules.map(rule => {
    const route = object(rule,['service','path','services']);
    const target = selected.find(s => s.service === route.service);
    const members = list(route.services,'route services');
    requireConfig(target && members.includes(target.service) && members.every(s => required.includes(s)) &&
      new Set(members).size === members.length, 'Each route must include its target and only distinct services from this check.');
    const path = route.path;
    requireConfig(text(path) && /^\/(?!\/)/.test(path) && !/[?#\\\s]/.test(path) &&
      new URL(path,'http://127.0.0.1').pathname === path, 'Use an exact route pathname without query or fragment.');
    const key = `${target.port}:${path}`;
    requireConfig(!keys.has(key), 'Duplicate route for this service and path.');
    keys.add(key);
    return {port:target.port, path, services:members};
  });
  const goals=check.requiredRequests===undefined?[]:check.requiredRequests;
  requireConfig(Array.isArray(goals) && goals.length<=64 && (goals.length || check.requiredRequests===undefined),
    'Set requiredRequests to an array of 1 to 64 endpoints.');
  const endpoints=new Set<string>();
  const requiredRequests=goals.map(item=>{
    const goal=object(item,['service','path','method']);
    const target=selected.find(s=>s.service===goal.service);
    const method=goal.method===undefined?'GET':goal.method;
    requireConfig(target && text(method) && ['GET','POST','PUT','PATCH','DELETE'].includes(method),
      'Use a selected service and a supported uppercase method in requiredRequests.');
    const path=goal.path;
    requireConfig(path==='/' || isMarkerPath(path),'Use a simple absolute pathname without query or fragment in requiredRequests.');
    const key=`${method}:${target.port}:${path}`;
    requireConfig(!endpoints.has(key),'Duplicate required request.');
    endpoints.add(key);
    return {port:target.port,service:target.service,path,method};
  });
  let testRoots: string[] = [];
  try { testRoots = [...new Set([resolveRoot(directory), ...selected.map(s => s.root)])]; }
  catch { /* Outside Git there is no other worktree to compare. */ }
  return { name, directory, selected, inputs: [...inputs], testRoots, command, overridden: override !== undefined, routes, requiredRequests, timeouts,
    assertCurrent() {
      assertCurrent();
      try {for (const verify of guards) verify();}
      catch {throw new SetupError('Build evidence changed during setup. Rebuild and review the selected inputs.');}
    }};
}

export type Project = ReturnType<typeof loadProject>;

// Bind only the configured loopback port. Never connect to an existing service.
export async function checkPorts(project: Project) {
  for (const {service, port} of project.selected) {
    await new Promise<void>((done, reject) => {
      const probe = createServer(socket => socket.destroy());
      probe.once('error', (error: NodeJS.ErrnoException) => {
        const reason = error.code === 'EADDRINUSE' ? 'already in use' : 'unavailable';
        reject(new SetupError(`${service}: port ${port} is ${reason} on 127.0.0.1. Stop what is using it, or choose a free port and update any URLs that call it.`));
      });
      probe.listen({host:'127.0.0.1', port, exclusive:true}, () => probe.close(() => done()));
    });
  }
}
