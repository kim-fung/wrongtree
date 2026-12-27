const plans = [
  {
    kind: 'job-worker',
    available: 'Require POST /jobs with requiredRequests and assert the returned job handle in the test.',
    unsupported: 'Which worker checkout completed the job.',
    required: ['submission', 'worker identity', 'attempt start', 'completion', 'result consumed'],
  },
  {
    kind: 'queue',
    available: 'Require the publishing HTTP route and assert its response in the test.',
    unsupported: 'Broker acceptance, delivery, redelivery or acknowledgement.',
    required: ['publish', 'broker acceptance', 'delivery attempt', 'consumer identity', 'acknowledgement'],
  },
  {
    kind: 'database',
    available: 'Require the write route and assert a separate read against disposable test data.',
    unsupported: 'Which service instance committed a particular database change.',
    required: ['writer identity', 'transaction binding', 'write', 'commit', 'isolated readback'],
  },
  {
    kind: 'websocket',
    available: 'Check a separate HTTP snapshot route if one exists. Browser checks block WebSockets.',
    unsupported: 'Frame origin, delivery or use by the assertion.',
    required: ['peer identity', 'connection generation', 'frame sent', 'frame received', 'frame consumed'],
  },
  {
    kind: 'sse',
    available: 'Check a finite HTTP snapshot separately from the server-sent event stream.',
    unsupported: 'Event identity, replay or consumption across reconnects.',
    required: ['publisher identity', 'stream generation', 'event emitted', 'event received', 'event consumed'],
  },
  {
    kind: 'http-client',
    available: 'Exercise the endpoint separately with managed Node global fetch and requiredRequests.',
    unsupported: 'Traffic from an unobserved HTTP client, including its retries and redirects.',
    required: ['client attempt', 'direct route', 'server identity', 'response completion', 'response consumed'],
  },
  {
    kind: 'service-worker-cache',
    available: 'Use browser with build labels for a fresh context that blocks service workers.',
    unsupported: 'What an existing service worker served from its cache.',
    required: ['controller identity', 'cache generation', 'lookup', 'response origin', 'response consumed'],
  },
  {
    kind: 'build-provenance',
    available: 'Generate buildRecord during a trusted build. Configure artifact and use doctor and run to compare declared bytes.',
    unsupported: 'Authenticated build provenance, complete dependencies or reproducibility.',
    required: ['input closure', 'builder identity', 'build invocation', 'output binding', 'independent verification'],
  },
] as const;

type Kind = typeof plans[number]['kind'];
type Sample = { step: string; attempt: number; consistent: boolean };

// One ordered synthetic trace. Never used to interpret a runtime report.
export function evidenceCompleteness(kind: Kind, samples: readonly Sample[]) {
  const required = plans.find(plan => plan.kind === kind)?.required;
  const attempt = samples[0]?.attempt;
  const complete = !!required && samples.length === required.length &&
    attempt !== undefined && Number.isSafeInteger(attempt) && attempt > 0 && required.every((step, index) => {
      const sample = samples[index];
      return sample?.step === step && sample.attempt === attempt && sample.consistent === true;
    });
  return { complete, verified: false } as const;
}

export function evidencePlanCommand(args: string[]): number {
  const json = args.includes('--json');
  const count = args.length - Number(json);
  const selector = args.find(arg=>arg!=='--json');
  const selected = count === 0 ? plans : plans.filter(plan => plan.kind === selector);
  if (count > 1 || !selected.length) {
    const error=`Usage: wrongtree evidence-plan [${plans.map(plan => plan.kind).join('|')}] [--json]`;
    console.error(json?JSON.stringify({schemaVersion:1,mode:'planning',verified:false,error,exitCode:2}):error);
    return 2;
  }
  if (json) {
    console.log(JSON.stringify({ schemaVersion:1, mode: 'planning', verified: false, plans: selected }));
  } else {
    console.log('Offline planning only. No check ran.\n' + selected.map(plan =>
      `\n${plan.kind}\n  Available: ${plan.available}\n  Unsupported: ${plan.unsupported}` +
      `\n  Hypothetical evidence: ${plan.required.join(' -> ')}`
    ).join('\n'));
  }
  return 0;
}
