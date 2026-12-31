import { listChecks, SetupError, validateSetup } from './config.js';
import { receiptReport, type ReceiptResult } from './receipts.js';
import { terminal } from './terminal.js';

type Mode='run'|'check'|'browser';
export type Remediation={code:string;action:string;services?:string[];argv?:string[]};
type Freshness='UNCHANGED'|'STALE'|'UNKNOWN';
type Saved={id:string;createdAt:string;mode:Mode;check:string;test:string;verdict:string;exitCode:number};

const maxChecks=64;
// Each comparison can hash up to 32 MiB and call Git.
const maxComparisons=16;

const actions={
  SAVE_FAILED:'The receipt was not saved. Check Git metadata and local permissions.',
  TEST_FAILED:'Inspect the failed test or assertion before requesting another run.',
  TEST_NOT_RUN:'The browser interaction did not complete. Review page readiness and the configured click.',
  WRONG_TARGET:'Check the entry, port, build and expected Git root against the intended worktree.',
  WRONG_TEST:'The test loaded code from another worktree. Check test paths and imports, then use the copies in the expected worktree.',
  SOURCE_CHANGED:'Let edits finish. Review or commit local changes as the check requires.',
  INSTANCE_CHANGED:'Wait for one stable service instance and build.',
  SOURCE_UNKNOWN:'Make every declared input readable and watchable, and check Git access.',
  REQUESTS_MISSING:'Exercise the required endpoints through the supported client. Review the expected services.',
  TRAFFIC_UNOBSERVED:'Use declared 127.0.0.1 ports and a supported transport.',
  REDIRECT_BLOCKED:'Review the redirect origin, method and policy.',
  MODULES_UNKNOWN:'Check module evidence, runtime support and file access.',
  IDENTITY_UNKNOWN:'Check that the approved service is running and returns a complete, uncached identity marker.',
  PARTICIPATION_UNKNOWN:'Confirm the service reports the request ID exactly once. Bypass cached responses.',
  RESPONSE_UNKNOWN:'Capture labeled page, script and API responses from the intended build.',
  OVERRIDE_USED:'Use the configured test command without an override.',
  EVIDENCE_INCOMPLETE:'Review the individual findings. This result does not support a claim.',
} as const;

// Fixed text and configured service names only. Never copy advice or errors.
export function remediate(claim:string,r:ReceiptResult,saveFailed:boolean):Remediation[] {
  if (claim!=='NONE') return [];
  const found=new Map<keyof typeof actions,Set<string>>();
  const add=(when:boolean,code:keyof typeof actions,service?:string)=>{
    if (!when) return;
    const services=found.get(code)??new Set<string>();
    if (service!==undefined) services.add(service);
    found.set(code,services);
  };
  add(saveFailed,'SAVE_FAILED');
  add(r.test==='FAIL','TEST_FAILED');
  if ('runtime' in r) {
    add(r.testCode==='DIFFERENT','WRONG_TEST');
    for (const p of r.participants) {
      add(p.status==='DIFFERENT','WRONG_TARGET',p.service);
      add(p.status==='UNKNOWN' || p.missingRequests>0,'REQUESTS_MISSING',p.service);
    }
    for (const m of r.modules) {
      add(m.status==='DIFFERENT','WRONG_TARGET',m.service);
      add(m.status==='UNKNOWN','MODULES_UNKNOWN',m.service);
      add(m.changed,'SOURCE_CHANGED',m.service);
    }
    add(r.source.status==='CHANGED','SOURCE_CHANGED');
    add(r.source.status==='UNKNOWN' || Boolean(r.source.incomplete),'SOURCE_UNKNOWN');
    add(r.requests===0 || Boolean(r.requiredRequests?.missing),'REQUESTS_MISSING');
    add(r.coverage.unobservedLoopback>0,'TRAFFIC_UNOBSERVED');
    add(r.coverage.blockedRedirects>0,'REDIRECT_BLOCKED');
    add(r.rerun===null,'OVERRIDE_USED');
  } else if ('services' in r) {
    for (const s of r.services) {
      const fields=[s.identity,s.revision,s.build];
      add(fields.includes('DIFFERENT'),'WRONG_TARGET',s.service);
      add(s.source==='DIRTY' || s.source==='CHANGED','SOURCE_CHANGED',s.service);
      add(s.source==='UNKNOWN','SOURCE_UNKNOWN',s.service);
      add(s.instance==='CHANGED' || s.markerChanged,'INSTANCE_CHANGED',s.service);
      add(fields.includes('UNKNOWN') || s.instance==='UNKNOWN','IDENTITY_UNKNOWN',s.service);
      add(s.participation==='UNKNOWN','PARTICIPATION_UNKNOWN',s.service);
    }
    add(r.inputs.status==='CHANGED','SOURCE_CHANGED');
    add(r.inputs.status==='UNKNOWN' || Boolean(r.inputs.incomplete),'SOURCE_UNKNOWN');
  } else {
    const responses=[r.document,r.script,r.api];
    add(r.test==='NOT_RUN','TEST_NOT_RUN');
    add(responses.includes('DIFFERENT') || r.identity==='DIFFERENT','WRONG_TARGET');
    add(responses.includes('UNKNOWN'),'RESPONSE_UNKNOWN');
    add(r.identity==='UNKNOWN' || r.instance==='UNKNOWN','IDENTITY_UNKNOWN');
    add(r.instance==='CHANGED','INSTANCE_CHANGED');
    add(r.participation==='UNKNOWN','PARTICIPATION_UNKNOWN');
  }
  if (!found.size) add(true,'EVIDENCE_INCOMPLETE');
  return [...found].map(([code,services])=>({code,action:actions[code],...(services.size?{services:[...services]}:{})}));
}

const limits:Record<Mode,{claim:string;limit:string}>={
  run:{claim:'OBSERVED_RUN',limit:'Observed requests, service modules and declared inputs in one run. Not overall correctness.'},
  check:{claim:'REPORTED_IDENTITY',limit:'Identity reported by the running service. No test runs.'},
  browser:{claim:'BROWSER_ASSERTION',limit:'One visible assertion with matching response labels. Not proof that the response caused it.'},
};

const requirements:Record<Mode,string[]>={
  run:['Review the test command, service entries, expected Git roots and inputs.',
    'Leave the configured loopback ports free.',
    'Obtain approval to execute local project code.'],
  check:['Start the intended services yourself.',
    'Confirm the identity endpoints are local and read-only.',
    'Obtain approval to contact them. No test runs in this mode.'],
  browser:['Start the intended web and API services yourself.',
    'Use disposable data and make the project Playwright installation available.',
    'Obtain approval for the configured click and its side effects.'],
};

function savedHistory():Saved[]|undefined {
  try { return (receiptReport('history',[]).data as unknown as {receipts:Saved[]}).receipts; }
  catch { return undefined; }
}

function savedDetail(id:string) {
  try {
    const {freshness}=receiptReport('recheck',[id]).data as unknown as {freshness:Freshness};
    const {receipt}=receiptReport('inspect',[id]).data as unknown as {receipt:{facts:Record<string,unknown>}};
    return {freshness,override:receipt.facts.override===true};
  } catch { return {freshness:'UNKNOWN' as const,override:false}; }
}

function historical(history:Saved[]|undefined,name:string,mode:Mode,valid:boolean,withinLimit:boolean) {
  const remediation:Remediation[]=[];
  if (!history) {
    remediation.push({code:'HISTORY_UNREADABLE',action:'Saved results cannot be read. Review the local receipt store. Do not rely on earlier results.'});
    return {evidence:{status:'UNREADABLE' as const,receipt:null},remediation};
  }
  // The newest result counts even if it failed. Never search for an older pass.
  const saved=history.find(r=>r.check===name && r.mode===mode);
  if (!saved) return {evidence:{status:'MISSING' as const,receipt:null},remediation};
  const {id,createdAt,test,verdict,exitCode}=saved;
  const detail=valid && withinLimit?savedDetail(id):undefined;
  const status=detail?.freshness??'NOT_CHECKED';
  if (status==='STALE') remediation.push({code:'EVIDENCE_STALE',action:'Source changed since the saved result. Discard it as current evidence.',argv:['wrongtree','recheck',id,'--json']});
  if (status==='UNKNOWN') remediation.push({code:'FRESHNESS_UNKNOWN',action:'Current source could not be compared with the saved result. Do not rely on it.',argv:['wrongtree','recheck',id,'--json']});
  if (status==='NOT_CHECKED') remediation.push({code:'FRESHNESS_NOT_CHECKED',action:valid?'Comparison limit reached. Request guidance for this check by name.':'Source was not compared because setup is invalid.',
    ...(valid?{argv:['wrongtree','completion',name,'--json']}:{})});
  if (exitCode) remediation.push({code:'LAST_RESULT_NOT_MATCHING',action:'The latest saved result was not successful. Inspect it before requesting another run.',argv:['wrongtree','inspect',id,'--json']});
  if (detail?.override) remediation.push({code:'OVERRIDE_USED',action:actions.OVERRIDE_USED});
  return {evidence:{status,receipt:{id,createdAt,test,verdict,exitCode,override:detail?.override??null}},remediation};
}

function guidance(selected?:string) {
  const names=listChecks();
  // The argument may be a path or a secret, so do not repeat it.
  if (selected!==undefined && !names.includes(selected)) throw new SetupError('Unknown check. Use wrongtree list.');
  if (selected===undefined && names.length>maxChecks) throw new SetupError(`More than ${maxChecks} checks. Use wrongtree completion NAME for one check.`);
  const setup=validateSetup(selected);
  const history=savedHistory();
  let comparisons=0;
  const checks=setup.checks.map(({name,mode,valid})=>{
    const {evidence,remediation}=historical(history,name,mode,valid,comparisons<maxComparisons);
    if (valid && evidence.receipt) comparisons++;
    const preflight=['wrongtree','doctor',name,'--json'];
    const verify=valid?['wrongtree',mode,name,'--agent']:null;
    if (!valid) remediation.unshift({code:'SETUP_INVALID',action:'Run the preflight command and correct this check before verification.',argv:preflight});
    remediation.push({code:'FRESH_CHECK_REQUIRED',action:'Once setup is valid, reviewed and explicitly approved, run the verify command once. Read its live agent.claim.',
      ...(verify?{argv:verify}:{})});
    return {name,mode,setup:valid?'VALID' as const:'INVALID' as const,requirements:requirements[mode],
      possibleClaim:limits[mode],preflight,verify,
      requiresApproval:true,evidence,remediation};
  });
  const count=(status:string)=>checks.filter(c=>c.evidence.status===status).length;
  const invalid=checks.filter(c=>c.setup==='INVALID').length;
  const summary={checks:checks.length,invalid,unchanged:count('UNCHANGED'),stale:count('STALE'),missing:count('MISSING'),
    unknown:count('UNKNOWN')+count('UNREADABLE')+count('NOT_CHECKED'),
    message:'No check was run. Saved results cannot support a completion claim.'};
  const exitCode=invalid?2:summary.stale?21:22;
  return {schemaVersion:1,mode:'completion',verified:false,claim:'NONE',executed:false,checks,summary,exitCode};
}

function describe(report:ReturnType<typeof guidance>) {
  const lines=[terminal().title('Before claiming completion'),report.summary.message];
  for (const c of report.checks) {
    const r=c.evidence.receipt;
    lines.push('',`${c.name} · ${c.mode} · setup ${c.setup.toLowerCase()}`,
      `  Saved evidence: ${c.evidence.status}${r?` · ${r.id} · ${r.createdAt} · exit ${r.exitCode}`:''}`,
      ...c.requirements.map(text=>`  Requires: ${text}`),
      `  Claim limit: ${c.possibleClaim.limit}`,
      ...c.remediation.map(({code,action})=>`  ${code}: ${action}`),
      `  Preflight: ${c.preflight.join(' ')}`);
    if (c.verify) lines.push(`  After approval: ${c.verify.join(' ')}`);
  }
  return lines.join('\n');
}

// Exit 0 is never returned: guidance must not satisfy a completion gate.
export function completionCommand(args:string[]):number {
  const json=args.includes('--json');
  const names=args.filter(arg=>arg!=='--json');
  const fail=(error:string)=>{
    console.error(json?JSON.stringify({schemaVersion:1,mode:'completion',executed:false,verified:false,claim:'NONE',error,exitCode:2}):error);
    return 2;
  };
  if (names.length>1 || args.length-names.length>1 || names.some(name=>!name || name.startsWith('-'))) {
    return fail(json?'Invalid arguments':'Usage: wrongtree completion [check] [--json]');
  }
  try {
    const report=guidance(names[0]);
    console.log(json?JSON.stringify(report):describe(report));
    return report.exitCode;
  } catch (error) {
    return fail(error instanceof SetupError?error.message:'Could not prepare completion guidance. Check project access and Git.');
  }
}
