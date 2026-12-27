import { SetupError } from './config.js';
import { isMarkerId, isMarkerPath } from './marker.js';

type Mode = 'existing' | 'browser';
type Field = { label: string; fallback?: string; valid: (value: string) => boolean; hint: string };

const port = {
  valid: (value: string) => /^[1-9][0-9]{0,4}$/.test(value) && Number(value) <= 65535,
  hint: 'Use a decimal port from 1 to 65535.',
};
const path = {valid:isMarkerPath, hint:'Use a simple local path starting with /, without a query or fragment.'};
const id = {valid:isMarkerId, hint:'Use a non-secret ID of 1–128 letters, digits, dots, underscores or hyphens, starting with a letter or digit.'};
const shared = {
  apiPort: {...port, label:'API port', fallback:'4200'},
  marker: {...path, label:'API build marker path', fallback:'/__build.json'},
  apiBuild: {...id, label:'Expected API build ID'},
};
const browser = {
  ...shared,
  webPort: {...port, label:'Web port', fallback:'4100'},
  page: {...path, label:'Page path', fallback:'/', valid:(value: string) => value === '/' || isMarkerPath(value)},
  script: {...path, label:'Script path', fallback:'/app.js'},
  request: {...path, label:'API request path', fallback:'/checkout'},
  webBuild: {...id, label:'Expected web build ID'},
  revision: {
    label:'Expected API Git revision', valid:(value: string) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value),
    hint:'Use the full API Git revision (40 or 64 lowercase hexadecimal characters).',
  },
  click: {...id, label:'Click target data-testid'},
  result: {...id, label:'Result data-testid'},
  text: {
    label:'Expected visible text',
    valid:(value: string) => value.length > 0 && value.length <= 256 && value.trim() === value && !value.includes('\0'),
    hint:'Use 1–256 characters without leading or trailing whitespace or NUL.',
  },
} satisfies Record<string, Field>;

function fields(mode: Mode): Record<string, Field> {
  if (mode === 'existing') return shared;
  if (mode === 'browser') return browser;
  throw new SetupError('Choose existing or browser for the template.');
}

function validate(key: string, field: Field, value: string) {
  if (typeof value !== 'string' || !field.valid(value)) throw new SetupError(`${key}: ${field.hint}`);
}

export function template(mode: Mode, values: Record<string,string> = {}): {config:object; notes:string[]; missing:string[]} {
  const allowed = fields(mode);
  const keys=Object.keys(allowed);
  if (mode==='browser') keys.push('channel');
  if (!values || typeof values !== 'object' || Array.isArray(values) || Object.keys(values).some(key => !keys.includes(key))) {
    throw new SetupError(`Use only these ${mode} fields: ${keys.join(', ')}.`);
  }
  const missing: string[] = [];
  function read(key: keyof typeof browser): string {
    const field = allowed[key]!;
    if (Object.hasOwn(values,key)) {
      const value = values[key]!;
      validate(key,field,value);
      return value;
    }
    if (field.fallback !== undefined) return field.fallback;
    missing.push(key);
    return `<required: ${key}>`;
  }

  const api = {port:Number(read('apiPort')), identity:{path:read('marker'), build:read('apiBuild')}};
  let config: object;
  if (mode === 'existing') {
    config = {services:{api}, checks:{default:{services:['api']}}};
  } else {
    const web = {port:Number(read('webPort'))};
    const channel=Object.hasOwn(values,'channel')?values.channel:undefined;
    if (channel!==undefined && channel!=='chrome' && channel!=='msedge') throw new SetupError('Use chrome or msedge for channel, or omit it.');
    const check = {
      web:'web', api:'api', page:read('page'), script:read('script'), request:read('request'),
      webBuild:read('webBuild'), revision:read('revision'), click:read('click'), result:read('result'), text:read('text'),
      ...(channel?{channel}:{}),
    };
    if (web.port === api.port) throw new SetupError('Choose different webPort and apiPort values.');
    if (check.page === check.script) throw new SetupError('Choose different page and script paths.');
    if (check.request === api.identity.path) throw new SetupError('Choose different request and marker paths.');
    // Any short string label would itself be valid visible text in loadBrowser.
    const preview = missing.includes('text') ? {...check,text:{required:'text'}} : check;
    config = {services:{web,api}, checks:{default:{browser:preview}}};
  }
  const notes = missing.length ? [`Preview only. Supply required fields before writing: ${missing.join(', ')}.`] : [];
  if (mode === 'existing') notes.push(
    'This starter expects service "api". If your intended marker uses another name, rename the api key under services and the "api" entry in checks.default.services to that name.',
    'A match requires a clean Git worktree. This starter checks the whole worktree: even an untracked wrongtree.json causes CHANGED (exit 21) with a matching marker. Review git status and commit intended changes before checking. If HEAD moves, rebuild and restart from the new revision and verify the expected build ID.'
  );
  return {config,notes,missing};
}

export async function guidedTemplate(mode: Mode, ask: (prompt:string) => Promise<string|undefined>): Promise<ReturnType<typeof template>|undefined> {
  const values: Record<string,string> = {};
  for (const [key,field] of Object.entries(fields(mode))) {
    const answer = await ask(`${field.label} [${field.fallback ?? 'required'}]: `);
    if (answer === undefined) return undefined;
    if (answer === '' && field.fallback !== undefined) continue;
    validate(key,field,answer);
    values[key] = answer;
  }
  return template(mode,values);
}
