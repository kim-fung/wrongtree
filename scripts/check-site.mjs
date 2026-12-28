// Optional contributor check; use an existing local Playwright installation.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const pageURL = new URL('../site/index.html', import.meta.url).href;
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
      assert.equal(await page.locator('#status').textContent(), runtime);
      assert.equal(await page.locator('#exit').textContent(), String(exitCode));
      assert.equal(await page.locator('#command').textContent(), `node dist/cli.js demo ${scenario}`);
      assert.equal(await page.locator('#signal').getAttribute('d'),await page.locator(`.route.${scenario}`).getAttribute('d'));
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
    await page.close();
    console.log(`${width}px: all three paths, verdicts, commands and exit codes agree with the CLI`);
  }
  assert.deepEqual(errors,[]);
} finally {
  await browser.close();
}
