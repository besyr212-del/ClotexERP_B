import assert from 'node:assert/strict';
import { ALL_MATRIX_CODES, PERMISSION_GROUPS, PERMISSION_MODULES, effectiveCustomPermissions, expandImplied, legacyCodesFor, permissionCode, resolveRoutePolicy } from './permissionCatalog.js';

// 1) لا تكرار بأكواد الوحدات ولا ببادئات المسارات
assert.equal(new Set(PERMISSION_MODULES.map((m) => m.code)).size, PERMISSION_MODULES.length, 'module codes unique');
const prefixes = PERMISSION_MODULES.flatMap((m) => m.prefixes);
assert.equal(new Set(prefixes).size, prefixes.length, 'path prefixes unique');
assert.equal(new Set(ALL_MATRIX_CODES).size, ALL_MATRIX_CODES.length);
for (const m of PERMISSION_MODULES) assert.ok(m.actions.includes('view') || m.actions.length > 0, m.code);

// 2) الربط بالإجراء حسب الطريقة والمسار
const p = (url: string, method: string) => resolveRoutePolicy(url, method)!;
assert.equal(p('/api/vouchers', 'GET').code, permissionCode('treasury.vouchers', 'view'));
assert.equal(p('/api/vouchers', 'POST').code, permissionCode('treasury.vouchers', 'create'));
assert.equal(p('/api/vouchers/:id', 'PUT').code, permissionCode('treasury.vouchers', 'edit'));
assert.equal(p('/api/vouchers/:id/confirm', 'PATCH').code, permissionCode('treasury.vouchers', 'approve'));
assert.equal(p('/api/vouchers/:id/cancel', 'PATCH').code, permissionCode('treasury.vouchers', 'delete'));
assert.equal(p('/api/vouchers/:id', 'DELETE').code, permissionCode('treasury.vouchers', 'delete'));
assert.equal(p('/api/checks/:id/deposit', 'POST').code, permissionCode('treasury.checks', 'deposit'));
assert.equal(p('/api/checks/:id/clear', 'POST').code, permissionCode('treasury.checks', 'collect'));
assert.equal(p('/api/checks/:id/return', 'POST').code, permissionCode('treasury.checks', 'recordReturn'));
assert.equal(p('/api/external-jobs/:id/lifecycle/inventory-complete', 'POST').code, permissionCode('external.jobs', 'approve'));
assert.equal(p('/api/sales-invoices/search', 'POST').code, permissionCode('sales.invoices', 'view'), 'POST search is a read');
// إنهاء عملية الإدخال ينشئ مسودات فقط: يكفي «إضافة» الأتواب لا «اعتماد» (قرار المالك 2026-12-19)
assert.equal(p('/api/intake-operations/:id/finalize', 'POST').code, permissionCode('inventory.rolls', 'create'));
// الأطول يربح: التصنيع
assert.equal(p('/api/manufacturing/costing/:id', 'GET').module.code, 'manufacturing.costing');
assert.equal(p('/api/manufacturing/warping', 'GET').module.code, 'manufacturing.warping');
assert.equal(p('/api/manufacturing/items', 'GET').module.code, 'manufacturing.reference');
// تقسيم الأقسام: كارتيلات / عهدة الكارتيلات، مهام / إدخال المصنعية الخارجية، مخزن الخيط
assert.equal(p('/api/cartela/colors-index', 'GET').module.code, 'cartela');
assert.equal(p('/api/cartela-custody/vouchers', 'POST').module.code, 'cartela.custody');
assert.equal(p('/api/external-jobs/processing', 'POST').module.code, 'external.entry');
assert.equal(p('/api/external-jobs/:id/receipt', 'POST').module.code, 'external.entry');
assert.equal(p('/api/external-jobs/:id/lines/:lineId/receive', 'POST').module.code, 'external.entry');
assert.equal(p('/api/external-jobs/:id/pricing', 'POST').module.code, 'external.jobs', 'التسعير يبقى بمهام المصنعية');
assert.equal(p('/api/external-jobs/:id/lifecycle/inventory-complete', 'POST').module.code, 'external.jobs');
assert.equal(p('/api/inventory/yarn-lots', 'GET').module.code, 'inventory.yarn');
for (const [mod, grp] of [['cartela', 'cartela'], ['cartela.custody', 'cartela'], ['inventory.yarn', 'yarn'], ['partners', 'partners'], ['external.entry', 'external']] as const) {
  const m = PERMISSION_MODULES.find((x) => x.code === mod);
  assert.ok(m, mod);
  assert.equal(m!.group, grp);
  assert.ok(PERMISSION_GROUPS.some((g) => g.code === grp), grp + ' group exists');
}
// إدخال المصنعية يستلزم عرض المهام ضمنياً
assert.ok(expandImplied([permissionCode('external.entry', 'create')]).has('p:external.jobs.view'));

// مسارات بلا وحدة غير مقيَّدة مركزياً
assert.equal(resolveRoutePolicy('/api/auth/me', 'GET'), null);
assert.equal(resolveRoutePolicy('/api/system/users', 'GET'), null);
// القراءة المفتوحة للمراجع
assert.equal(p('/api/warehouses', 'GET').open, true);
assert.equal(p('/api/warehouses', 'POST').open, false);
// إجراء غير معرَّف يسقط لأقرب متاح (تصدير بلا export ← عرض)
assert.equal(p('/api/inventory-movements-log/export', 'GET').action, 'export');
assert.equal(p('/api/exchange-rates', 'POST').action, 'create' === 'create' ? 'edit' : 'edit');

// 3) الاستكمال الضمني: أي كتابة تستلزم العرض + الوحدات اللازمة للنماذج
const ex = expandImplied([permissionCode('sales.invoices', 'create')]);
for (const c of ['sales.invoices.view', 'customers.view', 'inventory.items.view', 'inventory.rolls.view']) assert.ok(ex.has(`p:${c}`), c);
assert.ok(!ex.has(permissionCode('sales.invoices', 'delete')), 'no implicit delete');
// أكواد غير صالحة تُهمَل
assert.equal(expandImplied(['p:nope.view', 'x']).size, 0);

// 4) الأكواد القديمة للفحوص الحالية
assert.ok(legacyCodesFor([permissionCode('inventory.rolls', 'edit')]).includes('inventory.manage'));
assert.ok(effectiveCustomPermissions([permissionCode('hr.payroll', 'approve')]).includes('payroll.approve'));
const payrollView = effectiveCustomPermissions([permissionCode('hr.payroll', 'view')]);
assert.ok(payrollView.includes('payroll.view'));
assert.ok(!payrollView.includes('payroll.approve') && !payrollView.includes('payroll.disburse'), 'fine-grained legacy stays exact');
// الحضور: القراءة لا تُرفض بفحص attendance.manage الداخلي
assert.ok(effectiveCustomPermissions([permissionCode('hr.attendance', 'view')]).includes('attendance.manage'));
// أسماء العملاء والموردين مفتوحة القراءة (قوائم الاختيار) بلا فتح كشف الحساب
assert.equal(p('/api/customers/', 'GET').open, true);
assert.equal(p('/api/suppliers', 'GET').open, true);
assert.equal(p('/api/customers/:id/statement', 'GET').open, false);
assert.equal(p('/api/customers/', 'POST').open, false);
// مستخدم بلا مالية: لا شيء مالي يتسرب
const noFinance = effectiveCustomPermissions(PERMISSION_MODULES.filter((m) => !m.financial).flatMap((m) => m.actions.map((a) => permissionCode(m.code, a))));
assert.ok(!noFinance.includes(permissionCode('treasury.vouchers', 'view')));
assert.ok(!noFinance.includes('payroll.view'));
console.log('permissionCatalog tests passed');
