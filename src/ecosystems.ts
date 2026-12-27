import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync } from 'node:fs';
import { join } from 'node:path';

type Ecosystems = {languages:string[], frameworks:string[], evidence:{name:string, source:string}[], notes:string[]};
type Element = {name:string, attributes:Map<string,string>, text:string, children:Element[]};

const maxBytes = 256 * 1024;
const maxEntries = 10_000;
const maxProjects = 4;
const maxDepth = 64;
const maxLine = 2048;

const fixed = ['go.mod','pom.xml','build.gradle','build.gradle.kts','composer.json','Gemfile','Cargo.toml'];
const markers = new Set(fixed.map(name => name.toLowerCase()));
const dotnet = [['.csproj','C#'],['.fsproj','F#'],['.vbproj','Visual Basic']] as const;
const projectFile = (name:string) => dotnet.find(([extension]) => name.length > extension.length && name.toLowerCase().endsWith(extension));

/** Accepts a filename, not a path. A marker identifies a project folder, not a web service. */
export function ecosystemMarker(name:string): boolean {
  return !/[\\/]/.test(name) && (markers.has(name.toLowerCase()) || projectFile(name) !== undefined);
}

function readManifest(folder:string, file:string, label:string, note:(text:string)=>void): string | undefined {
  const path = join(folder,file);
  try {
    const stat = lstatSync(path,{throwIfNoEntry:false});
    if (!stat) return;
    if (!stat.isFile() || stat.nlink !== 1) return note(`Ignored ${label}: expected a regular file without links.`) as undefined;
    if (stat.size > maxBytes) return note(`Ignored ${label}: exceeds 256 KiB.`) as undefined;
    const fd = openSync(path,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const opened = fstatSync(fd);
      // On Windows Node 22.14 lstat may return dev=0 while fstat supplies the volume ID.
      const deviceKnown = process.platform !== 'win32' || stat.dev !== 0;
      if (!opened.isFile() || opened.nlink !== 1 || (deviceKnown && opened.dev !== stat.dev)
        || opened.ino !== stat.ino || opened.size !== stat.size) {
        return note(`Ignored ${label}: metadata changed during discovery.`) as undefined;
      }
      const buffer = Buffer.alloc(stat.size);
      if (readSync(fd,buffer,0,stat.size,0) !== stat.size) throw new Error();
      return new TextDecoder('utf-8',{fatal:true}).decode(buffer);
    } finally { closeSync(fd); }
  } catch { note(`Could not inspect ${label}.`); }
}

function listNames(folder:string): string[] | undefined {
  try {
    if (!lstatSync(folder).isDirectory()) return;
    const directory = opendirSync(folder);
    try {
      const names: string[] = [];
      for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
        if (names.length === maxEntries) return;
        names.push(entry.name);
      }
      return names;
    } finally { directory.closeSync(); }
  } catch { /* The caller reports incomplete discovery without the path. */ }
}

// Accepts plain elements only. Document types and malformed markup yield no evidence.
function parseXml(text:string): Element | undefined {
  const top: Element = {name:'', attributes:new Map(), text:'', children:[]};
  const stack = [top];
  const token = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<\/([\w:.-]+)\s*>|<([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>|([^<]+)/y;
  while (token.lastIndex < text.length) {
    const match = token.exec(text);
    if (!match) return;
    const [,cdata,closing,opening,attributes,empty,plain] = match;
    const current = stack[stack.length - 1]!;
    if (closing !== undefined) {
      if (stack.length === 1 || current.name !== closing) return;
      stack.pop();
    } else if (opening !== undefined) {
      const element: Element = {name:opening, attributes:new Map(), text:'', children:[]};
      for (const pair of attributes!.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
        element.attributes.set(pair[1]!,pair[2] ?? pair[3]!);
      }
      current.children.push(element);
      if (!empty && stack.push(element) > maxDepth) return;
    } else current.text += cdata ?? plain ?? '';
  }
  return stack.length === 1 && top.children.length === 1 && !top.text.trim() ? top.children[0] : undefined;
}

const children = (element:Element | undefined, name:string) => element?.children.filter(child => child.name === name) ?? [];
const value = (element:Element, name:string) => children(element,name)[0]?.text.trim();

function aspNet(project:Element): string | undefined {
  const web = 'Microsoft.NET.Sdk.Web';
  const shared = 'Microsoft.AspNetCore.App';
  const includes = (list:string | undefined, name:string) =>
    list?.split(';').some(item => item.trim().split('/')[0]!.toLowerCase() === name.toLowerCase());
  const active = (element:Element) => !element.attributes.has('Condition');
  if (includes(project.attributes.get('Sdk'),web)
    || children(project,'Sdk').some(item => active(item) && includes(item.attributes.get('Name'),web))
    || children(project,'Import').some(item => active(item) && includes(item.attributes.get('Sdk'),web))) return web;
  if (children(project,'ItemGroup').filter(active).flatMap(group => children(group,'FrameworkReference'))
    .some(item => active(item) && includes(item.attributes.get('Include'),shared))) return shared;
}

function mavenBoot(project:Element): string | undefined {
  const boot = (element:Element) => value(element,'groupId') === 'org.springframework.boot';
  const parent = 'spring-boot-starter-parent';
  if (children(project,'parent').some(item => boot(item) && value(item,'artifactId') === parent)) return parent;
  const dependency = children(project,'dependencies').flatMap(list => children(list,'dependency')).find(item =>
    boot(item) && /^spring-boot(?:-|$)/.test(value(item,'artifactId') ?? '')
    && ['compile','runtime',undefined].includes(value(item,'scope')) && value(item,'optional') !== 'true');
  if (dependency) return 'org.springframework.boot';
  if (mavenPlugins(project).some(item => boot(item) && value(item,'artifactId') === 'spring-boot-maven-plugin')) return 'spring-boot-maven-plugin';
}

function mavenPlugins(project:Element): Element[] {
  return children(project,'build').flatMap(build => children(build,'plugins')).flatMap(list => children(list,'plugin'));
}

// Literal single-line declarations only. Variables, catalogs and applied scripts stay unresolved.
function gradle(text:string): {java:boolean, boot:boolean} {
  const result = {java:false, boot:false};
  const stack: string[] = [];
  let buffer = '';
  function flush() {
    const statement = buffer.trim();
    buffer = '';
    if (statement.length > maxLine) return '';
    const block = stack.length > 1 ? 'nested' : stack[0];
    if (block === 'plugins') {
      if (/^(?:java|`java-library`|id\s*\(?\s*(['"])java(?:-library)?\1\s*\)?)$/.test(statement)) result.java = true;
      if (/^id\s*\(?\s*(['"])org\.springframework\.boot\1\s*\)?(?:\s+version\s*\(?\s*(?:'[^']*'|"[^"]*"|[\w.]+)\s*\)?)?$/.test(statement)) result.boot = true;
    } else if (block === undefined) {
      const plugin = /^apply\s*\(?\s*plugin\s*[:=]\s*(['"])([\w.-]+)\1\s*\)?$/.exec(statement)?.[2];
      if (plugin === 'java' || plugin === 'java-library') result.java = true;
      if (plugin === 'org.springframework.boot') result.boot = true;
    } else if (block === 'dependencies'
      && /^(?:implementation|api)\s*\(?\s*(['"])org\.springframework\.boot:spring-boot[\w-]*(?::[^'"]*)?\1\s*\)?$/.test(statement)) result.boot = true;
    return statement;
  }
  const token = /"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|"(?:[^"\\\n]+|\\.)*"?|'(?:[^'\\\n]+|\\.)*'?|\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|[\s\S]/g;
  for (const [part] of text.matchAll(token)) {
    if (part.startsWith('//') || part.startsWith('/*')) buffer += ' ';
    else if (part === '{') stack.push(flush());
    else if (part === '}') { flush(); stack.pop(); }
    else if (part === '\n' || part === ';') flush();
    else buffer += part;
  }
  flush();
  return result;
}

function goModules(text:string): Set<string> {
  const names = new Set<string>();
  let block = '';
  for (const raw of text.split(/\r?\n/)) {
    if (raw.length > maxLine || /\/\/\s*indirect\b/.test(raw)) continue;
    const line = raw.replace(/\/\/.*$/,'').trim();
    if (line === ')') { block = ''; continue; }
    const open = /^(\w+)\s*\($/.exec(line);
    if (open) { block = open[1]!; continue; }
    const entry = block === 'require' ? line : block ? '' : /^require\s+(.*)$/.exec(line)?.[1] ?? '';
    const name = /^"?([^\s"]+)"?\s+v\S+$/.exec(entry)?.[1];
    if (name) names.add(name);
  }
  return names;
}

// Groups and conditions may never load, so only unconditional top-level gems count.
function requiresRails(text:string): boolean {
  let depth = 0;
  let comment = false;
  for (const raw of text.split(/\r?\n/)) {
    if (raw === '__END__' || raw.length > maxLine) break;
    if (/^=begin\b/.test(raw)) comment = true;
    if (comment) { if (/^=end\b/.test(raw)) comment = false; continue; }
    // A heredoc can contain anything, including lines that look like gems.
    if (/<<[~-]?['"`A-Z_]/.test(raw)) break;
    const line = raw.trim();
    if (/^end\b/.test(line)) { depth = Math.max(0,depth - 1); continue; }
    if (!depth && /^gem[\s(]\s*(['"])rails\1\s*(?:$|[,)#])/.test(line)
      && !/\b(?:groups?|platforms?|install_if|require)\b|\s(?:if|unless)\s/.test(line.replace(/\s#.*$/,''))) return true;
    if (/^(?:if|unless|case|begin|while|until|for|def|class|module)\b/.test(line) && !/\bend\s*(?:#.*)?$/.test(line)
      || /\bdo\s*(?:\|[^|]*\|)?\s*(?:#.*)?$/.test(line)) depth++;
  }
  return false;
}

function cargoPackages(text:string): Set<string> {
  const code = text.replace(/"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|"(?:[^"\\\n]+|\\.)*"?|'[^'\n]*'?|#[^\n]*/g,
    part => part.startsWith('#') ? '' : part.startsWith('"""') || part.startsWith("'''") ? '""' : part);
  const declared = new Map<string,{name:string, optional:boolean, specified:boolean}>();
  let section = '';
  for (const raw of code.split(/\r?\n/)) {
    if (raw.length > maxLine) continue;
    const line = raw.trim();
    if (line.startsWith('[')) { section = /^\[\s*([\w."'-]+)\s*\]$/.exec(line)?.[1]?.replace(/['"]/g,'') ?? ''; continue; }
    const pair = /^["']?([\w-]+)["']?(?:\.([\w-]+))?\s*=\s*(.*)$/.exec(line);
    if (!pair) continue;
    const table = /^dependencies\.([\w-]+)$/.exec(section)?.[1];
    if (section !== 'dependencies' && !table) continue;
    const key = table ?? pair[1]!;
    const field = table ? pair[1] : pair[2];
    const detail = pair[3]!;
    const item = declared.get(key) ?? {name:key, optional:false, specified:false};
    declared.set(key,item);
    const literal=/^(?:"[^"\s][^"]*"|'[^'\s][^']*')$/;
    if (field) {
      if ((field==='workspace' && detail==='true') || (['version','path','git'].includes(field) && literal.test(detail))) item.specified=true;
    } else if (literal.test(detail) || (detail.startsWith('{') && detail.endsWith('}') &&
      /[{,]\s*(?:workspace\s*=\s*true|(?:version|path|git)\s*=\s*(?:"[^"\s][^"]*"|'[^'\s][^']*'))\s*[,}]/.test(detail))) {
      item.specified=true;
    }
    const renamed = field === 'package' ? /^["']([\w-]+)["']$/.exec(detail)?.[1]
      : field ? undefined : /[{,]\s*package\s*=\s*["']([\w-]+)["']/.exec(detail)?.[1];
    if (renamed) item.name = renamed;
    if (field === 'optional' ? detail === 'true' : !field && /[{,]\s*optional\s*=\s*true\b/.test(detail)) item.optional = true;
  }
  return new Set([...declared.values()].filter(item => item.specified && !item.optional).map(item => item.name));
}

function composerRequires(text:string): Record<string,unknown> | undefined {
  try {
    const data: unknown = JSON.parse(text);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return;
    const required = Object.hasOwn(data,'require') ? (data as Record<string,unknown>).require : {};
    return required && typeof required === 'object' && !Array.isArray(required) ? required as Record<string,unknown> : {};
  } catch { /* Reported by the caller without parser details. */ }
}

/**
 * The caller supplies a canonical absolute folder. names, when given, must hold every
 * top-level filename in lowercase; it avoids file system work in unrelated folders.
 */
export function ecosystems(folder:string, names?:ReadonlySet<string>): Ecosystems {
  const result: Ecosystems = {languages:[], frameworks:[], evidence:[], notes:[]};
  const note = (text:string) => { if (!result.notes.includes(text)) result.notes.push(text); };
  function record(group:'languages' | 'frameworks', name:string, source:string) {
    if (result[group].includes(name)) return;
    result[group].push(name);
    result.evidence.push({name,source});
  }

  // Lowercase names cannot open .NET projects on case-sensitive file systems.
  const needsListing = !names || [...names].some(name => projectFile(name));
  const listed = needsListing ? listNames(folder) : undefined;
  if (needsListing && !listed) note('Could not fully list the folder. .NET project files were not checked.');
  const known = names ?? (listed && new Set(listed.map(name => name.toLowerCase())));
  const read = (file:string) => known && !known.has(file.toLowerCase()) ? undefined : readManifest(folder,file,file,note);

  const projects = (listed ?? []).filter(projectFile).sort();
  if (projects.length > maxProjects) note(`Only the first ${maxProjects} .NET project files were checked.`);
  for (const file of projects.slice(0,maxProjects)) {
    const [extension,language] = projectFile(file)!;
    const label = `*${extension}`;
    const text = readManifest(folder,file,label,note);
    if (text === undefined) continue;
    record('languages',language,label);
    const project = parseXml(text);
    if (project?.name !== 'Project') { note(`Could not parse ${label}. No framework was inferred from it.`); continue; }
    const source = aspNet(project);
    if (source) record('frameworks','ASP.NET Core',`${label}: ${source}`);
  }

  const go = read('go.mod');
  if (go !== undefined) {
    record('languages','Go','go.mod');
    const modules = goModules(go);
    let found = false;
    for (const [name,path] of [['Gin','github.com/gin-gonic/gin'],['Fiber','github.com/gofiber/fiber'],['Echo','github.com/labstack/echo']] as const) {
      if (![...modules].some(module => module === path || module.startsWith(`${path}/v`) && /^\d+$/.test(module.slice(path.length + 2)))) continue;
      record('frameworks',name,`go.mod: ${path}`);
      found = true;
    }
    if (!found) note('go.mod cannot show whether this project serves HTTP with net/http.');
  }

  const pom = read('pom.xml');
  if (pom !== undefined) {
    const project = parseXml(pom);
    if (project?.name !== 'project') note('Could not parse pom.xml. No language or framework was inferred from it.');
    else {
      if (mavenPlugins(project).some(item => /^(?:kotlin-maven-plugin|scala-maven-plugin|gmavenplus-plugin)$/.test(value(item,'artifactId') ?? ''))) {
        note('pom.xml uses another JVM language plugin, so Java was not inferred.');
      } else record('languages','Java','pom.xml');
      const source = mavenBoot(project);
      if (source) record('frameworks','Spring Boot',`pom.xml: ${source}`);
    }
  }
  for (const file of ['build.gradle','build.gradle.kts']) {
    const text = read(file);
    if (text === undefined) continue;
    const {java,boot} = gradle(text);
    if (java) record('languages','Java',file);
    else note(`${file} does not directly apply a Java plugin, so its language was not inferred.`);
    if (boot) record('frameworks','Spring Boot',`${file}: org.springframework.boot`);
  }

  const composer = read('composer.json');
  if (composer !== undefined) {
    record('languages','PHP','composer.json');
    const required = composerRequires(composer);
    if (!required) note('Could not parse composer.json. No framework was inferred from it.');
    else for (const [name,key] of [['Laravel','laravel/framework'],['Symfony','symfony/framework-bundle']] as const) {
      if (Object.hasOwn(required,key) && typeof required[key] === 'string') record('frameworks',name,`composer.json: ${key}`);
    }
  }

  const gemfile = read('Gemfile');
  if (gemfile !== undefined) {
    record('languages','Ruby','Gemfile');
    if (requiresRails(gemfile)) record('frameworks','Rails','Gemfile: rails');
  }

  const cargo = read('Cargo.toml');
  if (cargo !== undefined) {
    record('languages','Rust','Cargo.toml');
    const packages = cargoPackages(cargo);
    for (const [name,key] of [['Axum','axum'],['Actix Web','actix-web']] as const) {
      if (packages.has(key)) record('frameworks',name,`Cargo.toml: ${key}`);
    }
  }
  return result;
}
