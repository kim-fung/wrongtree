import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync,
  rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SetupError } from '../dist/config.js';
import { historyStored, readStored, saveStored } from '../dist/receipt-store.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function repository(t) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(),'wrongtree receipts ')));
  t.after(() => rmSync(base,{recursive:true,force:true}));
  const root = join(base,'源码 tree');
  mkdirSync(root);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const git = (...args) => execFileSync('git',[
    '-c','user.name=Test','-c','user.email=test@example.invalid','-c','core.hooksPath=/dev/null',...args,
  ],{cwd:root,encoding:'utf8',env:{...env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(base,'empty')}}).trim();
  git('init','-q','--template=');
  const store = join(root,'.git','wrongtree','receipts',createHash('sha256').update(root).digest('hex'));
  const file = id => join(store,`${id}.json`);
  return {base,root,git,store,file};
}

function rejects(action, message, ...secrets) {
  assert.throws(action,error => {
    assert.ok(error instanceof SetupError);
    assert.match(error.message,message);
    assert.equal(error.cause,undefined);
    for (const secret of ['ENOENT','EEXIST','fatal:',...secrets]) assert.ok(!error.message.includes(secret));
    return true;
  });
}

function envelope(id, createdAt, data) {
  const body = {version:1,id,createdAt,data};
  const checksum = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  return JSON.stringify({checksum,...body}) + '\n';
}

test('lookups write nothing and saved receipts round-trip without changing Git status', t => {
  const {root,git,store,file} = repository(t);
  assert.deepEqual(historyStored(root),[]);
  rejects(() => readStored(root,randomUUID()),/not found/);
  assert.equal(existsSync(join(root,'.git','wrongtree')),false);

  const data = {b:1,2:'二',1:[null,true,-1.5],['__proto__']:'own',dropped:undefined};
  const first = saveStored(root,data);
  assert.match(first.id,uuid);
  assert.equal(new Date(first.createdAt).toISOString(),first.createdAt);
  assert.deepEqual(first.data,JSON.parse(JSON.stringify(data)));
  assert.deepEqual(readStored(root,first.id),first);
  const second = saveStored(root,null);
  assert.deepEqual(historyStored(root),[second,first]);
  assert.deepEqual(readdirSync(store).sort(),[`${first.id}.json`,`${second.id}.json`].sort());
  assert.equal(readFileSync(file(first.id),'utf8'),envelope(first.id,first.createdAt,first.data));
  assert.equal(git('status','--porcelain','--ignored','--untracked-files=all'),'');
});

test('worktrees and config directories are separate and inherited Git variables are ignored', t => {
  const {base,root,git} = repository(t);
  git('commit','-q','--allow-empty','-m','initial');
  const linked = join(base,'linked');
  git('worktree','add','-q','--detach',linked);
  const nested = join(root,'nested');
  mkdirSync(nested);
  const stored = [root,linked,nested].map(directory => ({directory,receipt:saveStored(directory,'x')}));
  const previous = process.env.GIT_DIR;
  process.env.GIT_DIR = join(base,'elsewhere');
  t.after(() => previous === undefined ? delete process.env.GIT_DIR : process.env.GIT_DIR = previous);
  for (const {directory,receipt} of stored) assert.deepEqual(historyStored(directory),[receipt]);
  rejects(() => readStored(linked,stored[0].receipt.id),/not found/);
  assert.deepEqual(historyStored(join(nested,'..')),[stored[0].receipt]);
});

test('missing repositories and invalid IDs or data fail with private diagnostics', t => {
  const {base,root,store} = repository(t);
  for (const directory of [base,join(base,'absent'),join(root,'.git')]) {
    rejects(() => saveStored(directory,{}),/Git worktree/,base);
    rejects(() => historyStored(directory),/Git worktree/,base);
  }
  const id = randomUUID();
  for (const bad of ['',undefined,[id],'../config',id.toUpperCase().replace(/^./,'A'),`${id}\n`,`${id}.json`,
    '00000000-0000-1000-8000-000000000000']) rejects(() => readStored(root,bad),/receipt ID/);
  const cycle = {};
  cycle.self = cycle;
  for (const bad of [undefined,() => {},1n,cycle]) rejects(() => saveStored(root,bad),/must be JSON/);
  rejects(() => saveStored(root,'界'.repeat(22000)),/too large/);
  assert.equal(existsSync(store),false);
});

test('damaged, oversized and mismatched receipts are rejected', t => {
  const {root,file} = repository(t);
  const {id,createdAt} = saveStored(root,{verdict:'PASS'});
  const good = readFileSync(file(id),'utf8');
  const fixtures = [
    '', '{', 'null', '[]', good.trimEnd(), good.replace('PASS','FAIL'), good.replace('{','{"extra":1,'),
    good.replace('"version":1','"version":2'), good + ' '.repeat(65536),
    envelope(randomUUID(),createdAt,1), envelope(id,'2026-01-01',1), envelope(id,'invalid',1), envelope(id,createdAt),
    Buffer.concat([Buffer.from(good.slice(0,-5)),Buffer.from([0xff]),Buffer.from(good.slice(-5))]),
  ];
  for (const fixture of fixtures) {
    writeFileSync(file(id),fixture);
    rejects(() => readStored(root,id),/damaged/,root);
    rejects(() => historyStored(root),new RegExp(id),root);
  }
  writeFileSync(file(id),good);
  assert.equal(readStored(root,id).data.verdict,'PASS');
});

test('hard links, symbolic links and directories are not receipts', t => {
  const {base,root,file} = repository(t);
  const {id} = saveStored(root,1);
  const moved = join(base,'moved.json');
  renameSync(file(id),moved);
  linkSync(moved,file(id));
  rejects(() => readStored(root,id),/damaged/,base);
  rmSync(file(id));
  mkdirSync(file(id));
  rejects(() => readStored(root,id),/damaged/,base);
  rmSync(file(id),{recursive:true});
  try { symlinkSync(moved,file(id)); }
  catch (error) {
    if (error.code !== 'EPERM') throw error;
    t.diagnostic('File symlinks need extra Windows privileges.');
    return;
  }
  rejects(() => readStored(root,id),/damaged/,base);
});

test('linked and occupied store directories fail closed', t => {
  const {base,root,store} = repository(t);
  const outside = join(base,'outside');
  mkdirSync(outside);
  const parts = [join(root,'.git','wrongtree'),join(root,'.git','wrongtree','receipts'),store];
  for (const part of parts) {
    symlinkSync(outside,part,'junction');
    rejects(() => saveStored(root,1),/Could not save/,base);
    rejects(() => historyStored(root),/Cannot read/,base);
    rejects(() => readStored(root,randomUUID()),/Cannot read/,base);
    rmSync(part);
    writeFileSync(part,'occupied');
    rejects(() => saveStored(root,1),/Could not save/,base);
    assert.equal(readFileSync(part,'utf8'),'occupied');
    rmSync(part);
    mkdirSync(part);
  }
  assert.deepEqual(readdirSync(outside),[]);
});

test('retention keeps the new receipt and removes only the oldest valid receipts', t => {
  const {root,store,file} = repository(t);
  mkdirSync(store,{recursive:true});
  const ids = Array.from({length:102},(_,i) => {
    const id = randomUUID();
    // Future dates model a clock that moved backwards before the save.
    writeFileSync(file(id),envelope(id,new Date(Date.UTC(2100,0,1,0,0,i)).toISOString(),i));
    return id;
  });
  const damaged = randomUUID();
  const kept = [`${damaged}.json`,`.${randomUUID()}.tmp`,'notes.txt'];
  for (const name of kept) writeFileSync(join(store,name),'mine');
  const {id} = saveStored(root,'new');
  assert.deepEqual(readdirSync(store).sort(),[...kept,...[id,...ids.slice(3)].map(name => `${name}.json`)].sort());
  rejects(() => historyStored(root),new RegExp(damaged));
  rmSync(file(damaged));
  assert.deepEqual(historyStored(root).map(r => r.id),[...ids.slice(3).reverse(),id]);
});

test('an overfull store refuses new receipts without deleting anything', t => {
  const {root,store} = repository(t);
  mkdirSync(store,{recursive:true});
  for (let i = 0; i < 1024; i++) writeFileSync(join(store,`other-${i}`),'');
  rejects(() => saveStored(root,1),/Too many files/,root);
  writeFileSync(join(store,'other-1024'),'');
  rejects(() => saveStored(root,1),/Too many files/,root);
  rejects(() => historyStored(root),/Too many files/,root);
  assert.equal(readdirSync(store).length,1025);
});

test('concurrent processes save and read complete receipts within the retention limit', {timeout:120000}, async t => {
  const {root,store,file} = repository(t);
  mkdirSync(store,{recursive:true});
  for (let i = 0; i < 95; i++) {
    const id = randomUUID();
    writeFileSync(file(id),envelope(id,new Date(Date.UTC(2020,0,1,0,0,i)).toISOString(),i));
  }
  const script = `import {saveStored,historyStored} from ${JSON.stringify(new URL('../dist/receipt-store.js',import.meta.url).href)};
    for (let i=0;i<8;i++) { console.log(saveStored(process.argv[1],'x'.repeat(20000)).id); historyStored(process.argv[1]); }`;
  const saved = await Promise.all(Array.from({length:5},() => new Promise((resolve,reject) => {
    const child = spawn(process.execPath,['--input-type=module','-e',script,root],{stdio:['ignore','pipe','pipe']});
    let output = '', errors = '';
    child.stdout.on('data',chunk => output += chunk);
    child.stderr.on('data',chunk => errors += chunk);
    child.once('error',reject);
    child.once('close',code => code ? reject(new Error(errors)) : resolve(output.trim().split('\n')));
  })));
  saveStored(root,'last');
  const history = historyStored(root);
  assert.equal(history.length,100);
  assert.equal(readdirSync(store).length,100);
  const ids = new Set(history.map(r => r.id));
  assert.ok(saved.flat().every(id => ids.has(id)));
});
