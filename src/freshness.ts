import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type BigIntStats } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { readRevision } from './revision.js';

export type Snapshot = {
  revision: string | null;
  cleanliness: 'CLEAN' | 'DIRTY' | 'UNKNOWN';
  digest: string | null;
  count: number;
};

const maxFiles = 256;
const maxFileBytes = 8 * 1024 * 1024;
const maxTotalBytes = 32 * 1024 * 1024;

function inspect(file: string) {
  // A regular leaf can still be reached through a symlink or a junction.
  for (let dir = dirname(file); dir !== dirname(dir); dir = dirname(dir)) {
    if (!lstatSync(dir).isDirectory()) throw new Error();
  }
  const stat = lstatSync(file,{bigint:true});
  if (!stat.isFile() || !(stat.mode & 0o444n) || stat.size > maxFileBytes) throw new Error();
  return stat;
}

function assertSame(a: BigIntStats, b: BigIntStats, acrossGit = false) {
  // On Windows, Git inspection can advance change time without a write.
  const checkChangeTime = !acrossGit || process.platform !== 'win32';
  // Windows Node 22.14 can omit the volume ID from lstat but supply it on fstat.
  const knownDevice = process.platform !== 'win32' || a.dev !== 0n;
  if (!b.isFile() || (knownDevice && a.dev !== b.dev) || a.ino !== b.ino || a.size !== b.size ||
      a.mtimeNs !== b.mtimeNs || (checkChangeTime && a.ctimeNs !== b.ctimeNs)) throw new Error();
}

function contentHash(file: string, stat: BigIntStats, buffer: Buffer) {
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = fstatSync(fd,{bigint:true});
    assertSame(stat,opened,true);
    const hash = createHash('sha256');
    for (let remaining = Number(stat.size); remaining > 0;) {
      const n = readSync(fd,buffer,0,Math.min(buffer.length,remaining),null);
      if (!n) throw new Error();
      hash.update(buffer.subarray(0,n));
      remaining -= n;
    }
    assertSame(opened,fstatSync(fd,{bigint:true}));
    return hash.digest();
  } finally { closeSync(fd); }
}

// Source observations only. The caller includes the configuration in inputs.
export function snapshot(directory: string, inputs: string[]): Snapshot {
  const unknown: Snapshot = {revision:null,cleanliness:'UNKNOWN',digest:null,count:0};
  try {
    const files = new Set<string>();
    for (const file of inputs) {
      if (!isAbsolute(file) || file.length > 32768 || resolve(file) !== file) return unknown;
      files.add(file);
      if (files.size > maxFiles) return unknown;
    }
    if (!files.size) return unknown;
    unknown.count = files.size;
    let total = 0;
    const entries = [...files].sort().map(file => {
      const stat = inspect(file);
      total += Number(stat.size);
      if (total > maxTotalBytes) throw new Error();
      return {file,stat};
    });
    // Validate worktree membership before opening any input for reading.
    const evidence = readRevision(directory,[...files],true);
    unknown.revision = evidence.revision;
    if (!evidence.revision || evidence.cleanliness === 'UNKNOWN') return unknown;
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(64 * 1024);
    for (const {file,stat} of entries) {
      const path = relative(directory,file).split(sep).join('/');
      hash.update(path).update('\0').update(contentHash(file,stat,buffer));
    }
    for (const {file,stat} of entries) assertSame(stat,inspect(file),true);
    return {...evidence,digest:hash.digest('hex'),count:files.size};
  } catch { return unknown; }
}

export function compareSnapshots(a: Snapshot, b: Snapshot): 'UNCHANGED' | 'STALE' | 'UNKNOWN' {
  if ((a.revision && b.revision && a.revision !== b.revision) ||
      (a.digest && b.digest && a.digest !== b.digest) ||
      (a.cleanliness === 'CLEAN' && b.cleanliness === 'DIRTY')) return 'STALE';
  if (!a.revision || !b.revision || !a.digest || !b.digest || a.count <= 0 || a.count !== b.count ||
      a.cleanliness !== 'CLEAN' || b.cleanliness !== 'CLEAN') return 'UNKNOWN';
  return 'UNCHANGED';
}
