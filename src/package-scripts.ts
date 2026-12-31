import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { otherWorktree } from './other-worktree.js';

const managers=new Set(['npm','pnpm','yarn','bun']);
const folderOptions=new Set(['--prefix','-C','--dir','--cwd']);
const valueOptions=new Set([...folderOptions,'-w','--workspace','--filter','-F']);
const maxScripts=64;
const maxManifest=1024*1024;

function manifest(start:string):{folder:string;scripts:Record<string,unknown>}|undefined {
  for (let folder=start;;folder=dirname(folder)) {
    const file=join(folder,'package.json');
    if (statSync(file,{throwIfNoEntry:false})?.isFile()) {
      if (statSync(file).size>maxManifest) return;
      const {scripts}=JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,'')) as {scripts?:unknown};
      return scripts && typeof scripts==='object'?{folder,scripts:scripts as Record<string,unknown>}:undefined;
    }
    if (existsSync(join(folder,'.git')) || dirname(folder)===folder) return;
  }
}

/** Finds the script a package manager would run. Workspace selections are left to the runtime observer. */
function selectedScript(command:string[],start:string) {
  const program=command[0]?.replace(/^.*[\\/]/,'').replace(/\.(?:cmd|exe|cjs|js)$/i,'');
  const words:string[]=[];
  let folder=start;
  if (program==='node') {
    const at=command.indexOf('--run');
    const name=at>0?command[at+1]:command.find(arg=>arg.startsWith('--run='))?.slice(6);
    return name?{folder,name}:undefined;
  }
  if (!program || !managers.has(program)) return;
  for (let i=1;i<command.length && command[i]!=='--';i++) {
    const [option,inline]=command[i]!.split(/=(.*)/s) as [string,string?];
    if (!option.startsWith('-')) {words.push(option);continue;}
    const value=valueOptions.has(option)?inline??command[++i]:undefined;
    if (value && folderOptions.has(option)) folder=resolve(folder,value);
  }
  let [name,next]=words;
  if (name && ['run','run-script','rum','urn'].includes(name)) name=next;
  else if (program==='npm' && (name==='t' || name==='tst')) name='test';
  else if (program==='npm' && !['test','start','stop','restart'].includes(name??'')) name=undefined;
  else if (program==='bun') name=undefined; // "bun test" is Bun's own runner.
  return name?{folder,name}:undefined;
}

// Enough shell syntax to separate commands and quoted arguments. Script text is never run or shown.
function commands(script:string):string[][] {
  const result:string[][]=[[]];
  let word:string|undefined;
  let quote='';
  const end=()=>{if (word!==undefined) result.at(-1)!.push(word);word=undefined;};
  for (let i=0;i<script.length;i++) {
    const c=script[i]!;
    // Other backslashes stay, because Windows scripts use them in paths.
    if (c==='\\' && quote!=="'" && /["'\s]/.test(script[i+1]??'')) word=(word??'')+script[++i]!;
    else if (quote) {
      if (c===quote) quote='';
      else word+=c;
    } else if (c==='"'||c==="'") {quote=c;word??='';}
    else if (/[|&;()\n]/.test(c)) {end();result.push([]);}
    else if (/[\s<>]/.test(c)) end();
    else word=(word??'')+c;
  }
  end();
  return result.filter(words=>words.length);
}

/** Follows package scripts statically and finds paths into another worktree of the same repository. */
export function scriptsLeaveWorktree(directory:string,command:string[]):boolean {
  const visited=new Set<string>();

  function follow(words:string[],folder:string):boolean {
    const script=selectedScript(words,folder);
    if (!script) return false;
    let found:ReturnType<typeof manifest>;
    try {found=manifest(script.folder);} catch {return false;}
    if (!found) return false;
    return [`pre${script.name}`,script.name,`post${script.name}`].some(name=>{
      const text=Object.hasOwn(found.scripts,name)?found.scripts[name]:undefined;
      const key=`${found.folder}\0${name}`;
      if (typeof text!=='string' || visited.has(key) || visited.size>=maxScripts) return false;
      visited.add(key);
      return inspect(text,found.folder);
    });
  }

  function inspect(text:string,start:string):boolean {
    let folder=start;
    for (let words of commands(text)) {
      const program=words.findIndex(word=>!/^\w+=/.test(word) && !/^cross-env(?:-shell)?$/.test(word));
      if (/^(?:echo|printf)$/.test(words[program]??'')) continue; // Printed text is not a path in use.
      if (otherWorktree(directory,words,[],folder)) return true;
      if (words[0]==='cd' && words[1]) {folder=resolve(folder,words[1]);continue;}
      words=program<0?[]:words.slice(program);
      if (follow(words,folder)) return true;
      // Task runners take whole commands or npm:NAME as arguments.
      if (words.slice(1).some(word=>/\s/.test(word)?inspect(word,folder):
        word.startsWith('npm:') && follow(['npm','run',word.slice(4)],folder))) return true;
    }
    return false;
  }

  return follow(command,directory);
}
