import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, statSync, type Stats } from 'node:fs';
import { basename, join } from 'node:path';

export type PythonCandidate = {entry:string, interface:'wsgi'|'asgi', app:string};

const rootEntryLimit = 2000;
const packageLimit = 100;
const candidateLimit = 20;
const identifier = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

// Most conventional first. FastAPI names follow the lookup order of its own CLI.
const fastapi = ['main.py','app.py','api.py','app/main.py','app/app.py','app/api.py','asgi.py','src/main.py','src/app.py'];
const flask = ['app.py','wsgi.py','main.py','run.py','app/app.py','app/main.py','src/app.py','src/main.py'];
// app/api/main.py is left out: it usually collects routers instead of exporting an application.
const nested = ['src/interfaces/main.py','src/api/main.py','src/app/main.py','src/server/main.py',
  'src/interfaces/app.py','src/api/app.py','src/app/app.py','src/server/app.py','api/main.py','server/main.py'];

const skipped = new Set(['node_modules','site-packages','__pycache__','__pypackages__','venv','virtualenv','env',
  'dist','build','out','target','coverage','vendor']);
const notProjectModules = new Set(['setup','conftest','manage','test','tests','config','settings','docs']);

const procfileLimit = 16 * 1024;
const commandLimit = 1000;
const callable = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const factory = /^(?:create|make|build|get)_|factory$/i;
const flagValue = /^(?:-|(?:[\w.:*]|\$(?:PORT|WEB_CONCURRENCY)(?!\w)|\$\{(?:PORT|WEB_CONCURRENCY)(?::-\d{1,5})?\})(?:[\w.:*-]|\$(?:PORT|WEB_CONCURRENCY)(?!\w)|\$\{(?:PORT|WEB_CONCURRENCY)(?::-\d{1,5})?\})*)$/;
// Only flags that cannot change which application is loaded, or from where.
const launchers = {
  gunicorn:{
    switches:['--preload','--reload','--capture-output'],
    values:['-b','--bind','-w','--workers','-k','--worker-class','--threads','-t','--timeout','--graceful-timeout',
      '--keep-alive','--max-requests','--max-requests-jitter','--log-level','--access-logfile','--error-logfile','--log-file'],
  },
  uvicorn:{
    switches:['--reload','--proxy-headers','--no-proxy-headers','--access-log','--no-access-log'],
    values:['--host','--port','--workers','--log-level','--loop','--http','--forwarded-allow-ips','--timeout-keep-alive'],
  },
};
const workers: Record<string,'wsgi'|'asgi'> = {sync:'wsgi',gthread:'wsgi',gevent:'wsgi',eventlet:'wsgi',
  'uvicorn.workers.UvicornWorker':'asgi','uvicorn.workers.UvicornH11Worker':'asgi','uvicorn_worker.UvicornWorker':'asgi'};

type Launcher = {path:string, interface:'wsgi'|'asgi', app:string};

/** Returns a fixed reason when unsupported. Never include command text in it. */
function parseLauncher(text:string): Launcher | string | undefined {
  const lines = text.split(/\r?\n/).filter(line => /^web[ \t]*:/.test(line));
  if (!lines.length) return;
  if (lines.length > 1) return 'there is more than one web process';
  const command = lines[0]!.slice(lines[0]!.indexOf(':') + 1).trim();
  const unsupported = 'only a direct gunicorn or uvicorn command with common flags is supported';
  if (command.length > commandLimit) return unsupported;
  const words = command.split(/[ \t]+/);
  if (/^python3?$/.test(words[0]!) && words[1] === '-m') words.splice(0,2);
  const server = words.shift();
  if (server !== 'gunicorn' && server !== 'uvicorn') return unsupported;
  const {switches,values} = launchers[server];
  let kind: 'wsgi'|'asgi' = server === 'uvicorn' ? 'asgi' : 'wsgi';
  let target: string | undefined;
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (!word.startsWith('-')) {
      if (target !== undefined) return unsupported;
      target = word;
      continue;
    }
    if (switches.includes(word)) continue;
    const equals = word.startsWith('--') ? word.indexOf('=') : -1;
    const flag = equals < 0 ? word : word.slice(0,equals);
    const value = equals < 0 ? words[++i] : word.slice(equals + 1);
    if (!values.includes(flag) || value === undefined || !flagValue.test(value)) return unsupported;
    if (flag === '-k' || flag === '--worker-class') {
      if (!Object.hasOwn(workers,value)) return unsupported;
      kind = workers[value]!;
    }
  }
  const parts = target?.split(':') ?? [];
  const names = parts[0]?.split('.') ?? [];
  if (parts.length !== 2 || names.length > 8 || !names.every(name => identifier.test(name)) || !callable.test(parts[1]!)) {
    return 'it does not name one module:callable';
  }
  if (factory.test(parts[1]!)) return 'it appears to name an application factory, and a module-level instance is needed';
  return {path:names.join('/'),interface:kind,app:parts[1]!};
}

/** Looks at file names and metadata, plus the web line of a small Procfile. Never opens source files or starts Python. */
export function pythonHints(directory:string, frameworks:string[], runners:string[], distribution=false):
  {candidates:PythonCandidate[], venv:string|null, notes:string[]} {
  return discover(directory,frameworks,runners,undefined,distribution);
}

const supported = ['FastAPI','Flask','Django'];
export class PythonSelectionError extends Error {}
const device = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export function selectPython(directory:string, frameworks:string[], runners:string[], values:Record<string,string>): ReturnType<typeof pythonHints> {
  const {framework,entry,app} = values;
  const selected = framework === undefined ? supported.filter(name => frameworks.includes(name))
    : supported.filter(name => name.toLowerCase() === framework);
  if (framework !== undefined && !selected.length) throw new PythonSelectionError('Set framework to fastapi, flask or django.');
  if (entry === undefined) {
    if (app !== undefined) throw new PythonSelectionError('Set entry when specifying app.');
    return pythonHints(directory,selected,runners);
  }
  if (selected.length !== 1) throw new PythonSelectionError('Specify framework when the Python framework is missing or ambiguous.');
  const parts = validateSelection(entry,app);
  const django = selected[0] === 'Django';
  const asgi = selected[0] === 'FastAPI' || (django && parts.at(-1) === 'asgi');
  return discover(directory,selected,runners,{entry,interface:asgi ? 'asgi' : 'wsgi',app:app ?? (django ? 'application' : 'app')});
}

function validateSelection(entry:string, app?:string): string[] {
  // Require a bounded relative module path before inspecting any component.
  const parts = entry.slice(0,-3).split('/');
  if (!entry.endsWith('.py') || parts.length > 8 || parts.some(name => !identifier.test(name) || device.test(name))) {
    throw new PythonSelectionError('Set entry to a relative .py module path with forward slashes.');
  }
  if (app !== undefined && (!callable.test(app) || factory.test(app))) throw new PythonSelectionError('Set app to a single ready application name.');
  return parts;
}

/** A person chose the interface and callable, so no framework evidence is needed. */
export function manualPython(directory:string, runners:string[], candidate:PythonCandidate): ReturnType<typeof pythonHints> {
  validateSelection(candidate.entry,candidate.app);
  return discover(directory,[],runners,candidate);
}

function discover(directory:string, frameworks:string[], runners:string[], explicit?:PythonCandidate, distribution=false): ReturnType<typeof pythonHints> {
  const candidates: PythonCandidate[] = [];
  const notes: string[] = [];
  const uses = (name:string) => frameworks.includes(name);
  if (!explicit && !uses('Django') && !uses('FastAPI') && !uses('Flask')) return {candidates,venv:null,notes};

  const seen = new Map<string,Stats|undefined>();
  const note = (text:string) => { if (!notes.includes(text)) notes.push(text); };

  // Checks every component, so a linked parent folder is not followed either.
  function local(path:string): Stats | undefined {
    if (seen.has(path)) return seen.get(path);
    const slash = path.lastIndexOf('/');
    let stat: Stats | undefined;
    if (slash < 0 || local(path.slice(0,slash))?.isDirectory()) {
      try { stat = lstatSync(join(directory,path),{throwIfNoEntry:false}); }
      catch { note(`Could not inspect ${path}.`); }
      if (stat?.isSymbolicLink()) {
        note(`Ignored ${path} because it is a link.`);
        stat = undefined;
      }
    }
    seen.set(path,stat);
    return stat;
  }
  const usable = new Map<string,boolean>();
  // A linked or unreadable marker still means the folder is not part of this project.
  function ownFolder(path:string): boolean {
    const known = usable.get(path);
    if (known !== undefined) return known;
    const slash = path.lastIndexOf('/');
    let own = !skipped.has(path.slice(slash + 1).toLowerCase()) && (slash < 0 || ownFolder(path.slice(0,slash)))
      && Boolean(local(path)?.isDirectory());
    if (own) {
      try { own = !['.git','pyvenv.cfg'].some(name => lstatSync(join(directory,path,name),{throwIfNoEntry:false})); }
      catch { own = false; }
    }
    usable.set(path,own);
    return own;
  }
  function ownFile(path:string): boolean {
    const slash = path.lastIndexOf('/');
    if (slash >= 0 && !ownFolder(path.slice(0,slash))) return false;
    const stat = local(path);
    return Boolean(stat?.isFile() && stat.nlink === 1);
  }
  let launched: string | undefined;
  let shadowed: string | undefined;
  function add(entry:string, kind:'wsgi'|'asgi', app:string): boolean {
    // The launcher already settles the interface and callable of its own file.
    if (entry === launched || entry === shadowed || candidates.some(c => c.entry === entry && c.interface === kind) || !ownFile(entry)) return false;
    candidates.push({entry,interface:kind,app});
    return true;
  }

  function procfile(): string | undefined {
    const stat = local('Procfile');
    if (!stat) return;
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > procfileLimit) {
      note('Ignored Procfile: expected a regular file without links, up to 16 KiB.');
      return;
    }
    try {
      const fd = openSync(join(directory,'Procfile'),constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        const opened = fstatSync(fd);
        // On Windows Node 22.14 lstat may return dev=0 while fstat supplies the volume ID.
        const deviceKnown = process.platform !== 'win32' || stat.dev !== 0;
        const buffer = Buffer.alloc(stat.size);
        if (opened.isFile() && opened.nlink === 1 && (!deviceKnown || opened.dev === stat.dev) && opened.ino === stat.ino
          && opened.size === stat.size && readSync(fd,buffer,0,stat.size,0) === stat.size) {
          return buffer.toString('utf8').replace(/^\uFEFF/,'');
        }
      } finally { closeSync(fd); }
      note('Ignored Procfile: it changed during discovery.');
    } catch { note('Could not read Procfile.'); }
  }

  function launch() {
    const text = procfile();
    const found = text === undefined ? undefined : parseLauncher(text);
    if (!found) return;
    const ignore = (reason:string) => note(`Ignored the Procfile web command: ${reason}.`);
    if (typeof found === 'string') return ignore(found);
    const {path,interface:kind,app} = found;
    if (!uses('Django') && !uses(kind === 'wsgi' ? 'Flask' : 'FastAPI')) return ignore('its server type does not match the detected framework');
    // Python prefers a package over a module of the same name.
    const entry = `${path}.py`;
    if (ownFile(`${path}/__init__.py`)) {
      shadowed = entry;
      return ignore('it names a package, not a single .py file');
    }
    if (!add(entry,kind,app)) return ignore('its module is not a usable .py file in this folder');
    launched = entry;
    note(`Listed ${entry} first because the Procfile web command names it. The command was not run.`);
  }

  function packages(): string[] {
    const names: string[] = [];
    try {
      const folder = opendirSync(directory);
      try {
        let count = 0;
        for (let item = folder.readSync(); item; item = folder.readSync()) {
          // A partial listing would depend on file system order.
          if (++count > rootEntryLimit) {
            note(`Skipped the Django package search: more than ${rootEntryLimit} entries in this folder.`);
            return [];
          }
          if (item.isDirectory() && identifier.test(item.name) && !skipped.has(item.name.toLowerCase())) names.push(item.name);
        }
      } finally { folder.closeSync(); }
    } catch {
      note('Could not list this folder to find a Django package.');
      return [];
    }
    if (names.length > packageLimit) note(`Checked only the first ${packageLimit} folders for a Django package.`);
    return names.sort().slice(0,packageLimit);
  }

  if (explicit) {
    if (!ownFile(explicit.entry)) throw new PythonSelectionError('Choose an existing regular Python file inside the project without links.');
    candidates.push(explicit);
    note(`Assumed ${explicit.interface.toUpperCase()} for the selected Python entry. Confirm the interface and callable before starting the service.`);
    return finish();
  }
  launch();
  if (uses('Django')) {
    const folders = local('manage.py')?.isFile() ? packages() : [];
    for (const kind of ['wsgi','asgi'] as const) {
      for (const folder of folders) add(`${folder}/${kind}.py`,kind,'application');
      add(`${kind}.py`,kind,'application');
    }
  }
  if (uses('FastAPI')) for (const entry of fastapi) add(entry,'asgi','app');
  if (uses('Flask')) for (const entry of flask) add(entry,'wsgi','app');

  const project = basename(directory).toLowerCase().replaceAll('-','_');
  // Published modules often have the project's name even when they expose no service.
  const named = !distribution && identifier.test(project) && !notProjectModules.has(project) ? `${project}.py` : undefined;
  for (const [name,kind] of [['FastAPI','asgi'],['Flask','wsgi']] as const) {
    if (!uses(name)) continue;
    if (named && add(named,kind,'app')) note(`${named} was suggested only because it matches the folder name. Confirm that it exports the application.`);
    for (const entry of nested) add(entry,kind,'app');
  }
  // Flask projects also use manage.py for commands only, so require an application package beside it.
  if (uses('Flask') && !uses('Django') && ownFile('app/__init__.py') && add('manage.py','wsgi','app')) {
    note('manage.py may only run commands. It was suggested because this Flask project has an app package. Confirm that it exports the application.');
  }

  if (candidates.length > candidateLimit) {
    candidates.length = candidateLimit;
    note(`Kept only the first ${candidateLimit} Python candidates.`);
  }
  if (candidates.length > 1) {
    note(`More than one possible Python application: ${candidates.map(c=>`${c.entry} (${c.interface.toUpperCase()})`).join(', ')}. Confirm which one serves your API.`);
  }
  if (!candidates.length) note('No common Python application file found. Configure the .py entry and python.interface manually.');

  return finish();

  function finish() {
    let venv: string | null = null;
    if (local('.venv')?.isDirectory()) {
      const interpreter = venvPython('.venv');
      if (local('.venv/pyvenv.cfg')?.isFile() && local(interpreter.slice(0,interpreter.lastIndexOf('/')))?.isDirectory()) {
        // POSIX environments normally link bin/python to the base interpreter.
        // Follow that one link for its file type only; it is not opened or run.
        try { if (statSync(join(directory,interpreter)).isFile()) venv = '.venv'; }
        catch { /* Reported below. */ }
      }
      if (!venv) note('Ignored .venv because it is incomplete or was made for another platform.');
    }
    if (!runners.includes('Pytest')) note('Pytest was not detected. The pytest command is a placeholder: replace it with your own test command.');
    return {candidates,venv,notes};
  }
}

export function venvPython(venv:string): string {
  return `${venv}/${process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'}`;
}

/** Builds a starter to review. The returned notes include those from pythonHints. */
export function pythonStarter(hints:ReturnType<typeof pythonHints>, index=0, port=3100):
  {config:{services:{api:{entry:string, port:number, python:{interface:'wsgi'|'asgi', app:string, venv?:string}}},
    checks:{default:{services:string[], command:string[], inputs:string[]}}}, notes:string[]} {
  const candidate = hints.candidates[index];
  if (!candidate) throw new Error('No Python application candidate at this position.');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Port must be an integer from 1 to 65535.');
  const {entry,interface:kind,app} = candidate;
  const {venv} = hints;
  const python = venv ? venvPython(venv) : process.platform === 'win32' ? 'python' : 'python3';
  const notes = [...hints.notes,
    `Confirm that ${entry} exports a ready ${kind.toUpperCase()} callable named ${app}. The name was not checked in the source. An application factory needs a module-level instance.`,
    `Port ${port} is ${port === 3100 ? 'a default, not detected' : 'your choice, not detected'}. WrongTree starts the application on it, and tests must call http://127.0.0.1:${port}.`,
    venv ? `Using the existing ${venv} for the service and tests. The interpreter path in the command is specific to this platform.`
      : `No usable .venv found. Using ${python} from PATH. Set python.venv and the test interpreter if your dependencies are installed elsewhere.`,
    `Install the application and development dependencies in that environment first, including pytest${kind === 'asgi' ? ' and Uvicorn' : ''}. WrongTree does not install them.`,
    'In tests, import wrongtree and request the service with wrongtree.get. In-process test clients and other HTTP clients are not observed.',
    'The starter has no extra inputs. Add test files, templates and configuration to inputs for monitoring from startup.',
  ];
  if (entry.includes('/')) notes.push(`${entry} is loaded as a top-level module. Use absolute imports inside it.`);
  return {
    config:{
      services:{api:{entry,port,python:{interface:kind,app,...(venv ? {venv} : {})}}},
      checks:{default:{services:['api'],command:[python,'-m','pytest','-q'],inputs:[]}},
    },
    notes,
  };
}
