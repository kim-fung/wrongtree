import { setTimeout as delay } from 'node:timers/promises';
import { SetupError, type loadExisting } from './config.js';
import { isMarkerId, readMarker, type MarkerResult } from './marker.js';
import { readRevision } from './revision.js';
import { trackSources } from './source.js';

type Environment = ReturnType<typeof loadExisting>;
type Service = Environment['definitions'][number];
type Snapshot = ReturnType<typeof readRevision>;
type Sample = MarkerResult | {ok:false; reason:'unconfigured'};
type Comparison = 'MATCH' | 'DIFFERENT' | 'UNKNOWN';

function snapshot(services: Service[]) {
  const cache = new Map<string,Snapshot>();
  return services.map(s => {
    const wholeTree = !s.identity?.inputs.length;
    const key = JSON.stringify([s.directory,wholeTree,...s.requiredFiles]);
    const state = cache.get(key) ?? readRevision(s.directory,s.requiredFiles,wholeTree);
    cache.set(key,state);
    return state;
  });
}

function compare(expected: string | undefined, samples: (string | undefined)[]): Comparison {
  if (!expected) return 'UNKNOWN';
  if (samples.some(value => value !== undefined && value !== expected)) return 'DIFFERENT';
  return samples.every(value => value === expected) ? 'MATCH' : 'UNKNOWN';
}

function inspect(s: Service, before: Snapshot, after: Snapshot, first: Sample, last: Sample, request?: string) {
  const a = first.ok ? first.value : undefined;
  const b = last.ok ? last.value : undefined;
  const identity = compare(s.service,[a?.service,b?.service]);
  const revision = compare(before.revision ?? undefined,[a?.revision,b?.revision]);
  const build = compare(s.identity?.build,[a?.build,b?.build]);
  const instance = !a || !b ? 'UNKNOWN' : a.instance === b.instance ? 'STABLE' : 'CHANGED';
  const markerChanged = Boolean(a && b && (a.build !== b.build || a.revision !== b.revision || a.service !== b.service));
  const source = before.revision && after.revision && before.revision !== after.revision ? 'CHANGED'
    : before.cleanliness === 'DIRTY' || after.cleanliness === 'DIRTY' ? 'DIRTY'
    : !before.revision || !after.revision || before.cleanliness !== 'CLEAN' || after.cleanliness !== 'CLEAN' ? 'UNKNOWN' : 'CLEAN';
  const participation = request === undefined ? 'NOT_REQUESTED'
    : identity === 'MATCH' && a?.requests?.filter(id=>id===request).length===1 && b?.requests?.filter(id=>id===request).length===1 && instance === 'STABLE' && !markerChanged
      ? 'REPORTED' : 'UNKNOWN';
  const issues = [...new Set([first,last].flatMap(sample=>sample.ok ? [] : [sample.reason]))];
  const fields = [identity,revision,build];
  const status = fields.includes('DIFFERENT') ? 'DIFFERENT'
    : source === 'DIRTY' || source === 'CHANGED' || instance === 'CHANGED' || markerChanged ? 'CHANGED'
    : fields.includes('UNKNOWN') || source === 'UNKNOWN' || instance === 'UNKNOWN' || participation === 'UNKNOWN'
      ? 'UNKNOWN' : 'MATCH';
  const advice: string[] = [];
  if (!s.identity) advice.push('Declare identity.path and identity.build to enable a read-only check.');
  else {
    const general=issues.filter(reason=>!reason.startsWith('vite-') && reason!=='cached-or-partial');
    if (issues.includes('cached-or-partial')) advice.push('The marker response appears cached or partial. Serve a complete uncached response.');
    if (general.length) advice.push(`Marker ${general.join(', ')}. Check the local endpoint and its JSON format.`);
    for (const reason of issues) {
      if (reason==='vite-unwatched') advice.push('Vite cannot observe this project. Enable file watching and disable bundled development, then start a fresh plugin.');
      else if (reason==='vite-watch-error') advice.push('The Vite watcher failed. Restore file watching and start a fresh plugin.');
      else if (reason==='vite-replaced') advice.push('This Vite registration was replaced. Check the active development server and port.');
      else if (reason.startsWith('vite-')) advice.push(`Vite reported a watcher event (${reason}). Review generated files and edits, then restart with a fresh plugin and current build identity.`);
    }
    if (!s.identity.build) advice.push('Set identity.build to the expected build ID from your build process.');
  }
  if (identity === 'DIFFERENT') advice.push('The endpoint reported another service. Verify the port and marker path first. For the intended service, its marker service name must match both the key under services and the entry in the selected check’s services list.');
  if (revision === 'DIFFERENT' || build === 'DIFFERENT') advice.push('Compare the running artifact with the expected build and Git HEAD.');
  if (source === 'DIRTY') advice.push(s.identity?.inputs.length
    ? 'Local changes are outside the committed revision. Review the source scope.'
    : 'The whole Git worktree must be clean. Review git status, including any untracked wrongtree.json. After committing intended changes, verify the service was built from the new HEAD.');
  if (source === 'UNKNOWN') advice.push('Check Git HEAD and access to the selected source files.');
  if (instance === 'CHANGED' || markerChanged || source === 'CHANGED') advice.push('Identity changed during sampling. Wait for a stable service and rerun.');
  if (participation === 'UNKNOWN') advice.push('The same instance must report this request exactly once in both samples.');
  const scope = s.identity?.inputs.length ? 'files' : 'worktree';
  return {service:s.service, status, identity, revision, build, source, scope, instance, markerChanged, participation, issues, advice};
}

export async function checkExisting(project: Environment, signal: AbortSignal, request?: string,
  onStableInstance?:(service:string,instance:string)=>void) {
  if (request !== undefined && !isMarkerId(request)) throw new SetupError('Use a non-secret request ID of 1–128 letters, digits, dots, underscores or hyphens.');
  const {definitions,intervalMs,timeoutMs} = project;
  const sample = async (): Promise<Sample[]> => {
    signal.throwIfAborted();
    project.assertCurrent();
    return Promise.all(definitions.map(s => s.identity
      ? readMarker(s.port,s.identity.path,timeoutMs,signal)
      : {ok:false as const,reason:'unconfigured' as const}));
  };
  const tracker = trackSources(project.inputs);
  try {
    const before = snapshot(definitions);
    const first = await sample();
    await delay(intervalMs,undefined,{signal});
    const last = await sample();
    signal.throwIfAborted();
    const after = snapshot(definitions);
    const inputs = await tracker.finish();
    project.assertCurrent();
    signal.throwIfAborted();
    const services = definitions.map((s,i)=>inspect(s,before[i]!,after[i]!,first[i]!,last[i]!,request));
    const exitCode = services.some(s=>s.status==='DIFFERENT') ? 20
      : inputs.status==='CHANGED' || services.some(s=>s.status==='CHANGED') ? 21
      : inputs.status==='UNKNOWN' || services.some(s=>s.status==='UNKNOWN') ? 22 : 0;
    const advice = tracker.diagnostics();
    if (inputs.status === 'UNKNOWN' || inputs.incomplete) advice.push('Check access to all configured input files.');
    const verdict = ({0:'MATCH',20:'DIFFERENT',21:'CHANGED',22:'UNKNOWN'} as const)[exitCode];
    // Only deliver identities from the exact successful samples. Do not serialize IDs.
    if (exitCode===0 && onStableInstance) {
      for (const sample of last) if (sample.ok) onStableInstance(sample.value.service,sample.value.instance);
    }
    return {schemaVersion:1, mode:'existing', check:project.name, test:'NOT_RUN', verdict,
      requestChecked:request!==undefined, inputs, services, advice, exitCode} as const;
  } finally { tracker.close(); }
}
