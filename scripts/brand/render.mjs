// GitHub renders the banner as an image. Keep its artwork self-contained.
import { readFileSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const asset = name => new URL(`../../assets/${name}`, import.meta.url);
const logo = readFileSync(asset('logo.svg'), 'utf8');
const mark = logo.slice(logo.indexOf('</title>') + 8, logo.lastIndexOf('</svg>')).trim();
const forest = readFileSync(asset('forest.jpg')).toString('base64');
const svg = readFileSync(new URL('demo.svg', import.meta.url), 'utf8')
  .replace('FOREST_DATA', `data:image/jpeg;base64,${forest}`).replace('PINE_MARK', mark);
if (process.argv[2] === '--check') {
  assert(readFileSync(asset('demo.svg'),'utf8') === svg, 'Regenerate assets/demo.svg with node scripts/brand/render.mjs');
} else {
  writeFileSync(asset('demo.svg'), svg);
}
