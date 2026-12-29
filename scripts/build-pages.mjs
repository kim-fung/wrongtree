// Assemble the offline walkthrough as a standalone folder for GitHub Pages.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const out = new URL('_site/', root);
rmSync(out, { recursive: true, force: true });
mkdirSync(out);
for (const file of ['index.html', 'style.css', 'routes.js']) {
  const text = readFileSync(new URL(`site/${file}`, root), 'utf8')
    .replaceAll('../assets/', 'assets/')
    .replaceAll('href="../', 'href="https://github.com/kim-fung/wrongtree/blob/main/');
  assert(!/(?:src|href)="\.\.\/|url\(['"]?\.\.\//.test(text), `${file} links outside the published site`);
  writeFileSync(new URL(file, out), text);
}
for (const file of ['logo.svg', 'social-preview.png', 'fonts']) {
  cpSync(new URL(`assets/${file}`, root), new URL(`assets/${file}`, out), { recursive: true });
}
console.log(`Built ${fileURLToPath(out)}`);
