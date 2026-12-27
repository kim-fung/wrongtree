import { execFileSync } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { inventory } from './inventory.js';

const names = ['compose.yaml','compose.yml','docker-compose.yaml','docker-compose.yml'];
const limit = 128 * 1024;

type Observation = {container:string,started:string,imageDigest?:string};

// Synthetic examples only. The command has no runtime input or path to verification.
export function syntheticContainerEvidence(before:Observation,after:Observation,expectedDigest?:string) {
  const same=before.container && before.container===after.container;
  const lifecycle=!before.container || !after.container?'unknown':!same?'replaced':
    !before.started || !after.started?'unknown':before.started!==after.started?'restarted':'same-start';
  const digest=/^sha256:[a-f0-9]{64}$/;
  const image=!digest.test(expectedDigest??'') || !digest.test(after.imageDigest??'')?'unknown':
    expectedDigest===after.imageDigest?'same-digest':'digest-mismatch';
  return {mode:'synthetic',verified:false,lifecycle,image};
}

function readCompose(path:string) {
  const stat = lstatSync(path,{throwIfNoEntry:false});
  if (!stat) return;
  if (!stat.isFile() || stat.nlink!==1 || stat.size>limit) throw new Error();
  const fd=openSync(path,constants.O_RDONLY | (constants.O_NOFOLLOW??0) | (constants.O_NONBLOCK??0));
  try {
    const opened=fstatSync(fd);
    const deviceKnown=process.platform!=='win32' || stat.dev!==0;
    if (!opened.isFile() || opened.nlink!==1 || opened.size!==stat.size || opened.ino!==stat.ino ||
      (deviceKnown && opened.dev!==stat.dev)) throw new Error();
    const bytes=Buffer.alloc(stat.size);
    if (readSync(fd,bytes,0,stat.size,0)!==stat.size) throw new Error();
    return new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  } finally { closeSync(fd); }
}

// Keep structural boundaries even for ignored fields. Never search inside scalar text for keys.
type Block = {key:string, value:string, children:Block[]};

function parse(text:string) {
  const lines=text.split(/\r?\n/);
  if (lines.length>4096) throw new Error();
  const root:Block={key:'',value:'',children:[]};
  const stack=[{indent:-1,node:root,keys:new Set<string>(),childIndent:-1}];
  function add(indent:number,key:string,value:string) {
    while (stack.at(-1)!.indent>=indent) stack.pop();
    const parent=stack.at(-1)!;
    if (parent.childIndent<0) parent.childIndent=indent;
    if (stack.length>12 || (parent.node===root && indent!==0) || parent.node.value ||
      parent.childIndent!==indent || parent.keys.has(key) ||
      (parent.node.children.length && (parent.node.children[0]!.key==='-')!==(key==='-'))) throw new Error();
    if (key!=='-') parent.keys.add(key);
    const node:Block={key,value,children:[]};
    parent.node.children.push(node);
    stack.push({indent,node,keys:new Set<string>(),childIndent:-1});
  }
  for (const line of lines) {
    if (line.length>2048 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(line)) throw new Error();
    if (/^ *(?:#|$)/.test(line)) continue;
    let indent=line.match(/^ */)![0].length;
    let content=line.slice(indent);
    const list=content.startsWith('- ');
    if (list) content=content.slice(2);
    const pair=/^([a-zA-Z0-9_][\w.-]{0,127}):(?: +|$)/.exec(content);
    if (!pair && !list) throw new Error();
    if (list && pair) { add(indent,'-',''); indent+=2; }
    const raw=content.slice(pair?.[0].length??0).trimEnd();
    const quoted=/^(?:'([^']+)'|"([^"\\]+)")(?: +#.*)?$/.exec(raw);
    const plain=raw.startsWith('#')?'':raw.replace(/ #.*$/,'').trimEnd();
    if (!quoted && (/^[\s&*!|>%@`?~-]|["'\[\]]|:\s|:$/.test(plain) || /[{}]/.test(plain.replace(/\$\{[\w.-]+\}/g,'')))) throw new Error();
    add(indent,pair?.[1]??'-',quoted?.[1]??quoted?.[2]??plain);
  }
  const services=root.children.find(n=>n.key==='services')?.children;
  if (!services?.length || services.length>64 || root.children.some(n=>n.key==='include')) throw new Error();
  return services;
}

function within(base:string,path:string) {
  const part=relative(base,path);
  return !isAbsolute(part) && part!=='..' && !part.startsWith('..'+sep);
}

function siblings(root:string) {
  try {
    const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key)));
    const result=execFileSync('git',['worktree','list','--porcelain','-z'],{cwd:root,env,stdio:'pipe',encoding:'utf8',timeout:5000});
    return result.split('\0').filter(s=>s.startsWith('worktree ')).map(s=>s.slice(9))
      .filter(path=>isAbsolute(path) && relative(root,path)!=='');
  } catch { return []; }
}

type Scope='project'|'outside-project'|'outside-root'|'sibling-worktree'|'unknown';
type Locate=(source:string)=>Scope;

function locator(root:string,folder:string,trees:string[]):Locate {
  return source=>{
    // Lexical only: even a local-looking source may be a link or absent.
    const drive=process.platform==='win32' && /^[a-z]:\//i.test(source);
    if (/^(?:null|true|false|\d+)$/i.test(source) || !/^[\w./ -]+$/.test(drive?source.slice(2):source) || source.startsWith('//') || source.trim()!==source ||
      (process.platform==='win32' && source.startsWith('/'))) return 'unknown';
    const path=resolve(folder,source);
    // A registered checkout can contain another checkout, in either direction.
    if (trees.some(tree=>within(tree,path) && (!within(root,path) || within(root,tree)))) return 'sibling-worktree';
    if (within(folder,path)) return 'project';
    return within(root,path)?'outside-project':'outside-root';
  };
}

function mount(item:Block,locate:Locate):Scope|'volume' {
  if (item.key!=='-') return 'unknown';
  if (item.children.length) {
    const field=(key:string)=>item.children.find(n=>n.key===key)?.value;
    if (field('type')==='volume') return 'volume';
    if (field('type')!=='bind' || !/^\/[\w./-]+$/.test(field('target')??'')) return 'unknown';
    return locate(field('source')??'');
  }
  if (/^\/[\w./-]+$/.test(item.value)) return 'volume';
  const match=/^((?:[a-zA-Z]:\/)?[^:]+):\/[\w./-]+(?::(?:ro|rw))?$/.exec(item.value);
  if (!match) return 'unknown';
  const from=match[1]!;
  if (/^[a-zA-Z0-9][\w.-]*$/.test(from)) return 'volume';
  return /^(?:\/|[a-zA-Z]:\/|\.{1,2}(?:\/|$))/.test(from)?locate(from):'unknown';
}

function summarize(service:Block,index:number,locate:Locate) {
  const field=(key:string)=>service.children.find(n=>n.key===key);
  if (service.key==='-' || !service.children.length || service.children[0]!.key==='-' || field('extends')) throw new Error();
  const build=field('build');
  const context=build?.value || build?.children.find(n=>n.key==='context')?.value;
  const volumes=field('volumes');
  if (volumes && volumes.children.length>64) throw new Error();
  const mounts=volumes?.children.map(item=>mount(item,locate))??[];
  if (volumes && !mounts.length) mounts.push('unknown');
  const buildContext=build?locate(context??''):null;
  const sourceMismatch=[buildContext,...mounts].some(s=>s==='outside-project' || s==='outside-root' || s==='sibling-worktree');
  return {service:index+1,image:!!field('image'),buildContext,ports:!!field('ports'),mounts,sourceMismatch};
}

function inspect(path:string,locate:Locate) {
  try {
    const text=readCompose(path);
    if (text===undefined) return;
    const services=parse(text).map((s,i)=>summarize(s,i,locate));
    return {status:'static',services};
  } catch { return {status:'unavailable',services:[]}; }
}

const limitations=[
  'Static Compose declarations only. Unverified: no Docker or service contacted.',
  'Review source mismatches against the intended project. Paths are lexical; links, overrides and active mounts are unknown.',
  'Image and build declarations cannot establish image freshness. Ports cannot identify the serving container, process or worktree. Restarts are unknown.',
];

export function containerCommand(args:string[]):number {
  const json=args.includes('--json');
  const fail=(error:string)=>{console.error(json?JSON.stringify({schemaVersion:1,error,verified:false,exitCode:2}):error); return 2;};
  let project:string|undefined;
  for (let i=0;i<args.length;i++) {
    if (args[i]==='--json' && args.indexOf('--json')===i) continue;
    if (args[i]==='--project' && !project && args[i+1] && !args[i+1]!.startsWith('-')) project=args[++i];
    else return fail('Usage: wrongtree containers [--json] [--project PATH]');
  }
  try {
    const {root,report}=inventory();
    const selected=report.projects.filter(p=>project===undefined || p.path===project);
    if (!selected.length) return fail('Choose an exact project path from wrongtree discover.');
    const trees=(report.worktrees??0)>1?siblings(root):[];
    const files=[];
    const lines=['WrongTree  /  Containers',...limitations];
    for (const item of selected) {
      const folder=join(root,item.path);
      if (!within(root,folder) || realpathSync.native(folder)!==folder) return fail('Project location changed. Run discovery again.');
      const locate=locator(root,folder,trees);
      for (const name of names) {
        const result=inspect(join(folder,name),locate);
        if (!result) continue;
        files.push({project:item.path,file:name,...result});
        lines.push('',`${item.path} · ${name}`);
        if (result.status==='unavailable') lines.push('  Unavailable: unsupported syntax, unsafe file, read error or size limit.');
        for (const s of result.services) lines.push(`  Service ${s.service}: image ${s.image?'declared':'—'} · build ${s.buildContext??'—'} · ports ${s.ports?'declared':'—'} · mounts ${s.mounts.join(', ')||'—'}${s.sourceMismatch?' · possible source mismatch':''}`);
      }
    }
    if (!files.length) lines.push('No Compose files found in the selected projects.');
    console.log(json?JSON.stringify({schemaVersion:1,mode:'containers',verified:false,files,limitations}):lines.join('\n'));
    return 0;
  } catch { return fail('Could not inspect project metadata. Run wrongtree discover.'); }
}
