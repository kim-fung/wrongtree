import type { MarkerResult } from './marker.js';

type Finding = { status: 'OBSERVED' | 'UNKNOWN' | 'DIFFERENT'; build?: string };
type Status = 'MATCH' | 'UNKNOWN' | 'DIFFERENT';

export type BrowserEvidence = {
  test: 'PASS' | 'FAIL' | 'NOT_RUN';
  webBuild: string;
  apiBuild: string;
  service: string;
  before: MarkerResult;
  after: MarkerResult;
  document: Finding;
  script: Finding;
  api: Finding;
  requestId?: string;
  revision: string;
  incomplete: boolean;
};

function compare(finding: Finding, expected: string): Status {
  if (finding.status === 'DIFFERENT') return 'DIFFERENT';
  if (finding.status !== 'OBSERVED' || !finding.build) return 'UNKNOWN';
  return finding.build === expected ? 'MATCH' : 'DIFFERENT';
}

export function assessBrowser(input: BrowserEvidence) {
  const { test, webBuild, apiBuild, service, revision, requestId, incomplete } = input;
  const document = compare(input.document, webBuild);
  const script = compare(input.script, webBuild);
  const api = compare(input.api, apiBuild);
  const before = input.before.ok ? input.before.value : undefined;
  const after = input.after.ok ? input.after.value : undefined;
  const wrongMarker = [before, after].some(marker => marker &&
    (marker.service !== service || marker.revision !== revision || marker.build !== apiBuild));
  const identity = wrongMarker ? 'DIFFERENT' : before && after ? 'MATCH' : 'UNKNOWN';
  const instance = !before || !after ? 'UNKNOWN' : before.instance === after.instance ? 'STABLE' : 'CHANGED';
  const statuses = [document, script, api, identity];
  const mismatch = statuses.includes('DIFFERENT');

  // An omitted request history cannot establish that the response ID is new.
  const participation = test !== 'NOT_RUN' && !mismatch && api === 'MATCH' && identity === 'MATCH' && instance === 'STABLE'
    && requestId && before?.requests?.includes(requestId) === false
    && after?.requests?.filter(id => id === requestId).length === 1 ? 'REPORTED' : 'UNKNOWN';
  const verdict = mismatch ? 'DIFFERENT' : instance === 'CHANGED' ? 'CHANGED'
    : incomplete || test === 'NOT_RUN' || statuses.includes('UNKNOWN') || participation !== 'REPORTED'
      ? 'UNKNOWN' : 'MATCH';
  const exitCode = test === 'FAIL' ? 1 : ({ DIFFERENT: 20, CHANGED: 21, UNKNOWN: 22, MATCH: 0 } as const)[verdict];

  const advice: string[] = [];
  if (test === 'FAIL') advice.push('Inspect the failed browser assertion.');
  if (test === 'NOT_RUN') advice.push('Run the browser test.');
  if (mismatch) advice.push('Check the loaded builds and API identity against the expected checkout.');
  if (instance === 'CHANGED') advice.push('Wait for a stable API instance and rerun.');
  if (incomplete || statuses.includes('UNKNOWN')) advice.push('Capture all three responses and both API markers.');
  if (!mismatch && instance === 'STABLE' && participation === 'UNKNOWN') {
    advice.push('Bypass the cache and check for one new API response ID across both request histories.');
  }
  return { schemaVersion: 1, mode: 'browser', test, document, script, api, identity, instance,
    participation, verdict, advice, exitCode } as const;
}
