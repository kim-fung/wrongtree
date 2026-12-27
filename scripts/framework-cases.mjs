// Runs beside matrix.mjs in a disposable fixture, never in the repository itself.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';

const host = '127.0.0.1';
const markerPath = '/__build.json';
const pagesPath = '/api/build-marker';
const requestHeader = 'x-request-id';

export function matrixReporter(log=console.log) {
  let failed=0;
  const record=async (name,check)=>{
    try {
      await check();
      log(`PASS ${name}`);
    } catch (error) {
      failed++;
      // Do not surface application output, absolute paths or request IDs.
      const code=error?.code==='ERR_ASSERTION'?'assertion':'setup or execution';
      log(`FAIL ${name}: ${code}`);
    }
  };
  return {record,failures:()=>failed};
}

async function listen(server) {
  server.listen(0,host);
  await once(server,'listening');
  return server;
}

async function close(server) {
  if (!server.listening) return;
  const closed = once(server,'close');
  server.close();
  server.closeAllConnections();
  await closed;
}

async function get(server,path,timeoutMs,headers={}) {
  const response = await fetch(`http://${host}:${server.address().port}${path}`,
    {headers,signal:AbortSignal.timeout(timeoutMs)});
  const body = await response.text();
  assert.equal(response.status,200);
  return body;
}

function expectService(report,expected) {
  assert.equal(report.services.length,1);
  const [service] = report.services;
  const actual = Object.fromEntries(Object.keys(expected).map(key=>[key,service[key]]));
  assert.deepEqual(actual,expected);
}

const matching = {identity:'MATCH',revision:'MATCH',build:'MATCH',instance:'STABLE'};
const stale = {identity:'MATCH',revision:'MATCH',build:'DIFFERENT'};

export async function frameworkCases({options,verify,record}) {
  const adapters = await import('wrongtree/adapters');
  const wrongBuild = `${options.build}-stale`;

  const backend = async (server,name) => {
    const id = `${name}-handled`;
    assert.equal(await get(server,'/work',10000,{[requestHeader]:id}),'ok');
    expectService(await verify(server,markerPath,'MATCH',{request:id}),{...matching,participation:'REPORTED'});
    expectService(await verify(server,markerPath,'DIFFERENT',{build:wrongBuild}),stale);
    expectService(await verify(server,markerPath,'UNKNOWN',{request:`${name}-never-sent`}),
      {...matching,participation:'UNKNOWN'});
  };

  await record('Express',async()=>{
    const app = (await import('express')).default();
    const marker = adapters.express(options);
    app.use(marker);
    app.get('/work',(req,res)=>{
      assert(marker.report(req.get(requestHeader)));
      res.send('ok');
    });
    const server = createServer(app);
    try { await backend(await listen(server),'express'); } finally { await close(server); }
  });

  await record('Fastify',async()=>{
    const app = (await import('fastify')).default({forceCloseConnections:true});
    try {
      const marker = adapters.fastify(options);
      await app.register(marker);
      app.get('/work',async request=>{
        assert(marker.report(request.headers[requestHeader]));
        return 'ok';
      });
      await app.listen({port:0,host});
      await backend(app.server,'fastify');
    } finally { await app.close(); }
  });

  await record('Nest',async()=>{
    await import('reflect-metadata');
    const {Controller,Get,Module,Req} = await import('@nestjs/common');
    const {NestFactory} = await import('@nestjs/core');
    const marker = adapters.nest(options);
    // Decorators are applied by hand because this file runs without a compiler.
    class Work {
      work(req) {
        assert(marker.report(req.headers[requestHeader]));
        return 'ok';
      }
    }
    Req()(Work.prototype,'work',0);
    Get('work')(Work.prototype,'work',Object.getOwnPropertyDescriptor(Work.prototype,'work'));
    Controller()(Work);
    class Root {}
    Module({controllers:[Work]})(Root);
    // By default Nest ends the process on startup errors, which would skip later cases.
    const app = await NestFactory.create(Root,{logger:false,abortOnError:false,forceCloseConnections:true});
    try {
      app.use(marker);
      await app.listen(0,host);
      await backend(app.getHttpServer(),'nest');
    } finally { await app.close(); }
  });

  let next;
  let server;
  let startup;
  let ready = false;
  const start = async () => {
    mkdirSync('app/%5F_build.json',{recursive:true});
    mkdirSync('pages/api',{recursive:true});
    const input = JSON.stringify(options);
    writeFileSync('app/%5F_build.json/route.js',
      `import {nextApp} from 'wrongtree/adapters'; export const {GET}=nextApp(${input});`);
    writeFileSync('pages/api/build-marker.js',
      `import {nextPages} from 'wrongtree/adapters'; export default nextPages(${input});`);
    next = (await import('next')).default({dev:true,hostname:host,webpack:true});
    await next.prepare();
    server = createServer(next.getRequestHandler());
    await listen(server);
    ready = true;
  };
  const router = async path => {
    // Both cases share one startup, so a startup failure is recorded against each.
    await (startup ??= start());
    // Compile the route first so compilation does not use up the marker timeout.
    await get(server,path,60000);
    expectService(await verify(server,path,'MATCH'),matching);
    expectService(await verify(server,path,'DIFFERENT',{build:wrongBuild}),stale);
  };
  try {
    await record('Next App',()=>router(markerPath));
    await record('Next Pages',()=>router(pagesPath));
  } finally {
    try { if (server) await close(server); }
    finally {
      // A failed startup is already recorded; closing it may fail for the same reason.
      if (next) await next.close().catch(error=>{ if (ready) throw error; });
    }
  }
}
