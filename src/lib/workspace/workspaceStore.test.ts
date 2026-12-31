import assert from 'node:assert/strict';
import test from 'node:test';
import type { Navigator } from 'react-router-dom';
import { addDirtySource } from './dirtyTabs';
import { createWorkspace, tabLocation, type WsLocation, type WsNotice } from './workspaceStore';

/** متصفح وهمي: سجل خطوات واحد كالحقيقي، والراوتر يبلغ مساحة العمل بعد كل رجوع أو تقدّم. */
function browser({ max = 8, storage = new Map<string, string>(), start = '/', navModal = undefined as number | undefined } = {}) {
  let entries: Array<{ url: string; key: string; state: unknown; navModal?: number }> = [{ url: start, key: navModal ? 'popup' : 'default', state: null, navModal }];
  let idx = 0;
  let seq = 0;
  let scope = 'user-1';
  const notices: WsNotice[] = [];
  const loc = (): WsLocation => {
    const u = new URL(entries[idx].url, 'http://x');
    return { pathname: u.pathname, search: u.search, hash: u.hash, state: entries[idx].state, key: entries[idx].key } as WsLocation;
  };
  const urlOf = (to: unknown) => (typeof to === 'string' ? to : `${(to as WsLocation).pathname}${(to as WsLocation).search ?? ''}${(to as WsLocation).hash ?? ''}`);
  const ws = createWorkspace({
    scope: () => scope,
    historyState: () => ({ idx, key: entries[idx].key, navModal: entries[idx].navModal }),
    freshWindow: () => false,
    maxMounted: () => max,
    storage: () => ({ getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => { storage.set(k, v); }, removeItem: (k) => { storage.delete(k); } }),
  });
  const step = (n: number) => {
    if (idx + n < 0 || idx + n >= entries.length) return;
    idx += n;
    ws.sync(loc(), 'POP');
  };
  /** نافذة فُتحت فوق الشاشة ثم انتقل المستخدم منها: تبقى خطوتها في السجل. */
  const popup = () => { entries = [...entries.slice(0, idx + 1), { ...entries[idx], navModal: 1 }]; idx += 1; };
  const nav = {
    createHref: urlOf,
    push: (to: unknown, state: unknown) => { seq += 1; entries = [...entries.slice(0, idx + 1), { url: urlOf(to), key: `k${seq}`, state }]; idx += 1; },
    replace: (to: unknown, state: unknown) => { seq += 1; entries[idx] = { url: urlOf(to), key: `k${seq}`, state }; },
    go: step,
  } as unknown as Navigator;
  ws.bind(nav);
  ws.onNotice((n) => notices.push(n));
  ws.sync(loc(), 'POP');
  const paths = () => ws.get().tabs.map((t) => (t.id === ws.get().activeId ? '*' : '') + tabLocation(t).pathname);
  const inTab = () => ws.navigatorFor(ws.get().activeId);
  return { ws, step, popup, paths, inTab, notices, url: () => entries[idx].url, setScope: (s: string) => { scope = s; }, sync: () => ws.sync(loc(), 'POP'), storage };
}

test('a menu choice opens a tab once, and choosing it again returns to it', () => {
  const b = browser();
  b.ws.open('/inventory');
  b.ws.open('/customers');
  b.ws.open('/inventory');
  assert.deepEqual(b.paths(), ['/', '*/inventory', '/customers']);
  assert.equal(b.url(), '/inventory');
});

test('browser back crosses tabs in the order they were visited', () => {
  const b = browser();
  b.ws.open('/inventory');
  b.inTab().push('/inventory/rolls/7');
  b.ws.open('/customers');
  b.step(-1);
  assert.deepEqual(b.paths(), ['/', '*/inventory/rolls/7', '/customers']);
  b.step(-1);
  assert.deepEqual(b.paths(), ['/', '*/inventory', '/customers']);
  b.step(1);
  assert.deepEqual(b.paths(), ['/', '*/inventory/rolls/7', '/customers']);
});

test('the back button of a screen stays inside its own tab', () => {
  const b = browser();
  b.ws.open('/inventory');
  b.inTab().push('/inventory/rolls/7');
  b.ws.open('/customers');
  b.ws.activate(b.ws.get().tabs[1].id);
  b.inTab().go(-1);
  assert.deepEqual(b.paths(), ['/', '*/inventory', '/customers']);
});

test('the same document is never open in two tabs', () => {
  const b = browser();
  b.ws.open('/invoices/sales/9/edit');
  b.ws.open('/invoices/sales');
  b.inTab().push('/invoices/sales/9/edit');
  assert.deepEqual(b.paths(), ['/', '*/invoices/sales/9/edit', '/invoices/sales']);
});

test('a save that finishes after leaving moves only its own tab', () => {
  const b = browser();
  b.ws.open('/invoices/sales/new');
  const saleNav = b.inTab();
  b.ws.open('/customers');
  saleNav.push('/invoices/statement/5');
  assert.deepEqual(b.paths(), ['/', '/invoices/statement/5', '*/customers']);
  assert.equal(b.url(), '/customers');
});

test('no tab is ever closed on its own: past the limit the oldest clean one only rests, never one being edited', () => {
  const b = browser({ max: 3 });
  const mounted = () => b.ws.get().tabs.filter((t) => t.mounted).map((t) => t.stack[t.stack.length - 1].pathname);
  b.ws.open('/invoices/sales/new');
  b.ws.open('/orders');
  const undo = addDirtySource(b.ws.get().activeId, 'dirty');
  b.ws.open('/customers');
  b.ws.open('/suppliers');
  assert.deepEqual(b.paths(), ['/', '/invoices/sales/new', '/orders', '/customers', '*/suppliers']);
  assert.deepEqual(mounted(), ['/invoices/sales/new', '/orders', '/suppliers']);
  assert.deepEqual(b.notices, []);
  b.ws.activate(b.ws.get().tabs[3].id);
  assert.equal(b.url(), '/customers');
  assert.deepEqual(mounted(), ['/invoices/sales/new', '/orders', '/customers']);
  undo();
});

test('closing the visible tab shows the one used before it, and back skips the closed one', () => {
  const b = browser();
  b.ws.open('/inventory');
  b.ws.open('/customers');
  b.ws.close(b.ws.get().activeId);
  assert.equal(b.ws.get().tabs.length, 2);
  assert.equal(b.paths().filter((p) => p.startsWith('*')).length, 1);
  b.step(-1);
  assert.ok(!b.paths().some((p) => p.includes('/customers')));
});

test('tabs come back after a page reload, and another user starts with none of them', () => {
  const storage = new Map<string, string>();
  const first = browser({ storage });
  first.ws.open('/inventory');
  first.ws.open('/customers');
  const again = browser({ storage });
  assert.deepEqual(again.paths().map((p) => p.replace('*', '')).sort(), ['/', '/customers', '/inventory']);
  again.setScope('user-2');
  again.sync();
  assert.deepEqual(again.paths(), ['*/']);
});

test('reloading while a popup is open still shows the screen under it', () => {
  const storage = new Map<string, string>();
  const first = browser({ storage });
  first.ws.open('/inventory');
  const again = browser({ storage, start: '/inventory', navModal: 1 });
  assert.deepEqual(again.paths(), ['/', '*/inventory']);
  assert.deepEqual(browser({ start: '/customers', navModal: 1 }).paths(), ['*/customers']);
});

test('back from a tab opened through a popup returns to the screen under the popup', () => {
  const b = browser();
  b.ws.open('/inventory');
  b.popup();
  b.ws.open('/invoices/sales/new');
  b.step(-1);
  assert.deepEqual(b.paths(), ['/', '*/inventory', '/invoices/sales/new']);
  assert.equal(b.ws.leavesActiveUntouched(1), true);
});

test('an address typed into the browser opens its own screen beside the saved tabs', () => {
  const storage = new Map<string, string>();
  browser({ storage }).ws.open('/inventory');
  assert.deepEqual(browser({ storage, start: '/invoices/sales/9/edit' }).paths(), ['/', '/inventory', '*/invoices/sales/9/edit']);
});

test('leaving for the login screen asks first, and a refusal keeps every tab', () => {
  const b = browser();
  b.ws.open('/invoices/sales/new');
  b.ws.onLeaveAll(() => false);
  b.ws.open('/login');
  b.inTab().push('/login', null);
  assert.equal(b.url(), '/invoices/sales/new');
  b.ws.onLeaveAll(() => true);
  b.ws.open('/login');
  assert.equal(b.url(), '/login');
});

test('back from the first tab opened through the search returns to the home tab', () => {
  const b = browser();
  b.popup();
  b.ws.open('/invoices/sales/new');
  b.step(-1);
  assert.deepEqual(b.paths(), ['*/', '/invoices/sales/new']);
  b.step(-1);
  b.step(1);
  b.step(1);
  assert.deepEqual(b.paths(), ['/', '*/invoices/sales/new']);
});
