import { readFileSync, lstatSync } from 'node:fs';
import { delimiter, join, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SetupError, type Project } from './config.js';
import { serviceFlags } from './typescript.js';

type Service = Project['selected'][number];
const pythonDir=fileURLToPath(new URL('../integrations/python/',import.meta.url));

// On Windows, handing a new file's absolute path to a child can itself
// coincide with metadata changes. Only shorten the launch argument when it
// resolves to the exact same file. Keep the observer's canonical path intact.
export function windowsEntryArgument(directory:string, file:string) {
  const path = win32.relative(directory, file);
  const argument = `.\\${path}`;
  return path && !win32.isAbsolute(path) && win32.resolve(directory, argument) === file ? argument : file;
}

export function serviceCommand(service:Service,preload:string,directory:string) {
  const python=service.python;
  if (!python) {
    const entry = process.platform === 'win32' ? windowsEntryArgument(directory,service.file) : service.file;
    return [process.execPath,...serviceFlags(service.file),'--import',preload,entry];
  }
  return [python.command,'-I','-B',join(pythonDir,'serve.py'),python.kind,python.app,python.command,python.prefix??''];
}

export function pythonTestEnv(env:NodeJS.ProcessEnv) {
  return {PYTHONDONTWRITEBYTECODE:'1',PYTHONPATH:[pythonDir,env.PYTHONPATH].filter(Boolean).join(delimiter)};
}

// The launcher checks its interpreter selection before it loads any app code.
// Require a complete report once the application's own listener is ready.
export function interpreterEvidence(dir:string,service:Service) {
  try {
    const file=join(dir,`${service.service}.interpreter`);
    const stat=lstatSync(file);
    if (!stat.isFile() || stat.size>256) throw new Error();
    const {version,environment}=JSON.parse(readFileSync(file,'utf8'));
    if (typeof version!=='string' || !/^3\.[1-9]\d\.\d{1,3}$/.test(version) ||
        (environment!=='system' && environment!=='venv') || (service.python?.prefix && environment!=='venv')) throw new Error();
    return {service:service.service,version,environment:environment as 'system'|'venv',interface:service.python!.kind};
  } catch {throw new SetupError(`Could not confirm the Python interpreter for ${service.service}.`);}
}
