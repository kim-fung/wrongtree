import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadBrowser, loadExisting, SetupError } from '../dist/config.js';
import { guidedTemplate, template } from '../dist/onboarding-templates.js';

const required = {
  apiBuild:'api.1', webBuild:'web-2', revision:'ab'.repeat(20), click:'buy', result:'status', text:'Order placed',
};

function fixture(t, config) {
  const dir = mkdtempSync(join(tmpdir(), 'wrongtree-template-'));
  t.after(() => rmSync(dir, {recursive:true, force:true, maxRetries:4}));
  t.mock.method(process, 'cwd', () => dir);
  writeFileSync(join(dir, 'wrongtree.json'), JSON.stringify(config));
}

for (const [mode,load] of [['existing',loadExisting], ['browser',loadBrowser]]) {
  test(`${mode} preview labels missing fields and cannot be loaded as a complete check`, t => {
    const {config,missing,notes} = template(mode);
    assert.deepEqual(missing, mode === 'existing' ? ['apiBuild'] : Object.keys(required));
    assert.match(notes.join(' '), /preview only/i);
    for (const key of missing) {
      if (key === 'text') assert.deepEqual(config.checks.default.browser.text,{required:'text'});
      else assert.ok(JSON.stringify(config).includes(`<required: ${key}>`));
    }
    fixture(t,config);
    assert.throws(() => load('default'), SetupError);
  });
}

for (const key of Object.keys(required)) {
  test(`browser preview stays inert when only ${key} is missing`, t => {
    const values = {...required};
    delete values[key];
    const {config,missing} = template('browser',values);
    assert.deepEqual(missing,[key]);
    fixture(t,config);
    assert.throws(() => loadBrowser('default'),SetupError);
  });
}

test('existing default check round-trips without an entry or command', t => {
  const {config,missing} = template('existing',{apiBuild:required.apiBuild});
  assert.deepEqual(missing,[]);
  assert.deepEqual(config.checks,{default:{services:['api']}});
  fixture(t,config);
  const [api] = loadExisting('default').definitions;
  assert.equal(api.service,'api');
  assert.equal(api.entry,undefined);
  assert.equal(api.port,4200);
  assert.deepEqual(api.identity,{path:'/__build.json',build:required.apiBuild,inputs:[]});
});

test('browser overrides round-trip through loadBrowser', t => {
  const values = {...required, revision:'f'.repeat(64), apiPort:'65535', webPort:'1', marker:'/meta/build',
    page:'/cart', script:'/static/index.js', request:'/orders'};
  const {config,missing} = template('browser',values);
  assert.deepEqual(missing,[]);
  fixture(t,config);
  const check = loadBrowser('default');
  for (const key of [...Object.keys(required),'marker']) assert.equal(check[key],values[key]);
  assert.equal(check.service,'api');
  assert.deepEqual(check.urls,{
    document:'http://127.0.0.1:1/cart', script:'http://127.0.0.1:1/static/index.js', api:'http://127.0.0.1:65535/orders',
  });
});

test('partial previews keep supplied values and report only absent fields', () => {
  const {config,missing} = template('browser',{apiBuild:'api',webBuild:'web'});
  assert.deepEqual(missing,['revision','click','result','text']);
  assert.equal(config.services.api.identity.build,'api');
  assert.equal(config.checks.default.browser.webBuild,'web');
});

test('rejects foreign keys, malformed values and conflicting defaults without echoing input', () => {
  for (const values of [{webPort:'3000'}, {privateValue:'hidden'}, {constructor:'hidden'}, {['__proto__']:'hidden'}, null, []]) {
    assert.throws(() => template('existing',values), error => error instanceof SetupError && !/privateValue|hidden/.test(error.message));
  }
  for (const [key,invalid] of Object.entries({
    apiPort:['0','65536','1.2','1e3',' 80',4200,'4100'], webPort:['4200','+80'],
    marker:['/','/../privateValue','//host','/checkout'], page:['/app.js','/x?privateValue'],
    script:['/','/x#privateValue'], request:['/__build.json','https://privateValue'],
    apiBuild:['',undefined,'privateValue!'], webBuild:['a'.repeat(129)],
    revision:['A'.repeat(40),'a'.repeat(39),'f'.repeat(63)], click:['#privateValue'], result:['.status'],
    text:['',' privateValue','privateValue ','x\0y','x'.repeat(257)],
  })) {
    for (const value of invalid) assert.throws(() => template('browser',{[key]:value}), error =>
      error instanceof SetupError && error.message.includes(key) && !error.message.includes('privateValue'));
  }
});

test('guided browser prompts show defaults and required fields in order', async () => {
  const prompts = [];
  const answers = ['','',required.apiBuild,'','','','',required.webBuild,required.revision,required.click,required.result,required.text];
  const result = await guidedTemplate('browser',async prompt => {
    prompts.push(prompt);
    return answers.shift();
  });
  assert.deepEqual(result,template('browser',required));
  assert.deepEqual(prompts.map(p => p.match(/\[(.+)\]/)[1]),
    ['4200','/__build.json','required','4100','/','/app.js','/checkout',...Array(5).fill('required')]);
  assert.equal(prompts.filter(p => p.includes('data-testid')).length,2);
});

test('guided existing accepts overrides, rejects blank required answers and cancels on EOF', async () => {
  const answers = ['9000','/build','v1'];
  assert.deepEqual(await guidedTemplate('existing',async () => answers.shift()),
    template('existing',{apiPort:'9000',marker:'/build',apiBuild:'v1'}));
  await assert.rejects(guidedTemplate('existing',async () => ''),SetupError);
  let calls = 0;
  assert.equal(await guidedTemplate('browser',async () => ++calls === 2 ? undefined : ''),undefined);
  assert.equal(calls,2);
});
