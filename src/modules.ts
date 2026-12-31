// Records which first-party files a service loads, then compares them with the disk.
// Evidence lives only in WRONGTREE_DIR. Callers receive a status and counts, never paths.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import Module, { syncBuiltinESMExports } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { installed } from './other-worktree.js';

export type ModuleEvidence = { status: 'MATCH' | 'DIFFERENT' | 'UNKNOWN'; count: number; changed: boolean };
export type RecorderOptions = { log: string; root: string; entry: string };
type Owner = 'match' | 'different' | 'unknown';
type Repository = { root: string; common: string };
type Line = { incomplete: true } | { file: string; owner: Owner; entry: boolean; print: string };
type LoadHook = (url: string, context: unknown, nextLoad: (url: string, context: unknown) => unknown) => unknown;

const logFile = (dir: string, service: string) => join(dir, `${service}.modules`);

function metadata(file: string): string {
  const stat = statSync(file, { bigint: true });
  return [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs].join(':');
}

const digest = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

// Reads .git directly: spawning Git for every import would slow service startup.
function repositoryAt(directory: string, root: string): Repository | undefined {
  const marker = join(directory, '.git');
  const stat = statSync(marker, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isDirectory()) {
    return existsSync(join(marker, 'HEAD')) ? { root: directory, common: realpathSync.native(marker) } : undefined;
  }
  const target = /^gitdir: (.+?)\r?\n?$/.exec(readFileSync(marker, 'utf8'))?.[1];
  if (!target) throw new Error('Unreadable Git marker');
  const gitDirectory = realpathSync.native(resolve(directory, target));
  const pointer = join(gitDirectory, 'commondir');
  if (existsSync(pointer)) {
    return { root: directory, common: realpathSync.native(resolve(gitDirectory, readFileSync(pointer, 'utf8').trim())) };
  }
  // A submodule belongs to the checkout that contains it, unless it is the expected root itself.
  if (directory !== root && gitDirectory.split(sep).includes('modules')) return;
  return { root: directory, common: gitDirectory };
}

function ownership(root:string) {
  const repositories = new Map<string, Repository | undefined>();

  function repositoryOf(directory: string): Repository | undefined {
    if (repositories.has(directory)) return repositories.get(directory);
    const parent = dirname(directory);
    const found = repositoryAt(directory, root) ?? (parent === directory ? undefined : repositoryOf(parent));
    repositories.set(directory, found);
    return found;
  }

  return (file:string)=>{
    const repository=repositoryOf(dirname(file));
    const local=repository?relative(repository.root,file):file;
    const owner:Owner=!repository?'unknown':repository.root===root?'match':
      repository.common===repositoryOf(root)?.common?'different':'unknown';
    return {owner,local,root:repository?.root};
  };
}

export function classifyModule(root:string,file:string):Owner {
  return ownership(root)(file).owner;
}

export function createRecorder({ log, root, entry }: RecorderOptions) {
  const classify=ownership(root);
  const seen = new Map<string, string>();

  function write(line: Line): void {
    appendFileSync(log, `${JSON.stringify(line)}\n`);
  }

  function incomplete(): void {
    try { write({ incomplete: true }); }
    catch {
      // Losing the whole log reads as UNKNOWN; a partial log could look complete.
      try { rmSync(log, { force: true }); } catch {}
    }
  }

  // Runs before Node reads the file, so any later edit differs from this fingerprint.
  function record(path: string): void {
    try {
      const file = realpathSync.native(path);
      const stamp = metadata(file);
      if (seen.get(file) === stamp) return;
      const {owner,local}=classify(file);
      const isEntry = file === entry;
      if (isEntry || !local.split(sep).includes('node_modules')) {
        write({ file, owner, entry: isEntry, print: `${stamp}:${digest(file)}` });
      }
      seen.set(file, stamp);
    } catch { incomplete(); }
  }

  function recordUrl(url: string): void {
    if (!url.startsWith('file:')) return;
    try { record(fileURLToPath(url)); } catch { incomplete(); }
  }

  return { record, recordUrl, incomplete };
}

export function installModuleObserver(): void {
  const { WRONGTREE_DIR: dir, WRONGTREE_SERVICE: service, WRONGTREE_ROOT, WRONGTREE_ENTRY, NODE_OPTIONS = '' } = process.env;
  if (!dir || !service || !/^[\w.-]+$/.test(service)) throw new Error('Invalid WrongTree observation settings');
  const log = logFile(dir, service);
  let options: RecorderOptions;
  try {
    if (!WRONGTREE_ROOT || !WRONGTREE_ENTRY || !isAbsolute(WRONGTREE_ROOT) || !isAbsolute(WRONGTREE_ENTRY)) throw new Error();
    options = { log, root: realpathSync.native(WRONGTREE_ROOT), entry: realpathSync.native(WRONGTREE_ENTRY) };
  } catch {
    createRecorder({ log, root: '', entry: '' }).incomplete();
    return;
  }
  const recorder = createRecorder(options);
  // ES modules from these preloads finished loading before this observer could see them.
  if (/(^|[\s"'])(?:--(?:import|loader|experimental-loader|require)\b|-r)/.test(NODE_OPTIONS)) recorder.incomplete();

  const node = Module as unknown as {
    _cache: Record<string, unknown>;
    prototype: { load(this: unknown, filename: string): unknown };
    register?: (...args: unknown[]) => unknown;
    registerHooks?: (hooks: { load: LoadHook }) => unknown;
  };
  for (const file of Object.keys(node._cache)) if (isAbsolute(file)) recorder.record(file);

  // Covers require() on Node without registerHooks, plus addons and custom extensions everywhere.
  const load = node.prototype.load;
  node.prototype.load = function (filename) {
    recorder.record(filename);
    return load.call(this, filename);
  };

  try {
    if (node.registerHooks) {
      node.registerHooks({
        load(url, context, nextLoad) {
          recorder.recordUrl(url);
          return nextLoad(url, context);
        },
      });
    } else if (node.register) {
      node.register(new URL('./module-loader.js', import.meta.url).href, { data: options });
    } else recorder.incomplete();
  } catch { recorder.incomplete(); }

  // Hooks added later run first and may load files without calling ours.
  for (const name of ['register', 'registerHooks'] as const) {
    const original = node[name] as ((...args: unknown[]) => unknown) | undefined;
    if (!original) continue;
    node[name] = function (this: unknown, ...args: unknown[]) {
      recorder.incomplete();
      return original.apply(this, args);
    };
  }
  syncBuiltinESMExports();
}

/**
 * Reports once when a test process loads or compiles code from a sibling worktree. Finding nothing proves
 * nothing: browsers, other languages and ESM on Node without registerHooks are not covered.
 */
export function installTestObserver(roots: string[], report: () => void): void {
  const classify = ownership(roots[0]!);
  let found = false;
  function inspect(path: string): void {
    if (found || installed.test(path) || /\.json$/i.test(path)) return;
    try {
      const file = realpathSync.native(path);
      const { owner, root } = classify(file);
      if (owner !== 'different' || roots.includes(root!) || installed.test(file)) return;
      found = true;
      report();
    } catch { /* Not a file this observer can place. */ }
  }
  if (process.argv[1]) inspect(process.argv[1]);

  // Jest and Vitest compile files themselves. A compiled filename means the code ran, while a mere read does
  // not: test tools also index files in nested worktrees.
  function compiled(options: unknown): void {
    if (found) return;
    try {
      const name = typeof options === 'string' ? options
        : (options as { filename?: unknown; identifier?: unknown } | undefined)?.filename
          ?? (options as { identifier?: unknown } | undefined)?.identifier;
      if (typeof name !== 'string') return;
      const path = (name.startsWith('file:') ? fileURLToPath(name) : name).replace(/\?.*$/, '');
      if (isAbsolute(path)) inspect(path);
    } catch { /* Not a local path. */ }
  }
  const api = vm as unknown as Record<string, ((...args: unknown[]) => unknown) | undefined>;
  for (const [name, position] of [['runInThisContext', 1], ['runInContext', 2], ['runInNewContext', 2], ['compileFunction', 2]] as const) {
    const original = api[name]!;
    api[name] = function (this: unknown, ...args: unknown[]) {
      compiled(args[position]);
      return original.apply(this, args);
    };
  }
  for (const name of ['Script', 'SourceTextModule']) {
    if (!api[name]) continue;
    api[name] = new Proxy(api[name], {
      construct(target, args, newTarget) {
        compiled(args[1]);
        return Reflect.construct(target, args, newTarget) as object;
      },
    });
  }
  syncBuiltinESMExports();
  type ResolveHook = (specifier: string, context: unknown, next: (specifier: string, context: unknown) => { url: string }) => { url: string };
  const node = Module as unknown as {
    prototype: { load(this: unknown, filename: string): unknown };
    registerHooks?: (hooks: { resolve: ResolveHook }) => unknown;
  };
  if (node.registerHooks) {
    // Only watch resolution, so transformers used by test tools keep control of loading.
    node.registerHooks({
      resolve(specifier, context, next) {
        const result = next(specifier, context);
        if (!found && result.url.startsWith('file:')) {
          try { inspect(fileURLToPath(result.url)); } catch { /* Not a local path. */ }
        }
        return result;
      },
    });
  } else {
    const load = node.prototype.load;
    node.prototype.load = function (filename) {
      inspect(filename);
      return load.call(this, filename);
    };
  }
}

export function readModuleEvidence(dir: string, service: string, observed?: Set<string>): ModuleEvidence {
  const files = new Set<string>();
  let entry = false;
  let different = false;
  let unknown = false;
  let changed = false;
  try {
    const lines = readFileSync(logFile(dir, service), 'utf8').split('\n');
    if (lines.pop() !== '') unknown = true;
    const current = new Map<string, string>();
    for (const text of lines) {
      let line: Line;
      try { line = JSON.parse(text) as Line; } catch { unknown = true; continue; }
      if ('incomplete' in line) { unknown = true; continue; }
      files.add(line.file);
      observed?.add(line.file);
      entry ||= line.entry;
      if (line.owner === 'different') different = true;
      if (line.owner === 'unknown') unknown = true;
      try {
        if (!current.has(line.file)) {
          const hash = digest(line.file);
          current.set(line.file, `${metadata(line.file)}:${hash}`);
        }
        if (current.get(line.file) !== line.print) changed = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') changed = true;
        else unknown = true;
      }
    }
  } catch { unknown = true; }
  return { status: different ? 'DIFFERENT' : unknown || !entry ? 'UNKNOWN' : 'MATCH', count: files.size, changed };
}
