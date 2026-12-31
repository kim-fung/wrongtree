import type { Project } from './config.js';
import type { SourceEvidence } from './source.js';
import type { readModuleEvidence } from './modules.js';
import { evaluate } from './evaluate.js';

type ModuleReport = { service: string } & ReturnType<typeof readModuleEvidence>;
type Status = 'MATCH' | 'UNKNOWN' | 'DIFFERENT';

function combine(a: Status, b: Status): Status {
  if (a === 'DIFFERENT' || b === 'DIFFERENT') return 'DIFFERENT';
  return a === 'UNKNOWN' || b === 'UNKNOWN' ? 'UNKNOWN' : 'MATCH';
}

// A scoped request can require fewer services, but each selected service must
// still be required somewhere. A health probe alone cannot verify checkout.
export function requestExpectations(project: Project, files: Set<string>) {
  const requests = [];
  const finalHops = new Map<string, {index:number; id:string}>();
  const scopes = new Map<string,number>();
  for (const file of files) {
    if (file.startsWith('scope-')) {
      // Match only keys the original per-route lookup could have generated.
      // Keep the earliest configured index independently of directory order.
      const scope=/^scope-([a-f0-9-]{36})-(0|[1-9]\d*)$/.exec(file);
      if (scope) {
        const id=scope[1]!, index=Number(scope[2]);
        if (index<(scopes.get(id)??project.routes.length)) scopes.set(id,index);
      }
      continue;
    }
    const match = /^hop-([a-f0-9-]{36})-(\d+)-([a-f0-9-]{36})$/.exec(file);
    if (!match) continue;
    const root = match[1]!;
    const index = Number(match[2]);
    if (index > (finalHops.get(root)?.index ?? 0)) finalHops.set(root,{index,id:match[3]!});
  }
  for (const file of files) {
    if (!/^request-[a-f0-9-]{36}$/.test(file)) continue;
    const root = file.slice(8);
    const id = finalHops.get(root)?.id ?? root;
    const index = scopes.get(root);
    const route = id === root && index!==undefined && project.routes[index];
    const required = route ? project.selected.filter(s => route.services.includes(s.service)) : project.selected;
    requests.push({id, required});
  }
  return requests;
}

export function assess(project: Project, files: Set<string>, passed: boolean, declared: SourceEvidence,
  modules: ModuleReport[], stopped: Set<string>, foreignTest = false) {
  const requests = requestExpectations(project, files);
  const goals=project.requiredRequests??[];
  const satisfied=new Set<number>();
  if (goals.length) {
    // A client-side response label alone cannot establish server participation.
    const ids=new Set(requests.map(r=>r.id));
    for (const file of files) {
      const match=/^required-([a-f0-9-]{36})-(0|[1-9]\d*)$/.exec(file);
      if (!match) continue;
      const id=match[1]!,index=Number(match[2]),goal=goals[index];
      if (goal && ids.has(id) && files.has(`request-${id}`) && files.has(`${goal.service}.${id}.hit`)) satisfied.add(index);
    }
  }
  const unmet=goals.length-satisfied.size;
  const statuses = new Map<string, Status>();
  const missing = new Map<string, number>();
  for (const {id, required} of requests) {
    const observed = project.selected.filter(s => files.has(`${s.service}.${id}.hit`));
    const events = observed.map(s => ({service: s.service, root: s.actual, requestId: id}));
    const report = evaluate(id, required, events, passed);
    for (const {service,status} of report.participants) {
      if (status === 'UNKNOWN') missing.set(service, (missing.get(service) ?? 0) + 1);
      statuses.set(service, combine(statuses.get(service) ?? 'MATCH', status));
    }
    // A narrower expectation must never mask an observed wrong entry.
    for (const s of observed) if (s.root !== s.actual) statuses.set(s.service,'DIFFERENT');
  }
  const participants = project.selected.map(({service}) => {
    const seen = statuses.get(service) ?? 'UNKNOWN';
    return {service, status: stopped.has(service) ? combine(seen,'UNKNOWN') : seen,
      missingRequests: missing.get(service) ?? 0};
  });
  const coverage = {unobservedLoopback: 0, blockedRedirects: 0};
  for (const file of files) {
    if (/^unobserved-[0-9a-f-]{36}$/.test(file)) coverage.unobservedLoopback++;
    if (/^redirect-[0-9a-f-]{36}$/.test(file)) coverage.blockedRedirects++;
  }
  let runtime: Status = coverage.unobservedLoopback || coverage.blockedRedirects || unmet ? 'UNKNOWN' : 'MATCH';
  for (const p of participants) {
    runtime = combine(runtime, p.status);
    runtime = combine(runtime, modules.find(m => m.service === p.service)?.status ?? 'UNKNOWN');
  }

  if (foreignTest) runtime = 'DIFFERENT';

  const source = {...declared};
  const incomplete = declared.incomplete || declared.status === 'UNKNOWN';
  if (modules.some(m => m.changed)) {
    source.status = 'CHANGED';
    if (incomplete) source.incomplete = true;
  }
  const exitCode = !passed ? 1 : runtime === 'DIFFERENT' ? 20 : source.status === 'CHANGED' ? 21
    : incomplete || runtime === 'UNKNOWN' ? 22 : 0;

  const advice: string[] = [];
  if (!passed) advice.push('Run the test command directly to inspect its failure.');
  if (foreignTest) advice.push('The test loaded code from another worktree of this repository. Check test paths and imports, then use the copies in this worktree.');
  if (unmet) advice.push(`${unmet} required endpoint(s) lack a direct successful response and matching service hit. Check requiredRequests.`);
  if (!requests.length) advice.push('Use Node fetch to a declared http://127.0.0.1 port.');
  if (coverage.unobservedLoopback) advice.push(`${coverage.unobservedLoopback} unobserved loopback ${project.selected.some(s=>s.python)?'connection(s)':'fetch(es)'}. Check for undeclared ports, localhost or unsupported transports.`);
  if (coverage.blockedRedirects) advice.push('The observer could not follow a redirect safely. Check the origin, method and redirect policy.');
  for (const p of participants) {
    if (p.status === 'DIFFERENT') advice.push(`Check ${p.service} entry and expected Git root.`);
    if (p.missingRequests) {
      const plural = p.missingRequests === 1 ? '' : 's';
      advice.push(`${p.service}: missing evidence for ${p.missingRequests} required request${plural}. Check routing and observation.`);
    } else if (p.status === 'UNKNOWN') advice.push(`Check ${p.service} participation and route expectations.`);
  }
  for (const m of modules) {
    if (m.status === 'DIFFERENT') advice.push(`${m.service} loaded a module outside its expected worktree. Review imports.`);
    if (m.status === 'UNKNOWN') advice.push(`Module evidence for ${m.service} is incomplete. Check runtime support and file access.`);
    if (m.changed) advice.push(`A loaded module's fingerprint changed in ${m.service}. Check its contents and metadata before restarting.`);
  }
  if (incomplete) advice.push('Some source evidence is missing. Check that every input is a readable, watchable file.');
  if (source.status === 'CHANGED') advice.push('Review file activity and background writers. After activity stops, rerun once. Exit 21 is not a verified pass.');
  if (project.overridden) advice.push('This run used an override. Repeat the original -- arguments to use it again.');
  return {schemaVersion: 1, check: project.name, test: passed ? 'PASS' : 'FAIL', runtime, source,
    ...(foreignTest?{testCode:'DIFFERENT' as const}:{}),
    ...(goals.length?{requiredRequests:{total:goals.length,missing:unmet}}:{}),
    requests: requests.length, participants, modules, coverage, advice,
    rerun: project.overridden ? null : `wrongtree run ${project.name}`, exitCode};
}
