// Loaded only in disposable benchmark CLI processes, never in their children.
// Collect counts and elapsed times only. Intervals overlap; do not sum them.
import fs from 'node:fs';
import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

const now=()=>performance.now();
const timeline={preload:now()};
const calls={};
const mark=name=>{timeline[name]??=now();};
function measure(label,fn) {
  return function(...args) {
    mark('firstOperation');
    const metric=calls[label]??={count:0,ms:0};
    metric.count++;
    const start=now();
    try {return Reflect.apply(fn,this,args);} finally {metric.ms+=now()-start;}
  };
}
fs.realpathSync.native=measure('realpath',fs.realpathSync.native);
for (const key of ['lstatSync','statSync','opendirSync','readdirSync','readFileSync','watch','rmSync']) {
  fs[key]=measure(key,fs[key]);
}
child.execFileSync=measure('git',child.execFileSync);
const spawn=child.spawn;
child.spawn=function(exe,args,opts) {
  const kind=opts?.env?.WRONGTREE_SERVICE?'service':opts?.env?.WRONGTREE_ID?'test':'cleanup';
  mark(kind+'Start');
  const proc=Reflect.apply(spawn,this,arguments);
  proc.once('close',()=>{timeline[kind+'Close']=now();});
  return proc;
};
syncBuiltinESMExports();
process.once('exit',()=>{
  timeline.exit=now();
  const json=JSON.stringify({timeline,calls},(_,v)=>typeof v==='number'?Math.round(v*100)/100:v);
  fs.writeSync(2,`\nWT_PROFILE=${json}\n`);
});
