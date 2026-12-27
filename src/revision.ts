import { spawnSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';

type Evidence = { revision: string | null; cleanliness: 'CLEAN' | 'DIRTY' | 'UNKNOWN' };

function git(cwd: string, args: string[], input?: string): string {
  // Inherited Git variables can redirect repository discovery, the index or tracing.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const result = spawnSync('git', [
    '--no-optional-locks', '--literal-pathspecs', '--no-pager',
    '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args,
  ], {
    cwd, env: {...env, GIT_NO_LAZY_FETCH:'1', GIT_TERMINAL_PROMPT:'0'},
    encoding:'utf8', input, stdio:'pipe', windowsHide:true, timeout:5000, maxBuffer:16 * 1024 * 1024,
  });
  if (result.error || result.status !== 0 || result.stderr || result.stdout.includes('\uFFFD')) throw new Error();
  return result.stdout;
}

function head(directory: string): string {
  const revision = git(directory, ['rev-parse','--verify','HEAD^{commit}']).trim();
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(revision)) throw new Error();
  return revision;
}

function pathspec(root: string, file: string): string {
  if (!isAbsolute(file) || !lstatSync(file).isFile()) throw new Error();
  const path = relative(root,realpathSync.native(file));
  if (isAbsolute(path) || path.startsWith(`..${sep}`) || path === '..') throw new Error();
  return path.split(sep).join('/');
}

function inspect(root: string, paths: string[], wholeTree: boolean): Evidence['cleanliness'] {
  const missing = new Set(paths);
  const selection = wholeTree ? [] : paths;
  const tracked: string[] = [];
  const index = git(root,['ls-files','-v','--stage','-z','--',...selection]);
  for (const entry of index.split('\0')) {
    if (!entry) continue;
    // Reject assume-unchanged, skip-worktree, conflicts and nested worktrees.
    const match = /^H (?:100644|100755|120000) [a-f0-9]+ 0\t(.+)$/s.exec(entry);
    if (!match) return 'UNKNOWN';
    tracked.push(match[1]!);
    missing.delete(match[1]!);
  }
  // Even status can invoke an external clean/process filter on tracked files.
  if (tracked.length) {
    const attrs = git(root,['check-attr','-z','--stdin','filter'],tracked.join('\0') + '\0');
    const fields = attrs.split('\0');
    if (fields.length !== tracked.length * 3 + 1) return 'UNKNOWN';
    for (let i = 2; i < fields.length; i += 3) {
      if (fields[i] !== 'unspecified' && fields[i] !== 'unset') return 'UNKNOWN';
    }
  }
  const status = git(root,['status','--porcelain=v1','-z','--no-renames','--untracked-files=all','--',...selection]);
  for (const entry of status.split('\0')) {
    if (entry.startsWith('?? ')) missing.delete(entry.slice(3));
  }
  // An ignored or otherwise invisible input cannot establish cleanliness.
  if (missing.size) return 'UNKNOWN';
  return status ? 'DIRTY' : 'CLEAN';
}

export function readRevision(directory: string, inputs: string[], wholeTree = inputs.length === 0): Evidence {
  let revision: string | null = null;
  try {
    revision = head(directory);
    const root = realpathSync.native(git(directory,['rev-parse','--show-toplevel']).replace(/\n$/, ''));
    const paths = inputs.map(file => pathspec(root,file));
    const cleanliness = inspect(root,paths,wholeTree);
    if (inputs.every((file,i) => pathspec(root,file) === paths[i]) && head(directory) === revision) {
      return {revision, cleanliness};
    }
  } catch { /* Git diagnostics and local paths are private. */ }
  return {revision, cleanliness:'UNKNOWN'};
}
