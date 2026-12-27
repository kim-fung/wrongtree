import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../dist/evaluate.js';

const api = {service:'api', root:'/a/shop'};
const hit = {...api, requestId:'checkout'};
const other = {...hit, root:'/b/shop'};
const check = (events, passed=true) => evaluate('checkout', [api], events, passed);

test('same folder name does not imply same worktree', () => {
  assert.equal(check([hit]).exitCode, 0);
  assert.equal(check([other]).exitCode, 20);
  assert.equal(check([hit,other]).runtime, 'DIFFERENT');
  assert.equal(check([other,hit]).runtime, 'DIFFERENT');
});
test('missing, unrelated or empty evidence never passes', () => {
  assert.equal(check([]).exitCode, 22);
  assert.equal(check([{...hit, requestId:'earlier'}]).runtime, 'UNKNOWN');
  assert.equal(check([{...hit, service:'worker'}]).runtime, 'UNKNOWN');
  assert.equal(check([{...hit, root:''}]).runtime, 'UNKNOWN');
  assert.equal(evaluate('checkout', [], [hit], true).runtime, 'UNKNOWN');
});
test('test failures remain independent from runtime findings', () => {
  assert.equal(check([hit], false).exitCode, 1);
  assert.equal(check([other], false).runtime, 'DIFFERENT');
  assert.equal(check([other], false).test, 'FAIL');
  assert.ok(!JSON.stringify(check([other])).includes('/shop'));
});
