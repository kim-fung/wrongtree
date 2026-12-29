// Optional contributor check; use an existing local Playwright installation.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const pageURL = new URL('../site/index.html', import.meta.url).href;
execFileSync(process.execPath,[fileURLToPath(new URL('brand/render.mjs',import.meta.url)),'--check']);
const controls = ['misrouted', 'correct', 'missing'].map(scenario => {
  const run = spawnSync(process.execPath,[cli,'demo',scenario,'--json'],{encoding:'utf8',timeout:30000});
  assert.ifError(run.error);
  const [receipt] = JSON.parse(run.stdout).results;
  assert.equal(receipt.scenario,scenario);
  assert.equal(receipt.exitCode,run.status);
  assert.equal(receipt.test,'PASS');
  return receipt;
});

const browser = await chromium.launch({channel:process.env.PLAYWRIGHT_CHANNEL || undefined});
try {
  const errors = [];
  const readme=readFileSync(new URL('../README.md',import.meta.url),'utf8');
  const pictures=readme.match(/<picture>[\s\S]*?<\/picture>/g);
  assert(pictures,'Missing README illustrations');
  for (const colorScheme of ['light','dark']) for (const reducedMotion of ['no-preference','reduce']) {
    const page=await browser.newPage({viewport:{width:800,height:460},offline:true,reducedMotion,colorScheme});
    await page.goto(new URL('../site/index.html',import.meta.url).href);
    for (const picture of pictures) {
      await page.setContent(`<base href="../"><body style="margin:0">${picture}</body>`);
      const src=await page.evaluate(async()=>{await document.images[0].decode();return document.images[0].currentSrc;});
      const animated=reducedMotion==='no-preference' && picture.includes('#play');
      const dark=colorScheme==='dark' && picture.includes('-dark.svg');
      assert.equal(src.endsWith('#play'),animated,src);
      assert.equal(/-dark\.svg/.test(src),dark,src);
      const before=await page.screenshot();
      await page.evaluate(()=>new Promise(done=>{
        const begin=performance.now();
        const tick=now=>now-begin>=3200?done():requestAnimationFrame(tick);
        requestAnimationFrame(tick);
      }));
      assert.equal(before.equals(await page.screenshot()),!animated,`README motion: ${src}`);
    }
    await page.close();
    console.log(`README: ${pictures.length} illustrations correct with ${colorScheme}, ${reducedMotion}`);
  }
  for (const width of [320,390,768,1024,1440]) {
    const mobile = width < 768;
    const page = await browser.newPage({viewport:{width,height:900},hasTouch:mobile,
      reducedMotion:mobile ? 'reduce' : 'no-preference',offline:true});
    page.setDefaultTimeout(4000);
    page.on('pageerror',error => errors.push(error.message));
    page.on('request',request => { if (!request.url().startsWith('file:')) errors.push(request.url()); });
    await page.goto(pageURL);
    await page.evaluate(() => document.fonts.ready);
    for (const {scenario,runtime,exitCode} of [...controls,controls[0]]) {
      const label = page.locator(`label:has([value=${scenario}])`);
      if (mobile) await label.tap(); else await label.click();
      assert.equal(await label.locator('span').evaluate(el => getComputedStyle(el).backgroundColor),
        await page.locator('h2').first().evaluate(el => getComputedStyle(el).color),'Selected tab stays readable under the pointer');
      assert.equal(await page.locator('#status').textContent(), runtime);
      assert.equal(await page.locator('#exit').textContent(), String(exitCode));
      assert.equal(await page.locator('#command').textContent(), `node dist/cli.js demo ${scenario}`);
      assert.equal(await page.locator('#signal').getAttribute('d'),await page.locator(`.route.${scenario}`).getAttribute('d'));
      assert.equal(await page.locator('.endpoint.active').count(),scenario==='missing'?0:1);
      if(scenario!=='missing') assert.equal(await page.locator(`.endpoint.active.${scenario}`).count(),1);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth),width);
      if (mobile) assert.equal(await page.evaluate(() => document.getAnimations().length),0);
    }
    await page.locator(':checked').focus();
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.locator('#status').textContent(),'UNKNOWN');
    assert.equal(await page.evaluate(() => document.querySelector('#signal').getAnimations().length),0);
    assert.equal(await page.locator('.flag').evaluate(el => el.getClientRects().length),1);
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.id),'copy');
    await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async()=>{throw Error('Denied')}}}));
    await page.keyboard.press('Enter');
    assert.equal(await page.locator('#copy').textContent(),'Copy manually');
    assert.equal(await page.evaluate(()=>getSelection().toString()),'node dist/cli.js demo missing');
    await page.evaluate(()=>navigator.clipboard.writeText=async text=>{window.copied=text});
    await page.locator('#copy').click();
    assert.equal(await page.evaluate(()=>window.copied),'node dist/cli.js demo missing');
    assert.equal(await page.locator('#copy').textContent(),'Copied');
    await page.close();
    console.log(`${width}px: all three paths, verdicts, commands and exit codes agree with the CLI`);
  }
  assert.deepEqual(errors,[]);
} finally {
  await browser.close();
}
