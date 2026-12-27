import { isMarkerId } from './marker.js';
import { unreliableHeaders } from './response-evidence.js';

export type Finding = { status: 'OBSERVED' | 'UNKNOWN' | 'DIFFERENT'; build?: string };
export type PageFindings = { document: Finding; script: Finding; api: Finding; requestId?: string };
export type PageObserver = { arm(): void; finish(clickTime?: number): Promise<PageFindings>; close(): void };

export type RequestLike = {
  url(): string;
  method(): string;
  resourceType(): string;
  isNavigationRequest(): boolean;
  frame(): unknown;
  redirectedFrom(): unknown;
  timing(): {startTime:number; requestStart:number; responseStart:number; responseEnd:number};
};
export type ResponseLike = {
  request(): unknown;
  status(): number;
  fromServiceWorker(): boolean;
  headerValue(name: string): Promise<string | null>;
  finished(): Promise<unknown>;
};
// Separate overloads keep this assignable from Playwright's Page.
export type PageLike = {
  mainFrame(): unknown;
  on(event: 'request', listener: (request: RequestLike) => void): unknown;
  on(event: 'response', listener: (response: ResponseLike) => void): unknown;
  on(event: 'requestfinished', listener: (request: RequestLike) => void): unknown;
  on(event: 'requestfailed', listener: (request: RequestLike) => void): unknown;
  on(event: 'domcontentloaded', listener: () => void): unknown;
  on(event: 'crash', listener: () => void): unknown;
  off(event: 'request', listener: (request: RequestLike) => void): unknown;
  off(event: 'response', listener: (response: ResponseLike) => void): unknown;
  off(event: 'requestfinished', listener: (request: RequestLike) => void): unknown;
  off(event: 'requestfailed', listener: (request: RequestLike) => void): unknown;
  off(event: 'domcontentloaded', listener: () => void): unknown;
  off(event: 'crash', listener: () => void): unknown;
};

type Match = 'exact' | 'different';
type Slot = {
  url: URL;
  exact: string;
  request?: RequestLike;
  match?: Match;
  invalid: boolean;
  success: boolean;
  finished: boolean;
  cached?: boolean;
  drained?: boolean;
  build?: string;
  requestId?: string;
  work?: Promise<unknown>;
};

const buildHeader = 'x-wrongtree-build';
const requestHeader = 'x-wrongtree-request-id';
const drainTimeout = 1000;

function hasNetworkTiming(request: RequestLike | undefined): boolean {
  try {
    if (!request) return false;
    // Playwright backfills responseStart, but requestStart stays -1 for a browser cache hit.
    const { requestStart, responseStart, responseEnd } = request.timing();
    return [requestStart, responseStart, responseEnd].every(time => Number.isFinite(time) && time >= 0);
  } catch { return false; }
}

function slot(exact: string): Slot {
  return { url: new URL(exact), exact, invalid: false, success: false, finished: false };
}

function matchUrl(target: Slot, value: string): Match | undefined {
  if (value === target.exact) return 'exact';
  const url = new URL(value);
  return url.origin !== target.url.origin && url.pathname === target.url.pathname ? 'different' : undefined;
}

function finding(target: Slot): Finding {
  if (target.invalid || !target.success || !target.finished) return { status: 'UNKNOWN' };
  if (target.match === 'different') return { status: 'DIFFERENT' };
  return target.build === undefined ? { status: 'UNKNOWN' } : { status: 'OBSERVED', build: target.build };
}

export function observePage(page: PageLike, expected: { document: string; script: string; api: string }): PageObserver {
  const documentSlot = slot(expected.document);
  const scriptSlot = slot(expected.script);
  const apiSlot = slot(expected.api);
  const slots = [documentSlot, scriptSlot, apiSlot];
  let armed = false;
  let navigated = false;
  let loaded = false;
  let stale = false;
  let closed = false;
  let result: Promise<PageFindings> | undefined;

  // Listener errors must neither reach the page's emitter nor leave a positive finding.
  const guard = <T extends unknown[]>(handler: (...args: T) => void) => (...args: T) => {
    if (closed) return;
    try { handler(...args); } catch { stale = true; }
  };

  function capture(target: Slot, request: RequestLike, match: Match | undefined, valid: boolean) {
    if (target.request || !valid || !match || request.redirectedFrom()) target.invalid = true;
    if (target.request) return;
    target.request = request;
    target.match = match;
  }

  function inMainFrame(request: RequestLike): boolean {
    // Playwright throws when the frame does not exist yet, which excludes the main frame.
    try { return request.frame() === page.mainFrame(); } catch { return false; }
  }

  const onRequest = guard((request: RequestLike) => {
    if (request.isNavigationRequest()) {
      if (!inMainFrame(request)) return;
      if (navigated && !request.redirectedFrom()) stale = true;
      navigated = true;
      capture(documentSlot, request, matchUrl(documentSlot, request.url()), request.method() === 'GET');
      return;
    }
    const type = request.resourceType();
    const target = type === 'script' ? scriptSlot : type === 'fetch' || type === 'xhr' ? apiSlot : undefined;
    const match = target && matchUrl(target, request.url());
    if (!target) return;
    // A second variant can drive the assertion while an exact GET looks fine.
    if (new URL(request.url()).pathname!==target.url.pathname) return;
    if (!match || request.method()!=='GET') { target.invalid=true; return; }
    capture(target, request, match, navigated && inMainFrame(request) && (target !== apiSlot || armed));
  });

  const onResponse = guard((response: ResponseLike) => {
    const request = response.request();
    const target = slots.find(item => item.request === request);
    if (!target) return;
    const status = response.status();
    if (target.work || status < 200 || status > 299 || status === 206 || response.fromServiceWorker()) {
      target.invalid = true;
      return;
    }
    target.success = true;
    const read = async (name: string) => {
      const value = await response.headerValue(name);
      if (!isMarkerId(value)) throw new TypeError('Invalid marker header.');
      return value;
    };
    const headers = target.match !== 'exact' ? [] : [
      read(buildHeader).then(value => { target.build = value; }),
      // A missing ID blocks participation, but must not hide a known build.
      ...(target === apiSlot ? [read(requestHeader).then(value => { target.requestId = value; }, () => {})] : []),
      ...unreliableHeaders.map(async ([name, isCached]) => {
        const value = await response.headerValue(name);
        if (value !== null && isCached(value)) target.cached = true;
      }),
    ];
    // Playwright can resolve finished() with an Error instead of rejecting.
    const finished = response.finished().then(error => { if (error !== null) throw error; });
    target.work = Promise.all([...headers, finished]).then(()=>{target.drained=true;},()=>{target.invalid=true;});
  });

  const onFinished = guard((request: RequestLike) => {
    const target = slots.find(item => item.request === request);
    if (target) target.finished = true;
  });
  const onFailed = guard((request: RequestLike) => {
    const target = slots.find(item => item.request === request);
    if (target) target.invalid = true;
  });
  // A second document can load without a request. History API changes do not fire this event.
  const onLoaded = guard(() => {
    if (!navigated) return;
    if (loaded) stale = true;
    loaded = true;
  });
  const onCrash = guard(() => { stale = true; });

  function close() {
    if (closed) return;
    closed = true;
    page.off('request', onRequest);
    page.off('response', onResponse);
    page.off('requestfinished', onFinished);
    page.off('requestfailed', onFailed);
    page.off('domcontentloaded', onLoaded);
    page.off('crash', onCrash);
    for (const target of slots) {
      delete target.request;
      delete target.work;
    }
  }

  async function drain(clickTime?: number): Promise<PageFindings> {
    const unknown = (): PageFindings => ({ document: { status: 'UNKNOWN' }, script: { status: 'UNKNOWN' }, api: { status: 'UNKNOWN' } });
    if (closed) return unknown();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all(slots.map(target => target.work)),
      new Promise(resolve => { timer = setTimeout(resolve, drainTimeout); }),
    ]);
    clearTimeout(timer);
    for (const target of slots) if (!target.drained) target.invalid=true;
    if (clickTime !== undefined && apiSlot.request) {
      try {
        const start=apiSlot.request.timing().startTime;
        if (!Number.isFinite(start) || !(clickTime>0 && start>=clickTime)) apiSlot.invalid=true;
      } catch { apiSlot.invalid=true; }
    }
    for (const target of slots) {
      if (target.match !== 'exact' || (!target.cached && hasNetworkTiming(target.request))) continue;
      // The API needs a request ID to pass, so dropping it still lets an old build be reported.
      if (target === apiSlot) delete target.requestId;
      else target.invalid = true;
    }
    const unusable = closed || stale;
    close();
    if (unusable) return unknown();
    const api = finding(apiSlot);
    return {
      document: finding(documentSlot), script: finding(scriptSlot), api,
      ...(api.status === 'OBSERVED' && apiSlot.requestId ? { requestId: apiSlot.requestId } : {}),
    };
  }

  page.on('request', onRequest);
  page.on('response', onResponse);
  page.on('requestfinished', onFinished);
  page.on('requestfailed', onFailed);
  page.on('domcontentloaded', onLoaded);
  page.on('crash', onCrash);

  return {
    arm() { if (!closed && !result) armed = true; },
    finish(clickTime) { return result ??= drain(clickTime); },
    close,
  };
}
