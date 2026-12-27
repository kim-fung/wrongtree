// Counts describe these controlled runs only. In particular, an UNKNOWN or a
// setup error on a wrong checkout is neither a detection nor a false pass.
const validNumber=value=>Number.isFinite(value) && value>=0;
const rounded=value=>Math.round(value*100)/100;

export function distribution(values) {
  const sorted=values.filter(validNumber).sort((a,b)=>a-b);
  const n=sorted.length;
  if (!n) return null;
  const middle=Math.floor(n/2);
  return {n,min:rounded(sorted[0]),median:rounded((sorted[middle]+sorted[Math.floor((n-1)/2)])/2),
    p95:rounded(sorted[Math.ceil(n*.95)-1]),max:rounded(sorted[n-1])};
}

export function classify(row) {
  if (row.code===0 && row.expectedExit!==0 && Number.isInteger(row.expectedExit)) return 'falsePass';
  if (row.cleanup===false || row.portReleased===0 || row.baselineReleased===0) return 'cleanupFailure';
  if (row.kind==='paired' && row.baselineCode!==0) return 'baselineFailure';
  if (row.kind==='paired' && (!validNumber(row.baselineMs) || row.baselineMs===0 || !validNumber(row.ms))) return 'measurementError';
  if (row.code==null || row.code===2) return 'executionError';
  if (row.kind==='clean' && [20,21].includes(row.code)) return 'falseAlarm';
  if (row.passed===true && (row.expectedExit===undefined || row.code===row.expectedExit)) return 'expected';
  if (row.code===22) return 'inconclusive';
  return 'unexpected';
}

function rate(n,total) {return {n,total,percent:total?rounded(n*100/total):null};}

function accuracy(rows) {
  const clean=rows.filter(r=>r.kind==='clean');
  const mismatch=rows.filter(r=>r.kind==='mismatch');
  const unsafe=rows.filter(r=>['mismatch','changed','unknown','failed','timeout'].includes(r.kind));
  const expected=rows.filter(r=>classify(r)==='expected');
  return {
    exact:rate(expected.length,rows.length),
    falseAlarms:rate(clean.filter(r=>[20,21].includes(r.code)).length,clean.length),
    cleanUnknown:rate(clean.filter(r=>r.code===22).length,clean.length),
    detectedMismatches:rate(mismatch.filter(r=>classify(r)==='expected').length,mismatch.length),
    missedMismatches:rate(mismatch.filter(r=>r.code===0).length,mismatch.length),
    unresolvedMismatches:rate(mismatch.filter(r=>r.code!==0 && classify(r)!=='expected').length,mismatch.length),
    falsePasses:rate(unsafe.filter(r=>r.code===0).length,unsafe.length),
    expectedUnknown:rate(expected.filter(r=>r.kind==='unknown').length,rows.filter(r=>r.kind==='unknown').length),
    cleanupFailures:rows.filter(r=>r.cleanup===false).length,
  };
}

export function summarize(samples) {
  const failures=samples.filter(row=>classify(row)!=='expected');
  const groups=new Map();
  for (const row of samples) {
    const key=`${row.suite}/${row.name}`;
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push(row);
  }
  const cases=[...groups].map(([name,rows])=>{
    const accepted=rows.filter(r=>classify(r)==='expected');
    const summary={name,samples:rows.length,passed:accepted.length,
      allMs:distribution(rows.map(r=>r.ms)),ms:distribution(accepted.map(r=>r.ms)),
      rssKiB:distribution(accepted.map(r=>r.rssKiB).filter(v=>v>0))};
    if (rows[0].kind==='paired') {
      const pairs=accepted.filter(r=>validNumber(r.ms)&&validNumber(r.baselineMs)&&r.baselineMs>0);
      const delta=pairs.map(r=>r.ms-r.baselineMs).sort((a,b)=>a-b);
      const n=delta.length;
      summary.paired={n,baselineMs:distribution(pairs.map(r=>r.baselineMs)),managedMs:distribution(pairs.map(r=>r.ms)),
        medianDeltaMs:n?rounded((delta[Math.floor(n/2)]+delta[Math.floor((n-1)/2)])/2):null,
        ratio:distribution(pairs.map(r=>r.ms/r.baselineMs))};
    }
    return summary;
  });
  const controls=samples.filter(r=>r.kind!=='infrastructure' && (r.suite==='accuracy'||r.suite==='browser'));
  const byRuntime={};
  for (const runtime of ['node','python','browser']) {
    const rows=controls.filter(r=>(r.suite==='browser'?'browser':r.name.split('-')[0])===runtime);
    if (rows.length) byRuntime[runtime]=accuracy(rows);
  }
  return {total:samples.length,passed:samples.length-failures.length,failed:failures.length,
    accuracy:accuracy(controls),byRuntime,cases,
    failures:failures.map(row=>({round:row.round,suite:row.suite,name:row.name,code:row.code,classification:classify(row)}))};
}

export function render(report) {
  const {environment:e,summary:s}=report;
  const counts=value=>`${value.n}/${value.total}`;
  const lines=[`WrongTree local benchmark · ${e.platform} ${e.arch} · Node ${e.node} · ${report.rounds} round(s)`,
    `${s.passed}/${s.total} controls matched expectations. ${s.failed} unexpected.`,
    `Clean false alarms: ${counts(s.accuracy.falseAlarms)} · Clean unknown: ${counts(s.accuracy.cleanUnknown)}`,
    `Detected mismatches: ${counts(s.accuracy.detectedMismatches)} · False passes: ${counts(s.accuracy.falsePasses)}`,
    '', 'Case · expected/total · median time and peak CLI memory for expected outcomes'];
  for (const c of s.cases) {
    const memory=c.rssKiB?`${(c.rssKiB.median/1024).toFixed(1)} MiB`:'—';
    lines.push(`${c.name} · ${c.passed}/${c.samples} · ${c.ms?c.ms.median+' ms':'—'} · ${memory}`);
    if (c.paired) lines.push(c.paired.n?`  Direct ${c.paired.baselineMs.median} ms · managed ${c.paired.managedMs.median} ms · median delta ${c.paired.medianDeltaMs} ms (${c.paired.n} valid pairs)`:'  No valid timing pairs.');
  }
  for (const f of s.failures) lines.push(`Unexpected: ${f.suite}/${f.name} round ${f.round}: ${f.classification} (exit ${f.code??'unavailable'})`);
  for (const reason of report.skipped) lines.push(`Skipped: ${reason}`);
  lines.push('Use --json for all samples. RSS covers the CLI process only.');
  return lines.join('\n');
}
