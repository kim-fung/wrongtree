import test from 'node:test';
import assert from 'node:assert/strict';
import { win32 } from 'node:path';
import { windowsEntryArgument } from '../dist/runtime.js';

test('Windows launch arguments preserve the selected worktree and cannot become CLI options',()=>{
  const directory='C:\\fixtures\\one';
  for (const file of ['--help.mjs','nested folder\\服務.ts','..\\other\\server.cjs']) {
    const absolute=win32.resolve(directory,file);
    const argument=windowsEntryArgument(directory,absolute);
    assert.equal(argument,`.\\${file}`);
    assert.equal(win32.resolve(directory,argument),absolute);
  }
  for (const file of ['D:\\app\\server.js','C:\\Fixtures\\one\\entry.js','\\\\host\\share\\entry.js']) {
    assert.equal(windowsEntryArgument(directory,file),file);
  }
});
