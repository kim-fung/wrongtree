type Fields = Record<string,unknown>;
type Verdict = 'MATCH'|'DIFFERENT'|'CHANGED'|'UNKNOWN';
const exits = {MATCH:0,DIFFERENT:20,CHANGED:21,UNKNOWN:22};

function record(value:unknown):value is Fields {
  return typeof value==='object' && value!==null && !Array.isArray(value);
}
function count(value:unknown):value is number {
  return typeof value==='number' && Number.isSafeInteger(value) && value>=0;
}
function comparison(value:unknown) {
  return value==='MATCH' || value==='DIFFERENT' || value==='UNKNOWN';
}
function stability(value:unknown) {
  return value==='STABLE' || value==='CHANGED' || value==='UNKNOWN';
}
function snapshot(s:Fields) {
  if (!count(s.count) || s.count>256) return false;
  if (s.cleanliness==='UNKNOWN') return s.digest===null && (s.revision===null || (s.count>0 && typeof s.revision==='string'));
  return (s.cleanliness==='CLEAN' || s.cleanliness==='DIRTY') && s.count>0 &&
    typeof s.revision==='string' && typeof s.digest==='string';
}

// Keep each service's facts together, including services mentioned only by an
// optional field. Required values are checked by the mode-specific readers.
function services(facts:Fields, globals:string[], allowed:string[]) {
  const groups = new Map<string,Fields>();
  for (const [key,value] of Object.entries(facts)) {
    if (globals.includes(key)) continue;
    const match=/^([a-z][a-z0-9_-]{0,47})\.(\w+)$/.exec(key);
    if (!match || !allowed.includes(match[2]!)) return;
    const name=match[1]!;
    const group=groups.get(name) ?? {};
    group[match[2]!]=value;
    groups.set(name,group);
  }
  if (groups.size) return groups.values();
}

function run(d:Fields, f:Fields, after:Fields) {
  if ((d.test!=='PASS' && d.test!=='FAIL') || !count(f.requests) || typeof f.override!=='boolean' ||
      !count(f.unobservedLoopback) || !count(f.blockedRedirects)) return false;
  const groups=services(f,['source','inputs','requests','override','unobservedLoopback','blockedRedirects',
    'requiredRequests','missingRequiredRequests','testCode'],['runtime','missingRequests','modules','count','changed','python','environment','interface']);
  if (!groups) return false;
  let unknown=Boolean(f.unobservedLoopback || f.blockedRedirects);
  if (Object.hasOwn(f,'requiredRequests') || Object.hasOwn(f,'missingRequiredRequests')) {
    if (!count(f.requiredRequests) || !f.requiredRequests || !count(f.missingRequiredRequests) ||
        f.requiredRequests>64 || f.missingRequiredRequests>f.requiredRequests ||
        f.requiredRequests-f.missingRequiredRequests>f.requests) return false;
    unknown ||= f.missingRequiredRequests>0;
  }
  let different=f.testCode==='DIFFERENT';
  for (const s of groups) {
    if (!comparison(s.runtime) || !comparison(s.modules) || !count(s.missingRequests) ||
        !count(s.count) || typeof s.changed!=='boolean') return false;
    if (s.missingRequests>f.requests || (s.runtime==='MATCH' && s.missingRequests>0) ||
        (s.runtime!=='UNKNOWN' && s.missingRequests===f.requests)) return false;
    if ((!s.count && (s.modules!=='UNKNOWN' || s.changed)) || (s.changed && f.source!=='CHANGED') ||
        (s.modules!=='MATCH' && after.digest!==null)) return false;
    if (['python','environment','interface'].some(key=>Object.hasOwn(s,key))) {
      if (typeof s.python!=='string' || !/^3\.[1-9]\d\.\d{1,3}$/.test(s.python) ||
          (s.environment!=='system' && s.environment!=='venv') || (s.interface!=='wsgi' && s.interface!=='asgi')) return false;
    }
    different ||= s.runtime==='DIFFERENT' || s.modules==='DIFFERENT';
    unknown ||= s.runtime==='UNKNOWN' || s.modules==='UNKNOWN';
  }
  const runtime=different?'DIFFERENT':unknown?'UNKNOWN':'MATCH';
  const exit=d.test==='FAIL'?1:different?20:f.source==='CHANGED'?21:f.source==='UNKNOWN'||unknown?22:0;
  return d.verdict===runtime && d.exitCode===exit;
}

function check(d:Fields, f:Fields) {
  if (d.test!=='NOT_RUN' || typeof f.requestChecked!=='boolean') return false;
  const groups=services(f,['source','inputs','requestChecked'],['status','identity','revision','build','source',
    'instance','participation','scope','markerChanged']);
  if (!groups) return false;
  const statuses=new Set([f.source]);
  for (const s of groups) {
    const fields=[s.identity,s.revision,s.build];
    if (!fields.every(comparison) || !stability(s.instance) || typeof s.markerChanged!=='boolean' ||
        (s.scope!=='files' && s.scope!=='worktree') ||
        (s.source!=='CLEAN' && s.source!=='DIRTY' && s.source!=='CHANGED' && s.source!=='UNKNOWN')) return false;
    if (s.instance==='UNKNOWN' ? fields.includes('MATCH') || s.markerChanged : s.identity==='UNKNOWN') return false;
    // Both markers include a revision, and CLEAN/CHANGED require a known initial HEAD.
    if (s.instance!=='UNKNOWN' && (s.source==='CLEAN' || s.source==='CHANGED') && s.revision==='UNKNOWN') return false;
    if (s.markerChanged && fields.every(v=>v==='MATCH')) return false;
    if (f.requestChecked ? s.participation!=='REPORTED' && s.participation!=='UNKNOWN' : s.participation!=='NOT_REQUESTED') return false;
    if (s.participation==='REPORTED' && (s.identity!=='MATCH' || s.instance!=='STABLE' || s.markerChanged)) return false;
    const status=fields.includes('DIFFERENT')?'DIFFERENT'
      : s.source==='DIRTY' || s.source==='CHANGED' || s.instance==='CHANGED' || s.markerChanged?'CHANGED'
      : fields.includes('UNKNOWN') || s.source==='UNKNOWN' || s.instance==='UNKNOWN' || s.participation==='UNKNOWN'?'UNKNOWN':'MATCH';
    if (s.status!==status) return false;
    statuses.add(status);
  }
  const verdict=statuses.has('DIFFERENT')?'DIFFERENT':statuses.has('CHANGED')?'CHANGED':statuses.has('UNKNOWN')?'UNKNOWN':'MATCH';
  return d.verdict===verdict && d.exitCode===exits[verdict];
}

function browser(d:Fields, f:Fields) {
  const statuses=[f.document,f.script,f.api,f.identity];
  if (Object.keys(f).length!==6 || !statuses.every(comparison) || !stability(f.instance) ||
      (f.participation!=='UNKNOWN' && f.participation!=='REPORTED')) return false;
  if (d.test!=='PASS' && d.test!=='FAIL' && d.test!=='NOT_RUN') return false;
  if (f.instance==='UNKNOWN' ? f.identity==='MATCH' : f.identity==='UNKNOWN') return false;
  const mismatch=statuses.includes('DIFFERENT');
  if (f.participation==='REPORTED' && (mismatch || f.api!=='MATCH' || f.identity!=='MATCH' || f.instance!=='STABLE')) return false;
  // The browser's incomplete flag (e.g. an extra page) is absent from v1.
  const verdict:Verdict=mismatch?'DIFFERENT':f.instance==='CHANGED'?'CHANGED'
    : d.test==='NOT_RUN' || statuses.includes('UNKNOWN') || f.participation!=='REPORTED' || d.verdict==='UNKNOWN'?'UNKNOWN':'MATCH';
  return d.verdict===verdict && d.exitCode===(d.test==='FAIL'?1:exits[verdict]);
}

// Called after receipt field names, scalar formats and snapshot shapes pass.
export function validReceiptOutcome(data:unknown):boolean {
  if (!record(data) || data.version!==1) return false;
  const {facts,before,after}=data;
  if (!record(facts) || !record(before) || !record(after) || !snapshot(before) || !snapshot(after) ||
      before.count!==after.count) return false;
  if (data.mode==='browser') return browser(data,facts);
  // The snapshotter may decline the whole input set before counting it.
  if (!stability(facts.source) || !count(facts.inputs) || !facts.inputs || (after.count!==0 && facts.inputs!==after.count)) return false;
  if (data.mode==='check') return check(data,facts);
  return data.mode==='run' && run(data,facts,after);
}
