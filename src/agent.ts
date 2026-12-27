import { realpathSync } from 'node:fs';
import { findConfig, listChecks, SetupError } from './config.js';
import { receiptReport, type ReceiptResult } from './receipts.js';
import { remediate } from './completion.js';

export { completionCommand } from './completion.js';

type Mode='run'|'check'|'browser';
type Claim='NONE'|'OBSERVED_RUN'|'REPORTED_IDENTITY'|'BROWSER_ASSERTION';

function exactServices(expected:string[],rows:{service:string}[]) {
  const names=new Set(rows.map(r=>r.service));
  return expected.length>0 && expected.length===rows.length && names.size===expected.length &&
    new Set(expected).size===expected.length && expected.every(name=>names.has(name));
}

// Only called on in-memory outcomes of the current invocation. No stdin,
// persisted receipt or model-authored report can promote itself to a claim.
export function agentEvidence(mode:Mode,check:string,expected:string[],r:ReceiptResult,saveFailed=false) {
  let claim:Claim='NONE';
  if (!saveFailed && r.schemaVersion===1 && r.check===check && r.exitCode===0 && !('historical' in r)) {
    if (mode==='run' && 'runtime' in r && r.test==='PASS' && r.runtime==='MATCH' &&
        (!r.requiredRequests || (r.requiredRequests.total>0 && r.requiredRequests.missing===0)) &&
        r.source.status==='STABLE' && !r.source.incomplete && r.source.count>0 && r.rerun!==null &&
        Number.isSafeInteger(r.requests) && r.requests>0 && r.coverage.blockedRedirects===0 && r.coverage.unobservedLoopback===0 &&
        exactServices(expected,r.participants) && exactServices(expected,r.modules) &&
        r.participants.every(p=>p.status==='MATCH' && p.missingRequests===0) &&
        r.modules.every(m=>m.status==='MATCH' && m.changed===false && m.count>0)) claim='OBSERVED_RUN';
    if (mode==='check' && 'services' in r && r.mode==='existing' && r.test==='NOT_RUN' && r.verdict==='MATCH' &&
        r.inputs.status==='STABLE' && !r.inputs.incomplete && exactServices(expected,r.services) &&
        r.services.every(s=>s.status==='MATCH' && s.identity==='MATCH' && s.revision==='MATCH' && s.build==='MATCH' &&
          s.instance==='STABLE' && s.source==='CLEAN' && !s.markerChanged && s.issues.length===0 &&
          s.participation===(r.requestChecked?'REPORTED':'NOT_REQUESTED'))) claim='REPORTED_IDENTITY';
    if (mode==='browser' && 'document' in r && r.mode==='browser' && r.test==='PASS' && r.verdict==='MATCH' &&
        r.document==='MATCH' && r.script==='MATCH' && r.api==='MATCH' && r.identity==='MATCH' &&
        r.instance==='STABLE' && r.participation==='REPORTED') claim='BROWSER_ASSERTION';
  }
  const scope:Record<Claim,string>={
    NONE:'No success claim. Report the exit and individual findings.',
    OBSERVED_RUN:'Test passed with matching observed traffic and modules, and stable declared inputs.',
    REPORTED_IDENTITY:'Service-reported identity matched. No test ran.',
    BROWSER_ASSERTION:'Visible assertion passed with matching response labels and reported API participation.',
  };
  return {mode,claim,scope:scope[claim],remediation:remediate(claim,r,saveFailed)};
}

// Keep the server tied to its startup project. A removed config must not
// silently redirect subsequent queries to a parent or nested project.
export function evidenceTools() {
  const directory=findConfig();
  if (!directory) throw new SetupError('Start MCP inside a configured WrongTree project.');
  const root=realpathSync.native(directory);
  return (command:string,args:string[])=>{
    if (findConfig()!==directory || realpathSync.native(directory)!==root) throw new SetupError('Project changed. Restart MCP.');
    if (command==='list' && !args.length) return {schemaVersion:1,verified:false,checks:listChecks()};
    if (!['history','inspect','compare','recheck'].includes(command)) throw new SetupError('Unsupported evidence tool.');
    return receiptReport(command,args).data;
  };
}
