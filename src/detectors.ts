import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { unknown, type Absent } from './discovery.js';
import { localIncludes } from './requirements.js';

type Group = 'languages' | 'frameworks' | 'testRunners';
type Stack = Record<Group, string[]> & {evidence: {name:string, source:string}[], notes:string[], pythonDistribution?:boolean};
type Rule = {name:string, group:Group, packages?:string[], files?:string[], command?:RegExp};

const configs = (base:string) => ['js','ts','mjs','mts','cjs','cts'].map(ext => `${base}.config.${ext}`);
const jsRules: Rule[] = [
  {group:'languages', name:'TypeScript', packages:['typescript'], files:['tsconfig.json']},
  {group:'frameworks', name:'Next.js', packages:['next'], files:configs('next')},
  {group:'frameworks', name:'React', packages:['react','react-dom']},
  {group:'frameworks', name:'Vite', packages:['vite'], files:configs('vite')},
  {group:'frameworks', name:'TanStack Start', packages:['@tanstack/react-start','@tanstack/solid-start']},
  {group:'frameworks', name:'Express', packages:['express']},
  {group:'frameworks', name:'Fastify', packages:['fastify']},
  {group:'frameworks', name:'NestJS', packages:['@nestjs/core','@nestjs/common'], files:['nest-cli.json']},
  {group:'frameworks', name:'Vue', packages:['vue'], files:configs('vue')},
  {group:'frameworks', name:'Nuxt', packages:['nuxt'], files:configs('nuxt')},
  {group:'frameworks', name:'SvelteKit', packages:['@sveltejs/kit']},
  {group:'frameworks', name:'Angular', packages:['@angular/core'], files:['angular.json']},
  {group:'testRunners', name:'Playwright', packages:['@playwright/test','playwright'], files:configs('playwright'), command:/^playwright\s+test(?:\s|$)/},
  {group:'testRunners', name:'Jest', packages:['jest'], files:[...configs('jest'),'jest.config.json'], command:/^jest(?:\s|$)/},
  {group:'testRunners', name:'Vitest', packages:['vitest'], files:configs('vitest'), command:/^vitest(?:\s|$)/},
  {group:'testRunners', name:'Cypress', packages:['cypress'], files:[...configs('cypress'),'cypress.json'], command:/^cypress\s+(?:run|open)(?:\s|$)/},
  {group:'testRunners', name:'node:test', command:/^node\s+--test(?:\s|$)/},
];

const pythonRules: Rule[] = [
  {group:'frameworks', name:'FastAPI', packages:['fastapi']},
  {group:'frameworks', name:'Django', packages:['django']},
  {group:'frameworks', name:'Flask', packages:['flask']},
  {group:'testRunners', name:'Pytest', packages:['pytest'], files:['pytest.ini','.pytest.ini','conftest.py']},
  {group:'testRunners', name:'Playwright', packages:['pytest-playwright']},
];

const maxBytes = 256 * 1024;

// Only literal names from these rules and allowlisted requirements includes reach the filesystem.
function inspect(folder:string, file:string, notes:string[], read = false, label = file, limit = maxBytes): string | undefined {
  const note = (text:string) => { if (!notes.includes(text)) notes.push(text); };
  const path = join(folder,file);
  try {
    const stat = lstatSync(path,{throwIfNoEntry:false});
    if (!stat) return;
    if (!stat.isFile() || stat.nlink !== 1) {
      note(`Ignored ${label}: expected a regular file without links.`);
      return;
    }
    if (!read) return file;
    if (stat.size > Math.min(limit,maxBytes)) {
      note(`Ignored ${label}: exceeds ${stat.size > maxBytes ? '256 KiB' : 'the include size limit'}.`);
      return;
    }
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const opened = fstatSync(fd);
      // On Windows Node 22.14 lstat may return dev=0 while fstat supplies the volume ID.
      const deviceKnown = process.platform !== 'win32' || stat.dev !== 0;
      if (!opened.isFile() || opened.nlink !== 1 || (deviceKnown && opened.dev !== stat.dev)
        || opened.ino !== stat.ino || opened.size !== stat.size) {
        note(`Ignored ${label}: metadata changed during discovery.`);
        return;
      }
      const buffer = Buffer.alloc(stat.size);
      if (readSync(fd,buffer,0,stat.size,0) !== stat.size) return;
      return buffer.toString('utf8').replace(/^\uFEFF/,'');
    } finally { closeSync(fd); }
  } catch { note(`Could not inspect ${label}.`); }
}

// A limited declaration scanner. Never resolve URLs, markers or package paths.
function pythonPackages(text:string, toml:boolean): Set<string> {
  const names = new Set<string>();
  function add(value:string) {
    const name = /^\s*([\w.-]+)(?=\s*(?:$|[\[<>=!~;@#]))/.exec(value)?.[1];
    if (name) names.add(name.toLowerCase());
  }
  let section = '';
  let inList = false;
  for (const line of text.split(/\r?\n/)) {
    if (!toml) { add(line); continue; }
    // Stop at multiline strings rather than interpreting prose as declarations.
    const code = line.replace(/#.*$/,'').trim();
    if (/'''|"""/.test(code)) break;
    if (code.startsWith('[')) {
      section = /^\[([\w.-]{1,256})\]$/.exec(code)?.[1] ?? '';
      if (section === 'tool.pytest.ini_options' || section === 'tool.pytest') names.add('pytest');
      inList = false;
      continue;
    }
    if (/^tool\.poetry\.(?:group\.[\w-]+\.|dev-)?dependencies$/.test(section)) {
      const key = /^['"]?([\w.-]+)['"]?\s*=/.exec(code)?.[1];
      if (key) add(key);
      continue;
    }
    const list = section === 'project' ? /^dependencies\s*=\s*\[/ :
      section === 'project.optional-dependencies' || section === 'dependency-groups' ? /^['"]?[\w.-]+['"]?\s*=\s*\[/ :
      section === 'tool.uv' ? /^dev-dependencies\s*=\s*\[/ : undefined;
    if (!inList && !list?.test(code)) continue;
    for (const match of code.matchAll(/"([^"\\]*)"|'([^'\\]*)'/g)) add(match[1] ?? match[2]!);
    inList = !code.endsWith(']');
  }
  return names;
}

// Packaging metadata meant for publication, not proof that the project is only a library.
function isDistribution(text:string): boolean {
  const seen = new Set<string>();
  let section = '';
  let list = '';
  for (const line of text.split(/\r?\n/)) {
    const code = line.replace(/#.*$/,'').trim();
    if (/'''|"""/.test(code)) {
      if (section === 'project') return false;
      break;
    }
    if (!list && code.startsWith('[')) {
      section = /^\[([\w.-]{1,256})\]$/.exec(code)?.[1] ?? '';
      continue;
    }
    const pair = list ? undefined : /^['"]?([\w.-]+)['"]?\s*=\s*(.*)$/.exec(code);
    const key = list || pair?.[1];
    const value = pair ? pair[2]! : code;
    if (!key) continue;
    if (list || value.startsWith('[')) {
      if (section === 'project' && (key === 'dynamic' || key === 'classifiers')) {
        for (const match of value.matchAll(/"([^"\\]*)"|'([^'\\]*)'/g)) {
          const item = match[1] ?? match[2]!;
          if (key === 'dynamic') { if (item === 'version') seen.add('version'); }
          else if (/^Private\s*::/i.test(item)) return false;
          else if (item.includes('::')) seen.add('published');
        }
      }
      list = value.endsWith(']') ? '' : key;
      continue;
    }
    // Comment removal can cut a URL at its fragment, so urls only need an opening quote.
    if (section === 'project.urls' && /^['"][^'"\s]/.test(value)) seen.add('published');
    if (!/^(?:"[^"\\\s]+"|'[^'\s]+')$/.test(value)) continue;
    if (section === 'project' && (key === 'name' || key === 'version')) seen.add(key);
    if (section === 'build-system' && key === 'build-backend') seen.add('backend');
  }
  return ['name','version','backend','published'].every(key => seen.has(key));
}

function field(value:unknown, key:string):unknown {
  if (value && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value,key)) {
    return (value as Record<string,unknown>)[key];
  }
}

// The caller supplies a canonical absolute folder and its already parsed package.json.
export function detectStack(folder:string, manifest:Record<string,unknown>, absent: Absent = unknown): Stack {
  const result: Stack = {languages:[], frameworks:[], testRunners:[], evidence:[], notes:[]};
  function record(group:Group, name:string, source:string) {
    if (result[group].includes(name)) return;
    result[group].push(name);
    result.evidence.push({name,source});
  }
  const exists = (file:string) => !absent(file) && inspect(folder,file,result.notes) !== undefined;
  const script = field(manifest.scripts,'test');
  // Recognize the common build-then-test form without parsing shell expressions
  // or forwarding flags/arguments from the manifest to the generated command.
  const command = typeof script === 'string' && script.length <= 4096
    ? script.trim().replace(/^(?:npm|pnpm|yarn|bun)\s+run\s+build(?:\s+--silent)?\s*&&\s*/, '') : '';
  const sections = ['dependencies','devDependencies','peerDependencies','optionalDependencies'];
  const packageFields = [...sections,'name','scripts','main','type','workspaces'];
  if (packageFields.some(key => Object.hasOwn(manifest,key)) || exists('package.json')) {
    record('languages','JavaScript','package.json');
  }
  for (const rule of jsRules) {
    const dependency = rule.packages?.find(pkg => sections.some(key => typeof field(manifest[key],pkg) === 'string'));
    const source = dependency ? `package.json: ${dependency}` : rule.command?.test(command) ? 'package.json: scripts.test' : rule.files?.find(exists);
    if (!source) continue;
    if (/\.[cm]?ts$/.test(source)) record('languages','TypeScript',source);
    if (!result.languages.length && rule.group !== 'languages') record('languages','JavaScript',source);
    record(rule.group,rule.name,source);
  }

  const metadata = new Map<string,Set<string>>();
  const requirements = ['requirements.txt','requirements-dev.txt','requirements-test.txt'];
  const roots: {file:string, text:string}[] = [];
  for (const file of ['pyproject.toml',...requirements]) {
    if (absent(file)) continue;
    const text = inspect(folder,file,result.notes,true);
    if (text === undefined) continue;
    record('languages','Python',file);
    metadata.set(file,pythonPackages(text,file === 'pyproject.toml'));
    if (file !== 'pyproject.toml') roots.push({file,text});
    else if (isDistribution(text)) result.pythonDistribution = true;
  }
  const read = (file:string, label:string, limit:number) => absent(file) ? undefined
    : inspect(folder,file,result.notes,true,label,limit);
  for (const {label,text} of localIncludes(folder,roots,requirements,read,result.notes)) {
    const names = metadata.get(label) ?? new Set<string>();
    for (const name of pythonPackages(text,false)) names.add(name);
    metadata.set(label,names);
  }
  const marker = ['setup.py','Pipfile','main.py','app.py','api.py','__init__.py','wsgi.py','asgi.py','manage.py'].find(exists);
  if (marker) record('languages','Python',marker);
  for (const rule of pythonRules) {
    const source = [...metadata].find(([,names]) => rule.packages?.some(pkg => names.has(pkg)))?.[0] ?? rule.files?.find(exists);
    if (!source) continue;
    record('languages','Python',source);
    record(rule.group,rule.name,source);
  }
  return result;
}
