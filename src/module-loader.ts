// Runs in Node's hooks thread, only on versions without module.registerHooks().
import type { LoadHook } from 'node:module';
import { createRecorder, type RecorderOptions } from './modules.js';

let recorder: ReturnType<typeof createRecorder>;

export function initialize(options: RecorderOptions): void {
  recorder = createRecorder(options);
}

export const load: LoadHook = (url, context, nextLoad) => {
  recorder.recordUrl(url);
  return nextLoad(url, context);
};
