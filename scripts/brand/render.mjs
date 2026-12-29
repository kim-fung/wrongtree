// GitHub renders these illustrations as images. Keep each one self-contained.
import { readFileSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const themes = {
  light: {bg:'#faf6e8',ink:'#1a6b41',leaf:'#e65f2a',warn:'#b84a1d',muted:'#55695a',line:'#d8dcc3',
    amber:'#856000',match:'#edf4df',wrong:'#fdeee1',unknown:'#f8f1d6',bubble:'#eef1e8',text:'#24392c'},
  dark: {bg:'#103527',ink:'#d5f0a0',leaf:'#ff8550',warn:'#ff9466',muted:'#a5c0a8',line:'#2e5644',
    amber:'#f2c14e',match:'#103527',wrong:'#3d2418',unknown:'#383016',bubble:'#22302a',text:'#e6eee4'},
};
// The terminal keeps its dark palette on both pages.
const pictures = {demo:['light','dark'],terminal:['dark'],verdicts:['light','dark'],setup:['light','dark'],agents:['light','dark']};

const font = readFileSync(new URL('bricolage-subset.woff2', import.meta.url)).toString('base64');
const shared = theme => `@font-face{font-family:Bricolage;src:url(data:font/woff2;base64,${font}) format('woff2');font-weight:400 700}
    svg{${Object.entries(themes[theme]).map(([name, color]) => `--${name}:${color}`).join(';')}}
    text{font-family:Bricolage,'Segoe UI',Arial,sans-serif;fill:var(--ink)}
    .mono{font-family:ui-monospace,SFMono-Regular,Consolas,'Liberation Mono',monospace}
    .stem{fill:none;stroke:var(--ink);stroke-width:8;stroke-linecap:round}
    .green{fill:var(--ink)}.odd{fill:var(--leaf)}.muted{fill:var(--muted)}.warn{fill:var(--warn)}.amber{fill:var(--amber)}`;

const stale = [];
for (const [name, variants] of Object.entries(pictures)) {
  const template = readFileSync(new URL(`${name}.svg`, import.meta.url), 'utf8');
  for (const theme of variants) {
    const file = `${name}${theme === 'dark' && variants.length > 1 ? '-dark' : ''}.svg`;
    const target = new URL(`../../assets/${file}`, import.meta.url);
    const svg = template.replace('/* THEME */', () => shared(theme));
    if (process.argv[2] !== '--check') writeFileSync(target, svg);
    else if (readFileSync(target, 'utf8') !== svg) stale.push(file);
  }
}
assert.deepEqual(stale, [], 'Regenerate the README illustrations with node scripts/brand/render.mjs');
