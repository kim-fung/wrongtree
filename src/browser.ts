import { createRequire } from 'node:module';
import { join } from 'node:path';
import { type loadBrowser, SetupError } from './config.js';
import { readMarker } from './marker.js';
import { observePage, type PageLike } from './browser-observer.js';
import { assessBrowser, type BrowserEvidence } from './browser-verdict.js';

type Check = ReturnType<typeof loadBrowser>;
// Narrow structural types keep Playwright an optional dependency of the project.
type Locator = {
  click(options?:{trial:boolean}): Promise<void>;
  evaluateHandle(fn:(element:Element)=>()=>number):Promise<{evaluate(fn:(get:()=>number)=>number):Promise<number>}>;
  innerText(): Promise<string>;
  isVisible(): Promise<boolean>;
  filter(options:{hasText:RegExp}): Locator;
  waitFor(options:{state:'visible'}): Promise<void>;
};
type Route = { request():{url():string}; abort():Promise<void>; continue():Promise<void> };
type Context = {
  route(pattern:string, handler:(route:Route)=>Promise<void>):Promise<void>;
  routeWebSocket(pattern:string, handler:(socket:{close():Promise<void>})=>Promise<void>):Promise<void>;
  newPage():Promise<PageLike & {
    goto(url:string):Promise<unknown>;
    url():string;
    getByTestId(id:string):Locator;
  }>;
  on(event:'page',handler:()=>void):void;
  on(event:'request',handler:(request:{url():string})=>void):void;
  setDefaultTimeout(ms:number):void;
  close():Promise<void>;
};
type Browser = {
  newContext(options:{serviceWorkers:'block';acceptDownloads:false}):Promise<Context>;
  close():Promise<void>;
};

async function launch(check: Check):Promise<Browser> {
  if (process.env.DEBUG || process.env.PWDEBUG || process.env.PLAYWRIGHT_DEBUG_LOG) {
    throw new SetupError('Disable DEBUG, PWDEBUG and PLAYWRIGHT_DEBUG_LOG for browser checks to avoid logging page data.');
  }
  // Resolve from wrongtree.json even if invoked in a nested directory. No npx,
  // automatic download, existing browser connection or persistent user profile.
  const local = createRequire(join(check.directory,'wrongtree.json'));
  try {
    const {chromium}=local('playwright');
    return await chromium.launch({headless:true,channel:check.channel,timeout:check.timeoutMs,
      handleSIGINT:false,handleSIGTERM:false,handleSIGHUP:false});
  } catch {
    throw new SetupError('Cannot launch the project’s Playwright browser. Check the local playwright dependency and browser channel.');
  }
}

async function exercise(context: Context, check: Check, signal: AbortSignal) {
  let incomplete = false;
  let pages = 0;
  context.on('page',()=>{ if (++pages>1) incomplete=true; });
  context.setDefaultTimeout(check.timeoutMs);
  const origins=new Set(Object.values(check.urls).map(url=>new URL(url).origin));
  const allowed=(value:string)=>{
    const url=URL.parse(value);
    return url && origins.has(url.origin) && !url.username && !url.password;
  };
  // Redirect hops can produce events without another route callback.
  context.on('request',request=>{if (!allowed(request.url())) incomplete=true;});
  await context.route('**/*',async route=>{
    try {
      if (allowed(route.request().url())) return await route.continue();
      incomplete=true;
      await route.abort();
    } catch { incomplete=true; }
  });
  await context.routeWebSocket('**/*',async socket=>{
    incomplete=true;
    try { await socket.close(); } catch { /* already incomplete */ }
  });
  const page=await context.newPage();
  const observation=observePage(page,check.urls);
  const sample=()=>readMarker(check.port,check.marker,check.timeoutMs,signal);
  try {
    check.assertCurrent();
    signal.throwIfAborted();
    const before=await sample();
    signal.throwIfAborted();
    let test: BrowserEvidence['test']='NOT_RUN';
    let clickTime=0;
    try {
      await page.goto(check.urls.document);
      const button=page.getByTestId(check.click);
      await button.click({trial:true});
      const result=page.getByTestId(check.result);
      const matches=async ()=>await result.isVisible() && (await result.innerText()).trim()===check.text;
      if (page.url()===check.urls.document && !await matches()) {
        signal.throwIfAborted();
        check.assertCurrent();
        const clock=await button.evaluateHandle(element=>{
          let time=0;
          element.addEventListener('click',event=>{
            if (event.isTrusted) time=performance.timeOrigin+event.timeStamp;
          },{capture:true,once:true});
          return ()=>time;
        });
        observation.arm();
        test='FAIL';
        await button.click();
        clickTime=await clock.evaluate(get=>get());
        const literal=check.text.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
        await result.filter({hasText:new RegExp(`^\\s*${literal}\\s*$`)}).waitFor({state:'visible'});
        if (await matches()) test='PASS';
      }
    } catch (error) {
      if (error instanceof SetupError) throw error;
      // Never surface browser errors: they can contain page text or URLs.
      if (test==='NOT_RUN') incomplete=true;
    }
    signal.throwIfAborted();
    const after=await sample();
    const findings=await observation.finish(clickTime);
    check.assertCurrent();
    const report=assessBrowser({test,before,after,...findings,service:check.service,
      apiBuild:check.apiBuild,webBuild:check.webBuild,revision:check.revision,
      incomplete:incomplete || pages!==1 || page.url()!==check.urls.document});
    if (test==='NOT_RUN') report.advice.push('Check the page URL and ensure the expected result is absent before clicking.');
    if (incomplete) report.advice.push('Check for another page, a WebSocket or traffic outside the declared origins.');
    return {...report,check:check.name};
  } finally { observation.close(); }
}

export class BrowserCleanupError extends SetupError {
  constructor() {super('Browser cleanup could not be confirmed. Check the browser processes before retrying.');}
}

export async function runBrowser(check: Check, signal: AbortSignal) {
  signal.throwIfAborted();
  check.assertCurrent();
  const browser=await launch(check);
  let closing:Promise<void>|undefined;
  const close=()=>closing??=Promise.resolve().then(()=>browser.close());
  const abort=()=>{void close().catch(()=>{});};
  signal.addEventListener('abort',abort,{once:true});
  try {
    signal.throwIfAborted();
    const context=await browser.newContext({serviceWorkers:'block',acceptDownloads:false});
    try { return await exercise(context,check,signal); }
    finally {
      try { await context.close(); }
      catch { if (!signal.aborted) throw new BrowserCleanupError(); }
    }
  } finally {
    signal.removeEventListener('abort',abort);
    try { await close(); } catch { throw new BrowserCleanupError(); }
  }
}
