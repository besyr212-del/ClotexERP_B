import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LOCAL_TESTS_OFF, openHrBranches } from '../scripts/testkit/hrBranch.js';
import { todayYmd } from '../utils/businessDate.js';

const HOME = '/api/management/home';

test('C-111: لوحة المدير: كل رقم وقرار لمن يملكه، والعدد بلا حد', { skip: LOCAL_TESTS_OFF }, async () => {
  const hr = await openHrBranches();
  try {
    const { q } = hr;
    const today = todayYmd();
    const eg = await hr.branch('EG', 'مصر', 'EGP');
    const other = await hr.branch('EG2', 'مصر ٢', 'EGP');
    const e = await eg.employee({ fullName: 'صاحب السلفة', hireDate: '2020-01-01' });
    const cust = (await q("INSERT INTO customers(company_id,code,name) VALUES ($1,'C','عميل') RETURNING id", [eg.co]))[0].id;
    const wh = (await q("INSERT INTO warehouses(company_id,code,name) VALUES ($1,'W1','أول'),($1,'W2','ثاني') RETURNING id", [eg.co])).map((r) => r.id);
    const invoice = (no: string, status: string, currency: string, amount: number, date: string) =>
      q("INSERT INTO sales_invoices(company_id,invoice_no,customer_id,invoice_date,document_status,currency_code,subtotal,total_amount,remaining_amount) VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$7)", [eg.co, no, cust, date, status, currency, amount]);
    await invoice('S1', 'CONFIRMED', 'EGP', 100, today);
    await invoice('S2', 'CONFIRMED', 'USD', 7, today);
    await invoice('S3', 'CONFIRMED', 'EGP', 999, '2026-01-01');
    await invoice('D1', 'DRAFT', 'EGP', 50, '2026-01-01');
    await q("INSERT INTO vouchers(company_id,voucher_no,voucher_type,voucher_date,status,amount,currency_code,party_name) VALUES ($1,'V1','RECEIPT',$2,'CONFIRMED',40,'EGP','ع'),($1,'V2','RECEIPT',$2,'DRAFT',1,'EGP','ع'),($1,'V3','PAYMENT',$2,'CONFIRMED',5,'EGP','ع')", [eg.co, today]);
    const order = (await q("INSERT INTO customer_orders(company_id,order_no,customer_id,order_date,status,expected_date) VALUES ($1,'O1',$2,current_date-20,'pending_supply',current_date-3) RETURNING id", [eg.co, cust]))[0].id;
    await q("INSERT INTO inventory_waste_records(company_id,waste_no,warehouse_id) SELECT $1,'W'||g,$2 FROM generate_series(1,120) g", [eg.co, wh[0]]);
    await q("INSERT INTO inventory_transfers(company_id,transfer_no,from_warehouse_id,to_warehouse_id) VALUES ($1,'T1',$2,$3)", [eg.co, wh[0], wh[1]]);
    await q("INSERT INTO payroll_employee_advances(company_id,employee_id,advance_no,advance_date,amount,currency_code,status) VALUES ($1,$2,'A1',$3,777,'EGP','REQUESTED')", [eg.co, e.id, today]);
    await q("INSERT INTO hr_leave_requests(company_id,employee_id,leave_type,date_from,date_to) VALUES ($1,$2,'SICK',$3,$3)", [eg.co, e.id, today]);

    // فاتورة بيع بانتظار التسعير: شغل محاسب التسعير، فتبقى في قائمته ولا تظهر قراراً للمدير. والشراء يظهر.
    const unpriced = (await q("INSERT INTO sales_invoices(company_id,invoice_no,customer_id,invoice_date,document_status,currency_code) VALUES ($1,'P1',$2,$3,'DRAFT','EGP') RETURNING id", [eg.co, cust, today]))[0].id;
    await q("INSERT INTO sales_invoice_lines(company_id,invoice_id,line_no,quantity,unit_price) VALUES ($1,$2,1,5,0)", [eg.co, unpriced]);
    const sup = (await q("INSERT INTO suppliers(company_id,code,name) VALUES ($1,'S','مورد') RETURNING id", [eg.co]))[0].id;
    await q("INSERT INTO purchase_invoices(company_id,invoice_no,supplier_id,invoice_date,document_status,currency_code) VALUES ($1,'B1',$2,$3,'DRAFT','EGP')", [eg.co, sup, today]);
    const { listPricingQueueFor } = await import('../services/pricingQueueService.js');
    assert.deepEqual((await listPricingQueueFor(hr.client as never, { companyId: eg.co, role: 'admin', permissions: [] } as never, true)).items.map((x) => x.kind).sort(), ['PURCHASE', 'SALES']);

    await q("INSERT INTO return_invoices(company_id,return_no,return_type,return_date,customer_id,status) VALUES ($1,'RT1','SALES_RETURN','2026-01-01',$2,'DRAFT')", [eg.co, cust]);
    await q("INSERT INTO return_invoice_lines(company_id,return_invoice_id,description,quantity,unit_price) SELECT $1,id,'توب',2,0 FROM return_invoices WHERE company_id=$1", [eg.co]);
    const a = await eg.admin.call('GET', HOME);
    assert.deepEqual(a.decisions.byKind, { WASTE_DRAFT: 120, PRICING: 1, TRANSFER_DRAFT: 1, ADVANCE: 1, LEAVE_REQUEST: 1 });
    assert.equal(a.decisions.total, 124);
    assert.equal(a.decisions.items.length, 20);
    assert.ok((await eg.admin.call('GET', `${HOME}?limit=500`)).decisions.items.every((d: any) => d.pricingKind !== 'SALES'));
    assert.equal((await eg.admin.call('GET', `${HOME}?limit=500`)).decisions.items.length, 124);
    assert.deepEqual(a.salesToday, [{ currency: 'EGP', total: 100, count: 1 }, { currency: 'USD', total: 7, count: 1 }]);
    assert.deepEqual(a.receiptsToday, [{ currency: 'EGP', total: 40, count: 1 }]);
    assert.deepEqual(a.absentToday, { absent: 0, onLeave: 0, notRecorded: 1, activeEmployees: 1 });
    assert.equal(a.late.ORDER_LATE.total, 1);
    assert.equal(a.late.DRAFT_STALE.total, 1);
    assert.equal(a.late.EXTERNAL_LATE.total, 0);
    assert.equal(a.late.SALES_PRICING_LATE.total, 1, 'مرتجع بيع قديم بلا سعر: متابعة لا قرار');

    // لوحة المالك والملخص كما كانا: 100 لكل مصدر، بلا سلف ولا إجازات
    const old = await eg.admin.call('GET', '/api/management/decisions');
    assert.equal(old.length, 104);
    assert.ok(old.every((d: any) => !['ADVANCE', 'LEAVE_REQUEST'].includes(d.kind)));
    assert.equal((await eg.admin.call('GET', '/api/management/summary')).pendingDecisions, 104);

    // المؤجَّل لا يظهر، والنوع المطفأ كذلك
    await eg.admin.call('GET', '/api/management/alerts');
    await eg.admin.raw('POST', '/api/management/alerts/action', { key: `ORDER_LATE:${order}`, action: 'snooze', until: '2099-01-01' });
    await eg.admin.raw('PUT', '/api/management/alert-settings', { disabledTypes: ['DRAFT_STALE'] });
    const late = (await eg.admin.call('GET', HOME)).late;
    assert.equal(late.ORDER_LATE.total, 0);
    assert.equal(late.DRAFT_STALE, null);

    const grant = async (name: string, codes: string[], warehouse?: string) => {
      const u = await eg.as(name, 'accountant');
      await q("UPDATE users SET perm_mode='CUSTOM' WHERE id=$1", [u.id]);
      for (const c of codes) await q('INSERT INTO user_permission_grants(user_id,company_id,permission_code) VALUES ($1,$2,$3)', [u.id, eg.co, c]);
      if (warehouse) await q('INSERT INTO user_warehouses(user_id,company_id,warehouse_id) VALUES ($1,$2,$3)', [u.id, eg.co, warehouse]);
      return u;
    };
    // إدارة بلا رواتب ولا مقبوضات: لا سلف، ولا مبلغها، ولا رقم المقبوضات في الرد
    const bare = await grant('bare', ['p:management.view']);
    const b = await bare.call('GET', HOME);
    assert.equal(b.decisions.total, 0);
    assert.ok(!('salesToday' in b));
    assert.deepEqual(b.late, {});
    assert.ok(!JSON.stringify(b).includes('عميل'));
    const sales = await (await grant('sales', ['p:management.view', 'p:sales.invoices.view'])).call('GET', HOME);
    assert.equal(sales.salesToday.length, 2);
    assert.deepEqual(Object.keys(sales.late), ['DRAFT_STALE']);
    assert.ok(!('receiptsToday' in b) && !('absentToday' in b));
    assert.ok(!JSON.stringify(b).includes('777') && !JSON.stringify(b).includes('صاحب السلفة'));
    const some = await grant('some', ['p:management.view', 'p:inventory.waste.approve', 'p:inventory.transfers.approve', 'p:dashboard.cash_totals.view', 'p:hr.advances.view'], wh[1]);
    const s = await some.call('GET', HOME);
    assert.deepEqual(s.decisions.byKind, {}, 'مستودعه الثاني فقط، ويرى السلف ولا يعتمدها');
    assert.equal(s.receiptsToday[0].total, 40);
    const finance = await grant('finance', ['p:management.view', 'p:hr.advances.approve', 'p:hr.attendance.approve']);
    assert.deepEqual((await finance.call('GET', HOME)).decisions.byKind, { ADVANCE: 1, LEAVE_REQUEST: 1 });

    // وضع الدور بصلاحية الإدارة فقط
    const mgr = await eg.as('mgr', 'manager', ['management.view']);
    const m = await mgr.call('GET', HOME);
    assert.ok(!m.decisions.byKind.ADVANCE && !m.decisions.byKind.LEAVE_REQUEST);
    await (await eg.as('no', 'manager')).refused('GET', HOME, undefined, 403);

    const o = await other.admin.call('GET', HOME);
    assert.equal(o.decisions.total, 0);
    assert.deepEqual(o.salesToday, []);
    const tr = await hr.branch('TR', 'تركيا', 'TRY');
    assert.ok(!('absentToday' in (await tr.admin.call('GET', HOME))));
  } finally {
    await hr.close();
  }
});
