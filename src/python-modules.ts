// Compares the source files recorded by integrations/python/wt_imports.py with the disk.
// Callers receive a status and counts, never paths.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { classifyModule, type ModuleEvidence } from './modules.js';
import { installed } from './other-worktree.js';

// The recorder stops at 4 MiB; concurrent processes may pass that slightly.
const LOG_LIMIT = 8 * 1024 * 1024;

const same = (left: string, right: string) => process.platform === 'win32'
  ? left.toLowerCase() === right.toLowerCase() : left === right;

function canonical(path: string): string {
  try { return realpathSync.native(path); } catch { return resolve(path); }
}

function parse(text: string): { file: string; print: string } | undefined {
  try {
    const { file, print } = JSON.parse(text) as Record<string, unknown>;
    if (typeof file === 'string' && isAbsolute(file) && typeof print === 'string' && /^[0-9a-f]{64}$/.test(print)) {
      return { file, print };
    }
  } catch {}
  return undefined;
}

export function readPythonModules(dir: string, service: string, root: string, entry: string,
  observed?: Set<string>): ModuleEvidence {
  const current = new Map<string, string | undefined>();
  let loadedEntry = false;
  let different = false;
  let unknown = false;
  let changed = false;
  try {
    if (!/^[\w.-]+$/.test(service)) throw new Error('Invalid service name');
    const log = join(dir, `${service}.python-modules`);
    if (statSync(log).size > LOG_LIMIT) throw new Error('Module log is too large');
    const expectedRoot = canonical(root);
    const expectedEntry = canonical(entry);
    const lines = readFileSync(log, 'utf8').split('\n');
    if (lines.pop() !== '') unknown = true;
    for (const text of lines) {
      // Incomplete markers and damaged lines both leave the evidence open.
      const line = parse(text);
      if (!line) { unknown = true; continue; }
      const { file, print } = line;
      if (!current.has(file)) {
        observed?.add(file);
        loadedEntry ||= same(file, expectedEntry);
        current.set(file, undefined);
        try {
          const owner = classifyModule(expectedRoot, file);
          if (owner === 'different') different = true;
          else if (owner !== 'match') unknown = true;
        } catch { unknown = true; }
        try { current.set(file, createHash('sha256').update(readFileSync(file)).digest('hex')); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') changed = true;
          else unknown = true;
        }
      }
      const now = current.get(file);
      if (now !== undefined && now !== print) changed = true;
    }
  } catch { unknown = true; }
  return { status: different ? 'DIFFERENT' : unknown || !loadedEntry ? 'UNKNOWN' : 'MATCH', count: current.size, changed };
}

/** Checks the folders that wrongtree.py saw test modules executed from. */
export function foreignPythonTests(dir: string, roots: string[]): boolean {
  if (!roots.length) return false;
  return readdirSync(dir).filter(name => /^python-tests-[0-9a-f-]{36}$/.test(name)).some(name => {
    try {
      const folders: unknown[] = readFileSync(join(dir, name), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
      return folders.some(folder => typeof folder === 'string' && isAbsolute(folder) &&
        !installed.test(folder) && roots.every(root => classifyModule(root, join(canonical(folder), 'module.py')) === 'different'));
    } catch { return false; }
  });
}
