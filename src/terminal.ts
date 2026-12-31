import type { demo } from './demo.js';
import type { runProject } from './project.js';
import type { checkExisting } from './existing.js';
import type { runBrowser } from './browser.js';

export function terminal(color = Boolean(process.stdout.isTTY && !('NO_COLOR' in process.env) && process.env.TERM !== 'dumb')) {
  const paint = (code: number, value: string) => color ? `\x1b[${code}m${value}\x1b[0m` : value;
  const title = (text: string) => `${paint(1,'WrongTree')}  /  ${text}`;
  const status = (value: string) => {
    if (['PASS','MATCH','STABLE'].includes(value)) return paint(32, value);
    return paint(value === 'UNKNOWN' ? 33 : 31, value);
  };
  function report(r: Awaited<ReturnType<typeof runProject>>) {
    const lines = [title(r.check),
      `Tests: ${status(r.test)}   Runtime: ${status(r.runtime)}   Source: ${status(r.source.status)}`,
      `${r.requests} tracked request${r.requests === 1 ? '' : 's'} · ${r.source.count} inputs`, '',
      ...(r.requiredRequests?[`Required endpoints: ${r.requiredRequests.total-r.requiredRequests.missing}/${r.requiredRequests.total} observed`]:[]),
      ...(r.testCode?[`  Test code: ${status(r.testCode)}`]:[]),
      ...r.participants.map(p => `  ${p.service}: ${status(p.status)}`),
      ...(r.python??[]).map(p=>`  ${p.service}: CPython ${p.version} (${p.environment}, ${p.interface.toUpperCase()})`),
      ...r.modules.map(m => `  ${m.service} modules: ${status(m.status)} (${m.count} observed)${m.changed ? ' · '+status('CHANGED') : ''}`)];
    if (r.advice.length) lines.push('', paint(1,'Next steps'), ...r.advice.map(message => `  ${message}`));
    if (r.rerun) lines.push('', `Rerun: ${r.rerun}`);
    return lines.join('\n');
  }
  function examples(results: Awaited<ReturnType<typeof demo>>, exitCode: number) {
    const lines = [title('Checkout demo'), 'Expected: web and API in the feature worktree. Price: 80.'];
    for (const r of results) {
      lines.push('', `${r.scenario.padEnd(12)}  price ${status(r.test)}   runtime ${status(r.runtime)}`,
        '  ' + r.participants.map(p => `${p.service}: ${status(p.status)}`).join('   '));
      if (r.runtime === 'DIFFERENT') lines.push('  The API ran in another worktree. Check the API target and rerun.');
      if (r.runtime === 'UNKNOWN') lines.push('  Missing request evidence. Enable the API observer and rerun.');
    }
    if (results.length > 1) lines.push('', exitCode ? 'Unexpected demo result.' :
      'All three price tests passed. Only the first route matched.');
    return lines.join('\n');
  }
  function existing(r: Awaited<ReturnType<typeof checkExisting>>) {
    const lines = [title(`${r.check} · existing environment`),
      `Identity: ${status(r.verdict)}   Inputs: ${status(r.inputs.status)}   Tests: NOT_RUN`,
      'Two marker samples. Service-reported evidence only.'];
    for (const s of r.services) {
      lines.push('', `${s.service}: ${status(s.status)}`,
        `  Name: ${s.identity}   Revision: ${s.revision}   Build: ${s.build}`,
        `  Git (${s.scope}): ${s.source}   Instance: ${s.instance}   Request: ${s.participation}`,
        ...s.advice.map(note=>`  ${note}`));
    }
    return [...lines,...r.advice].join('\n');
  }
  function browser(r: Awaited<ReturnType<typeof runBrowser>>) {
    return [title(`${r.check} · browser`),
      `Assertion: ${status(r.test)}   Evidence: ${status(r.verdict)}`,
      `Page: ${status(r.document)}   Script: ${status(r.script)}   API response: ${status(r.api)}`,
      `API identity: ${r.identity}   Instance: ${r.instance}   Request: ${r.participation}`,
      ...r.advice].join('\n');
  }
  return {title, status, report, examples, existing, browser};
}
