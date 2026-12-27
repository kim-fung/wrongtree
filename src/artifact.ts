import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';

type Selection={entry:string;inputs:string[]};
export class ArtifactMismatch extends Error {}
const mib=1024*1024;

function requireFile(condition:unknown):asserts condition {
  if (!condition) throw new Error('Cannot confirm the build record and its files.');
}

// Build records are opt-in, local and bounded. Paths come from configuration,
// never from the contents of the record being checked.
function filePath(root:string,name:string) {
  requireFile(typeof name==='string' && name.length<=1024 && !isAbsolute(name) && !/[\0:\\]/.test(name));
  const parts=name.split('/');
  requireFile(parts.length<=64 && parts.every(part=>part && part!=='.' && part!=='..'));
  let file=root;
  for (const part of parts) {
    file=join(file,part);
    requireFile(!lstatSync(file).isSymbolicLink());
  }
  const actual=realpathSync.native(file);
  const local=relative(root,actual);
  requireFile(local && !local.startsWith('..'+sep) && local!=='..' && !isAbsolute(local));
  return actual;
}

function read(file:string,budget:number) {
  const stat=lstatSync(file,{bigint:true});
  requireFile(stat.isFile() && stat.nlink===1n && stat.size<=budget);
  const fd=openSync(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
  try {
    const start=fstatSync(fd,{bigint:true});
    requireFile(start.isFile() && start.nlink===1n && start.ino===stat.ino && start.size===stat.size &&
      (start.dev===stat.dev || (process.platform==='win32' && stat.dev===0n)));
    const bytes=Buffer.alloc(Number(start.size));
    for (let offset=0;offset<bytes.length;) {
      const n=readSync(fd,bytes,offset,bytes.length-offset,null);
      requireFile(n>0);offset+=n;
    }
    const end=fstatSync(fd,{bigint:true});
    requireFile(start.mtimeNs===end.mtimeNs && start.ctimeNs===end.ctimeNs && start.size===end.size);
    return bytes;
  } finally {closeSync(fd);}
}

function fingerprint(root:string,selection:Selection) {
  requireFile(Array.isArray(selection.inputs) && selection.inputs.length>0 && selection.inputs.length<=64);
  const names=[selection.entry,...[...selection.inputs].sort()];
  const files=names.map(name=>filePath(root,name));
  requireFile(new Set(files).size===files.length);
  let remaining=32*mib;
  const hash=createHash('sha256');
  for (const file of files) {
    const bytes=read(file,Math.min(8*mib,remaining));
    remaining-=bytes.length;
    hash.update(relative(root,file).split(sep).join('/')).update('\0').update(createHash('sha256').update(bytes).digest());
  }
  return {files,digest:hash.digest('hex')};
}

/** Call immediately after a successful build, against the same trusted inputs. */
export function buildRecord(selection:Selection,directory=process.cwd()) {
  try {
    const {digest}=fingerprint(realpathSync.native(directory),selection);
    return {schemaVersion:1,digest};
  } catch {throw new Error('Cannot record this build. Check input paths, links and file sizes.');}
}

export function validateArtifact(directory:string,selection:Selection,record:string) {
  const root=realpathSync.native(directory);
  const manifest=filePath(root,record);
  const captured=read(manifest,1024);
  const value=JSON.parse(captured.toString('utf8'));
  requireFile(value?.schemaVersion===1 && Object.keys(value).length===2 && typeof value.digest==='string' && /^[a-f0-9]{64}$/.test(value.digest));
  const {files,digest}=fingerprint(root,selection);
  requireFile(!files.includes(manifest));
  if (digest!==value.digest) throw new ArtifactMismatch();
  return {files:[manifest,...files],verify(){
    requireFile(filePath(root,record)===manifest && read(manifest,1024).equals(captured));
    requireFile(fingerprint(root,selection).digest===digest);
  }};
}
