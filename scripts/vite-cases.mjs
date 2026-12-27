// Copied into the disposable framework project. Every registration is scoped
// to one scenario; a failed case is never silently retried.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

const host='127.0.0.1';
const path='/__build.json';
const roots=['initial','generated','concurrent','branch','hmr'];
const html='<script type="module" src="/main.js"></script>';

export function prepareVite() {
  for (const root of roots) {
    mkdirSync(root);
    writeFileSync(join(root,'index.html'),html);
    writeFileSync(join(root,'value.js'),'export const price = 80;');
    writeFileSync(join(root,'main.js'),`import {price} from './value.js';
      window.price=price;
      if (import.meta.hot) import.meta.hot.accept('./value.js', module=>{window.price=module.price});`);
  }
}

async function withVite(root,plugin,check) {
  const events=[];
  const diagnostics={name:'fixture-events',enforce:'pre',configureServer(server){
    server.watcher.on('all',(event,file)=>{
      const kind=resolve(file)===resolve(root,'index.html')?'html':resolve(file)===resolve(root,'value.js')?'module':'other';
      const type=['change','add','addDir','unlink','unlinkDir'].includes(event)?event:'other';
      events.push(`${type}:${kind}`);
    });
    server.middlewares.use((req,res,next)=>{
      if(req.url===path) res.on('finish',()=>events.push(`http:${res.statusCode}`));
      next();
    });
  }};
  const {createServer}=await import('vite');
  const server=await createServer({root,configFile:false,logLevel:'silent',plugins:[diagnostics,plugin],server:{host,port:0}});
  try {
    await server.listen();
    await check(server,events);
  } finally {
    const listener=server.httpServer;
    await server.close();
    assert(!listener?.listening);
    console.log(`  ${root}: ${events.join(' ')||'no events'}`);
  }
}

function edit(server,file,text) {
  return new Promise((done,reject)=>{
    const finish=error=>{
      clearTimeout(timer);server.watcher.off('change',changed);
      if (error) reject(error); else done();
    };
    const changed=name=>{if (resolve(name)===resolve(file)) finish();};
    const timer=setTimeout(()=>finish(Error('No change notification')),8000);
    server.watcher.on('change',changed);
    try {writeFileSync(file,text);} catch (error) {finish(error);}
  });
}

function address(server) {return `http://${host}:${server.httpServer.address().port}`;}
async function instance(server) {
  const response=await fetch(address(server)+path,{signal:AbortSignal.timeout(5000)});
  assert.equal(response.status,200);
  const marker=await response.json();
  assert(marker.instance);
  return marker.instance;
}

export async function viteCases({options,verify,record,git,browserLab,channel}) {
  const {vite}=await import('wrongtree/adapters');
  const stale=async server=>{
    const report=await verify(server.httpServer,path,'UNKNOWN');
    assert.deepEqual(report.services[0].issues,['vite-change']);
    assert.match(report.services[0].advice.join(' '),/fresh plugin/);
  };
  await record('Vite startup and restart',()=>withVite('initial',vite(options),async server=>{
    await verify(server.httpServer);
    const original=await instance(server);
    await server.restart();
    assert.notEqual(await instance(server),original);
    await verify(server.httpServer);
  }));
  await record('Vite same-byte generation and recovery',async()=>{
    const plugin=vite(options);
    await withVite('generated',plugin,async server=>{
      await instance(server);
      await edit(server,'generated/index.html',html);
      assert.equal(readFileSync('generated/index.html','utf8'),html);
      await stale(server);
      await server.restart();
      await stale(server);
    });
    await withVite('generated',vite(options),server=>verify(server.httpServer));
  });
  await record('Vite edit between samples',()=>withVite('concurrent',vite(options),async (server,events)=>{
    // Change a real file after the first response, without guessing when the
    // CLI has finished checking Git and reached the application.
    let change;
    server.httpServer.once('request',(_,response)=>response.once('finish',()=>{
      change=edit(server,'concurrent/value.js','export const price = 99;');
      void change.catch(()=>{});
    }));
    const r=await verify(server.httpServer,path,'UNKNOWN',{intervalMs:1500});
    assert(change);await change;
    assert.deepEqual(events.filter(e=>e.startsWith('http:')),['http:200','http:503']);
    assert.deepEqual(r.services[0].issues,['vite-change']);
  }));
  await record('Vite branch switch',()=>withVite('branch',vite(options),async server=>{
    const original=await instance(server);
    git('checkout','-qb','other-build');
    try {
      git('commit','--allow-empty','-qm','Different expected checkout');
      const r=await verify(server.httpServer,path,'DIFFERENT');
      assert.equal(r.services[0].revision,'DIFFERENT');
      assert.equal(await instance(server),original);
    } finally {git('checkout','-q','--detach',options.revision);}
  }));
  if (!browserLab) {
    console.log('SKIP Vite browser HMR: supply a Playwright lab.');
    return;
  }
  await record('Vite browser HMR',()=>withVite('hmr',vite(options),async server=>{
    const {chromium}=createRequire(join(browserLab,'package.json'))('playwright');
    const browser=await chromium.launch({headless:true,channel,timeout:20000});
    try {
      const page=await browser.newPage({serviceWorkers:'block'});
      page.setDefaultTimeout(10000);
      await page.goto(address(server));
      await page.waitForFunction(()=>window.price===80);
      await page.evaluate(()=>{window.originalPage=true;});
      await verify(server.httpServer);
      await edit(server,'hmr/value.js','export const price = 99;');
      await page.waitForFunction(()=>window.price===99);
      assert.equal(await page.evaluate(()=>window.originalPage),true);
      await stale(server);
    } finally {await browser.close();}
    assert(!browser.isConnected());
  }));
}
