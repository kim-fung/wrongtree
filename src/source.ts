import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, statSync, watch, type FSWatcher } from 'node:fs';
import { basename, dirname } from 'node:path';
import { setImmediate } from 'node:timers/promises';

export type SourceEvidence = { status: 'STABLE' | 'CHANGED' | 'UNKNOWN'; count: number; incomplete?: true };

function metadata(file: string): string {
  const stat = statSync(file, { bigint: true });
  if (!stat.isFile()) throw new Error('Expected a source file');
  return [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs].join(':');
}

function fingerprint(file: string): string {
  const hash = createHash('sha256').update(readFileSync(file)).digest('hex');
  return `${metadata(file)}:${hash}`;
}

function inputCount(count: number): string {
  return `${count} ${count === 1 ? 'input' : 'inputs'}`;
}

/**
 * Windows security tools can tag a file with their own metadata the first time it is opened, which moves
 * ctime and wakes its watcher. Open every input once so that happens before the baseline. Nothing after the
 * baseline is ignored.
 */
function openOnce(files: Iterable<string>): void {
  const current = () => {
    let text = '';
    for (const file of files) {
      try { text += `${metadata(file)}\n`; } catch { /* Reported by the baseline. */ }
    }
    return text;
  };
  for (const file of files) {
    try { readFileSync(file); } catch { /* Reported by the baseline. */ }
  }
  const pause = new Int32Array(new SharedArrayBuffer(4));
  let last = current();
  for (let i = 0; i < 20; i++) {
    Atomics.wait(pause,0,0,25);
    const next = current();
    if (next === last) return;
    last = next;
  }
}

export function trackSources(files: string[]) {
  const inputs = new Set(files);
  const before = new Map<string, string>();
  const active = new Set<string>();
  const witnessed = new Set<string>();
  const details: string[] = [];
  const watchers: FSWatcher[] = [];
  // Windows watches a directory even for a single file. Share the handle for
  // regular siblings; keep inode-oriented watches on POSIX and for links.
  const directories = new Map<string, Map<string, Set<(event: string) => void>>>();
  let incomplete = inputs.size === 0;
  let lostEvents = false;
  let closed = false;
  let result: Promise<SourceEvidence> | undefined;

  function monitor(file: string, shared: boolean, notify: (event: string) => void) {
    let watcher: FSWatcher;
    if (shared) {
      const directory = dirname(file);
      const existing = directories.get(directory);
      const listeners = existing ?? new Map<string, Set<(event: string) => void>>();
      const name = basename(file).toLowerCase();
      const callbacks = listeners.get(name) ?? new Set();
      callbacks.add(notify);
      listeners.set(name, callbacks);
      if (existing) return;
      watcher = watch(directory, {persistent:false}, (event, filename) => {
        if (!filename) { lostEvents = incomplete = true; return; }
        listeners.get(filename.toLowerCase())?.forEach(fn=>fn(event));
      });
      directories.set(directory,listeners);
    } else {
      watcher = watch(file, {persistent:false},notify);
    }
    watcher.on('error', () => { incomplete = true; });
    watchers.push(watcher);
  }

  if (process.platform === 'win32') openOnce(inputs);
  for (const file of inputs) {
    try {
      // Read first: Windows can deliver a watch event for access-time updates.
      const shared = process.platform === 'win32' && inputs.size > 1 && lstatSync(file).isFile();
      if (!shared && !statSync(file).isFile()) throw new Error('Expected a source file');
      const initial = fingerprint(file);
      before.set(file, initial);
      monitor(file, shared, () => {
        // A queued change can arrive after both bytes and timestamps match again.
        active.add(file);
        try {
          if (!initial.startsWith(`${metadata(file)}:`)) witnessed.add(file);
        } catch { incomplete = true; }
      });
    } catch {
      incomplete = true;
    }
  }

  function close(): void {
    if (closed) return;
    closed = true;
    for (const watcher of watchers) watcher.close();
  }

  function describe(after: Map<string, string>): void {
    const fields = new Set<string>();
    let content = 0;
    let metadataOnly = 0;
    let watchOnly = 0;
    for (const [file, initial] of before) {
      const final = after.get(file);
      if (!final) continue;
      const start = initial.split(':');
      const end = final.split(':');
      if (start[4] !== end[4]) content++;
      else if (initial !== final) {
        metadataOnly++;
        ['device', 'file ID', 'mtime', 'ctime'].forEach((name, index) => {
          if (start[index] !== end[index]) fields.add(name);
        });
      } else if (active.has(file)) watchOnly++;
    }
    if (content) details.push(`Contents differed between start and end for ${inputCount(content)}. Review recent edits or generated output.`);
    if (metadataOnly) details.push(`Only metadata (${[...fields].join(', ')}) differed between start and end for ${inputCount(metadataOnly)}. Check for tools that touch or replace inputs; restored edits cannot be excluded.`);
    if (watchOnly) details.push(`File activity was observed for ${inputCount(watchOnly)}, but contents and metadata matched at start and end. Check for tools that write inputs; restored edits cannot be excluded.`);
  }

  async function verify(): Promise<SourceEvidence> {
    try {
      const after = new Map<string, string>();
      for (const file of before.keys()) {
        try { after.set(file, fingerprint(file)); }
        catch { incomplete = true; }
      }
      // Allow a poll phase for queued writes even when finish runs in an I/O callback.
      await setImmediate();
      await setImmediate();
      if (lostEvents) details.push('The directory watcher lost file names. Keep temporary files and build output outside watched directories.');
      const changed = witnessed.size > 0 || [...after].some(([file, value]) => value !== before.get(file) || active.has(file));
      if (changed) {
        describe(after);
        if ([...witnessed].some(file => !after.has(file))) {
          details.push('A changed input became unavailable before the final comparison.');
        }
        return {status:'CHANGED', count:inputs.size, ...(closed || incomplete ? {incomplete:true} : {})};
      }
      return {status: closed || incomplete ? 'UNKNOWN' : 'STABLE', count:inputs.size};
    } finally {
      close();
    }
  }

  return { finish: () => result ??= verify(), diagnostics: () => [...details], close };
}
