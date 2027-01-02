import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { DEFAULT_LEGACY_IDS, FILTER_PRESETS, LEGACY_DEFAULTS, SCREEN_CATALOG, defaultItems, filterActiveQuickItems, itemsFromLegacyIds, pathOnly } from './quickAccessCatalog';

const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
const routes = new Set([...app.matchAll(/<Route path="([^"]+)"/g)].map((m) => '/' + m[1].replace(/^\//, '')));

test('every catalog and preset path is a real app route', () => {
  const missing = [...SCREEN_CATALOG, ...FILTER_PRESETS].map((c) => pathOnly(c.path)).filter((p) => p !== '/' && !routes.has(p) && !routes.has(p.replace(/\/[^/]+$/, '/:ws')));
  assert.deepEqual(missing, []);
});
test('legacy ids migrate and unknown ids are dropped; defaults keep the old 9', () => {
  assert.deepEqual(itemsFromLegacyIds(['sales', 'zzz', 'orders']).map((i) => i.path), ['/invoices/sales', '/orders']);
  assert.deepEqual(itemsFromLegacyIds('bad'), []);
  assert.equal(defaultItems().length, DEFAULT_LEGACY_IDS.length);
  assert.ok(LEGACY_DEFAULTS.every((d) => routes.has(d.path)));
});
test('filter presets carry a query and a unique path', () => {
  assert.ok(FILTER_PRESETS.every((p) => p.path.includes('?')));
  assert.equal(new Set(SCREEN_CATALOG.map((c) => c.path)).size, SCREEN_CATALOG.length);
});

// ── الدفعة B: اكتمال الكتالوج، الافتراضي حسب الصلاحية، وحفظ تخصيص اللوحة ──
import { canAccessRoute } from './permissionNav';
import { resolveLayout, DASHBOARD_WIDGETS } from './dashboardWidgets';

const cu = (matrix: string[]) => ({ role: 'viewer', permMode: 'CUSTOM', permMatrix: matrix } as unknown as import('./api/authApi').AuthUser);

test('catalog covers every static app screen (except login/platform/redirects/detail pages)', () => {
  // /hr/payroll-trial لفرع مصر وحده، ويُفتح من صفحة الموارد البشرية ما دامت الفترة التجريبية محددة.
  const EXCLUDED = new Set(['/hr/payroll-trial', '/login', '/platform', '/treasury', '/samples/work', '/purchases/receiving/receive']);
  const catalogPaths = new Set([...SCREEN_CATALOG, ...FILTER_PRESETS].map((c) => pathOnly(c.path)));
  const statics = [...app.matchAll(/<Route path="([^"]+)" element=\{<(?!Navigate)/g)].map((m) => '/' + m[1].replace(/^\//, '')).filter((p) => !p.includes(':') && !p.includes('*') && !EXCLUDED.has(p));
  const missing = statics.filter((p) => p !== '/' && !catalogPaths.has(p));
  assert.deepEqual(missing, [], 'شاشات ثابتة غير موجودة بكتالوج الوصول السريع');
});

test('default shortcuts follow permissions: HR sees only HR screens, nobody gets a forbidden screen', () => {
  const hr = cu(['p:hr.payroll.view', 'p:hr.attendance.view']);
  const hrItems = defaultItems(hr);
  assert.ok(hrItems.length >= 5 && hrItems.every((i) => canAccessRoute(hr, pathOnly(i.path))));
  assert.ok(hrItems.some((i) => i.path === '/hr/attendance') && !hrItems.some((i) => i.path === '/invoices/sales'));
  const wh = cu(['p:inventory.rolls.view', 'p:inventory.warehouses.view', 'p:inventory.transfers.view']);
  assert.ok(defaultItems(wh).every((i) => canAccessRoute(wh, pathOnly(i.path))));
  assert.equal(defaultItems(cu([])).length, 0, 'بلا صلاحيات: لا اختصارات');
  assert.equal(defaultItems().length, DEFAULT_LEGACY_IDS.length, 'بلا مستخدم: القائمة العامة كما كانت');
});

test('saved dashboard layout is preserved: new widgets appear hidden for customized users, visible otherwise', () => {
  const saved = [{ id: 'panel.cashboxes', visible: true }, { id: 'card.customers', visible: false }];
  const custom = resolveLayout(saved, true);
  assert.deepEqual(custom.slice(0, 2), saved, 'ترتيب وإخفاء المستخدم محفوظان');
  assert.ok(custom.slice(2).every((w) => w.visible === false) && custom.length === DASHBOARD_WIDGETS.length);
  assert.ok(resolveLayout(null).every((w) => w.visible));
});

test('retired /invoices/exchange screen is excluded from catalog and old pins are ignored without error', () => {
  assert.equal(SCREEN_CATALOG.some((c) => pathOnly(c.path) === '/invoices/exchange'), false);
  const filtered = filterActiveQuickItems([
    { path: '/invoices/sales', label: 'فواتير البيع', pinned: true },
    { path: '/invoices/exchange', label: 'التبديل', pinned: true },
    { path: '/invoices/exchange?tab=1', label: 'التبديل', pinned: true },
    { path: '/invoices/purchases', label: 'فواتير الشراء', pinned: true },
  ]);
  assert.deepEqual(filtered.map((i) => i.path), ['/invoices/sales', '/invoices/purchases']);
});
