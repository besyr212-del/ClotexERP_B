import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('return invoice detail: lines carry roll barcode, lot, width, item name/code', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'rd_' + randomUUID().replaceAll('-', '');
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
    const a = randomUUID(), admin = randomUUID(), wh = randomUUID(), item = randomUUID(), cust = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active) VALUES ($1,'A','أ',true)", [a]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [admin, a]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, a, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W','مخزن')", [wh, a]);
    await q("INSERT INTO fabric_items(id,company_id,internal_code,name) VALUES ($1,$2,'F1','فرو')", [item, a]);
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل')", [cust, a]);

    const rollId = (await q(`INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,status,width_cm,gsm,lot_no) VALUES ($1,'RT-1',$2,$3,50,'AVAILABLE',150,200,'L7') RETURNING id`, [a, item, wh]))[0].id as string;
    const ret = (await q(`INSERT INTO return_invoices(company_id,return_no,return_type,customer_id,return_date,currency_code,status) VALUES ($1,'RTN-T1','SALES_RETURN',$2,current_date,'EGP','DRAFT') RETURNING id`, [a, cust]))[0].id as string;
    await q(`INSERT INTO return_invoice_lines(company_id,return_invoice_id,fabric_roll_id,fabric_item_id,description,quantity,unit,unit_price,line_total) VALUES ($1,$2,$3,$4,'x',10,'meter',1,10)`, [a, ret, rollId, item]);
    await q(`INSERT INTO return_invoice_lines(company_id,return_invoice_id,description,quantity,unit,unit_price,line_total) VALUES ($1,$2,'بلا توب',1,'meter',1,1)`, [a, ret]);

    const { signAuthToken } = await import('../middleware/auth.js');
    const tok = signAuthToken({ sub: admin, companyId: a, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const r = (await app.inject({ method: 'GET', url: `/api/returns/${ret}`, headers: { authorization: `Bearer ${tok}` } })).json();
    const lines = r.data.lines as Array<Record<string, string | null>>;
    assert.equal(lines.length, 2);
    const withRoll = lines.find((l) => l.roll_barcode === 'RT-1')!;
    assert.equal(withRoll.item_name, 'فرو');
    assert.equal(withRoll.item_internal_code, 'F1');
    assert.equal(withRoll.roll_lot_no, 'L7');
    assert.equal(Number(withRoll.roll_width_cm), 150);
    assert.ok(lines.some((l) => l.roll_barcode == null && l.description === 'بلا توب'), 'سطر بلا توب لا يسقط');

    const get = async (path: string) => (await app.inject({ method: 'GET', url: path, headers: { authorization: `Bearer ${tok}` } })).json();
    const drafts = await get('/api/returns?status=CONFIRMED');
    assert.deepEqual([drafts.total, drafts.data.length, drafts.counts], [0, 0, { all: 1, drafts: 1, confirmed: 0, cancelled: 0 }], 'الأعداد لا تتبع تبويب الحالة');
    assert.equal((await get('/api/returns?status=DRAFT')).total, 1);

    const inv = (await q("INSERT INTO sales_invoices(company_id,invoice_no,customer_id,invoice_date,currency_code,document_status) VALUES ($1,'S-1',$2,current_date,'USD','CONFIRMED') RETURNING id", [a, cust]))[0].id as string;
    await q("INSERT INTO sales_invoice_lines(company_id,invoice_id,line_no,fabric_roll_id,fabric_item_id,description,quantity,unit,unit_price,line_total) VALUES ($1,$2,1,$3,$4,'x',50,'meter',1,50)", [a, inv, rollId, item]);
    const found = async (search: string) => ((await get(`/api/returns/eligible-sales-invoices?search=${search}`)).data as Array<{ id: string }>).map((r) => r.id);
    assert.deepEqual([await found('rt-1'), await found('S-1'), await found('RT')], [[inv], [inv], []], 'الفاتورة تُعرف برقمها أو بباركود توبها كاملاً');
    assert.equal((await get('/api/returns/eligible-purchase-invoices?search=RT-1')).total, 0);
    await app.close();
  } finally {
    setPoolOverrideForTests(null);
    await db.query('ROLLBACK');
    await db.end();
  }
});
