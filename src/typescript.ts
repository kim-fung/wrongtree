export const isTypeScript = (file: string) => /\.[cm]?ts$/.test(file);

export const typeScriptHint = 'Use only erasable TypeScript with explicit import extensions, or point entry to compiled JavaScript and add the original sources to inputs.';

// CLI execArgv is not inherited by a spawned service. Request stripping even
// if the parent already opted in, including on early Node 22/23 releases.
export function serviceFlags(file: string): string[] {
  if (!isTypeScript(file)) return [];
  if (process.features.typescript === 'transform') return ['--no-experimental-transform-types','--experimental-strip-types'];
  return ['--experimental-strip-types'];
}
