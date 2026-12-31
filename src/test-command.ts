import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { programExists } from './process.js';

/** Static hints only. The command is never started or repeated in the output. */
export function commandAdvice(directory:string,command:string[]):string[] {
  const [program,...args]=command;
  const advice:string[]=[];
  if (!programExists(program!,directory)) advice.push('The test command\'s program was not found. Check its spelling and your PATH.');
  const missing=args.some(arg=>/^[\w./\\][\w./\\ -]*\.(?:[cm]?[jt]sx?|py)$/.test(arg) &&
    !statSync(resolve(directory,arg),{throwIfNoEntry:false}));
  if (missing) advice.push('The test command names a file that does not exist. Check its spelling.');
  return advice;
}
