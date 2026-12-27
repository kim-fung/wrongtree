import { execFileSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { gitRoot, previewInit, SetupError } from './config.js';
import { pythonHints } from './python-onboarding.js';
import { recommend, relationships } from './guidance.js';
import { discover, occupied, type Absent, type ManagerHint } from './discovery.js';
import { detectStack } from './detectors.js';
import { ecosystems } from './ecosystems.js';
import { projectRole } from './project-role.js';
import { scanWorkspace, type Listings } from './workspaces.js';

const portable = (path: string) => path.split(sep).join('/') || '.';

function gitContext(folder: string) {
  let root: string;
  try { root = gitRoot(folder); }
  catch (error) {
    let ancestor = folder;
    while (!occupied(ancestor,'.git') && dirname(ancestor)!==ancestor) ancestor = dirname(ancestor);
    const outside = (error as {status?:number}).status === 128 && !occupied(ancestor,'.git');
    return {root: folder, worktrees: null, git: outside ? false : null};
  }
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
    const text = execFileSync('git',['worktree','list','--porcelain','-z'],{
      cwd: root, env, encoding:'utf8', stdio:'pipe', timeout:5000,
    });
    const worktrees = text.split('\0').filter(field => field.startsWith('worktree ')).length;
    return {root,worktrees: worktrees || null,git:true};
  } catch { return {root,worktrees:null,git:true}; }
}

function inspect(folder: string, path: string, listings: Listings, inherited?: ManagerHint) {
  const names = listings.get(folder);
  const absent: Absent = file => names !== undefined && !names.has(file.split('/')[0]!.toLowerCase());
  const {found,manifest,manager,overviewNotes,config,confidence} = discover(folder,inherited,absent);
  const stack = detectStack(folder,manifest,absent);
  const additional=ecosystems(folder,names);
  stack.languages.push(...additional.languages);
  stack.frameworks.push(...additional.frameworks);
  stack.evidence.push(...additional.evidence);
  stack.notes.push(...additional.notes);
  for (const name of found) {
    const language = /\.[cm]?ts$/.test(name) ? 'TypeScript' : 'JavaScript';
    if (!stack.languages.includes(language)) {
      stack.languages.push(language);
      stack.evidence.push({name:language,source:name});
    }
  }
  const entry = found[0] ?? null;
  const readiness = !entry ? 'manual' : /\.[cm]?ts$/.test(entry) ? 'typescript' : 'candidate';
  const python=stack.languages.includes('Python')?pythonHints(folder,stack.frameworks,stack.testRunners,stack.pythonDistribution):null;
  const webFrameworks=stack.frameworks.filter(name=>['FastAPI','Django','Flask'].includes(name));
  const packageOnly=stack.pythonDistribution && python && !python.candidates.length;
  // A package can carry frontend tooling or a separate JavaScript service.
  const roleSignals=packageOnly?stack.frameworks.filter(name=>!webFrameworks.includes(name)):stack.frameworks;
  const classification=projectRole(manifest,found,roleSignals,path);
  if (packageOnly) {
    if (!entry && classification.role==='unknown') {
      classification.role='library';
      classification.suppressManaged=true;
    }
    classification.notes.push('Python distribution metadata found without an application entry. Choose the consuming service or specify an HTTP entry explicitly.');
  }
  const warnings = [...stack.notes,...classification.notes];
  const markers = ['compose.yaml','compose.yml','docker-compose.yml','docker-compose.yaml',
    'uv.lock','poetry.lock','Pipfile.lock','requirements.txt','pyproject.toml'].filter(file=>{
    if (absent(file)) return false;
    try {return lstatSync(join(folder,file),{throwIfNoEntry:false})?.isFile();}
    catch {return false;}
  });
  if (markers.some(name=>name.includes('compose'))) warnings.push('Compose metadata found. Container runtime verification is unavailable.');
  const pythonStatus=!python?null:packageOnly?'package':!webFrameworks.length?'framework-missing':
    !python.candidates.length?'entry-missing':python.candidates.length>1?'ambiguous':'candidate';
  if (python && !packageOnly) {
    warnings.push(...python.notes);
    if (!webFrameworks.length) warnings.push('No supported Python web framework found in dependency metadata. A Python filename alone cannot identify the framework.');
    if (!python.candidates.length) warnings.push('From the project folder, preview with init --template python --dry-run --set framework=NAME --set entry=PATH.py (NAME: fastapi, flask or django). Alternatively configure a .py entry and python.interface (wsgi or asgi) manually.');
  }
  if (!entry && !python && !stack.frameworks.length && !additional.languages.length) warnings.push('No direct Node HTTP entry identified. Review the application launcher.');
  warnings.push(...overviewNotes);
  const project={
    path, configured: !absent('wrongtree.json') && occupied(folder,'wrongtree.json'),
    languages:stack.languages, frameworks:stack.frameworks, testRunners:stack.testRunners,
    evidence:stack.evidence, markers, packageManager:manager, entries:found, readiness,
    suggestion: entry ? {entry,confidence,port:config.services.api.port,portSource:'default',command:config.checks.default.command} : null,
    notes:warnings,python,pythonStatus,classification,
    ...(additional.languages.length || additional.frameworks.length?
      {externalStack:{languages:additional.languages,frameworks:additional.frameworks}}:{}),
  };
  const recommendations=recommend(project);
  if (classification.suppressManaged) {
    project.suggestion=null;
    project.readiness='manual';
  } else if ((recommendations.length || project.externalStack) && !recommendations.some(c=>c.template==='node') && project.suggestion) {
    project.suggestion=null;
    project.readiness='manual';
    warnings.push(project.externalStack?'The JavaScript file may be tooling. Confirm an HTTP server before selecting the Node template.':
      'This entry may start a browser bundle. Confirm an HTTP server before selecting the Node template.');
  }
  return {...project,recommendations};
}

export function inventory() {
  const current = realpathSync.native(process.cwd());
  const git = gitContext(current);
  const listings: Listings = new Map();
  const {root, folders, notes, workspace} = scanWorkspace(git.root,listings);
  if (git.git === null) notes.push('Git root unavailable. Check Git and repository access. Only the current folder was scanned.');
  if (git.git && git.worktrees === null) notes.push('Git worktree count unavailable.');
  if (current !== root && !folders.some(f=>f!==root && (current===f || current.startsWith(f+sep)))) {
    notes.push('The current subfolder is not a discovered project. Use init --dry-run from the service folder for a local preview.');
  }
  const base = inspect(root,'.',listings);
  const projects = [base];
  for (const folder of folders) {
    if (folder === root) continue;
    const path = portable(relative(root,folder));
    if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path)) { notes.push('Skipped a folder with control characters.'); continue; }
    projects.push(inspect(folder,path,listings,workspace ? base.packageManager : undefined));
  }
  // The root stays internal; reports contain only paths relative to that root.
  return {root, report:{schemaVersion:1, mode:'discovery', verified:false,
    git:git.git, worktrees:git.worktrees, workspace, projects, relationships:relationships(projects), notes}};
}

export type Inventory = ReturnType<typeof inventory>;

export function inspectLocal(directory:string) {
  return inspect(directory,'.',new Map());
}
export function describeInventory({report}: Inventory) {
  const scope = `${report.projects.length} project folder${report.projects.length===1?'':'s'}`;
  const trees = report.git ? ` · ${report.worktrees ?? 'unknown'} registered worktree${report.worktrees===1?'':'s'}` : '';
  const lines = ['WrongTree  /  Project discovery', scope+trees,
    'Read-only metadata. No application or test was run.'];
  for (const p of report.projects) {
    lines.push('', `${p.path}${p.configured ? '  [configured]' : ''}`);
    if (p.classification.role!=='unknown') lines.push(`  Likely role ${p.classification.role}`);
    if (p.languages.length) lines.push(`  Languages   ${p.languages.join(', ')}`);
    if (p.packageManager.signals.length) lines.push(`  Manager     ${p.packageManager.name ?? 'ambiguous'} (${p.packageManager.signals.join(', ')})`);
    if (p.markers.length) lines.push(`  Metadata    ${p.markers.join(', ')}`);
    if (p.frameworks.length) lines.push(`  Frameworks  ${p.frameworks.join(', ')}`);
    if (p.pythonStatus) lines.push(`  Python      ${p.pythonStatus} (unverified)`);
    for (const hint of p.evidence.filter(e=>['FastAPI','Django','Flask'].includes(e.name))) lines.push(`  Evidence    ${hint.name}: ${hint.source}`);
    if (p.testRunners.length) lines.push(`  Tests       ${p.testRunners.join(', ')}`);
    if (p.suggestion && p.recommendations.some(r=>r.template==='node')) lines.push(`  Candidate   ${p.suggestion.entry} (${p.suggestion.confidence}) · ${p.suggestion.command.join(' ')}`);
    if (p.python?.venv) lines.push(`  Python env  ${p.python.venv} (not started)`);
    for (const c of p.python?.candidates??[]) lines.push(`  Candidate   ${c.entry} · ${c.interface.toUpperCase()} · ${c.app}`);
    const first=p.recommendations[0];
    if (first) {
      lines.push(`  Suggested   ${first.mode} (${first.template}) · ${first.reason}`,`  Needs       ${first.needs.join('; ')}`);
      if (p.recommendations.length>1) lines.push(`  Also review ${p.recommendations.slice(1).map(r=>r.template).join(', ')}`);
    }
    for (const note of p.notes) lines.push(`  - ${note}`);
  }
  if (report.relationships.pairs.length) {
    lines.push('','Possible connections (confirm before configuring):');
    for (const pair of report.relationships.pairs) lines.push(`  ${pair.web} → ${pair.api}`);
    if (report.relationships.truncated) lines.push('  Showing the first 16 possible pairs.');
  }
  lines.push(...report.notes.map(n=>`- ${n}`));
  if (report.git === false) lines.push('A Git worktree is required to verify services.');
  const first=report.projects.find(p=>p.recommendations.length);
  if (first) {
    lines.push('', 'Choose a project: wrongtree init --interactive');
    if (/^[a-zA-Z0-9_./-]+$/.test(first.path) && !first.path.startsWith('-')) {
      lines.push(`Preview ${first.path}: ${first.recommendations[0]!.preview.slice(0,-1).join(' ')}`);
    }
  } else if (report.projects.some(p=>p.configured)) lines.push('', 'From a configured folder: wrongtree list');
  else lines.push('', 'Inspect a service folder or try wrongtree demo.');
  return lines.join('\n');
}

export function target(data: Inventory, path: string) {
  const item = data.report.projects.find(p=>p.path===path);
  if (!item) throw new SetupError('Choose an exact project path from wrongtree discover.');
  if (!item.entries.length) throw new SetupError('No Node server candidate in this project. Configure a supported Node entry manually.');
  const directory = join(data.root,item.path);
  if (realpathSync.native(directory) !== directory) throw new SetupError('Project location changed. Run discovery again.');
  const preview = previewInit(directory,item.packageManager);
  return {directory,preview};
}

export function localTarget() {
  const directory = realpathSync.native(process.cwd());
  let inherited: ManagerHint | undefined;
  // Resolve parent hints only for an actual member, never for an arbitrary ancestor.
  let root: string;
  try { root=gitRoot(directory); } catch { root=directory; }
  if (root!==directory && scanWorkspace(root).folders.includes(directory)) {
    inherited = discover(root).manager;
  }
  return {directory,preview:previewInit(directory,inherited)};
}
