export interface ExpectedService {
  service: string;
  root: string;
}

export interface Observation extends ExpectedService {
  requestId: string;
}

// Keep paths internal. A conflicting observation takes precedence over a match.
export function evaluate(requestId: string, expected: ExpectedService[], events: Observation[], passed: boolean) {
  const participants = expected.map(({ service, root }) => {
    const seen = events.filter(e => e.requestId === requestId && e.service === service);
    const status = seen.length === 0 || !root || !requestId ? 'UNKNOWN'
      : seen.some(e => e.root && e.root !== root) ? 'DIFFERENT'
      : seen.some(e => !e.root) ? 'UNKNOWN' : 'MATCH';
    return { service, status } as const;
  });
  const runtime = participants.some(p => p.status === 'DIFFERENT') ? 'DIFFERENT'
    : !participants.length || participants.some(p => p.status === 'UNKNOWN') ? 'UNKNOWN' : 'MATCH';
  const exitCode = !passed ? 1 : runtime === 'DIFFERENT' ? 20 : runtime === 'UNKNOWN' ? 22 : 0;
  return { schemaVersion: 1, test: passed ? 'PASS' : 'FAIL', runtime, participants, exitCode } as const;
}
