import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('voucher settles a chosen open invoice: partial, full, over-payment, cheque refused, cancel reopens it, voiding the invoice keeps the money', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'vl_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) await db.query(await readFile(new URL(file, dir), 'utf8'));
    let sp = 0;
    const fakeClient = {
      query: (sql: string, params?: unknown[]) => {
        const t = String(sql).trim().toUpperCase();
        if (t === 'BEGIN' || t.startsWith('BEGIN ')) return db.query(`SAVEPOINT sp${++sp}`);
        if (t === 'COMMIT') return db.query(`RELEASE SAVEPOINT sp${sp--}`);
        if (t === 'ROLLBACK') return db.query(`ROLLBACK TO SAVEPOINT sp${sp--}`);
        return db.query(sql, params);
      },
      release: () => undefined, on: () => undefined,
    };
    setPoolOverrideForTests({ connect: async () => fakeClient, query: (sql: string, params?: unknown[]) => db.query(sql, params), on: () => undefined });
    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;
    const co = randomUUID(), user = randomUUID(), cust = randomUUID(), checksBox = randomUUID(), box = randomUUID(), sup = randomUUID(), si2 = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'VB','x',true,'USD')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [user, co]);
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل')", [cust, co]);
    await q("INSERT INTO cashboxes(id,company_id,code,name,currency_code,account_kind) VALUES ($1,$2,'CHK','خزينة الشيكات','USD','CHECKS')", [checksBox, co]);
    await q(`INSERT INTO sales_invoices(id,company_id,invoice_no,customer_id,invoice_date,document_status,currency_code,total_amount,total_amount_usd,exchange_rate_to_usd)
             VALUES ($1,$2,'SI1',$3,'2026-11-01','CONFIRMED','USD',1000,1000,1)`, [randomUUID(), co, cust]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const token = signAuthToken({ sub: user, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const call = async (method: 'GET' | 'POST' | 'PATCH', path: string, payload?: object, status = 200) => {
      const r = await app.inject({ method, url: path, payload: payload as never, headers: { authorization: `Bearer ${token}` } });
      assert.equal(r.statusCode, status, `${method} ${path}: ${r.body}`);
      return r.json();
    };
    await q("INSERT INTO suppliers(id,company_id,code,name) VALUES ($1,$2,'S1','مورد')", [sup, co]);
    await q("INSERT INTO cashboxes(id,company_id,code,name,currency_code,account_kind) VALUES ($1,$2,'MAIN','الصندوق','USD','CASH')", [box, co]);
    for (const [no, id, ccy, total] of [['SI2', si2, 'USD', 164], ['SI3', randomUUID(), 'TRY', 500]] as const) {
      await q(`INSERT INTO sales_invoices(id,company_id,invoice_no,customer_id,invoice_date,document_status,currency_code,total_amount,remaining_amount,total_amount_usd,exchange_rate_to_usd)
               VALUES ($1,$2,$3,$4,'2026-11-02','CONFIRMED',$5,$6::numeric,$6::numeric,$6::numeric,1)`, [id, co, no, cust, ccy, total]);
    }
    await q('UPDATE sales_invoices SET remaining_amount=1000 WHERE invoice_no=$1', ['SI1']);
    await q(`INSERT INTO purchase_invoices(id,company_id,invoice_no,supplier_id,invoice_date,document_status,currency_code,total_amount,remaining_amount,total_amount_usd,exchange_rate_to_usd)
             VALUES ($1,$2,'PI1',$3,'2026-11-02','CONFIRMED','USD',580,580,580,1)`, [randomUUID(), co, sup]);
    const open = async (type: string, id: string) => (await call('GET', `/api/vouchers/open-invoices?partyType=${type}&partyId=${id}`)).data.map((x: { invoiceNo: string; currencyCode: string; remaining: number }) => `${x.invoiceNo} ${x.remaining} ${x.currencyCode}`);
    const inv = async (table: string, no: string) => { const r = (await q(`SELECT paid_amount, remaining_amount, payment_status, payment_voucher_id FROM ${table} WHERE invoice_no=$1`, [no]))[0]; return [Number(r.paid_amount), Number(r.remaining_amount), r.payment_status, r.payment_voucher_id]; };
    const receipt = (amount: number, ref: string | null, extra: object = {}) => ({ voucherType: 'RECEIPT', voucherDate: '2026-11-20', cashboxId: box, partyType: 'CUSTOMER', partyId: cust, partyName: 'عميل', amount, currencyCode: 'USD', referenceDocumentType: ref && 'SALE_INVOICE', referenceDocumentNo: ref, ...extra });
    const saved = async (body: object) => { const v = (await call('POST', '/api/vouchers/', body, 201)).data; await call('PATCH', `/api/vouchers/${v.id}/confirm`); return v.id as string; };
    const drafts = async () => Number((await q("SELECT count(*)::int n FROM vouchers WHERE status='DRAFT'"))[0].n);

    assert.deepEqual(await open('CUSTOMER', cust), ['SI1 1000 USD', 'SI2 164 USD', 'SI3 500 TRY'], 'من الأقدم، وكل عملة بفاتورتها');
    // مبالغ الفواتير لمن يرى مالية الطرف فقط
    const listFor = async (role: string, matrix: string[] | null, type: string, id: string) => {
      const u = randomUUID();
      await q('INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,$3,$4,$5,true)', [u, co, `u${u.slice(0, 8)}`, 'x', role]);
      const other = signAuthToken({ sub: u, companyId: co, username: 'u', role, permissions: [], isPlatformAdmin: false, ...(matrix ? { permMode: 'CUSTOM', permMatrix: matrix } : {}) } as never);
      return (await app.inject({ method: 'GET', url: `/api/vouchers/open-invoices?partyType=${type}&partyId=${id}`, headers: { authorization: `Bearer ${other}` } })).statusCode;
    };
    assert.deepEqual([await listFor('sales', null, 'CUSTOMER', cust), await listFor('sales', null, 'SUPPLIER', sup)], [403, 403]);
    assert.deepEqual([await listFor('accountant', null, 'CUSTOMER', cust), await listFor('accountant', null, 'SUPPLIER', sup)], [200, 200]);
    const first = await saved(receipt(64, 'SI2'));
    assert.deepEqual(await inv('sales_invoices', 'SI2'), [64, 100, 'partial', null]);
    await call('POST', '/api/vouchers/', receipt(101, 'SI2'), 400);
    await call('POST', '/api/vouchers/', receipt(10, 'PI1'), 400);
    await call('POST', '/api/vouchers/', receipt(50, 'SI2', { cashboxId: null, lines: [{ cashboxId: checksBox, paymentMethod: 'CHECK', amount: 50, checkDetails: { checkNo: 'X', bankName: 'b', dueDate: '2027-01-20' } }] }), 400);
    assert.equal(await drafts(), 0, 'الرفض عند الحفظ لا يترك مسودة');
    await saved(receipt(100, 'SI2'));
    assert.deepEqual(await inv('sales_invoices', 'SI2'), [164, 0, 'paid', null]);
    assert.deepEqual(await open('CUSTOMER', cust), ['SI1 1000 USD', 'SI3 500 TRY']);
    await saved(receipt(30, null));
    assert.deepEqual(await inv('sales_invoices', 'SI1'), [0, 1000, 'unpaid', null], 'على الحساب لا يلمس أي فاتورة');

    // الإلغاء يعيد مبلغ السند وحده
    await call('PATCH', `/api/vouchers/${first}/cancel`, { reason: 'سبب الإلغاء' });
    assert.deepEqual(await inv('sales_invoices', 'SI2'), [100, 64, 'partial', null]);
    // المرتجع المؤكد ينقص المتبقي القابل للقبض
    await q(`INSERT INTO return_invoices(company_id,return_no,return_type,status,customer_id,original_sales_invoice_id,return_date,currency_code,subtotal,total_amount) VALUES ($1,'R1','SALES_RETURN','CONFIRMED',$2,$3,'2026-11-21','USD',24,24)`, [co, cust, si2]);
    assert.deepEqual(await open('CUSTOMER', cust), ['SI1 1000 USD', 'SI2 40 USD', 'SI3 500 TRY']);
    await call('POST', '/api/vouchers/', receipt(41, 'SI2'), 400);

    // المورد
    const pay = (amount: number) => ({ voucherType: 'PAYMENT', voucherDate: '2026-11-20', cashboxId: box, partyType: 'SUPPLIER', partyId: sup, partyName: 'مورد', amount, currencyCode: 'USD', referenceDocumentType: 'PURCHASE_INVOICE', referenceDocumentNo: 'PI1' });
    const p1 = await saved(pay(50));
    assert.deepEqual(await inv('purchase_invoices', 'PI1'), [50, 530, 'partial', null]);
    assert.deepEqual(await open('SUPPLIER', sup), ['PI1 530 USD']);
    await call('PATCH', `/api/vouchers/${p1}/cancel`, { reason: 'سبب الإلغاء' });
    assert.deepEqual(await inv('purchase_invoices', 'PI1'), [0, 580, 'unpaid', null]);

    // إلغاء الفاتورة لا يلغي ما قبضه المحاسب بسند مستقل
    const { voidSalesInvoice } = await import('../services/salesInvoiceService.js');
    // C-005: فاتورة عليها مرتجع مؤكد لا تُلغى قبل إلغاء المرتجع
    await assert.rejects(voidSalesInvoice(fakeClient as never, co, user, si2), /R1/);
    await q("UPDATE return_invoices SET status='CANCELLED' WHERE company_id=$1 AND return_no='R1'", [co]);
    await voidSalesInvoice(fakeClient as never, co, user, si2);
    assert.equal(Number((await q("SELECT count(*)::int n FROM vouchers WHERE status='CONFIRMED' AND reference_document_no='SI2'"))[0].n), 1);
    assert.equal(Number((await q('SELECT COALESCE(sum(debit-credit),0) d FROM journal_lines'))[0].d), 0, 'القيود متوازنة');
    await app.close(); setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK');
  } finally { await db.query('ROLLBACK').catch(() => undefined); await db.end(); }
});
