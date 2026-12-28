import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/** استلام جزئي: كل دفعة من المهمة نفسها تُفوتر وحدها برقمها والمهمة مفتوحة، والرقم المستعمل يبقى مرفوضاً للمورد نفسه. */
test('partial receipts: each batch of an open job is invoiced on its own number', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'n0319_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
      await db.query(await readFile(new URL(file, dir), 'utf8'));
    }

    let sp = 0;
    const fakeClient = {
      query: (sql: string, params?: unknown[]) => {
        const t = String(sql).trim().toUpperCase();
        if (t === 'BEGIN' || t.startsWith('BEGIN ')) return db.query(`SAVEPOINT sp${++sp}`);
        if (t === 'COMMIT') return db.query(`RELEASE SAVEPOINT sp${sp--}`);
        if (t === 'ROLLBACK') return db.query(`ROLLBACK TO SAVEPOINT sp${sp--}`);
        return db.query(sql, params);
      },
      release: () => undefined,
      on: () => undefined,
    };
    setPoolOverrideForTests({
      connect: async () => fakeClient,
      query: (sql: string, params?: unknown[]) => db.query(sql, params),
      on: () => undefined,
    });
    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;

    const co = randomUUID(), user = randomUUID(), wh = randomUUID(), sup = randomUUID(), item = randomUUID(), job = randomUUID(), svc = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active) VALUES ($1,'A','شركة أ',true)", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,perm_mode) VALUES ($1,$2,'acc','x','accountant',true,'ROLE')", [user, co]);
    await q("INSERT INTO warehouses(id,company_id,code,name,fabric_stage) VALUES ($1,$2,'WA','جاهز','FINISHED')", [wh, co]);
    await q("INSERT INTO suppliers(id,company_id,code,name,is_active,is_processing_party) VALUES ($1,$2,'SA','نيو ستايل',true,true)", [sup, co]);
    await q("INSERT INTO fabric_items(id,company_id,name,internal_code,design_code,is_active) VALUES ($1,$2,'قطن','CT1','D-1',true)", [item, co]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'A' } as never);

    await q("INSERT INTO external_jobs(id,company_id,job_no,supplier_id,document_status) VALUES ($1,$2,'EX0000001',$3,'CONFIRMED')", [job, co, sup]);
    await q("INSERT INTO external_job_services(id,company_id,job_id,name,quantity,basis) VALUES ($1,$2,$3,'صباغة',10000,'METER')", [svc, co, job]);
    const batch = async (paper: string, slip: string) => {
      const b = randomUUID(), line = randomUUID();
      await q("INSERT INTO external_job_return_batches(id,company_id,job_id,request_id,request_hash,dye_paper_no) VALUES ($1,$2,$3,$4,$5,$6)", [b, co, job, randomUUID(), 'h-' + b, paper]);
      await q("INSERT INTO intake_dispatch_slips(id,company_id,slip_no,slip_type,warehouse_id,supplier_id,external_job_id,return_batch_id) VALUES ($1,$2,$3,'STOCK',$4,$5,$6,$7)", [randomUUID(), co, slip, wh, sup, job, b]);
      await q(`INSERT INTO external_service_billing_lines(id,company_id,supplier_id,job_id,job_service_id,fabric_item_id,batch_id,pricing_unit,received_qty,accepted_qty,billable_qty,status)
               VALUES ($1,$2,$3,$4,$5,$6,$7,'METER',100,100,100,'PENDING')`, [line, co, sup, job, svc, item, b]);
      return line;
    };
    const { signAuthToken } = await import('../middleware/auth.js');
    const headers = { Authorization: `Bearer ${signAuthToken({ sub: user, companyId: co, username: 'acc', role: 'accountant', permissions: [], isPlatformAdmin: false })}` };
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    await app.ready();
    const price = async (id: string) => {
      const r = await app.inject({ method: 'POST', url: '/api/external-billing/lines/price', headers, payload: { lines: [{ id, unitPrice: 2, currencyCode: 'USD' }] } });
      assert.equal(r.statusCode, 200, r.body);
    };
    const invoice = (id: string, no: string) => app.inject({ method: 'POST', url: '/api/external-billing/invoices', headers, payload: { supplierId: sup, supplierInvoiceNo: no, supplierInvoiceDate: '2026-12-28', lineIds: [id] } });

    // نفس رقم الورقة على دفعتين مقبول عند الاستلام
    const first = await batch('1559', 'DS0000059'), second = await batch('1559', 'DS0000060');
    await price(first);
    let r = await invoice(first, '1559');
    assert.equal(r.statusCode, 201, r.body);
    assert.equal((await q('SELECT lifecycle_closed_at FROM external_jobs WHERE id=$1', [job]))[0].lifecycle_closed_at, null, 'المهمة ما زالت مفتوحة');
    assert.equal((await q('SELECT status FROM external_service_billing_lines WHERE id=$1', [second]))[0].status, 'PENDING');

    await price(second);
    r = await invoice(second, '1559');
    assert.equal(r.statusCode, 409, r.body);
    assert.match(r.body, /DS0000059/);
    r = await invoice(second, '1559/2');
    assert.equal(r.statusCode, 201, r.body);
    assert.equal((await invoice(second, '1561')).statusCode, 409, 'البند لا يُفوتر مرتين');
    assert.deepEqual((await q('SELECT supplier_invoice_no, total::float AS total FROM external_service_invoices WHERE company_id=$1 ORDER BY 1', [co])).map((x) => [x.supplier_invoice_no, x.total]), [['1559', 200], ['1559/2', 200]]);

    await app.close();
  } finally {
    await db.query('ROLLBACK').catch(() => undefined);
    setPoolOverrideForTests(null);
    await db.end();
  }
});
