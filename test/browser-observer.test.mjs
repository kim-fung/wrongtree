import { EventEmitter } from 'node:events';
import test from 'node:test';
import assert from 'node:assert/strict';

import { observePage } from '../dist/browser-observer.js';
import { assessBrowser } from '../dist/browser-verdict.js';

const origin = 'http://127.0.0.1:4100';
const other = 'http://127.0.0.1:4200';
const urls = { document:`${origin}/`, script:`${origin}/assets/main.js`, api:`${origin}/api/quote` };
const unknown = { status:'UNKNOWN' };
const allUnknown = { document:unknown, script:unknown, api:unknown };
const observed = build => ({ status:'OBSERVED', build });
const good = { document:observed('web-1'), script:observed('web-1'), api:observed('api-1'), requestId:'req-1' };
const main = {};

class Page extends EventEmitter { mainFrame() { return main; } }

const timing = { startTime:100, requestStart:1, responseStart:2, responseEnd:3 };
function request(url, { type = 'fetch', nav = false, method = 'GET', frame = () => main, from = null, times = {} } = {}) {
  return { url:() => url, method:() => method, resourceType:() => type, isNavigationRequest:() => nav, frame, redirectedFrom:() => from, timing:()=>({...timing,...times}) };
}
function respond(page, req, { status = 200, headers = {}, worker = false, end = 'requestfinished', headerValue, finished } = {}) {
  page.emit('response', { request:() => req, status:() => status, fromServiceWorker:() => worker,
    headerValue:headerValue ?? (async name => headers[name] ?? null), finished:finished ?? (async () => null) });
  if (end) page.emit(end, req);
}
function send(page, url, { type, nav, method, frame, from, times, ...response } = {}) {
  const req = request(url, { type, nav, method, frame, from, times });
  page.emit('request', req);
  respond(page, req, response);
  return req;
}
const web = { 'x-wrongtree-build':'web-1' };
const apiHeaders = { 'x-wrongtree-build':'api-1', 'x-wrongtree-request-id':'req-1' };
const doc = (page, options = {}, url = urls.document) => send(page, url, { type:'document', nav:true, headers:web, ...options });
const script = (page, options = {}, url = urls.script) => send(page, url, { type:'script', headers:web, ...options });
const api = (page, options = {}, url = urls.api) => send(page, url, { headers:apiHeaders, ...options });

function setup() {
  const page = new Page();
  return { page, observer:observePage(page, urls) };
}
async function run({ document = doc, code = script, before = () => {}, call = api, after = () => {} } = {}) {
  const { page, observer } = setup();
  document(page);
  code(page);
  page.emit('domcontentloaded');
  before(page);
  observer.arm();
  call(page);
  after(page);
  const result = await observer.finish();
  assert.deepEqual(page.eventNames(), []);
  return result;
}
const nothing = () => {};

test('observes the exact document, script and armed API call', async () => {
  assert.deepEqual(await run(), good);
  assert.deepEqual(await run({ call:page => api(page, { type:'xhr' }) }), good);
});

test('an armed request started before the trusted click cannot establish participation',async()=>{
  for (const time of [0,99,101]) {
    const {page,observer}=setup();
    doc(page); script(page); observer.arm(); api(page);
    assert.deepEqual((await observer.finish(time)).api,time===99?good.api:unknown);
  }
});

test('irrelevant traffic does not change the findings', async () => {
  const noise = page => {
    script(page, {}, `${origin}/assets/other.js`);
    api(page, {}, `${origin}/api/other`);
    api(page, { type:'image' });
    doc(page, { frame:() => ({}) });
    doc(page, { frame:() => { throw new Error('Frame is not available'); } });
  };
  assert.deepEqual(await run({ before:noise, after:noise }), good);
});

test('missing requests are unknown', async () => {
  assert.deepEqual(await run({ document:nothing, code:nothing, call:nothing }), allUnknown);
  assert.deepEqual(await run({ call:nothing }), { document:good.document, script:good.script, api:unknown });
  assert.deepEqual(await run({ document:nothing }), allUnknown);
});

test('a matching path on another origin is different', async () => {
  const different = { status:'DIFFERENT' };
  assert.deepEqual((await run({ document:page => doc(page, {}, `${other}/`) })).document, different);
  assert.deepEqual((await run({ code:page => script(page, {}, `${other}/assets/main.js`) })).script, different);
  const result = await run({ call:page => api(page, {}, `${other}/api/quote`) });
  assert.deepEqual(result, { document:good.document, script:good.script, api:different });
  assert.deepEqual((await run({ call:page => api(page, { end:'requestfailed' }, `${other}/api/quote`) })).api, unknown);
  assert.deepEqual((await run({ after:page => api(page, {}, `${other}/api/quote`) })).api, unknown);
});

test('failed, redirected, replayed and unfinished responses are unknown', async () => {
  const cases = [{ status:206 }, { finished:async () => new Error('private') }, { finished:async () => { throw new Error('private'); } },
    { status:304 }, { status:302 }, { status:500 }, { worker:true }, { end:'requestfailed' }, { end:null },
    { from:{} }, { frame:() => ({}) }, { frame:() => { throw new Error('No frame'); } }];
  for (const options of cases) {
    assert.deepEqual((await run({ call:page => api(page, options) })).api, unknown, JSON.stringify(options));
    assert.deepEqual((await run({ code:page => script(page, options) })).script, unknown, JSON.stringify(options));
    assert.deepEqual((await run({ document:page => doc(page, options) })).document, unknown, JSON.stringify(options));
  }
});

test('duplicates are unknown', async () => {
  assert.deepEqual((await run({ after:p=>api(p,{},`${urls.api}?retry=1`) })).api,unknown);
  assert.deepEqual((await run({ after:p=>script(p,{},`${urls.script}?v=old`) })).script,unknown);
  assert.deepEqual((await run({ after:p=>api(p,{method:'POST'}) })).api,unknown);
  assert.deepEqual((await run({ after:api })).api, unknown);
  assert.deepEqual((await run({ after:script })).script, unknown);
  assert.deepEqual((await run({ after:page => page.emit('request', request(urls.api)) })).api, unknown);
});

test('an API call before arming is unknown even when repeated afterwards', async () => {
  assert.deepEqual((await run({ before:api, call:nothing })).api, unknown);
  assert.deepEqual((await run({ before:api })).api, unknown);

  const { page, observer } = setup();
  doc(page);
  const early = request(urls.api);
  page.emit('request', early);
  observer.arm();
  respond(page, early, { headers:apiHeaders });
  assert.deepEqual((await observer.finish()).api, unknown);
});

test('missing or invalid markers are unknown and never returned', async () => {
  for (const bad of [undefined, '', 'web 1', 'web-1, web-1', 'a'.repeat(129), 'private\nvalue']) {
    assert.deepEqual((await run({ code:page => script(page, { headers:{ 'x-wrongtree-build':bad } }) })).script, unknown);
    for (const name of Object.keys(apiHeaders)) {
      const result = await run({ call:page => api(page, { headers:{ ...apiHeaders, [name]:bad } }) });
      // A readable build survives a bad request ID so that a mismatch stays visible.
      assert.deepEqual(result, { document:good.document, script:good.script,
        api:name === 'x-wrongtree-build' ? unknown : good.api });
    }
  }
  const rejected = { headerValue:async () => { throw new Error('private'); } };
  assert.deepEqual((await run({ call:page => api(page, rejected) })).api, unknown);
});

test('request IDs are read from the API only', async () => {
  const read = [];
  const spy = { headerValue:async name => { read.push(name); return 'web-1'; } };
  await run({ document:page => doc(page, spy), code:page => script(page, spy) });
  assert.equal(read.filter(name => name === 'x-wrongtree-build').length, 2);
  assert.ok(!read.includes('x-wrongtree-request-id'));
});

const verdict = (findings, requests = ['req-1']) => {
  const marker = list => ({ ok:true, value:{ service:'api', build:'api-1', revision:'r', instance:'i', requests:list } });
  return assessBrowser({ test:'PASS', webBuild:'web-1', apiBuild:'api-1', service:'api', revision:'r',
    before:marker([]), after:marker(requests), incomplete:false, ...findings });
};
const withoutId = { document:good.document, script:good.script, api:good.api };

test('cached responses and unusable timing never support success', async () => {
  assert.equal(verdict(await run()).exitCode, 0);
  const cached = [{ age:'1' }, { age:'0, 60' }, { age:'invalid' }, { warning:'110 - "Response is Stale"' },
    { warning:'199 - "Other", 111 cache "Revalidation Failed"' }, { 'cache-status':'edge; hit; ttl=30' }, { 'x-cache':'HIT from edge' }]
    .map(extra => headers => ({ headers:{ ...headers, ...extra } }));
  const untimed = [{ requestStart:-1 }, { responseStart:-1 }, { responseEnd:-1 }, { responseEnd:NaN }, { requestStart:undefined }]
    .map(times => headers => ({ headers, times }));
  for (const options of [...cached, ...untimed]) {
    const label = JSON.stringify(options({}));
    const document = await run({ document:page => doc(page, options(web)) });
    const code = await run({ code:page => script(page, options(web)) });
    const call = await run({ call:page => api(page, options(apiHeaders)) });
    assert.deepEqual(document, { ...good, document:unknown }, label);
    assert.deepEqual(code, { ...good, script:unknown }, label);
    assert.deepEqual(call, withoutId, label);
    for (const result of [document, code, call]) assert.equal(verdict(result).exitCode, 22, label);
  }
});

test('explicitly fresh cache headers keep the observation', async () => {
  for (const extra of [{ age:'0' }, { warning:'199 - "port 110 in use"' }, { 'cache-status':'edge; fwd=miss' }, { 'x-cache':'MISS' }]) {
    const headers = { ...apiHeaders, ...extra };
    assert.deepEqual(await run({ call:page => api(page, { headers }) }), good, JSON.stringify(extra));
  }
});

test('unreadable cache headers leave the response unknown', async () => {
  const headerValue = async name => { if (name === 'age') throw new Error('private'); return apiHeaders[name] ?? null; };
  assert.deepEqual((await run({ call:page => api(page, { headerValue }) })).api, unknown);
});

test('an API build mismatch stays visible without a usable request ID', async () => {
  const old = { 'x-wrongtree-build':'old' };
  const unreadable = async name => { if (name === 'x-wrongtree-request-id') throw new Error('private'); return old[name] ?? null; };
  for (const options of [{ headers:old }, { headers:{ ...old, 'x-wrongtree-request-id':'bad id' } }, { headerValue:unreadable },
    { headers:{ ...apiHeaders, ...old, age:'60' } }, { headers:{ ...apiHeaders, ...old }, times:{ requestStart:-1 } }]) {
    const result = await run({ call:page => api(page, options) });
    assert.deepEqual(result, { ...withoutId, api:observed('old') });
    assert.equal(verdict(result).exitCode, 20);
  }
});

test('an unusable click or request start cannot establish participation', async () => {
  for (const [click, startTime] of [[NaN,100], [Infinity,100], [-1,100], [99,NaN], [99,0], [99,-1], [99,undefined]]) {
    const { page, observer } = setup();
    doc(page); script(page); observer.arm(); api(page, { times:{ startTime } });
    const result = await observer.finish(click);
    assert.deepEqual(result, { ...withoutId, api:unknown });
    assert.equal(verdict(result).exitCode, 22);
  }
});

test('new navigations and crashes invalidate every finding', async () => {
  for (const after of [
    doc,
    page => page.emit('request', request(`${other}/elsewhere`, { type:'document', nav:true })),
    page => page.emit('domcontentloaded'),
    page => page.emit('crash'),
    page => page.emit('request', { ...request(urls.api), url:() => { throw new Error('private'); } }),
  ]) assert.deepEqual(await run({ after }), allUnknown);
});

test('a redirected navigation leaves the document unknown', async () => {
  const result = await run({ document:page => {
    const from = doc(page, { status:302 }, `${origin}/start`);
    doc(page, { from });
  } });
  assert.deepEqual(result, { ...good, document:unknown });
});

test('finish waits for captured work and still sees ambiguity', async () => {
  for (const duplicate of [false, true]) {
    const { page, observer } = setup();
    doc(page);
    script(page);
    observer.arm();
    const gate = Promise.withResolvers?.() ?? (() => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; })();
    const call = api(page, { end:null, finished:() => gate.promise });
    const finishing = observer.finish();
    assert.equal(observer.finish(), finishing);
    await new Promise(setImmediate);
    if (duplicate) api(page);
    page.emit('requestfinished', call);
    gate.resolve(null);
    assert.deepEqual(await finishing, duplicate ? { document:good.document, script:good.script, api:unknown } : good);
  }
});

test('finish is bounded when a response never completes', async () => {
  const never = () => new Promise(() => {});
  assert.deepEqual((await run({ call:page => api(page, { end:null, finished:never }) })).api, unknown);
  assert.deepEqual((await run({ call:page => api(page, { headerValue:never }) })).api, unknown);
});

test('close removes listeners and discards findings', async () => {
  const { page, observer } = setup();
  doc(page);
  observer.close();
  observer.close();
  assert.deepEqual(page.eventNames(), []);
  assert.deepEqual(await observer.finish(), allUnknown);

  const pending = setup();
  doc(pending.page);
  const finishing = pending.observer.finish();
  pending.observer.close();
  assert.deepEqual(await finishing, allUnknown);
});
