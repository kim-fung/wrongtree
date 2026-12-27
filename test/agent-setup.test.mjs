import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { agentSetup as shippedSetup } from '../dist/agent-setup.js';

const skill = 'wrongtree/SKILL.md';
const clients = {
  claude: {'.claude/skills/wrongtree/SKILL.md':skill},
  codex: {
    '.agents/skills/wrongtree/agents/openai.yaml':'wrongtree/agents/openai.yaml',
    '.agents/skills/wrongtree/SKILL.md':skill,
  },
  opencode: {'.opencode/skills/wrongtree/SKILL.md':skill},
  cursor: {'.cursor/rules/wrongtree.mdc':'cursor/wrongtree.mdc'},
  copilot: {'.github/skills/wrongtree/SKILL.md':skill},
};

// A packaged copy with fixture templates, so source failures never touch the checkout.
const workspace = realpathSync.native(mkdtempSync(join(tmpdir(),'wrongtree agents ')));
after(() => rmSync(workspace,{recursive:true,force:true}));
const integrations = join(workspace,'package','integrations');
const put = (path, contents) => {
  mkdirSync(dirname(path),{recursive:true});
  writeFileSync(path,contents);
};
cpSync(fileURLToPath(new URL('../dist',import.meta.url)),join(workspace,'package','dist'),{recursive:true});
put(join(workspace,'package','package.json'),'{"type":"module"}');
for (const source of new Set(Object.values(clients).flatMap(files => Object.values(files)))) {
  put(join(integrations,source),`template ${source}\nsecond line\n`);
}
const load = file => import(pathToFileURL(join(workspace,'package','dist',file)));
const { agentSetup } = await load('agent-setup.js');
const { SetupError } = await load('config.js');

const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
const git = (cwd, ...args) => execFileSync('git',[
  '-c','user.name=Test','-c','user.email=test@example.invalid',...args,
],{cwd,encoding:'utf8',stdio:'pipe',env:{...cleanEnv,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(workspace,'empty')}});

function repository() {
  const root = mkdtempSync(join(workspace,'tree '));
  git(root,'init','-q','--template=');
  return root;
}

function tree(root) {
  return readdirSync(root,{recursive:true,withFileTypes:true})
    .filter(item => !item.isDirectory())
    .map(item => join(item.parentPath,item.name).slice(root.length + 1).replaceAll('\\','/'))
    .filter(path => !path.startsWith('.git/')).sort();
}

function rejects(action, message) {
  assert.throws(action,error => {
    assert.ok(error instanceof SetupError);
    assert.match(error.message,message);
    assert.equal(error.cause,undefined);
    for (const secret of [workspace,'ENOENT','EACCES','ENOSPC','fatal:']) assert.ok(!error.message.includes(secret));
    return true;
  });
}

function outcome(client, status) {
  return {schemaVersion:1,client,files:Object.keys(clients[client]),status,exitCode:status === 'conflict' ? 2 : 0};
}

function patch(t, name, replacement) {
  const original = fs[name];
  const restore = () => { fs[name] = original; syncBuiltinESMExports(); };
  t.after(restore);
  fs[name] = replacement(original,restore);
  syncBuiltinESMExports();
}

for (const [client,files] of Object.entries(clients)) {
  test(`${client} previews without writing, installs and is repeatable`, () => {
    const root = repository();
    assert.deepEqual(agentSetup(client,false,root),outcome(client,'preview'));
    assert.deepEqual(readdirSync(root),['.git']);
    assert.deepEqual(agentSetup(client,true,root),outcome(client,'installed'));
    assert.deepEqual(tree(root),Object.keys(files).sort());
    for (const [file,source] of Object.entries(files)) {
      assert.deepEqual(readFileSync(join(root,file)),readFileSync(join(integrations,source)));
    }
    for (const write of [false,true]) assert.deepEqual(agentSetup(client,write,root),outcome(client,'unchanged'));
  });

  test(`${client} installs its shipped template`, () => {
    const root = repository();
    assert.deepEqual(shippedSetup(client,true,root),outcome(client,'installed'));
    for (const [file,source] of Object.entries(files)) {
      assert.deepEqual(readFileSync(join(root,file)),readFileSync(new URL(`../integrations/${source}`,import.meta.url)));
    }
  });
}

test('a different file at any destination blocks all writes', () => {
  for (const [client,files] of Object.entries(clients)) {
    for (const file of Object.keys(files)) {
      const root = repository();
      put(join(root,file),'mine\n');
      for (const write of [false,true]) assert.deepEqual(agentSetup(client,write,root),outcome(client,'conflict'));
      assert.deepEqual(tree(root),[file]);
      assert.equal(readFileSync(join(root,file),'utf8'),'mine\n');
    }
  }
});

test('non-file destinations and non-directory parents conflict', () => {
  const root = repository();
  mkdirSync(join(root,'.cursor/rules/wrongtree.mdc'),{recursive:true});
  assert.equal(agentSetup('cursor',true,root).status,'conflict');
  writeFileSync(join(root,'.claude'),'file');
  assert.equal(agentSetup('claude',true,root).status,'conflict');
  assert.equal(readFileSync(join(root,'.claude'),'utf8'),'file');
});

test('unrelated files survive, partial installs resume and CRLF copies are unchanged', () => {
  const root = repository();
  const files = Object.keys(clients.codex);
  put(join(root,'.agents/skills/other/SKILL.md'),'other');
  for (const missing of files) {
    agentSetup('codex',true,root);
    rmSync(join(root,missing));
    assert.equal(agentSetup('codex',false,root).status,'preview');
    assert.equal(agentSetup('codex',true,root).status,'installed');
  }
  const path = join(root,files[1]);
  const converted = readFileSync(path,'utf8').replaceAll('\n','\r\n');
  writeFileSync(path,converted);
  assert.equal(agentSetup('codex',true,root).status,'unchanged');
  assert.equal(readFileSync(path,'utf8'),converted);
  assert.equal(readFileSync(join(root,'.agents/skills/other/SKILL.md'),'utf8'),'other');
});

test('linked parents are refused at every level, even when dangling', () => {
  for (const parent of ['.claude','.claude/skills','.claude/skills/wrongtree']) {
    for (const dangling of [false,true]) {
      const root = repository();
      const outside = mkdtempSync(join(workspace,'outside '));
      mkdirSync(dirname(join(root,parent)),{recursive:true});
      symlinkSync(outside,join(root,parent),'junction');
      if (dangling) rmSync(outside,{recursive:true});
      for (const write of [false,true]) assert.equal(agentSetup('claude',write,root).status,'conflict');
      if (dangling) assert.equal(existsSync(outside),false);
      else assert.deepEqual(readdirSync(outside),[]);
    }
  }
});

test('linked destination files are refused, even with matching contents', t => {
  const root = repository();
  const file = join(root,'.cursor/rules/wrongtree.mdc');
  mkdirSync(dirname(file),{recursive:true});
  try { symlinkSync(join(integrations,'cursor/wrongtree.mdc'),file,'file'); }
  catch (error) {
    if (error.code !== 'EPERM') throw error;
    return t.skip('File symlinks need Windows Developer Mode or elevation');
  }
  assert.equal(agentSetup('cursor',true,root).status,'conflict');
  rmSync(file);
  symlinkSync(join(workspace,'absent'),file,'file');
  assert.equal(agentSetup('cursor',true,root).status,'conflict');
  assert.equal(existsSync(join(workspace,'absent')),false);
});

test('only an exact worktree root outside the home directory is accepted', t => {
  const root = repository();
  const nested = join(root,'nested');
  mkdirSync(nested);
  for (const directory of [workspace,nested,join(root,'.git'),join(root,'absent')]) {
    rejects(() => agentSetup('claude',true,directory),/root of a trusted Git worktree/);
  }
  git(root,'commit','-q','--allow-empty','-m','initial');
  const linked = join(workspace,'linked');
  git(root,'worktree','add','-q','--detach',linked);
  assert.equal(agentSetup('claude',true,linked).status,'installed');
  assert.deepEqual(tree(root),[]);

  const key = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  const previous = process.env[key];
  t.after(() => previous === undefined ? delete process.env[key] : process.env[key] = previous);
  process.env[key] = root;
  rejects(() => agentSetup('claude',true,root),/home directory/);
  assert.deepEqual(tree(root),[]);
});

test('unknown clients and unusable templates fail before writing', t => {
  const root = repository();
  for (const client of ['','Claude','toString','__proto__','../claude',undefined]) {
    rejects(() => agentSetup(client,true,root),/Unknown agent client/);
  }
  const source = join(integrations,skill);
  const contents = readFileSync(source);
  t.after(() => { rmSync(source,{recursive:true,force:true}); writeFileSync(source,contents); });
  for (const broken of ['','x'.repeat(65537)]) {
    writeFileSync(source,broken);
    rejects(() => agentSetup('codex',true,root),/template is missing or unreadable/);
  }
  rmSync(source);
  rejects(() => agentSetup('codex',true,root),/template is missing or unreadable/);
  mkdirSync(source);
  rejects(() => agentSetup('codex',true,root),/template is missing or unreadable/);
  assert.deepEqual(readdirSync(root),['.git']);
});

test('a file that appears during installation is never overwritten', t => {
  const root = repository();
  const [policy,file] = Object.keys(clients.codex);
  patch(t,'openSync',(original,restore) => (path,...args) => {
    if (path === join(root,file)) {
      restore();
      writeFileSync(path,'theirs');
    }
    return original(path,...args);
  });
  assert.deepEqual(agentSetup('codex',true,root),outcome('codex','conflict'));
  assert.equal(readFileSync(join(root,file),'utf8'),'theirs');
  assert.ok(existsSync(join(root,policy)),'policy is created before the skill');
});

test('a parent swapped for a link during installation receives no content', t => {
  const root = repository();
  const outside = mkdtempSync(join(workspace,'outside '));
  const parent = join(root,'.cursor/rules');
  patch(t,'openSync',(original,restore) => (path,...args) => {
    if (path === join(parent,'wrongtree.mdc')) {
      restore();
      rmSync(parent,{recursive:true});
      symlinkSync(outside,parent,'junction');
    }
    return original(path,...args);
  });
  assert.equal(agentSetup('cursor',true,root).status,'conflict');
  assert.deepEqual(readdirSync(outside),[]);
});

test('a failed write removes its partial file and can be retried', t => {
  const root = repository();
  patch(t,'writeFileSync',(original,restore) => fd => {
    restore();
    original(fd,'partial');
    throw Object.assign(new Error(`ENOSPC ${root}`),{code:'ENOSPC'});
  });
  rejects(() => agentSetup('claude',true,root),/Could not complete agent setup/);
  assert.deepEqual(tree(root),[]);
  assert.equal(agentSetup('claude',true,root).status,'installed');
});
