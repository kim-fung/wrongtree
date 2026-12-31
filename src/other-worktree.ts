import { execFileSync } from 'node:child_process';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

function gitFolder(directory:string) {
  for (let folder=directory;;folder=dirname(folder)) {
    if (lstatSync(join(folder,'.git'),{throwIfNoEntry:false})) return folder;
    if (dirname(folder)===folder) return undefined;
  }
}

function repository(folder:string) {
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key)));
  const common=execFileSync('git',['rev-parse','--git-common-dir'],{cwd:folder,env,stdio:'pipe',timeout:5000,encoding:'utf8'}).trimEnd();
  return realpathSync.native(resolve(folder,common));
}

// Worktrees often share installed packages or environments through a link. Those are tools, not tests.
export const installed=/[\\/](?:node_modules|site-packages|\.?venv)(?:[\\/]|$)/;

/**
 * Finds paths into a sibling worktree of the same repository, including folders, globs and --flag=path values.
 * Unrelated repositories, environment files and the allowed roots are accepted. Paths resolve from base.
 */
export function otherWorktree(directory:string,args:string[],allowed:string[]=[],base=directory):boolean {
  const home=gitFolder(realpathSync.native(directory));
  if (!home) return false;
  const folders=new Set<string>();
  for (const arg of args) for (const value of [arg,arg.slice(arg.indexOf('=')+1)]) {
    const glob=value.search(/[*?[{]/);
    const path=glob<0?value:value.slice(0,glob).replace(/[^\\/]*$/,'');
    try {
      const file=realpathSync.native(resolve(base,path));
      const folder=installed.test(file) || /(?:[\\/]\.env(?:\.[^\\/]*)?|\.env)$/.test(file)?undefined:gitFolder(statSync(file).isDirectory()?file:dirname(file));
      if (folder && folder!==home && !allowed.includes(folder)) folders.add(folder);
    } catch { /* Most arguments are not paths. Missing files are reported separately. */ }
  }
  if (!folders.size) return false;
  try {
    const own=repository(home);
    return [...folders].some(folder=>repository(folder)===own);
  } catch {return false;}
}
