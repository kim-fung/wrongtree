import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const from = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const to = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
const rpc = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });
const initialize = (protocolVersion = '2025-11-25') => rpc(0, 'initialize', {
  protocolVersion, capabilities: {}, clientInfo: { name: 'test', version: '1' },
});
const ready = rpc(undefined, 'notifications/initialized');
const call = (id, name, args) => rpc(id, 'tools/call', { name: `wrongtree_${name}`, arguments: args });

function exchange(...messages) {
  const cwd = mkdtempSync(join(tmpdir(), 'wrongtree-mcp-'));
  try {
    copyFileSync(new URL('../dist/mcp.js', import.meta.url), join(cwd, 'server.mjs'));
    const input = messages.map(m => typeof m === 'string' ? m : JSON.stringify(m)).join('\r\n') + '\r\n';
    const child = spawnSync(process.execPath, [
      '--input-type=module', '-e', `
        import { serveMcp } from './server.mjs';
        let count = 0;
        await serveMcp((command, args) => {
          count++;
          if (command === 'inspect' && args[0] === '${to}') throw new Error('private-data');
          return { command, args, count };
        }, '0.1.0');
      `,
    ], { cwd, input, encoding: 'utf8', timeout: 10000 });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stderr, '');
    assert.doesNotMatch(child.stdout, /private-data/);
    assert.ok(child.stdout.endsWith('\n'));
    const replies = child.stdout.slice(0, -1).split('\n').map(line => JSON.parse(line));
    for (const reply of replies) assert.equal(reply.jsonrpc, '2.0');
    return replies;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test('MCP negotiates versions, waits for readiness and ignores notifications', () => {
  for (const version of ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', 'unknown']) {
    const replies = exchange(ready, call(1, 'list'), initialize(version), rpc(2, 'tools/list'),
      rpc('ping', 'ping'), ready, call(undefined, 'list'), call(3, 'history'));
    assert.deepEqual(replies.map(r => r.id), [1, 0, 2, 'ping', 3]);
    assert.equal(replies[0].error.code, -32002);
    assert.equal(replies[1].result.protocolVersion, ['unknown','2025-03-26'].includes(version) ? '2025-11-25' : version);
    assert.deepEqual(replies[1].result.capabilities, { tools: {} });
    assert.deepEqual(replies[1].result.serverInfo, {name: 'wrongtree', version: '0.1.0'});
    assert.equal(replies[2].error.code, -32002);
    assert.deepEqual(replies[3].result, {});
    assert.equal(JSON.parse(replies[4].result.content[0].text).count, 1);
  }
});

test('MCP exposes only the five read-only tools and dispatches positional IDs in schema order', () => {
  const [, listing, ...results] = exchange(initialize(), ready, rpc(1, 'tools/list'),
    call(2, 'list'), call(3, 'history', {}), call(4, 'inspect', { id: from }),
    call(5, 'compare', { to, from }), call(6, 'recheck', { id: to }));
  const expected = { list: [], history: [], inspect: ['id'], compare: ['from', 'to'], recheck: ['id'] };
  assert.deepEqual(listing.result.tools.map(t => t.name), Object.keys(expected).map(k => `wrongtree_${k}`));
  for (const { name, annotations, inputSchema } of listing.result.tools) {
    assert.equal(annotations.readOnlyHint, true);
    assert.equal(inputSchema.type, 'object');
    assert.equal(inputSchema.additionalProperties, false);
    assert.deepEqual(inputSchema.required, expected[name.slice(10)]);
    assert.deepEqual(Object.keys(inputSchema.properties), inputSchema.required);
    for (const property of Object.values(inputSchema.properties)) {
      assert.equal(property.type, 'string');
      assert.match(from, new RegExp(property.pattern));
      assert.doesNotMatch(from.toUpperCase(), new RegExp(property.pattern));
    }
  }
  const args = [[], [], [from], [from, to], [to]];
  assert.deepEqual(results.map(r => JSON.parse(r.result.content[0].text)),
    Object.keys(expected).map((command, i) => ({ command, args: args[i], count: i + 1 })));
});

test('MCP rejects extra keys, overrides, malformed IDs and unauthorized tools before dispatch', () => {
  const invalid = [
    ...['run', 'check', 'browser', 'init', 'export', 'verify', 'constructor'].map(name => call(1, name)),
    call(2, 'list', { project: 'private-data' }), call(3, 'history', { save: true }),
    call(4, 'compare', { from }), call(5, 'recheck', { id: from, extra: true }),
    call(6, 'inspect', null), call(7, 'list', []), call(8, 'inspect', { to }),
    rpc(9, 'tools/call', { name: 'wrongtree_list', project: 'private-data' }),
    ...[from.toUpperCase(), from.replace('-4', '-1'), from.replace('-8', '-7'), from + '\n',
      '--project', [from], null].map(id => call(10, 'inspect', { id })),
  ];
  const [, ...results] = exchange(initialize(), ready, ...invalid, call(11, 'list'));
  assert.equal(results.length, invalid.length + 1);
  assert.equal(JSON.parse(results.pop().result.content[0].text).count, 1);
  for (const reply of results) assert.equal(reply.error.code, -32602);
});

test('MCP bounds malformed and oversized frames, sanitizes dispatch errors and recovers', () => {
  const [, ...results] = exchange(initialize(), ready, '{private-data', [], rpc(null, 'ping'),
    ' '.repeat(200000) + JSON.stringify(call(1, 'list')), rpc(2, 'private-data'),
    call(3, 'inspect', { id: to }), call(4, 'list'));
  assert.deepEqual(results.map(r => r.error?.code), [-32700, -32600, -32600, -32600, -32601, undefined, undefined]);
  assert.equal(results[5].result.isError, true);
  assert.equal(JSON.parse(results[6].result.content[0].text).count, 2);
});
