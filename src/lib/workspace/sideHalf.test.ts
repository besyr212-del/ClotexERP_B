import assert from 'node:assert/strict';
import test from 'node:test';
import { keepHistoryInMemory } from './sideHalf';

const tick = () => new Promise((r) => { setTimeout(r, 5); });

test('the second screen keeps its own back steps and never adds one to the browser history', async () => {
  (globalThis as { PopStateEvent?: unknown }).PopStateEvent ??= class extends Event { };
  let browserPushes = 0;
  const location = { pathname: '/', search: '', hash: '' };
  const history = {
    state: null as unknown,
    length: 7,
    pushState() { browserPushes += 1; },
    replaceState(state: unknown, _t: string, url?: string) { this.state = state; if (url) { const u = new URL(url, 'http://x'); Object.assign(location, { pathname: u.pathname, search: u.search, hash: u.hash }); } },
    go() { throw new Error('the browser history must not move'); },
    back() { throw new Error('the browser history must not move'); },
  };
  let pops = 0;
  const win = Object.assign(new EventTarget(), { history, location, setTimeout: setTimeout.bind(globalThis) });
  win.addEventListener('popstate', () => { pops += 1; });
  const urls: string[] = [];
  keepHistoryInMemory(win as unknown as Window, (u) => urls.push(u));

  history.pushState.call(history, ...([{ idx: 1 }, '', '/customers?q=1'] as unknown as []));
  history.pushState.call(history, ...([{ idx: 2 }, '', '/journal'] as unknown as []));
  history.back();
  await tick();
  assert.deepEqual([location.pathname, location.search, history.state, pops], ['/customers', '?q=1', { idx: 1 }, 1]);

  history.pushState.call(history, ...([{ idx: 2 }, '', '/checks'] as unknown as []));   // خطوة جديدة تلغي ما بعدها
  (history as unknown as History).forward();
  await tick();
  assert.equal(location.pathname, '/checks');
  history.back(); history.back(); history.back(); history.back();                      // لا رجوع قبل أول شاشة
  await tick();
  assert.equal(location.pathname, '/');
  assert.equal(browserPushes, 0);
  assert.equal(urls.at(-1), '/');
});
