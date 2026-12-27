import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

// Windows may update ctime on first use of an absolute entry path. Prepare
// generated inputs before observation, without executing a service or test.
export function settleFixture(directory) {
  if (process.platform !== 'win32' || process.env.WT_TEST_SETTLE !== '1') return;
  if (directory) prepareInputs(directory);
  // A second, delayed metadata update also occurs on untouched new files.
  // Keep this time outside the observed run. There is no retry on failure.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,2500);
}

function prepareInputs(directory) {
  const paths = readdirSync(directory,{withFileTypes:true})
    .filter(file=>file.isFile()).map(file=>join(directory,file.name));
  // Read from a separate Node process with absolute arguments like the actual
  // launcher. --check misparses valid .cts annotations on Node 22.14.
  execFileSync(process.execPath,['-e',
    `for (const path of process.argv.slice(1)) require('node:fs').readFileSync(path)`,
    '--',...paths],{cwd:directory,stdio:'pipe',timeout:10000});
}
