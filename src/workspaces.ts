import { lstatSync, opendirSync, readFileSync, realpathSync, statSync, type Dirent } from 'node:fs';
import { join } from 'node:path';
import { ecosystemMarker } from './ecosystems.js';

const manifestLimit = 1024 * 1024;
const patternLimit = 100;
const patternLength = 200;
const depthLimit = 8;
const directoryLimit = 2000;
const directoryEntryLimit = 10_000;
const entryLimit = 100_000;
const folderLimit = 200;
const noteLimit = 20;

const layouts = ['apps/*','packages/*','services/*','libs/*','projects/*',
  'api','app','backend','client','frontend','server','web','worker'].map(path => path.split('/'));
const dependencies = new Set(['node_modules','bower_components','jspm_packages','site-packages','__pycache__','__pypackages__','venv','virtualenv']);
const outputs = new Set(['build','coverage','dist','env','out','target','vendor']);
const python = ['pyproject.toml','requirements.txt','setup.py','setup.cfg','Pipfile','manage.py','app.py','main.py','api.py','wsgi.py','asgi.py'];
const javascript = ['package.json',...['server','api','http'].flatMap(name=>['js','mjs','cjs','ts','mts','cts'].map(ext=>`${name}.${ext}`))];

/** Lowercase names from complete listings of the returned folders, for one scan only. */
export type Listings = Map<string, ReadonlySet<string>>;

type Entries = {values: unknown[], malformed: boolean};
type Rules = {include: string[][], exclude: string[][], declared: boolean, unsupported: boolean};

const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const fold = (text: string) => process.platform === 'win32' ? text.toLowerCase() : text;

function label(parts: string[]): string {
  const text = parts.join('/').replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, '?');
  return text.length > 120 ? `${text.slice(0,117)}...` : text;
}

function readLocal(root: string, name: string, notes: string[]): string | undefined {
  try {
    const stat = lstatSync(join(root,name), {throwIfNoEntry:false});
    if (!stat) return undefined;
    if (stat.isFile() && stat.nlink === 1 && stat.size <= manifestLimit) return readFileSync(join(root,name),'utf8').replace(/^\uFEFF/, '');
  } catch { /* Reported below without the absolute path. */ }
  notes.push(`Ignored ${name} because it is linked, too large or not a readable file.`);
  return undefined;
}

function scalar(source: string): string | undefined {
  const quoted = /^(?:'((?:[^']|'')*)'|"([^"\\]*)")\s*(?:#.*)?$/.exec(source);
  if (quoted) return quoted[1]?.replaceAll("''", "'") ?? quoted[2];
  const plain = source.replace(/\s#.*$/, '').trim();
  // Unquoted * and ! are YAML aliases and tags, not workspace patterns.
  return !plain || /^['"[\]{},&*!|>%@`#?]|:\s|:$/.test(plain) ? undefined : plain;
}

function flowList(source: string): Entries {
  const values: unknown[] = [];
  const token = /\s+|#[^\n]*|'(?:[^']|'')*'|"[^"\\]*"|[,\]]|[^\s,[\]{}'"#][^,[\]{}\n]*/y;
  token.lastIndex = 1;
  let ready = true;
  for (let match = token.exec(source); match; match = token.exec(source)) {
    const text = match[0];
    if (!text.trim() || text.startsWith('#')) continue;
    if (text === ']') return {values, malformed: !/^[ \t]*(?:#[^\n]*)?(?:\n|$)/.test(source.slice(token.lastIndex))};
    if (text === ',') {
      if (ready) break;
      ready = true;
    } else {
      if (!ready) break;
      values.push(scalar(text));
      ready = false;
    }
  }
  return {values, malformed:true};
}

// Reads only the packages list. Anything beyond simple lists is reported, not guessed.
function pnpmPackages(text: string): Entries | undefined {
  const lines = text.split(/\r?\n/);
  const key = /^(?:packages|'packages'|"packages")\s*:(?=\s|$)/;
  const at = lines.findIndex(line => key.test(line));
  if (at < 0) return /^\s*[{[]/.test(text) ? {values:[], malformed:true} : undefined;
  const duplicate = lines.slice(at + 1).some(line => key.test(line));
  const tail = lines[at]!.replace(key, '').trim();
  if (tail.startsWith('[')) {
    const list = flowList([tail, ...lines.slice(at + 1)].join('\n'));
    return {values:list.values, malformed:list.malformed || duplicate};
  }
  if (tail && !tail.startsWith('#')) return {values:[], malformed:true};
  const values: unknown[] = [];
  let indent: number | undefined;
  for (const line of lines.slice(at + 1)) {
    if (/^\s*(?:#|$)/.test(line)) continue;
    const item = /^( *)-\s+(.*)$/.exec(line);
    if (!item) {
      if (/^\S/.test(line)) break;
      return {values, malformed:true};
    }
    indent ??= item[1]!.length;
    if (item[1]!.length !== indent) return {values, malformed:true};
    values.push(scalar(item[2]!));
  }
  return values.length || duplicate ? {values, malformed:duplicate} : undefined;
}

function manifestWorkspaces(text: string): Entries | undefined {
  try {
    const data: unknown = JSON.parse(text);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return {values:[], malformed:true};
    const field = (data as Record<string, unknown>).workspaces;
    if (field === undefined) return undefined;
    const list = field && typeof field === 'object' && !Array.isArray(field)
      ? (field as Record<string, unknown>).packages : field;
    return Array.isArray(list) ? {values:list, malformed:false} : {values:[], malformed:true};
  } catch { return {values:[], malformed:true}; }
}

function addRules(name: string, entries: Entries | undefined, rules: Rules, notes: string[]): void {
  if (!entries) return;
  if (entries.malformed) notes.push(`Could not fully read the workspace list in ${name}. Check the folders found.`);
  else rules.declared = true;
  if (entries.values.length) rules.declared = true;
  if (entries.values.length > patternLimit) notes.push(`Only the first ${patternLimit} workspace patterns in ${name} were used.`);
  for (const [index, value] of entries.values.slice(0,patternLimit).entries()) {
    const text = typeof value === 'string' ? value.trim().replaceAll('\\','/') : '';
    const exclude = text.startsWith('!');
    const path = exclude ? text.slice(1) : text;
    const parts = path.split('/').filter(part => part && part !== '.');
    // The pattern itself is not printed: it may hold an absolute path or control characters.
    if (!path || path.length > patternLength || /^(?:\/|[a-z]:|!)|[()[\]{}|\p{Cc}]/iu.test(path)
      || parts.some(part => part.startsWith('.') || dependencies.has(part.toLowerCase()) && !exclude)) {
      notes.push(`Skipped unsupported workspace ${exclude ? 'exclusion' : 'pattern'} ${index + 1} in ${name}.`);
      if (!exclude) rules.unsupported = true;
    } else if (parts.length) rules[exclude ? 'exclude' : 'include'].push(parts.map(fold));
  }
}

function wildcard(pattern: string, name: string): boolean {
  let p = 0, n = 0, star = -1, retry = 0;
  while (n < name.length) {
    if (pattern[p] === '*') { star = p++; retry = n; }
    else if (p < pattern.length && (pattern[p] === '?' || pattern[p] === name[n])) { p++; n++; }
    else if (star >= 0) { p = star + 1; n = ++retry; }
    else return false;
  }
  while (pattern[p] === '*') p++;
  return p === pattern.length;
}

// hit: this folder matches. open: a folder below it still could.
function match(pattern: string[], parts: string[]): {hit: boolean, open: boolean} {
  let states = new Set([0]);
  const skipGlobstars = () => { for (const at of states) if (pattern[at] === '**') states.add(at + 1); };
  skipGlobstars();
  for (const part of parts) {
    const next = new Set<number>();
    for (const at of states) {
      const segment = pattern[at];
      if (segment === '**') next.add(at);
      else if (segment !== undefined && wildcard(segment,fold(part))) next.add(at + 1);
    }
    states = next;
    skipGlobstars();
  }
  return {hit:states.has(pattern.length), open:[...states].some(at => at < pattern.length)};
}

// Keep a listing only where a name missing from it is certain to be missing on disk.
function keepListing(listings: Listings, path: string, entries: Dirent[]): void {
  // Other scripts can fold or normalize to ASCII on some file systems.
  if (entries.some(entry => /[^\x00-\x7f]/.test(entry.name))) return;
  // A folder can be listable while lookups in it fail. Those failures must still be reported.
  try { lstatSync(join(path,'requirements-test.txt'), {throwIfNoEntry:false}); }
  catch { return; }
  listings.set(path, new Set(entries.map(entry => entry.name.toLowerCase())));
}

/** Finds package folders at or below folder. Reads names and root manifests only; never runs project code. */
export function scanWorkspace(folder: string, listings?: Listings): {root: string, folders: string[], notes: string[], workspace: boolean} {
  const root = realpathSync.native(folder);
  if (!statSync(root).isDirectory()) throw new Error('Choose a folder to scan.');
  const notes: string[] = [];
  const rules: Rules = {include:[], exclude:[], declared:false, unsupported:false};
  const manifest = readLocal(root,'package.json',notes);
  if (manifest !== undefined) addRules('package.json',manifestWorkspaces(manifest),rules,notes);
  const pnpm = readLocal(root,'pnpm-workspace.yaml',notes);
  if (pnpm !== undefined) addRules('pnpm-workspace.yaml',pnpmPackages(pnpm),rules,notes);
  const infer = !rules.declared || rules.unsupported && !rules.include.length;
  const named = new Set(rules.include.flat().map(part => part.toLowerCase()));

  const matches = (patterns: string[][], parts: string[]) => {
    const results = patterns.map(pattern => match(pattern,parts));
    return {hit:results.some(result => result.hit), open:results.some(result => result.open)};
  };

  let remaining = entryLimit;
  let stopped = false;
  const list = (path: string, parts: string[]): Dirent[] | undefined => {
    try {
      // A folder replaced by a link after it was listed must not be followed.
      if (realpathSync.native(path) !== path) throw new Error();
      const directory = opendirSync(path);
      try {
        const entries: Dirent[] = [];
        for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
          if (remaining-- <= 0) { stopped = true; return undefined; }
          // Drop the whole folder: a partial listing depends on file system order.
          if (entries.length === directoryEntryLimit) {
            notes.push(`Skipped ${label(parts) || 'the starting folder contents'}: more than ${directoryEntryLimit} entries.`);
            return undefined;
          }
          entries.push(entry);
        }
        return entries.sort((a,b) => order(a.name,b.name));
      } finally { directory.closeSync(); }
    } catch {
      notes.push(`Could not read ${label(parts) || 'the starting folder'}.`);
      return undefined;
    }
  };

  const found: string[][] = [];
  const queue: string[][] = [[]];
  let deep = false;
  for (let index = 0; index < queue.length && !stopped; index++) {
    if (index === directoryLimit) { stopped = true; break; }
    const parts = queue[index]!;
    const path = join(root,...parts);
    const entries = list(path,parts);
    if (!entries) continue;
    if (listings && !parts.length) keepListing(listings,path,entries);
    if (parts.length) {
      if (entries.some(entry => entry.name === '.git')) {
        notes.push(`Skipped ${label(parts)} because it is a separate Git repository.`);
        continue;
      }
      if (entries.some(entry => entry.name === 'pyvenv.cfg')) continue;
      const files = new Set(entries.filter(entry => entry.isFile()).map(entry => entry.name));
      const isPython = python.some(name => files.has(name));
      const otherStack = [...files].some(ecosystemMarker);
      const declared = matches(rules.include,parts).hit && (files.has('package.json') || isPython || otherStack);
      // Workspace lists cover JavaScript, so Python apps beside them still use common layouts.
      const common = matches(layouts,parts).hit && (isPython || otherStack || infer && javascript.some(name => files.has(name)));
      // A conventional source directory often belongs to the parent app.
      // Only infer a separate project when it carries its own manifest.
      const sourceProject = parts.length===1 && fold(parts[0]!)==='src' &&
        (otherStack || files.has('requirements.txt') || files.has('pyproject.toml') || (infer && files.has('package.json')));
      if ((declared || common || sourceProject) && !matches(rules.exclude,parts).hit) {
        if (found.length === folderLimit - 1) {
          notes.push(`Stopped after ${folderLimit} folders. Scan a smaller folder to see the rest.`);
          break;
        }
        found.push(parts);
        if (listings) keepListing(listings,path,entries);
      }
    }
    for (const entry of entries) {
      const lower = entry.name.toLowerCase();
      if (entry.name.startsWith('.') || dependencies.has(lower) || !entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const child = [...parts,entry.name];
      const declared = matches(rules.include,child);
      const common = matches(layouts,child);
      const source = !parts.length && fold(entry.name)==='src';
      if (!source && !declared.hit && !declared.open && !common.hit && !common.open) continue;
      if (entry.isSymbolicLink()) {
        if (!matches(rules.exclude,child).hit) notes.push(`Skipped ${label(child)} because it is a link.`);
      } else if (outputs.has(lower) && !named.has(lower)) {
        const manifest = declared.hit && !matches(rules.exclude,child).hit
          && list(join(root,...child),child)?.some(item => item.name === 'package.json' && item.isFile());
        if (manifest) notes.push(`Skipped ${label(child)} because its name suggests build output. Name it in the workspace list to include it.`);
      } else if (child.length > depthLimit) deep = true;
      else queue.push(child);
    }
  }
  if (deep) notes.push(`Folders more than ${depthLimit} levels down were not scanned.`);
  if (stopped) notes.push('Stopped at the scan limit. Some folders may be missing; scan a smaller folder.');
  if (notes.length > noteLimit) notes.splice(noteLimit - 1, Infinity, 'More notes were omitted. Some folders may be missing.');

  const folders = [root, ...found.map(parts => parts.join('/')).sort(order).map(path => join(root,path))];
  return {root, folders, notes, workspace:rules.declared || folders.length > 1};
}
