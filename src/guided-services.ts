import { readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { gitRoot, SetupError } from './config.js';
import { discover } from './discovery.js';
import { inventory, type Inventory } from './inventory.js';
import { manualPython, PythonSelectionError, venvPython } from './python-onboarding.js';
import { otherWorktree } from './other-worktree.js';
import { scriptsLeaveWorktree } from './package-scripts.js';
import { commandAdvice } from './test-command.js';
import { isTypeScript } from './typescript.js';

type Item=Inventory['report']['projects'][number];
type Location={directory:string;item:Item;data:Inventory|undefined};
type Python={interface:'wsgi'|'asgi';app:string;venv?:string};
type Service={entry:string;port:number;python?:Python;notes:string[]};
type Suggestion={entry:string;python?:Python;venv?:string|null;notes:string[]};

class Ended extends Error {}
const portable=(path:string)=>path.split(sep).join('/');
const none=/^no?$/i;
const systemPython=process.platform==='win32'?'python':'python3';

/** Splits a typed command into arguments. Commands run without a shell, so shell syntax is refused. */
export function splitCommand(text:string):string[] {
  const words:string[]=[];
  let word='',quote='',open=false;
  for (const c of text) {
    if (quote) {
      if (c===quote) quote='';
      else word+=c;
    } else if (c==='"'||c==="'") {quote=c;open=true;}
    else if (/\s/.test(c)) {
      if (open||word) words.push(word);
      word='';open=false;
    } else if ('|&;<>`$'.includes(c)) {
      throw new SetupError('Commands run without a shell, so |, &, ;, <, >, ` and $ are unavailable. Put them in a package script. No file written.');
    } else word+=c;
  }
  if (quote) throw new SetupError('Close the quote in the test command. No file written.');
  if (open||word) words.push(word);
  if (!words[0] || /\p{Cc}/u.test(text)) throw new SetupError('Enter a program and its arguments, such as node --test. No file written.');
  if (/^\w+=/.test(words[0])) throw new SetupError('Commands run without a shell, so set variables before starting WrongTree. No file written.');
  return words;
}

const shown=(command:string[])=>command.map(word=>/^[^\s"']+$/.test(word)?word:JSON.stringify(word)).join(' ');

function sourceFile(directory:string,root:string|undefined,typed:string) {
  let file:string;
  try {
    file=realpathSync.native(resolve(directory,typed));
    if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(typed) || !statSync(file).isFile()) throw new Error();
  } catch {throw new SetupError('Cannot find that file. Use a path relative to this folder. No file written.');}
  if (!/\.(?:[cm]?[jt]s|py)$/.test(file)) throw new SetupError('Choose the JavaScript, TypeScript or Python file that starts the server. No file written.');
  let owner:string|undefined;
  try {owner=gitRoot(dirname(file));} catch { /* Compared below. */ }
  const entry=portable(relative(directory,file));
  if (owner!==root || (!root && entry.startsWith('../'))) {
    throw new SetupError('That file is in a different Git worktree or repository. Choose the copy in this one. No file written.');
  }
  return {file,entry};
}

function thisWorktree(directory:string,names:string[]) {
  if (otherWorktree(directory,names)) throw new SetupError('That file is in a different Git worktree. Choose the copy in this one. No file written.');
}

function watchedFiles(directory:string,names:string[]) {
  const files=names.map((name,i)=>{
    const file=resolve(directory,name);
    try {if (!statSync(file).isFile()) throw new Error();}
    catch {throw new SetupError(`Cannot find ${names.length===1?'that file':`file ${i+1} in that list`}. Use paths relative to this folder. No file written.`);}
    return portable(relative(directory,file));
  });
  thisWorktree(directory,files);
  return [...new Set(files)];
}

function existing(directory:string,names:string[]) {
  return names.filter(name=>{
    try {return statSync(resolve(directory,name)).isFile();}
    catch {return false;}
  });
}

function testFiles(directory:string) {
  try {return readdirSync(directory).filter(name=>/^[\w.-]+\.test\.[cm]?[jt]s$/.test(name));}
  catch {return [];}
}

const extensions=['mjs','js','cjs','ts','mts','cts'];
// Discovery leaves these out because the names are weak evidence. Here a person confirms each one.
const callers=['web','gateway','src/web','src/gateway'].flatMap(name=>extensions.map(ext=>`${name}.${ext}`));

function suggestions(directory:string,folder:string,item:Item,kind?:'node'|'python'):Suggestion[] {
  const path=(file:string)=>portable(relative(directory,join(folder,file)));
  const node=[...new Set([...existing(folder,callers),...item.entries])]
    .map(file=>({entry:path(file),notes:item.classification.notes}));
  const python=(item.python?.candidates??[]).map(c=>({entry:path(c.entry),python:{interface:c.interface,app:c.app},
    venv:item.python?.venv?path(item.python.venv):null,notes:[]}));
  return kind==='node'?node:kind==='python'?python:[...node,...python];
}

const serviceName=/^[a-z][a-z0-9_-]{0,47}$/;
const generic=new Set(['server','index','app','main','http','run','manage','wsgi','asgi']);
const layout=new Set(['..','src','lib','dist','build','app','server']);
function identifier(text:string) {
  return text.toLowerCase().replace(/[^a-z0-9_-]+/g,'-').replace(/^[^a-z]+|-+$/g,'').slice(0,40)||undefined;
}

/** Names services after their file or folder. The review shows them, and they can be renamed in the JSON. */
export function serviceNames(entries:string[]):string[] {
  const hints=entries.map(entry=>{
    const parts=entry.replace(/\.\w+$/,'').split('/');
    const stem=parts.pop()!;
    if (!generic.has(stem.toLowerCase())) return identifier(stem);
    const folder=parts.reverse().find(part=>!layout.has(part));
    return folder && identifier(folder);
  });
  const names:string[]=[];
  hints.forEach((hint,i)=>{
    const base=hint??(entries.length===1?'api':i===0?['web','app'].find(name=>!hints.includes(name))??'service':'service');
    let name=base;
    for (let n=2;names.includes(name) || (name!==hint && hints.includes(name));n++) name=`${base}${n}`;
    names.push(name);
  });
  return names;
}

/** The project that owns a Python file, so its environment and test runner can be suggested. */
function pythonOwner(location:Location,entry:string) {
  const data=location.data??=inventory();
  const file=resolve(location.directory,entry);
  const {p,folder}=data.report.projects.map(p=>({p,folder:join(data.root,p.path)}))
    .filter(({folder})=>file.startsWith(folder+sep)).sort((a,b)=>b.folder.length-a.folder.length)[0]??{p:location.item,folder:location.directory};
  return {item:p,folder,entry:portable(relative(folder,file))};
}

function pythonApplication(directory:string,owner:ReturnType<typeof pythonOwner>,type:Python['interface'],app:string) {
  try {
    const {venv}=manualPython(owner.folder,owner.item.testRunners,{entry:owner.entry,interface:type,app});
    return {python:{interface:type,app},venv:venv?portable(relative(directory,join(owner.folder,venv))):null};
  } catch (error) {
    if (error instanceof PythonSelectionError) throw new SetupError(`${error.message} No file written.`);
    throw error;
  }
}

function pythonFolder(directory:string,value:string) {
  const folder=portable(relative(directory,resolve(directory,value)));
  if (!existing(directory,[venvPython(folder)]).length) throw new SetupError('No Python interpreter found in that folder. No file written.');
  return folder;
}

function entryNotes({entry,python}:Pick<Service,'entry'|'python'>) {
  if (python) return [`Confirm that ${entry} has a ready ${python.interface.toUpperCase()} application named ${python.app}. The file was not opened.`,
    `Install the application's dependencies${python.interface==='asgi'?', including Uvicorn,':''} first. WrongTree doesn't install them.`];
  return isTypeScript(entry)?['TypeScript detected. Confirm Node can run it with erasable types.']:[];
}

function checkCommand(directory:string,words:string[]) {
  thisWorktree(directory,words.slice(1));
  if (scriptsLeaveWorktree(directory,words)) throw new SetupError('That package script uses files from a different Git worktree. Choose a command that stays in this one. No file written.');
  return words;
}

/** Builds the config and the facts a person must confirm, because setup never reads or edits application code. */
function assemble(directory:string,root:string|undefined,services:Service[],names:string[],command:string[],inputs:string[]) {
  const node=services.filter(s=>!s.python).map(s=>s.entry);
  const files=services.map(s=>sourceFile(directory,root,s.entry).file);
  return {
    config:{
      services:Object.fromEntries(services.map(({entry,port,python},i)=>[names[i]!,{entry,port,...(python?{python}:{})}])),
      checks:{default:{services:names,command,inputs}},
    },
    confirm:[
      `Your test calls ${names[0]} on port ${services[0]!.port}.`,
      ...services.slice(1).map((s,i)=>i===0?`${names[0]} calls ${names[1]} on port ${s.port}.`:`The server that calls ${names[i+1]} uses port ${s.port}.`),
      ...(node.length?[`${node.join(', ')}: ${node.length===1?'the server listens':'each server listens'} on the port in the PORT environment variable.`]:[]),
      `Local calls use Node's built-in fetch${node.length<services.length?', or wrongtree.get in Python tests':''}. Other clients aren't seen.`,
      ...new Set(services.flatMap(s=>s.notes)),
    ],
    problems:commandAdvice(directory,command),
    verify() {
      if (services.some((s,i)=>sourceFile(directory,root,s.entry).file!==files[i])) {
        throw new SetupError('A service file changed during setup. Review a fresh preview. No file written.');
      }
    },
  };
}

function worktreeRoot(directory:string) {
  try {return gitRoot(directory);} catch {return undefined;} // Verification needs Git, but setup can be previewed without it.
}

/** Reads NAME=FILE:PORT, or NAME=FILE.py:PORT:wsgi|asgi:APP[:VENV], in the order a request travels. */
export function explicitServices(location:Location,flags:string[],watch:string[],command:string[]|undefined) {
  const {directory}=location;
  const root=worktreeRoot(directory);
  if (!command?.[0] || command.some(word=>/\p{Cc}/u.test(word))) throw new SetupError('Put the test command after --, such as -- node --test checkout.test.mjs. No file written.');
  const services:Service[]=[];
  const names:string[]=[];
  flags.forEach((flag,i)=>{
    const [,name,path,port,type,app,venv]=/^([^=]*)=([^:]+):([^:]+)(?::([^:]*):([^:]*)(?::([^:]+))?)?$/.exec(flag)??[];
    if (name===undefined || !path) throw new SetupError(`Service ${i+1}: use NAME=FILE:PORT, or NAME=FILE.py:PORT:wsgi:app for Python, with a relative path. No file written.`);
    if (!serviceName.test(name)) throw new SetupError(`Service ${i+1}: use a name of up to 48 lowercase letters, digits, underscores or hyphens, starting with a letter. No file written.`);
    if (names.includes(name)) throw new SetupError(`Service ${i+1}: choose a different name for each service. No file written.`);
    try {
      if (!/^[1-9]\d{0,4}$/.test(port!) || Number(port)>65535) throw new SetupError('Port must be an integer from 1 to 65535. No file written.');
      if (services.some(s=>s.port===Number(port))) throw new SetupError('Choose a different port for each service. No file written.');
      const {entry}=sourceFile(directory,root,path);
      if (services.some(s=>s.entry===entry)) throw new SetupError('That file is already in this check. No file written.');
      let python:Python|undefined;
      if (entry.endsWith('.py')) {
        if (type!=='wsgi' && type!=='asgi') throw new SetupError(type===undefined?'Add wsgi or asgi and the application name, such as api.py:3100:wsgi:app. No file written.':'The interface must be wsgi or asgi. No file written.');
        const found=pythonApplication(directory,pythonOwner(location,entry),type,app!);
        const environment=venv?pythonFolder(directory,venv):found.venv;
        python={...found.python,...(environment?{venv:environment}:{})};
      } else if (type!==undefined) throw new SetupError('An interface and application name are only for .py files. No file written.');
      services.push({entry,port:Number(port),...(python?{python}:{}),notes:entryNotes({entry,...(python?{python}:{})})});
      names.push(name);
    } catch (error) {
      throw error instanceof SetupError?new SetupError(`${name}: ${error.message}`):error;
    }
  });
  checkCommand(directory,command);
  const inputs=[...new Set([...watchedFiles(directory,existing(directory,command.slice(1))),...watchedFiles(directory,watch)])];
  return assemble(directory,root,services,names,command,inputs);
}

export async function guidedServices(location:Location,ask:(prompt:string)=>Promise<string|undefined>,
  {kind,manual=false,unrecognized,strict=false}:{kind?:'node'|'python'|undefined;manual?:boolean;unrecognized?:string|undefined;strict?:boolean}) {
  const {directory,item}=location;
  const root=worktreeRoot(directory);
  const services:Service[]=[];
  let typed:Suggestion|undefined;
  const label=(entry:string)=>entry.replace(/^(?:\.\.\/)+/,'');

  // At a terminal, explain a mistake and ask again. Piped answers stop instead of shifting to the next question.
  async function read<T>(prompt:string,parse:(value:string)=>T):Promise<T> {
    for (;;) {
      const value=await ask(prompt);
      if (value===undefined) throw new Ended('closed');
      try {return parse(value);}
      catch (error) {
        if (!(error instanceof SetupError) || !process.stdin.isTTY) throw error;
        console.log(`  ${error.message.replace(' No file written.','')}`);
      }
    }
  }

  function select(choices:Suggestion[],value:string):Suggestion {
    if (/^y(es)?$/i.test(value) && choices.length===1) return choices[0]!;
    if (/^\d+$/.test(value)) {
      const choice=choices[Number(value)-1];
      if (!choice) throw new SetupError('Choose a listed number or type a file path. No file written.');
      return choice;
    }
    if (/^y(es)?$/i.test(value)) throw new SetupError('Type its number or file path. No file written.');
    const {entry}=sourceFile(directory,root,value);
    if (services.some(s=>s.entry===entry)) throw new SetupError('That file is already in this check. No file written.');
    return choices.find(c=>c.entry===entry)??{entry,notes:[]};
  }

  async function askPython(entry:string):Promise<{python:Python;venv:string|null}> {
    const owner=pythonOwner(location,entry);
    const {frameworks}=owner.item;
    const likely=/(?:^|\/)asgi\.py$/.test(entry) || (frameworks.includes('FastAPI') && !frameworks.includes('Flask'))?'asgi':'wsgi';
    const type:Python['interface']=await read(`Python interface, wsgi or asgi [${likely}]: `,value=>{
      const answer=value.toLowerCase()||likely;
      if (answer!=='wsgi' && answer!=='asgi') throw new SetupError('Choose wsgi (Flask, Django) or asgi (FastAPI). No file written.');
      return answer;
    });
    return read('Application name inside that file [app]: ',value=>pythonApplication(directory,owner,type,value||'app'));
  }

  async function add(choice:Suggestion) {
    let python:Python|undefined;
    if (choice.entry.endsWith('.py')) {
      const selected=choice.python?{python:choice.python,venv:choice.venv}:await askPython(choice.entry);
      const venv=selected.venv??await read(`Virtual environment folder (Enter to use ${systemPython} on PATH): `,value=>
        !value || none.test(value)?undefined:pythonFolder(directory,value));
      python={...selected.python,...(venv?{venv}:{})};
    }
    let free=3100;
    while (services.some(s=>s.port===free)) free++;
    const purpose=!services.length?'your test calls':services.length===1?`${label(services[0]!.entry)} calls`:`for ${label(choice.entry)}`;
    const port=await read(`Port ${purpose} [${free}]: `,value=>{
      const chosen=value||String(free);
      if (!/^[1-9]\d{0,4}$/.test(chosen) || Number(chosen)>65535) throw new SetupError('Port must be an integer from 1 to 65535. No file written.');
      if (services.some(s=>s.port===Number(chosen))) throw new SetupError('Choose a different port for each service. No file written.');
      return Number(chosen);
    });
    const service={entry:choice.entry,port,...(python?{python}:{})};
    services.push({...service,notes:[...choice.notes,...entryNotes(service)]});
  }

  const list=(choices:Suggestion[])=>choices.forEach((c,i)=>console.log(`  ${i+1}. ${c.entry}`));
  const pytest=(venv?:string|null)=>[venv?venvPython(venv):systemPython,'-m','pytest','-q'];

  async function collect() {
    if (manual) typed=await read('File that starts your server, such as server.mjs or api.py: ',value=>{
      if (!value) throw new Ended();
      return select([],value);
    });
    const language=kind??(typed?.entry.endsWith('.py')?'python':'node');
    const script=discover(directory,item.packageManager).config.checks.default.command;
    const tests=testFiles(directory);
    const suggested=language==='python'?pytest(item.python?.venv):
      script.join(' ')==='node --test' && tests.length===1?[...script,tests[0]!]:script;
    console.log('\nWhich command runs your test?');
    if (language==='node' && script[0]!=='node') console.log('  This one comes from package.json. Check that it does not start its own copy of the service.');
    let command=await read(`Test command [${shown(suggested)}]: `,value=>checkCommand(directory,value?splitCommand(value):suggested));

    const named=watchedFiles(directory,existing(directory,command.slice(1)));
    console.log('\nWatch other files for edits during the run? Service files are included. Add tests, data and settings.');
    const inputs=await read(named.length?`Files, separated by commas [${named.join(', ')}]: `:'Files, separated by commas (Enter to skip): ',value=>
      value?watchedFiles(directory,value.split(',').map(name=>name.trim()).filter(Boolean)):named);

    if (typed) await add(typed);
    else {
      const choices=suggestions(directory,directory,item,kind);
      console.log('\nWhich server does your test call first?');
      list(choices);
      const fallback=strict && choices.length>1?undefined:choices[0];
      await add(await read(`Number or file path${fallback?` [${fallback.entry}]`:''}: `,value=>{
        if (value) return select(choices,value);
        if (fallback) return fallback;
        if (choices.length) throw new Ended();
        throw new SetupError('No matching application entry. Type the file that starts your server, or review wrongtree discover. No file written.');
      }));
    }
    for (;;) {
      const data=location.data??=inventory();
      const others=data.report.projects.flatMap(p=>{
        const folder=join(data.root,p.path);
        const node=p.recommendations.some(r=>r.template==='node');
        return folder===directory?[]:suggestions(directory,folder,p).filter(s=>s.python||node);
      });
      const choices=[...suggestions(directory,directory,item),...others]
        .filter(c=>!services.some(s=>s.entry===c.entry)).slice(0,12);
      const caller=label(services.at(-1)!.entry);
      console.log(services.length===1?`\nWhich local server does ${caller} call next, such as an API?`:
        `\nWhich other local server does your test depend on, such as one ${caller} calls?`);
      list(choices);
      const choice=await read('Number or file path (Enter for none): ',value=>!value||none.test(value)?undefined:select(choices,value));
      if (!choice) break;
      await add(choice);
    }
    // The environment may have been chosen after the suggested command was accepted.
    if (command===suggested && language==='python') command=pytest(services[0]!.python?.venv);
    return {command,inputs};
  }

  let answers:Awaited<ReturnType<typeof collect>>;
  try {answers=await collect();}
  catch (error) {
    if (error instanceof Ended && unrecognized && !typed && !error.message) throw new SetupError(unrecognized);
    if (error instanceof Ended) return undefined;
    throw error;
  }
  const {command,inputs}=answers;
  const names=serviceNames(services.map(s=>s.entry));
  const {config,confirm,problems,verify}=assemble(directory,root,services,names,command,inputs);
  const width=Math.max(...names.map(name=>name.length));
  const summary=['','Review your check','',`  ${shown(command)}`,
    ...services.map((s,i)=>`    → ${names[i]!.padEnd(width)}  http://127.0.0.1:${s.port}  ${s.entry}`),'',
    `WrongTree starts ${services.length===1?'this service':`these ${services.length} services`} from this worktree. It doesn't change URLs in your code, so confirm:`,
    ...confirm.map(note=>`- ${note}`),...(problems.length?['','Fix this first:',...problems.map(note=>`- ${note}`)]:[]),''];
  return {config,summary,verify};
}
