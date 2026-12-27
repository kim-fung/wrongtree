import assert from 'node:assert/strict';
import test from 'node:test';
import { assessBrowser } from '../dist/browser-verdict.js';

const revision = 'a'.repeat(40);
const requestId = 'private-request';
const marker = fields => ({ ok: true, value: {
  service: 'private-service', build: 'private-api', revision, instance: 'private-instance', ...fields,
} });
const observed = build => ({ status: 'OBSERVED', build });
const assess = overrides => assessBrowser({
  test: 'PASS', webBuild: 'private-web', apiBuild: 'private-api', service: 'private-service', revision,
  before: marker({ requests: [] }), after: marker({ requests: ['other', requestId] }), requestId,
  document: observed('private-web'), script: observed('private-web'), api: observed('private-api'),
  incomplete: false, ...overrides,
});

test('matching builds and a newly reported request return only verdict fields', () => {
  assert.deepEqual(assess(), {
    schemaVersion: 1, mode: 'browser', test: 'PASS', document: 'MATCH', script: 'MATCH', api: 'MATCH',
    identity: 'MATCH', instance: 'STABLE', participation: 'REPORTED', verdict: 'MATCH', advice: [], exitCode: 0,
  });
});

test('a passing assertion cannot hide a stale document, script or API response', () => {
  for (const key of ['document', 'script', 'api']) {
    for (const finding of [observed('private-stale'), { status: 'DIFFERENT' }]) {
      const result = assess({ [key]: finding });
      assert.equal(result[key], 'DIFFERENT');
      assert.equal(result.identity, 'MATCH');
      assert.equal(result.participation, 'UNKNOWN');
      assert.equal(result.verdict, 'DIFFERENT');
      assert.equal(result.exitCode, 20);
      assert.doesNotMatch(JSON.stringify(result), /private-|a{40}/);
    }
  }
});

test('both API markers must match service, full revision and build', () => {
  for (const key of ['before', 'after']) {
    for (const fields of [{ service: 'other' }, { revision: 'a'.repeat(39) + 'b' }, { build: 'other' }]) {
      const result = assess({ [key]: marker({ requests: key === 'before' ? [] : [requestId], ...fields }) });
      assert.equal(result.identity, 'DIFFERENT');
      assert.equal(result.participation, 'UNKNOWN');
      assert.equal(result.exitCode, 20);
    }
  }
});

test('missing history, cached, absent and duplicate response IDs cannot prove participation', () => {
  for (const fields of [
    { before: marker() }, { after: marker() }, { before: marker({ requests: [requestId] }) },
    { after: marker({ requests: [] }) }, { after: marker({ requests: [requestId, requestId] }) },
    { requestId: undefined }, { requestId: '' }, { api: { status: 'UNKNOWN' } },
  ]) {
    const result = assess(fields);
    assert.equal(result.participation, 'UNKNOWN');
    assert.equal(result.verdict, 'UNKNOWN');
    assert.equal(result.exitCode, 22);
  }
});

test('a known build mismatch outranks a missing request ID', () => {
  for (const key of ['document', 'script', 'api']) {
    const result = assess({ [key]: observed('old'), requestId: undefined, incomplete: true });
    assert.equal(result[key], 'DIFFERENT');
    assert.equal(result.participation, 'UNKNOWN');
    assert.equal(result.exitCode, 20);
  }
});

test('participation requires an attempted browser action', () => {
  assert.equal(assess({ test: 'NOT_RUN' }).participation, 'UNKNOWN');
  assert.equal(assess({ test: 'FAIL' }).participation, 'REPORTED');
});

const error = { ok: false, reason: 'timeout' };
test('marker errors, missing builds, incomplete observation and skipped tests prevent MATCH', () => {
  for (const key of ['document', 'script', 'api']) {
    for (const finding of [observed(undefined), { status: 'UNKNOWN', build: 'private-stale' }]) {
      const result = assess({ [key]: finding });
      assert.equal(result[key], 'UNKNOWN');
      assert.equal(result.exitCode, 22);
    }
  }
  for (const fields of [{ before: error }, { after: error }, { incomplete: true }, { test: 'NOT_RUN' }]) {
    const result = assess(fields);
    assert.equal(result.verdict, 'UNKNOWN');
    assert.equal(result.exitCode, 22);
  }
});

test('failure controls exit independently; mismatch precedes instance change and unknowns', () => {
  const changed = { after: marker({ instance: 'restart', requests: [requestId] }), incomplete: true };
  const mismatch = { ...changed, script: observed('old') };
  for (const [fields, verdict, code] of [
    [{}, 'MATCH', 0], [{ incomplete: true }, 'UNKNOWN', 22], [changed, 'CHANGED', 21],
    [mismatch, 'DIFFERENT', 20], [{ before: error, after: marker({ build: 'old' }) }, 'DIFFERENT', 20],
  ]) {
    assert.equal(assess(fields).exitCode, code);
    const failed = assess({ ...fields, test: 'FAIL' });
    assert.equal(failed.verdict, verdict);
    assert.equal(failed.exitCode, 1);
  }
  assert.equal(assess(changed).participation, 'UNKNOWN');
});
