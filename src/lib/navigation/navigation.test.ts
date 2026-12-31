import assert from 'node:assert/strict';
import test from 'node:test';
import { activeNavPath, operationsFor, workMenuFor } from './operations';
import { rankTargets } from './navSearch';

const custom = (...codes: string[]) => ({ role: 'user', permMode: 'CUSTOM', permMatrix: codes.map((c) => `p:${c}`) }) as never;
const keys = (user: never) => workMenuFor(user).map((op) => op.key);

test('the daily menu follows what the employee may do, not a job title', () => {
  assert.deepEqual(keys({ role: 'admin' } as never), ['external', 'intake', 'pricing', 'sales', 'collect', 'rolls', 'customers']);
  assert.deepEqual(keys({ role: 'inventory' } as never), ['intake', 'external', 'rolls', 'transfers', 'cut', 'stocktake']);
  const warehouse = keys(custom('inventory.rolls.view', 'inventory.rolls.create', 'external.jobs.view', 'external.entry.view', 'inventory.transfers.view'));
  assert.equal(warehouse[0], 'intake');
  assert.ok(!warehouse.some((k) => ['pricing', 'collect', 'sales', 'customerStatement'].includes(k)));
  const branchManager = keys(custom('inventory.rolls.view', 'inventory.rolls.create', 'external.jobs.view', 'sales.invoices.view', 'sales.invoices.create', 'sales.invoices.price', 'treasury.vouchers.view', 'customers.view'));
  assert.deepEqual(branchManager, ['external', 'intake', 'pricing', 'sales', 'collect', 'rolls', 'customers']);
});

test('an employee without a matching job still gets the screens they own, and nothing else', () => {
  assert.deepEqual(keys(custom('hr.attendance.view', 'hr.payroll.view')), ['employees', 'attendance', 'salaries']);
  assert.deepEqual(workMenuFor(null), []);
  const viewer = operationsFor(custom('sales.invoices.view')).map((op) => op.key);
  assert.ok(viewer.includes('sales') && !viewer.includes('saleNew') && !viewer.includes('pricing'));
});

test('only the closest screen is highlighted', () => {
  const paths = ['/', '/invoices/sales', '/invoices/sales/new', '/invoices/sales?wf=NEEDS_PRICING', '/inventory'];
  assert.equal(activeNavPath(paths, '/invoices/sales/new', ''), '/invoices/sales/new');
  assert.equal(activeNavPath(paths, '/invoices/sales', '?wf=NEEDS_PRICING'), '/invoices/sales?wf=NEEDS_PRICING');
  assert.equal(activeNavPath(paths, '/invoices/sales/9/edit', ''), '/invoices/sales');
  assert.equal(activeNavPath(paths, '/customers', ''), null);
  assert.equal(activeNavPath(['/inventory', '/purchases/external-jobs'], '/inventory/create', '?externalJobId=1'), '/purchases/external-jobs');
});

test('search puts operations first and forgives hamza, taa marbuta, the article and Turkish letters', () => {
  const targets = [
    { label: 'خدمات المصنعية', more: 'تعريف الصباغة' },
    { label: 'المصنعية', more: 'استلام معمل', isOperation: true },
    { label: 'إدخال أتواب', isOperation: true },
    { label: 'Satış faturaları' },
  ];
  const find = (q: string) => rankTargets(q, targets).map((r) => r.label);
  assert.deepEqual(find('مصنعيه'), ['المصنعية', 'خدمات المصنعية']);
  assert.deepEqual(find('استلام مصنعية'), ['المصنعية']);
  assert.deepEqual(find('ادخال اتواب'), ['إدخال أتواب']);
  assert.deepEqual(find('SATIS'), ['Satış faturaları']);
  assert.deepEqual(find('زرافة'), []);
});
