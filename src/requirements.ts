import { lstatSync } from 'node:fs';
import { join } from 'node:path';

const directory = 'requirements';
const maxFiles = 16;
const maxDepth = 4;
const maxEdges = 64;
const maxTotalBytes = 512 * 1024;
const purpose = '(?:base|common|core|main|default|app|web|api|server|prod|production|staging|dev|develop|development|local|test|tests|testing|ci|docs|lint|build|deploy|docker|heroku)';
const rootName = new RegExp(`^(?:requirements(?:[-_.]${purpose})?|${purpose}[-_.]requirements)\\.txt$`);
const nestedName = new RegExp(`^(?:requirements|(?:requirements[-_.])?${purpose}|${purpose}[-_.]requirements)\\.txt$`);

type Source = {root:string, file:string, text:string, depth:number};
type Read = (file:string, label:string, limit:number) => string | undefined;

// Resolve against the including file, as pip does. Only allowlisted names are returned.
function resolveInclude(from:string, value:string): string | undefined {
  const name = value.startsWith('./') ? value.slice(2) : value;
  if (from.startsWith(`${directory}/`)) return nestedName.test(name) ? `${directory}/${name}` : undefined;
  if (rootName.test(name)) return name;
  return name.startsWith(`${directory}/`) && nestedName.test(name.slice(directory.length + 1)) ? name : undefined;
}

// A real directory of this project, not a link, another checkout or a Python environment.
function identity(folder:string): string | undefined {
  try {
    const path = join(folder,directory);
    const stat = lstatSync(path,{throwIfNoEntry:false,bigint:true});
    if (!stat?.isDirectory()) return;
    if (['.git','pyvenv.cfg'].some(name => lstatSync(join(path,name),{throwIfNoEntry:false}))) return;
    return `${stat.dev}:${stat.ino}`;
  } catch { return; }
}

/** Follow bounded local includes breadth first. Labels never contain the included path. */
export function localIncludes(folder:string, roots:{file:string, text:string}[], known:string[],
  read:Read, notes:string[]): {label:string, text:string}[] {
  const found: {label:string, text:string}[] = [];
  const seen = new Set(known);
  const queue: Source[] = roots.map(({file,text}) => ({root:file,file,text,depth:0}));
  let edges = 0;
  let bytes = 0;
  const stop = () => {
    notes.push('Some local requirements includes were not followed: limit reached.');
    return found;
  };
  for (const source of queue) {
    let continued = false;
    for (const line of source.text.split(/\r?\n/)) {
      const value = continued ? undefined
        : /^\s*(?:-r\s*|--requirement(?:\s+|\s*=\s*))([\w./-]{1,80})(?:\s+#.*|\s*)$/.exec(line)?.[1];
      continued = line.endsWith('\\');
      if (!value) continue;
      if (++edges > maxEdges) return stop();
      const file = resolveInclude(source.file,value);
      if (!file || seen.has(file)) continue;
      if (source.depth >= maxDepth || seen.size - known.length >= maxFiles || bytes >= maxTotalBytes) return stop();
      seen.add(file);
      const nested = file.startsWith(`${directory}/`);
      const before = nested ? identity(folder) : undefined;
      if (nested && !before) continue;
      const label = `${source.root}: local include`;
      const text = read(file,label,maxTotalBytes - bytes);
      if (text === undefined || (nested && identity(folder) !== before)) continue;
      bytes += Buffer.byteLength(text);
      found.push({label,text});
      queue.push({root:source.root,file,text,depth:source.depth + 1});
    }
  }
  return found;
}
