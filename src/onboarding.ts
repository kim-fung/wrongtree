import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { createConfig, initialize, SetupError } from './config.js';
import { occupied } from './discovery.js';
import { inspectLocal, inventory, localTarget, target, type Inventory } from './inventory.js';
import { guidedTemplate, template } from './onboarding-templates.js';
import { pythonStarter, selectPython, PythonSelectionError } from './python-onboarding.js';
import type { Starter } from './guidance.js';
import { command, describeGoal, goalPlan, goals, parseGoal } from './goals.js';

type Project=Inventory['report']['projects'][number];
type Draft={config:object;notes:string[];missing:string[]};
type Options={requested?:string;goal?:string;path?:string;settings:string[];interactive:boolean;dryRun:boolean;json:boolean};

function starter(value:string):Starter {
  if (value==='node'||value==='python'||value==='existing'||value==='browser') return value;
  throw new SetupError('Choose --template node, python, existing or browser.');
}

function parse(settings:string[]) {
  const values:Record<string,string>=Object.create(null);
  for (const setting of settings) {
    const i=setting.indexOf('=');
    const key=setting.slice(0,i);
    if (i<=0 || !/^[a-z][A-Za-z]*$/.test(key) || Object.hasOwn(values,key)) {
      throw new SetupError('Use --set key=value once per field. No file written.');
    }
    values[key]=setting.slice(i+1);
  }
  return values;
}

function locate(path?:string,snapshot?:Inventory) {
  if (path===undefined) {
    const directory=realpathSync.native(process.cwd());
    return {directory,item:inspectLocal(directory),data:undefined};
  }
  const data=snapshot??inventory();
  const item=data.report.projects.find(p=>p.path===path);
  if (!item) throw new SetupError('Choose an exact project path from wrongtree discover.');
  const directory=join(data.root,item.path);
  if (realpathSync.native(directory)!==directory) throw new SetupError('Project location changed. Run discovery again.');
  return {directory,item,data};
}

function entries(item:Project,kind:Starter) {
  if (kind==='node') return item.entries;
  if (kind==='python') return (item.python?.candidates??[]).map(c=>`${c.entry} (${c.interface}, ${c.app})`);
  return [];
}

function choose(value:string,length:number) {
  if (!/^[1-9]\d*$/.test(value) || Number(value)>length) throw new SetupError('Invalid selection. Choose a listed number. No file written.');
  return Number(value)-1;
}

function managed(location:ReturnType<typeof locate>,kind:'node'|'python',values:Record<string,string>):Draft {
  const keys=kind==='python'?['candidate','apiPort','framework','entry','app']:['candidate','apiPort'];
  if (Object.keys(values).some(k=>!keys.includes(k))) throw new SetupError(`Supported ${kind} settings: ${keys.join(', ')}.`);
  const {item,directory}=location;
  let python=item.python;
  if (kind==='python' && (values.framework!==undefined || values.entry!==undefined || values.app!==undefined)) {
    if (values.entry!==undefined && values.candidate!==undefined) throw new SetupError('Choose either entry or candidate. No file written.');
    try { python=selectPython(directory,item.frameworks,item.testRunners,values); }
    catch (error) {
      throw new SetupError(error instanceof PythonSelectionError?error.message:'Could not inspect this Python selection. No file written.');
    }
  }
  const candidates=entries({...item,python},kind);
  if (!candidates.length && kind==='python') throw new SetupError('No supported Python entry found. Use --set framework=NAME --set entry=PATH.py (NAME: fastapi, flask or django).');
  if (!candidates.length) throw new SetupError(`No supported ${kind} entry found. Review wrongtree discover or configure the entry manually.`);
  const index=choose(values.candidate??'1',candidates.length);
  const port=values.apiPort??'3100';
  if (!/^[1-9]\d{0,4}$/.test(port)||Number(port)>65535) throw new SetupError('Port must be an integer from 1 to 65535. No file written.');
  const missing=candidates.length>1 && values.candidate===undefined?['candidate']:[];
  const notes=missing.length?['Preview only. Choose a listed entry with --set candidate=NUMBER.',...candidates.map((c,i)=>`${i+1}. ${c}`)]:[];
  if (kind==='python') {
    const draft=pythonStarter(python!,index,Number(port));
    if (values.framework) notes.push(`Using your ${values.framework} selection. Check the interface and environment before running.`);
    return {config:draft.config,notes:[...notes,...draft.notes],missing};
  }
  const {preview}=location.data?target(location.data,location.item.path):localTarget();
  notes.push(...location.item.classification.notes);
  const api=preview.config.services.api;
  api.entry=candidates[index]!;
  api.port=Number(port);
  for (const note of preview.notes) {
    if (note.startsWith('More than one possible entry.')) {
      if (missing.length) notes.push(`For this preview: ${note}`);
      continue;
    }
    if (note.startsWith('Port 3100') || note.startsWith('TypeScript detected.') || note.startsWith('Confirm that ')) continue;
    notes.push(note);
  }
  if (/\.[cm]?ts$/.test(api.entry)) notes.push('TypeScript detected. Confirm Node can run this entry with erasable types.');
  notes.push(`Confirm ${api.entry} listens on PORT and the test uses http://127.0.0.1:${port} with Node fetch.`);
  return {config:preview.config,notes,missing};
}

function guidance(kind:Starter) {
  if (kind==='existing') return 'Use an existing local service with a read-only marker. This check runs no test.';
  if (kind==='browser') return 'Requires Playwright, two running services, labeled responses and API request history. Review click side effects.';
  return 'Review the service and test command. A managed run executes project code. If your test goes through more than one service, add each one to services and to the check.';
}

async function guided(controller:AbortController,requested?:Starter,path?:string,goal?:ReturnType<typeof parseGoal>,dryRun=false) {
  const input=createInterface({input:process.stdin,output:process.stdout,crlfDelay:Infinity,signal:controller.signal});
  input.on('SIGINT',()=>controller.abort(130));
  const it=input[Symbol.asyncIterator]();
  async function ask(prompt:string) {
    input.setPrompt(prompt);input.prompt();
    const answer=await it.next();return answer.done?undefined:answer.value.trim();
  }
  try {
    let kind=requested;
    if (goal) {
      if (goal==='help') {
        console.log('What do you want to do?');
        goals.forEach((g,i)=>console.log(`${i+1}. ${g.name}: ${g.description}`));
        const answer=await ask('Goal number or name: ');
        if (!answer) return false;
        goal=goals.find(g=>g.name===answer)?.name??goals[choose(answer,goals.length)]!.name;
      }
      const data=inventory();
      const plan=goalPlan(data,goal,path);
      console.log(describeGoal(plan));
      if (goal==='pair' || !plan.choices.length) return;
      const single=plan.choices.length===1 && (path!==undefined || data.report.projects.length===1);
      const number=single?'1':await ask('Project and template number: ');
      if (!number) return false;
      const choice=plan.choices[choose(number,plan.choices.length)]!;
      path=choice.project;kind=choice.template;
    }
    if (!kind) {
      const projects=inventory().report.projects;
      const choices=projects.flatMap(p=>p.recommendations.map((r,i)=>({p,kind:r.template,rank:i}))).sort((a,b)=>a.rank-b.rank);
      if (!choices.length) throw new SetupError('No unconfigured candidate found. Try init --template existing --dry-run or wrongtree doctor --all.');
      console.log('Choose a project and template (no services will start):');
      choices.forEach(({p,kind},i)=>console.log(`  ${i+1}. ${p.path} — ${kind} ${entries(p,kind)[0]??''}`));
      const number=await ask('Project number [1]: ');
      if (number===undefined) return false;
      const choice=choices[choose(number||'1',choices.length)]!;
      path=choice.p.path;kind=choice.kind;
    }
    const location=locate(path);
    if (occupied(location.directory,'wrongtree.json')) throw new SetupError('Existing wrongtree.json will not be replaced. Try wrongtree doctor --all.');
    console.log(guidance(kind));
    let draft:Draft|undefined;
    const values:Record<string,string>={};
    if (kind==='browser'||kind==='existing') draft=await guidedTemplate(kind,ask);
    else {
      const candidates=entries(location.item,kind);
      if (!candidates.length) throw new SetupError('No matching application entry. Review wrongtree discover.');
      if (candidates.length>1) {
        candidates.forEach((name,i)=>console.log(`  ${i+1}. ${name}`));
        const number=await ask(goal?'Server entry number: ':'Server entry number [1]: ');
        if (number===undefined || (goal && !number)) return false;
        values.candidate=String(choose(number||'1',candidates.length)+1);
      }
      const port=await ask('API port [3100]: ');
      if (port===undefined) return false;
      values.apiPort=port||'3100';
      draft=managed(location,kind,values);
    }
    if (!draft || draft.missing.length) return false;
    for (const note of draft.notes) console.log(`- ${note}`);
    console.log(JSON.stringify(draft.config,null,2));
    if (dryRun) {console.log('Preview only. No file written.');return;}
    const destination=path===undefined?'wrongtree.json in the current folder':
      `${path==='.'?'':path+'/'}wrongtree.json relative to the ${location.data?.report.git?'Git root':'discovery root'}`;
    const consent=await ask(`Create ${destination}? [y/N] `);
    if (!consent||!/^y(es)?$/i.test(consent)||controller.signal.aborted) return false;
    const current=locate(path);
    if (current.directory!==location.directory || ((kind==='python'||kind==='node') &&
      JSON.stringify(managed(current,kind,values))!==JSON.stringify(draft))) {
      throw new SetupError('Project or starter changed during setup. Review a fresh preview. No file written.');
    }
    createConfig(location.directory,draft.config);
    console.log(`Created ${destination}. In that folder, run wrongtree doctor.`);
    return true;
  } finally {input.close();}
}

export async function onboarding(options:Options,controller:AbortController) {
  const {requested,path,settings,interactive,dryRun,json}=options;
  const goal=options.goal===undefined?undefined:parseGoal(options.goal);
  if (goal && (requested!==undefined || settings.length)) throw new SetupError('Use --goal separately from --template and --set.');
  const kind=requested===undefined?undefined:starter(requested);
  if (interactive) {
    const created=await guided(controller,kind,path,goal,dryRun);
    if (created===false) console.log('Cancelled. No file written.');
    return controller.signal.aborted?controller.signal.reason as number:0;
  }
  if (goal) {
    const data=inventory();
    const plan=goalPlan(data,goal,path);
    const choice=plan.choices.length===1 && goal!=='pair'?plan.choices[0]:undefined;
    if (!choice) {
      console.log(json?JSON.stringify(plan):describeGoal(plan));
      return 0;
    }
    const location=locate(choice.project,data);
    const selected=choice.template;
    const draft=selected==='existing'||selected==='browser'?template(selected):managed(location,selected,{});
    const file=choice.project==='.'?'wrongtree.json':`${choice.project}/wrongtree.json`;
    const next=['wrongtree','init','--goal',goal,'--project',choice.project,'--interactive'];
    const notes=[guidance(selected),...draft.notes];
    console.log(json?JSON.stringify({...plan,...draft,file,template:selected,next,notes:[...plan.notes,...notes]}):
      [describeGoal(plan),`${file} preview`,JSON.stringify(draft.config,null,2),...notes,`Review and confirm: ${command(next)}`].join('\n'));
    return 0;
  }
  const location=locate(path);
  const {directory,item,data}=location;
  if (!kind && item.python && !item.entries.length && !item.python.candidates.length && !item.recommendations.length) {
    throw new SetupError(item.classification.role==='library' ? 'This looks like a Python package. Choose the consuming application or specify its HTTP entry explicitly.' :
      'No supported Python entry was identified. Use init --template python --dry-run --set framework=NAME --set entry=PATH.py (NAME: fastapi, flask or django), or preview --template existing.');
  }
  const selected=kind??item.recommendations[0]?.template??'node';
  if (!kind && selected==='node' && item.externalStack && !item.recommendations.some(r=>r.template==='node')) {
    throw new SetupError('No managed Node entry found. Start a trusted service separately and preview init --template existing --dry-run.');
  }
  if (!kind && selected==='node' && item.classification.role==='workspace') {
    throw new SetupError('Choose a service in this workspace with init --project PATH or use init --interactive.');
  }
  if (!kind && selected==='node' && ['library','cli'].includes(item.classification.role)) {
    throw new SetupError('This package appears to be a library or CLI. Choose a consuming service or confirm its HTTP launcher with init --template node --dry-run.');
  }
  const file=path?`${path}/wrongtree.json`:'wrongtree.json';
  // Preserve the original default Node starter and its JSON contract.
  if (!kind && selected==='node' && (item.configured || item.entries.length<=1)) {
    const {preview}=data?target(data,item.path):localTarget();
    preview.notes.push(...item.classification.notes);
    if (!dryRun) {
      const result=initialize(directory,preview);
      console.log(json?JSON.stringify({schemaVersion:1,message:result.message}):[result.message,...result.notes.map(n=>`  - ${n}`)].join('\n'));
    } else {
      const next=preview.wouldCreate?'Create it: repeat the command without --dry-run':'Compare it with your existing configuration.';
      console.log(json?JSON.stringify({schemaVersion:1,dryRun:true,...preview,file}):
        [`${file} preview (nothing was written)`,'',JSON.stringify(preview.config,null,2),'',...preview.notes.map(n=>`  - ${n}`),next].join('\n'));
    }
    return 0;
  }
  const values=parse(settings);
  const draft=selected==='existing'||selected==='browser'?template(selected,values):managed(location,selected,values);
  const existing=occupied(directory,'wrongtree.json');
  const implicitPython=!kind && selected==='python';
  const wouldCreate=!existing && !draft.missing.length && !implicitPython;
  const notes=[guidance(selected),...draft.notes];
  if (implicitPython) notes.push('Confirm the inferred callable and choose --template python to write this starter.');
  if (existing) notes.push('wrongtree.json already exists. No file will be overwritten.');
  if (dryRun) {
    console.log(json?JSON.stringify({schemaVersion:1,dryRun:true,verified:false,file,template:selected,wouldCreate,...draft,notes}):
      [`${file} preview (nothing was written)`,JSON.stringify(draft.config,null,2),...notes,
      wouldCreate?'Create it: repeat the command without --dry-run.':existing?'Compare with the existing configuration.':`Review the ${selected} template with --interactive in the selected folder.`].join('\n'));
    return 0;
  }
  if (draft.missing.length) throw new SetupError(`Missing ${draft.missing.join(', ')}. Use init --template ${selected} --interactive or supply --set key=value. No file written.`);
  if (implicitPython) throw new SetupError('Confirm the inferred application with init --template python --dry-run or init --interactive. No file written.');
  if (realpathSync.native(directory)!==directory) throw new SetupError('Project location changed. No file written.');
  createConfig(directory,draft.config);
  const message=`Created ${file}. Review it and run wrongtree doctor in the selected directory.`;
  console.log(json?JSON.stringify({schemaVersion:1,message,template:selected,verified:false,notes}):[message,...notes].join('\n'));
  return 0;
}
