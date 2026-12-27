import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, opendirSync,
  readSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { SetupError } from './config.js';

export type Stored = { id: string; createdAt: string; data: unknown };

const maxBytes = 64 * 1024;
const maxEntries = 1024;
const retained = 100;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// Filesystem and Git diagnostics contain private paths.
function guarded<T>(message: string, action: () => T): T {
  try { return action(); }
  catch (error) { throw error instanceof SetupError ? error : new SetupError(message); }
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

function locate(directory: string): string[] {
  return guarded('Saved receipts need a Git worktree. Git must be on PATH.', () => {
    const canonical = realpathSync.native(directory);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
    const output = execFileSync('git', ['rev-parse','--is-inside-work-tree','--absolute-git-dir'], {
      cwd:canonical, env, stdio:'pipe', timeout:5000, encoding:'utf8', windowsHide:true,
    });
    const match = /^true\r?\n(.+?)\r?\n$/s.exec(output);
    if (!match) throw new Error();
    const base = join(realpathSync.native(match[1]!),'wrongtree');
    const receipts = join(base,'receipts');
    return [base, receipts, join(receipts,createHash('sha256').update(canonical).digest('hex'))];
  });
}

function openStore(directory: string, create = false): string | undefined {
  const path = locate(directory);
  for (const part of path) {
    if (create) {
      try { mkdirSync(part,{mode:0o700}); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    try { if (!lstatSync(part).isDirectory()) throw new Error(); }
    catch (error) {
      if (!create && missing(error)) return undefined;
      throw error;
    }
  }
  return path.at(-1)!;
}

function scan(store: string, limit = maxEntries): string[] {
  const directory = opendirSync(store);
  const ids: string[] = [];
  try {
    for (let count = 1, entry = directory.readSync(); entry; entry = directory.readSync(), count++) {
      if (count > limit) throw new SetupError('Too many files in the local receipt store. Remove unneeded files and retry.');
      const id = entry.name.slice(0,-5);
      if (entry.name.endsWith('.json') && uuid.test(id)) ids.push(id);
    }
  } finally { directory.closeSync(); }
  return ids;
}

function encode({id,createdAt,data}: Stored): string {
  const body = JSON.stringify({version:1,id,createdAt,data});
  const checksum = createHash('sha256').update(body).digest('hex');
  return JSON.stringify({checksum,version:1,id,createdAt,data}) + '\n';
}

function load(store: string, id: string): Stored {
  const path = join(store,`${id}.json`);
  const link = lstatSync(path,{bigint:true});
  if (!link.isFile()) throw new Error();
  const fd = openSync(path,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  const bytes = Buffer.alloc(maxBytes + 1);
  let length = 0;
  try {
    const stat = fstatSync(fd,{bigint:true});
    if (!stat.isFile() || stat.nlink !== 1n || stat.ino !== link.ino || stat.size > maxBytes) throw new Error();
    while (length < bytes.length) {
      const count = readSync(fd,bytes,length,bytes.length - length,null);
      if (!count) break;
      length += count;
    }
  } finally { closeSync(fd); }
  if (length > maxBytes) throw new Error();
  const contents = bytes.subarray(0,length);
  const value = JSON.parse(contents.toString('utf8')) as Stored;
  const {createdAt,data} = value;
  // Exact re-encoding also rejects extra or duplicate fields and invalid UTF-8.
  if (value.id !== id || typeof createdAt !== 'string' || new Date(createdAt).toISOString() !== createdAt ||
    data === undefined || !contents.equals(Buffer.from(encode({id,createdAt,data})))) throw new Error();
  return {id,createdAt,data};
}

function newestFirst(a: Stored, b: Stored): number {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? 1 : -1;
  return a.id < b.id ? 1 : -1;
}

function publish(store: string, id: string, contents: string): void {
  const temporary = join(store,`.${id}.tmp`);
  const fd = openSync(temporary,'wx',0o600);
  try {
    try {
      writeFileSync(fd,contents);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    // Unlike link then unlink, rename never exposes a second hard link to readers.
    renameSync(temporary,join(store,`${id}.json`));
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* The save already failed. */ }
    throw error;
  }
}

// The new receipt is already durable. A later save retries any missed removal.
function prune(store: string, current: string): void {
  try {
    const ids = scan(store);
    if (ids.length <= retained) return;
    const others: Stored[] = [];
    for (const id of ids) {
      if (id === current) continue;
      try { others.push(load(store,id)); } catch { /* Never delete an unrecognized file. */ }
    }
    for (const {id} of others.sort(newestFirst).slice(retained - 1)) {
      try { unlinkSync(join(store,`${id}.json`)); } catch { /* Another process may have removed it. */ }
    }
  } catch { /* scan fails closed before the next save. */ }
}

export function saveStored(directory: string, data: unknown): Stored {
  return guarded('Could not save the receipt. Check permissions and free space in the Git directory.', () => {
    const json = guarded('Receipt data must be JSON.', () => JSON.stringify(data) as string | undefined);
    if (json === undefined) throw new SetupError('Receipt data must be JSON.');
    const stored: Stored = {id:randomUUID(), createdAt:new Date().toISOString(), data:JSON.parse(json)};
    const contents = encode(stored);
    if (Buffer.byteLength(contents) > maxBytes) throw new SetupError('Receipt is too large to save. The limit is 64 KiB.');
    const store = openStore(directory,true)!;
    scan(store,maxEntries-1);
    publish(store,stored.id,contents);
    prune(store,stored.id);
    return stored;
  });
}

export function readStored(directory: string, id: string): Stored {
  if (typeof id !== 'string' || !uuid.test(id)) throw new SetupError('Use the full lowercase receipt ID.');
  return guarded('Cannot read this receipt. It is damaged or inaccessible.', () => {
    const store = openStore(directory);
    try { if (store) return load(store,id); }
    catch (error) { if (!missing(error)) throw error; }
    throw new SetupError('Receipt not found for this worktree and configuration.');
  });
}

export function historyStored(directory: string): Stored[] {
  return guarded('Cannot read the local receipt store. Check its permissions.', () => {
    const store = openStore(directory);
    if (!store) return [];
    const receipts: Stored[] = [];
    for (const id of scan(store)) {
      try { receipts.push(load(store,id)); }
      catch {
        // A concurrent save can prune a receipt after it was listed.
        if (scan(store).includes(id)) throw new SetupError(`Saved receipt ${id} is damaged or inaccessible.`);
      }
    }
    return receipts.sort(newestFirst).slice(0,retained);
  });
}
