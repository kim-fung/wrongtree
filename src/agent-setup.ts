import {
  closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitRoot, SetupError } from './config.js';

export type AgentSetup = {
  schemaVersion: 1;
  client: string;
  files: string[];
  status: 'preview' | 'installed' | 'unchanged' | 'conflict';
  exitCode: 0 | 2;
};

const maxBytes = 64 * 1024;
const templates = fileURLToPath(new URL('../integrations/', import.meta.url));
const skill = 'wrongtree/SKILL.md';

// Source and destination pairs, in creation order. Codex gets its policy first so
// an interrupted install never leaves a skill that allows implicit invocation.
const clients: Record<string, [source: string, file: string][]> = {
  claude: [[skill, '.claude/skills/wrongtree/SKILL.md']],
  codex: [
    ['wrongtree/agents/openai.yaml', '.agents/skills/wrongtree/agents/openai.yaml'],
    [skill, '.agents/skills/wrongtree/SKILL.md'],
  ],
  opencode: [[skill, '.opencode/skills/wrongtree/SKILL.md']],
  cursor: [['cursor/wrongtree.mdc', '.cursor/rules/wrongtree.mdc']],
  copilot: [[skill, '.github/skills/wrongtree/SKILL.md']],
};

function hasCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === code;
}

function entry(path: string) {
  try { return lstatSync(path,{bigint:true}); }
  catch (error) {
    if (hasCode(error,'ENOENT')) return undefined;
    throw error;
  }
}

function projectRoot(directory: string): string {
  let root: string, home: string | undefined;
  try {
    root = realpathSync.native(directory);
    if (gitRoot(root) !== root) throw new Error();
  } catch { throw new SetupError('Run agent setup from the root of a trusted Git worktree. Git must be on PATH.'); }
  try { home = realpathSync.native(homedir()); } catch { /* No home directory to protect. */ }
  if (root === home) throw new SetupError('Agent setup is project-only. It will not write to your home directory.');
  return root;
}

function template(source: string): Buffer {
  try {
    const path = join(templates,source);
    const stat = lstatSync(path);
    if (!stat.isFile() || !stat.size || stat.size > maxBytes) throw new Error();
    return readFileSync(path);
  } catch { throw new SetupError('Agent template is missing or unreadable. Reinstall or rebuild WrongTree.'); }
}

// Git may have converted line endings in a committed copy.
function normalized(contents: Buffer): string {
  return contents.toString('latin1').replaceAll('\r\n','\n');
}

// lstat reports symlinks and Windows junctions as links, not directories.
function openParents(root: string, file: string, create = false): 'ready' | 'absent' | 'conflict' {
  let path = root;
  for (const part of file.split('/').slice(0,-1)) {
    path = join(path,part);
    if (create) {
      try { mkdirSync(path); }
      catch (error) { if (!hasCode(error,'EEXIST')) throw error; }
    }
    const stat = entry(path);
    if (!stat) return 'absent';
    if (!stat.isDirectory()) return 'conflict';
  }
  return 'ready';
}

function inspect(root: string, file: string, contents: Buffer): 'absent' | 'same' | 'conflict' {
  const parents = openParents(root,file);
  if (parents !== 'ready') return parents;
  const path = join(root,file);
  const stat = entry(path);
  if (!stat) return 'absent';
  if (!stat.isFile() || stat.size > maxBytes) return 'conflict';
  return normalized(readFileSync(path)) === normalized(contents) ? 'same' : 'conflict';
}

function create(root: string, file: string, contents: Buffer): boolean {
  if (openParents(root,file,true) !== 'ready') return false;
  const path = join(root,file);
  let fd: number;
  try { fd = openSync(path,'wx'); }
  catch (error) {
    if (hasCode(error,'EEXIST')) return false;
    throw error;
  }
  let complete = false;
  try {
    // A parent may have been swapped for a link between the check and the open.
    if (openParents(root,file) === 'ready') {
      writeFileSync(fd,contents);
      complete = true;
    }
  } finally {
    if (!complete) {
      try {
        const {dev,ino} = fstatSync(fd,{bigint:true});
        const current = entry(path);
        if (current?.isFile() && current.ino===ino) {
          // Windows Node 22.14 can report dev=0 for lstat. Compare handles
          // while the original is still open, so an inode cannot be reused.
          const other=openSync(path,'r');
          try {
            const actual=fstatSync(other,{bigint:true});
            if (actual.dev===dev && actual.ino===ino) unlinkSync(path);
          } finally { closeSync(other); }
        }
      } catch { /* The setup already failed. */ }
    }
    closeSync(fd);
  }
  return complete;
}

export function agentSetup(client: string, write: boolean, directory = process.cwd()): AgentSetup {
  if (!Object.hasOwn(clients,client)) {
    throw new SetupError(`Unknown agent client. Choose ${Object.keys(clients).join(', ')}.`);
  }
  const root = projectRoot(directory);
  const targets = clients[client]!.map(([source,file]) => ({file,contents:template(source)}));
  const result = (status: AgentSetup['status']): AgentSetup => ({
    schemaVersion:1, client, files:targets.map(({file}) => file), status, exitCode:status === 'conflict' ? 2 : 0,
  });
  try {
    const states = targets.map(({file,contents}) => inspect(root,file,contents));
    if (states.includes('conflict')) return result('conflict');
    if (states.every(state => state === 'same')) return result('unchanged');
    if (!write) return result('preview');
    for (const [index,{file,contents}] of targets.entries()) {
      if (states[index] === 'absent' && !create(root,file,contents)) return result('conflict');
    }
    return result('installed');
  } catch {
    throw new SetupError('Could not complete agent setup. Existing files were not changed. New files or directories may remain. Review them before retrying.');
  }
}
