import assert from 'node:assert/strict';
import test from 'node:test';
import { evidenceCompleteness, evidencePlanCommand } from '../dist/evidence-plan.js';

const kinds = ['job-worker', 'queue', 'database', 'websocket', 'sse', 'http-client', 'service-worker-cache', 'build-provenance'];

function invoke(...args) {
  const { log, error } = console;
  const out = [], err = [];
  try {
    console.log = text => out.push(text);
    console.error = text => err.push(text);
    return { code: evidencePlanCommand(args), out, err };
  } finally {
    Object.assign(console, { log, error });
  }
}

test('offline catalog and individual plans never grant runtime evidence', () => {
  const { code, out, err } = invoke('--json');
  assert.equal(code, 0);
  assert.deepEqual(err, []);
  assert.equal(out.length, 1);
  const catalog = JSON.parse(out[0]);
  assert.deepEqual(catalog.plans.map(plan => plan.kind), kinds);
  assert.deepEqual(catalog, { schemaVersion:1, mode: 'planning', verified: false, plans: catalog.plans });
  for (const plan of catalog.plans) {
    const single = JSON.parse(invoke(plan.kind, '--json').out[0]);
    assert.deepEqual(single, { ...catalog, plans: [plan] });
    const text = invoke(plan.kind).out[0];
    assert.match(text, /No check ran/);
    assert.ok(text.includes(`Available: ${plan.available}`));
    assert.ok(text.includes(`Unsupported: ${plan.unsupported}`));
    assert.ok(invoke().out[0].includes(plan.kind));
  }
});

test('invalid selectors and execution options fail without echoing inputs', () => {
  for (const args of [['private-value'], ['__proto__'], [''], ['queue', 'sse'], ['--json', '--json'],
    ['queue', '--agent'], ['--save'], ['--', 'private-value'], ['--project', 'private-value', '--json']]) {
    const { code, out, err } = invoke(...args);
    assert.equal(code, 2);
    assert.deepEqual(out, []);
    assert.match(args.includes('--json')?JSON.parse(err[0]).error:err[0], /^Usage:/);
    assert.doesNotMatch(err[0], /private-value/);
  }
});

test('synthetic traces need all steps once in order for one consistent attempt', () => {
  for (const { kind, required } of JSON.parse(invoke('--json').out[0]).plans) {
    assert.equal(new Set(required).size, 5);
    const trace = required.map(step => ({ step, consistent: true, attempt: 1 }));
    const assess = samples => evidenceCompleteness(kind, samples);
    assert.deepEqual(assess(trace), { complete: true, verified: false });
    const incomplete = { complete: false, verified: false };
    for (const [i, sample] of trace.entries()) {
      assert.deepEqual(assess(trace.toSpliced(i, 1)), incomplete);
      assert.deepEqual(assess(trace.with(i, { ...sample, attempt: 2 })), incomplete);
      assert.deepEqual(assess(trace.with(i, { ...sample, consistent: false })), incomplete);
    }
    for (const bad of [[], trace.toReversed(), [...trace, trace[0]], trace.with(1, trace[0]),
      trace.map(sample => ({ ...sample, attempt: 0 }))]) assert.deepEqual(assess(bad), incomplete);
  }
});
