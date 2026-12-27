import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isTypeScript, typeScriptHint } from './typescript.js';

const extensions = ['mjs','js','cjs','ts','mts','cts'];
const candidates = (base: string) => extensions.map(ext => `${base}.${ext}`);
const servers = ['server','src/server'].flatMap(candidates);
const fallbacks = ['index','app','src/index','src/app','src/main','main','api','src/api','http','src/http'].flatMap(candidates);
const port = 3100;
const manifestLimit = 1024 * 1024;

/** True only when a fixed relative name is known to be missing. False means check the disk. */
export type Absent = (file: string) => boolean;
export const unknown: Absent = () => false;

type Local = {state: 'file', path: string} | {state: 'missing' | 'outside'};

// Follow links before accepting a file, so nothing outside the project is read or proposed.
function localFile(directory: string, file: string): Local {
  try {
    const path = realpathSync.native(resolve(directory,file));
    const from = relative(directory,path);
    if (from === '..' || from.startsWith(`..${sep}`) || isAbsolute(from)) return {state:'outside'};
    return statSync(path).isFile() ? {state:'file', path} : {state:'missing'};
  } catch { return {state:'missing'}; }
}

function readManifest(directory: string, notes: string[], absent: Absent): Record<string, unknown> {
  if (absent('package.json')) return {};
  const file = localFile(directory,'package.json');
  if (file.state === 'outside') notes.push('Ignored package.json because it links outside this folder.');
  if (file.state !== 'file') return {};
  try {
    const stat = lstatSync(join(directory,'package.json'));
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > manifestLimit) throw new Error();
    const data: unknown = JSON.parse(readFileSync(file.path,'utf8').replace(/^\uFEFF/, ''));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
    return data as Record<string, unknown>;
  } catch {
    notes.push('Ignored package.json because it is not a readable JSON object. Fix it and preview again for better defaults.');
    return {};
  }
}

function mainEntry(directory: string, main: unknown, notes: string[]): string[] {
  if (main === undefined) return [];
  if (typeof main === 'string' && main.trim() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(main)) {
    for (const name of [main, ...candidates(main)]) {
      if (!/\.[cm]?[jt]s$/.test(name)) continue;
      const file = localFile(directory,name);
      if (file.state === 'file') return [relative(directory,resolve(directory,name)).split(sep).join('/')];
      if (file.state === 'outside') {
        notes.push('Ignored package.json main because it points outside this folder.');
        return [];
      }
    }
  }
  notes.push('Ignored package.json main because it is not an existing JavaScript or TypeScript file.');
  return [];
}

const lockfiles = {
  npm: ['package-lock.json','npm-shrinkwrap.json'], pnpm: ['pnpm-lock.yaml'],
  yarn: ['yarn.lock'], bun: ['bun.lock','bun.lockb'],
} as const;
type Manager = keyof typeof lockfiles;
export type ManagerHint = {name: Manager | null; signals: string[]; conflict: boolean};

function packageManager(directory: string, manifest: Record<string,unknown>, notes: string[],
  inherited: ManagerHint | undefined, absent: Absent): ManagerHint {
  const declaration = typeof manifest.packageManager === 'string'
    ? /^(npm|pnpm|yarn|bun)(?:@[^\s]+)?$/.exec(manifest.packageManager)?.[1] as Manager | undefined : undefined;
  const signals: string[] = [];
  if (declaration) signals.push(`package.json packageManager: ${declaration}`);
  else if (manifest.packageManager !== undefined) notes.push('Unrecognized packageManager declaration. Review the test command.');
  const detected = (Object.keys(lockfiles) as Manager[]).filter(manager => {
    const found = lockfiles[manager].find(file => !absent(file) && localFile(directory,file).state === 'file');
    if (found) signals.push(found);
    return Boolean(found);
  });
  if (!signals.length && inherited && manifest.packageManager === undefined) {
    return {...inherited, signals: inherited.signals.map(s=>`workspace: ${s}`)};
  }
  const conflict = new Set(declaration ? [declaration,...detected] : detected).size > 1;
  if (conflict) notes.push(`Conflicting package managers (${signals.join(', ')}). ${declaration ? 'Using the explicit packageManager.' : 'Review the command before running.'}`);
  return {name:declaration ?? (conflict ? null : detected[0] ?? null), signals, conflict};
}

function testCommand(scripts: unknown, notes: string[], hint: ManagerHint): string[] {
  const hooks = scripts && typeof scripts === 'object' && !Array.isArray(scripts)
    ? scripts as Record<string, unknown> : {};
  const script = hooks.test;
  const declared = typeof script === 'string' ? script.trim() : '';
  if (!declared || /no test specified/i.test(declared)) {
    notes.push('No test script found in package.json. Using node --test as a starting point.');
    return ['node','--test'];
  }
  if (declared === 'node --test' && !hooks.pretest && !hooks.posttest) return ['node','--test'];
  // Never print the script: it may contain credentials.
  if (hint.conflict && !hint.name) {
    notes.push('Using node --test as a placeholder until the package manager is resolved.');
    return ['node','--test'];
  }
  const manager = hint.name ?? 'npm';
  const command = manager === 'bun' ? ['bun','run','test'] : [manager,'test'];
  notes.push(`Using ${command.join(' ')} because package.json has a test script. Read that script first, and make sure it does not start its own copy of the service.`);
  if (manager !== 'npm') notes.push('Check that the manager is directly executable on this platform and that the tests use Node fetch. Shell shims and other runtimes may need a manual Node command.');
  return command;
}

export function discover(folder: string, inherited?: ManagerHint, known: Absent = unknown) {
  const directory = realpathSync.native(folder);
  const absent = directory === folder ? known : unknown;
  const notes: string[] = [];
  const manifest = readManifest(directory,notes,absent);
  const main = mainEntry(directory,manifest.main,notes);
  const seen = new Set<string>();
  const found: string[] = [];
  let outside = false;
  for (const name of [...servers, ...main, ...fallbacks]) {
    // main may be any path, so it is always checked.
    if (!main.includes(name) && absent(name)) continue;
    const file = localFile(directory,name);
    if (file.state === 'outside') outside = true;
    if (file.state !== 'file' || seen.has(file.path)) continue;
    seen.add(file.path);
    found.push(name);
  }
  const entry = found[0] ?? 'server.mjs';
  const parent = found.length || !absent('package.json') && occupied(directory,'package.json') ? inherited : undefined;
  const manager = packageManager(directory,manifest,notes,parent,absent);
  if (outside) notes.push('Ignored a common entry file that links outside this folder.');
  if (found.length > 1) notes.push(`More than one possible entry. Chose ${entry}; also found ${found.slice(1).join(', ')}. Confirm which one starts your HTTP server.`);
  else if (!servers.includes(entry)) notes.push(`Confirm that ${entry} starts an HTTP server. It could be a library or another kind of program.`);
  if (isTypeScript(entry)) notes.push(`TypeScript detected. Confirm Node can load this file directly. ${typeScriptHint}`);
  const overviewNotes = [...notes];
  if (!found.length) notes.push('No entry file found. server.mjs is a placeholder: set services.api.entry to the file that starts your HTTP server.');
  if (manifest.workspaces !== undefined) notes.push('This package.json defines workspaces. You may need to run init in the folder of the service you want to check.');
  const command = testCommand(manifest.scripts,notes,manager);
  notes.push(`Port ${port} is a default, not detected. The service must listen on the PORT value WrongTree sets, and tests must call that port.`);
  notes.push('The starter has no extra inputs. Add test files, build sources and configuration to inputs for monitoring from startup. Loaded service modules are checked separately.');
  const config = {
    services: { api: { entry, port } },
    checks: { default: { services: ['api'], command, inputs: [] as string[] } },
  };
  // The manifest is used only by local detectors. Never serialize it into reports.
  const confidence = !found.length ? 'none' : found.length > 1 ? 'ambiguous'
    : servers.includes(entry) ? 'likely' : 'possible';
  return {config, entry, port, notes, overviewNotes, manager, found, manifest, confidence};
}

// lstat also finds a broken link, which would block creation too.
export function occupied(directory: string, file: string): boolean {
  try { return lstatSync(join(directory,file), {throwIfNoEntry:false}) !== undefined; }
  catch { return true; }
}
