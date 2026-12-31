import { findConfig, gitRoot, loadBrowser, loadExisting, loadProject, SetupError, StaleBuild } from './config.js';
import { receiptCommands } from './commands.js';
import { validReceiptOutcome } from './receipt-consistency.js';
import { snapshot, compareSnapshots, type Snapshot } from './freshness.js';
import { historyStored, readStored, saveStored, type Stored } from './receipt-store.js';
import type { runProject } from './project.js';
import type { checkExisting } from './existing.js';
import type { runBrowser } from './browser.js';

export type ReceiptResult = Awaited<ReturnType<typeof runProject | typeof checkExisting | typeof runBrowser>>;
type Facts = Record<string,string|number|boolean>;
type Data = {
  version:1; mode:'run'|'check'|'browser'; check:string; exitCode:number;
  test:string; verdict:string; facts:Facts; before:Snapshot; after:Snapshot;
};
type Project = ReturnType<typeof loadBrowser | typeof loadExisting | typeof loadProject>;

function projectSnapshot(project:Project):Snapshot {
  const state=snapshot(project.directory,project.inputs);
  const unknown={...state,cleanliness:'UNKNOWN' as const,digest:null};
  if (!state.digest) return unknown;
  try {
    const roots='roots' in project ? project.roots : 'definitions' in project
      ? project.definitions.map(s=>s.directory) : project.selected.flatMap(s=>[s.root,s.actual]);
    const external=[...new Set(roots)].filter(dir=>dir!==project.directory);
    if (external.length) {
      const root=gitRoot(project.directory);
      if (external.some(dir=>gitRoot(dir)!==root)) return unknown;
    }
    if ('revision' in project && project.revision!==state.revision) return unknown;
    project.assertCurrent();
    return state;
  } catch {return unknown;}
}

// Explicit projection: never serialize a result or project wholesale. In
// particular, advice, rerun strings and command arguments are not evidence.
function projectResult(result:ReceiptResult):Omit<Data,'before'|'after'> {
  const facts:Facts={};
  const common={version:1 as const,check:result.check,exitCode:result.exitCode,test:result.test,facts};
  if ('runtime' in result) {
    facts.source=result.source.status;
    facts.inputs=result.source.count;
    facts.requests=result.requests;
    if (result.testCode) facts.testCode=result.testCode;
    if (result.requiredRequests) {
      facts.requiredRequests=result.requiredRequests.total;
      facts.missingRequiredRequests=result.requiredRequests.missing;
    }
    facts.override=result.rerun===null;
    facts.unobservedLoopback=result.coverage.unobservedLoopback;
    facts.blockedRedirects=result.coverage.blockedRedirects;
    for (const p of result.participants) {
      facts[`${p.service}.runtime`]=p.status;
      facts[`${p.service}.missingRequests`]=p.missingRequests;
    }
    for (const m of result.modules) {
      facts[`${m.service}.modules`]=m.status;
      facts[`${m.service}.count`]=m.count;
      facts[`${m.service}.changed`]=m.changed;
    }
    for (const p of result.python??[]) {
      facts[`${p.service}.python`]=p.version;
      facts[`${p.service}.environment`]=p.environment;
      facts[`${p.service}.interface`]=p.interface;
    }
    return {...common,mode:'run',verdict:result.runtime};
  }
  if ('services' in result) {
    facts.source=result.inputs.status;
    facts.inputs=result.inputs.count;
    facts.requestChecked=result.requestChecked;
    for (const s of result.services) {
      for (const k of ['status','identity','revision','build','source','instance','participation','scope','markerChanged'] as const) {
        facts[`${s.service}.${k}`]=s[k];
      }
    }
    return {...common,mode:'check',verdict:result.verdict};
  }
  for (const k of ['document','script','api','identity','instance','participation'] as const) facts[k]=result[k];
  return {...common,mode:'browser',verdict:result.verdict};
}

function valid(condition:unknown):asserts condition {
  if (!condition) throw new SetupError('Invalid or unsupported receipt. Do not rely on this record.');
}
function fields(value:unknown,keys:string[]):asserts value is Record<string,unknown> {
  valid(value && typeof value==='object' && !Array.isArray(value));
  valid(Object.keys(value).length===keys.length && keys.every(k=>Object.hasOwn(value,k)));
}
function count(value:unknown) {return typeof value==='number' && Number.isSafeInteger(value) && value>=0;}
function validateSnapshot(s:Snapshot) {
  fields(s,['revision','cleanliness','digest','count']);
  valid(s.revision===null || (typeof s.revision==='string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(s.revision)));
  valid(s.digest===null || (typeof s.digest==='string' && /^[a-f0-9]{64}$/.test(s.digest)));
  valid(count(s.count) && ['CLEAN','DIRTY','UNKNOWN'].includes(s.cleanliness));
}

function validate(value:unknown) {
  fields(value,['version','mode','check','exitCode','test','verdict','facts','before','after']);
  const d=value as Data;
  valid(d.version===1 && ['run','check','browser'].includes(d.mode) && typeof d.check==='string' && /^[a-z][a-z0-9_-]{0,47}$/.test(d.check));
  valid([0,1,20,21,22].includes(d.exitCode) && ['PASS','FAIL','NOT_RUN'].includes(d.test));
  valid(['MATCH','UNKNOWN','DIFFERENT','CHANGED'].includes(d.verdict));
  valid(d.facts && typeof d.facts==='object' && !Array.isArray(d.facts));
  for (const [key,v] of Object.entries(d.facts)) {
    if (key==='requiredRequests' || key==='missingRequiredRequests') {valid(count(v));continue;}
    if (key==='testCode') {valid(d.mode==='run' && v==='DIFFERENT');continue;}
    const python=/^[a-z][a-z0-9_-]{0,47}\.(python|environment|interface)$/.exec(key);
    if (python) {
      valid(d.mode==='run' && typeof v==='string' && (python[1]==='python'?/^3\.[1-9]\d\.\d{1,3}$/.test(v):
        python[1]==='environment'?['venv','system'].includes(v):['wsgi','asgi'].includes(v)));
      continue;
    }
    valid(/^(?:source|inputs|requests|override|unobservedLoopback|blockedRedirects|requestChecked|document|script|api|identity|instance|participation|[a-z][a-z0-9_-]{0,47}\.(?:runtime|missingRequests|modules|count|changed|status|identity|revision|build|source|instance|participation|scope|markerChanged))$/.test(key));
    valid(typeof v==='boolean'||count(v)||(typeof v==='string' && ['MATCH','UNKNOWN','DIFFERENT','CHANGED','STABLE','NOT_REQUESTED','REPORTED','CLEAN','DIRTY','files','worktree'].includes(v)));
  }
  validateSnapshot(d.before);
  validateSnapshot(d.after);
  valid(validReceiptOutcome(d));
  return d;
}

export function startReceipt(project:Project) {
  const before=projectSnapshot(project);
  const observed=new Set<string>();
  function save(result:ReceiptResult) {
    const after=projectSnapshot(project);
    if ('modules' in result) {
      const declared=new Set(project.inputs);
      if (result.modules.some(m=>m.status!=='MATCH') || [...observed].some(file=>!declared.has(file))) {
        // A loaded helper (including ignored output) had no pre-run fingerprint.
        // Keep the aggregate outcome, never the module paths.
        after.digest=null;
        after.cleanliness='UNKNOWN';
      }
    }
    const data=validate({...projectResult(result),before,after});
    const {id,createdAt}=saveStored(project.directory,data);
    return {saved:true,id,createdAt};
  }
  return {save,observed};
}

function sourceWindow(data:Data) {
  const comparison=compareSnapshots(data.before,data.after);
  if (data.facts.source==='CHANGED') return 'STALE';
  if (data.facts.source==='UNKNOWN' && comparison==='UNCHANGED') return 'UNKNOWN';
  return comparison;
}

function receipt({id,createdAt,data}:Stored) {
  const record=validate(data);
  const {before,after,version,...publicData}=record;
  return {id,createdAt,...publicData,sourceWindow:sourceWindow(record),inputCount:after.count};
}
type Receipt=ReturnType<typeof receipt>;
function summary(r:Receipt) {
  const {facts,...rest}=r;
  return rest;
}
function line(r:Receipt) {
  return `${r.id}  ${r.createdAt}  ${r.mode} ${r.check}  test: ${r.test}  ${r.mode==='run'?'runtime':'evidence'}: ${r.verdict}  exit: ${r.exitCode}`;
}

function compare(a:Receipt,b:Receipt) {
  const values=(r:Receipt):Facts=>({mode:r.mode,check:r.check,test:r.test,verdict:r.verdict,exitCode:r.exitCode,
    sourceWindow:r.sourceWindow,inputCount:r.inputCount,...r.facts});
  const from=values(a), to=values(b);
  return [...new Set([...Object.keys(from),...Object.keys(to)])].sort().filter(k=>from[k]!==to[k])
    .map(field=>({field,from:from[field]??null,to:to[field]??null}));
}

function recheck(directory:string,stored:Stored) {
  const data=validate(stored.data);
  const window=sourceWindow(data);
  if (window!=='UNCHANGED') return window;
  try {
    const project=data.mode==='browser'?loadBrowser(data.check):data.mode==='check'?loadExisting(data.check)
      :loadProject(data.check,data.facts.override?['node']:undefined);
    if (directory!==project.directory) return 'UNKNOWN';
    const current=projectSnapshot(project);
    project.assertCurrent();
    return compareSnapshots(data.after,current);
  } catch (error) { return error instanceof StaleBuild?'STALE':'UNKNOWN'; }
}

export { receiptCommands };

export function receiptReport(command:string,args:string[]) {
  if (!receiptCommands.includes(command)) throw new SetupError('Unknown receipt operation.');
  const expected=command==='history'?0:command==='compare'?2:1;
  if (args.length!==expected || args.some(a=>a.startsWith('-'))) throw new SetupError(`Expected ${expected} receipt ID(s) for ${command}.`);
  const directory=findConfig()??process.cwd();
  const format=(result:object,lines:string[],exitCode=0)=>({
    data:{schemaVersion:1,historical:true,verified:false,...result},lines,exitCode,
  });
  if (command==='history') {
    const list=historyStored(directory).map(receipt);
    return format({receipts:list.map(summary)},list.length?['Saved results (historical)',...list.map(line)]:['No saved results. Add --save to run, check or browser.']);
  }
  const stored=readStored(directory,args[0]!);
  const first=receipt(stored);
  if (command==='compare') {
    const other=readStored(directory,args[1]!);
    const second=receipt(other);
    const changes=compare(first,second);
    const sameCheck=first.mode===second.mode && first.check===second.check;
    const sourceComparison=sameCheck?compareSnapshots(validate(stored.data).after,validate(other.data).after):'UNKNOWN';
    return format({from:summary(first),to:summary(second),changes,sameCheck,sourceComparison},['Historical comparison',line(first),line(second),
      sameCheck?`End snapshots: ${sourceComparison}`:'Different checks or modes. Source scopes may differ.',
      ...(changes.length?changes.map(c=>`${c.field}: ${c.from??'—'} → ${c.to??'—'}`):['No differences in recorded outcomes.'])]);
  } else if (command==='recheck') {
    const freshness=recheck(directory,stored);
    const exitCode=freshness==='UNCHANGED'?0:freshness==='STALE'?21:22;
    const hint=freshness!=='UNKNOWN'?undefined:first.sourceWindow==='UNKNOWN'
      ? 'The saved result lacks a complete, clean source comparison. Check Git HEAD, uncommitted files and undeclared inputs. A fresh saved run is required.'
      : 'Current source could not be compared. Check Git status, configuration and access to the recorded inputs.';
    return format({id:first.id,freshness,exitCode,...(hint?{hint}:{})},[`Saved source comparison: ${freshness}`,...(hint?[hint]:[]),'No test, service or browser was run. The historical verdict has not been renewed.'],exitCode);
  } else {
    return format({receipt:first},['Historical result',line(first),`Source window: ${first.sourceWindow}`,
      ...Object.entries(first.facts).map(([key,value])=>`  ${key}: ${value}`)]);
  }
}

export function receiptCommand(command:string,args:string[],json:boolean) {
  const report=receiptReport(command,args);
  console.log(json||command==='export'?JSON.stringify(report.data):report.lines.join('\n'));
  return report.exitCode;
}
