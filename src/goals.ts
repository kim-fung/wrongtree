import { SetupError } from './config.js';
import type { Starter } from './guidance.js';
import type { Inventory } from './inventory.js';

export const goals = [
  {name:'service', description:'Check the identity of a running local service. No test runs.'},
  {name:'tests', description:'Start a managed HTTP service and observe requests from a test.'},
  {name:'browser', description:'Check a visible result after a click and trace the API request.'},
  {name:'pair', description:'Explore possible frontend and API connections before choosing a check.'},
] as const;
type Goal = typeof goals[number]['name'] | 'help';

export function parseGoal(value:string):Goal {
  const choice=goals.find(g=>g.name===value);
  if (choice) return choice.name;
  if (value==='help') return value;
  throw new SetupError('Choose --goal service, tests, browser, pair or help. No file written.');
}

// Only render commands that can be pasted unchanged into common shells.
export function command(args:string[]) {
  if (args.every(arg=>/^[a-zA-Z0-9_./-]+$/.test(arg))) return args.join(' ');
  return `Pass as separate arguments (no shell): ${JSON.stringify(args)}`;
}

export function goalPlan({report}:Inventory,goal:Goal,path?:string) {
  const projects=report.projects.filter(p=>path===undefined || p.path===path);
  if (!projects.length) throw new SetupError('Choose an exact project path from wrongtree discover.');
  const notes=[...report.notes];
  if (!report.git) notes.push('Check Git access and use a Git worktree before verification.');
  const options=goals.map(g=>({...g,preview:['wrongtree','init','--goal',g.name,
    ...(path===undefined?[]:['--project',path]),'--dry-run','--json']}));
  const pairs=report.relationships.pairs.filter(p=>path===undefined || p.web===path || p.api===path);
  const choices:{project:string;template:Starter;reason:string;needs:string[];preview:string[]}[]=[];
  function add(project:string,template:Starter,reason:string,needs:string[]) {
    choices.push({project,template,reason,needs,preview:['wrongtree','init','--project',project,'--template',template,'--dry-run','--json']});
  }
  if (goal==='help') notes.push(`Choose a goal: ${command(['wrongtree','init','--goal','help',...(path===undefined?[]:['--project',path]),'--interactive'])}`);
  else if (goal==='pair') {
    notes.push('Metadata suggests possible connections only. Confirm the web origin, API URL, proxy and ports yourself. No combined configuration will be written. To run both from one check, use wrongtree init --interactive.');
    if (!pairs.length) notes.push('No matching pair found. Review wrongtree discover and check each service separately with wrongtree init --goal service --dry-run.');
    if (report.relationships.truncated) notes.push('Discovery stopped at 16 possible pairs. Other connections may be missing.');
    for (const p of report.projects) {
      const web=pairs.some(pair=>pair.web===p.path), api=pairs.some(pair=>pair.api===p.path);
      if (!web && !api) continue;
      if (p.configured) notes.push(`${p.path}: review wrongtree doctor --all in this folder.`);
      for (const r of p.recommendations) {
        if (r.template==='browser'?web:api) add(p.path,r.template,r.reason,r.needs);
      }
    }
  } else {
    for (const p of projects) {
      if (p.configured) {
        notes.push(`${p.path}: wrongtree.json already exists. Run wrongtree doctor --all in that folder. No overwrite.`);
        continue;
      }
      if (goal==='service') add(p.path,'existing','Use a service you already started.',
        ['Confirm the port and read-only marker path','Obtain the expected build ID independently and check the Git revision']);
      if (goal==='browser') add(p.path,'browser','Confirm this folder owns the browser check.',
        ['Running web and API services','Playwright and labeled responses','API request history','Approved click and visible result']);
      if (goal==='tests') {
        const managed=p.recommendations.filter(r=>r.mode==='run');
        for (const r of managed) add(p.path,r.template,r.reason,r.needs);
        if (!managed.length) notes.push(`${p.path}: no recommended managed HTTP entry (role: ${p.classification.role}).`,...p.notes);
      }
    }
    if (goal==='tests') notes.push('Filenames cannot confirm an HTTP launcher. Check the entry, build, environment and test command before running project code.');
    if (!choices.length && projects.some(p=>!p.configured)) notes.push('Inspect wrongtree discover. Choose the consuming application, or preview a running service with wrongtree init --goal service --dry-run.');
    if (choices.length>1) notes.push('Choose a preview below. Use --project for the exact folder and --template for the launcher if needed.');
  }
  return {schemaVersion:1,mode:'goal',goal,dryRun:true,verified:false,wouldCreate:false,notes,choices,
    ...(goal==='help'?{goals:options}:{}),...(goal==='pair'?{pairs,truncated:report.relationships.truncated}:{})};
}

export function describeGoal(plan:ReturnType<typeof goalPlan>) {
  const lines=['Setup guidance only. Nothing written or verified.',...plan.notes];
  for (const g of plan.goals??[]) lines.push(`${g.name}: ${g.description}`,`  ${command(g.preview.slice(0,-1))}`);
  for (const pair of plan.pairs??[]) lines.push(`Possible: ${pair.web} → ${pair.api}`);
  plan.choices.forEach((c,i)=>lines.push(`${i+1}. ${c.project} — ${c.template}: ${c.reason}`,
    `  Needs: ${c.needs.join('; ')}`,`  ${command(c.preview.slice(0,-1))}`));
  return lines.join('\n');
}
