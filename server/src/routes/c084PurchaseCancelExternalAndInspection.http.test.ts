import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

const SKIP = process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1';

async function runAllMigrations(client: pg.Client): Promise<void> {
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
    await client.query(await readFile(new URL(file, dir), 'utf8'));
  }
}

test('C-084: منع إلغاء فاتورة شراء وتوبها عند المصبغة أو استُلم منها أو محجوز للفحص، مع بقاء تسعير الفاتورة غير المسعّرة متاحاً', { skip: SKIP }, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'c084_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    await runAllMigrations(db);
    let sp = 0;
    const fakeClient = {
      query: (sql: string, params?: unknown[]) => {
        const s = String(sql).trim().toUpperCase();
        if (s === 'BEGIN' || s.startsWith('BEGIN ')) return db.query(`SAVEPOINT sp${++sp}`);
        if (s === 'COMMIT') return db.query(`RELEASE SAVEPOINT sp${sp--}`);
        if (s === 'ROLLBACK') return db.query(`ROLLBACK TO SAVEPOINT sp${sp--}`);
        return db.query(sql, params);
      },
      release: () => undefined,
      on: () => undefined,
    };
    setPoolOverrideForTests({ connect: async () => fakeClient, query: (sql: string, params?: unknown[]) => db.query(sql, params), on: () => undefined });
    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;

    const co = randomUUID(), adm = randomUUID(), whRaw = randomUUID(), whFin = randomUUID(), supp = randomUUID(), dyer = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'SY','سوريا',true,'USD')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [adm, co]);
    await q("INSERT INTO warehouses(id,company_id,code,name,fabric_stage) VALUES ($1,$3,'WR','مستودع خام','RAW'),($2,$3,'WF','مستودع جاهز','FINISHED')", [whRaw, whFin, co]);
    await q("INSERT INTO suppliers(id,company_id,code,name) VALUES ($1,$3,'S1','مورد خام'),($2,$3,'D1','مصبغة النور')", [supp, dyer, co]);

    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'FULL', activatedAt: new Date().toISOString(), keySuffix: 'C084' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const token = signAuthToken({ sub: adm, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });

    const raw = (method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, payload?: unknown) =>
      app.inject({ method, url: path, headers: { authorization: `Bearer ${token}` }, ...(payload !== undefined ? { payload: payload as never } : {}) });
    const call = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, payload?: unknown) => {
      const r = await raw(method, path, payload);
      assert.ok(r.statusCode >= 200 && r.statusCode < 300, `${method} ${path} (${r.statusCode}): ${r.body}`);
      return r.json();
    };

    const cat = (await call('POST', '/api/supplier-external/categories', { name: 'مصبغة' })).data;
    await call('PUT', `/api/supplier-external/suppliers/${dyer}/categories`, { categoryIds: [cat.id] });
    const dyeSvc = (await call('POST', '/api/external-jobs/preparation-types', { name: 'صباغة', code: 'DYE' })).data;
    await call('PUT', `/api/supplier-external/suppliers/${dyer}/services`, { items: [{ serviceId: dyeSvc.id, isActive: true }] });

    const buyRaw = async (qty: number, price: number) => {
      const total = Math.round(qty * price * 100) / 100;
      const inv = (await call('POST', '/api/purchase-invoices', {
        invoiceNo: 'AUTO', invoiceDate: '2026-12-20', supplierId: supp, warehouseId: whRaw, currencyCode: 'USD',
        subtotal: total, discountTotal: 0, taxTotal: 0, totalAmount: total, paidAmount: 0, remainingAmount: total, confirm: true,
        lines: [{
          warehouseId: whRaw, description: 'خام قطن', quantity: qty, unit: 'meter', unitPrice: price, lineTotal: total,
          metadata: { materialName: 'خام قطن', designCode: 'RW-84', colorName: 'خام', colorCode: 'RAW1', fabricStage: 'RAW' },
        }],
      })).data.id as string;
      const row = (await q('SELECT pil.id AS line_id, pil.fabric_roll_id AS roll_id, fr.barcode FROM purchase_invoice_lines pil JOIN fabric_rolls fr ON fr.id=pil.fabric_roll_id WHERE pil.invoice_id=$1', [inv]))[0];
      return { inv, lineId: row.line_id as string, rollId: row.roll_id as string, barcode: row.barcode as string };
    };

    // 1) توب أُرسل إلى المصبغة (AT_EXTERNAL_JOB): إلغاء فاتورة الشراء مرفوض مع ذكر رقم المهمة
    const pSent = await buyRaw(100, 4);
    const job1 = (await call('POST', '/api/external-jobs/processing', {
      supplierId: dyer, fabricStage: 'RAW', sourceWarehouseId: whRaw, rollIds: [pSent.rollId],
      services: [{ serviceId: dyeSvc.id, quantity: 100, basis: 'METER' }],
    })).data as { id: string; job_no?: string };
    const job1No = (await q('SELECT job_no FROM external_jobs WHERE id=$1', [job1.id]))[0].job_no as string;
    assert.equal((await q('SELECT status FROM fabric_rolls WHERE id=$1', [pSent.rollId]))[0].status, 'AT_EXTERNAL_JOB');

    const voidSent = await raw('POST', `/api/purchase-invoices/${pSent.inv}/void`, {});
    if (voidSent.statusCode === 200) {
      const broken = (await q('SELECT status, length_m::float AS len FROM fabric_rolls WHERE id=$1', [pSent.rollId]))[0];
      const openLine = (await q('SELECT line_status FROM external_job_lines WHERE job_id=$1 AND roll_id=$2', [job1.id, pSent.rollId]))[0];
      assert.fail(`BEFORE_FIX_OBSERVED: void succeeded -> roll=${JSON.stringify(broken)}, job=${job1No} line_status=${openLine.line_status}`);
    }
    assert.equal(voidSent.statusCode, 400, voidSent.body);
    assert.ok(String(voidSent.json().message).includes(job1No), `Expected job_no ${job1No} in ${voidSent.body}`);

    // 2) توب استُلم من المصبغة وصار توباً جاهزاً آخر: إلغاء فاتورة الشراء الأصلية مرفوض مع ذكر رقم المهمة
    const back = await call('POST', `/api/external-jobs/${job1.id}/lifecycle/returns`, {
      requestId: randomUUID(), dyePaperNo: 'DP-84', destinationWarehouseId: whFin, lines: [{ lengthM: 96 }],
    });
    assert.ok(back.ok);
    const voidReceived = await raw('POST', `/api/purchase-invoices/${pSent.inv}/void`, {});
    assert.equal(voidReceived.statusCode, 400, voidReceived.body);
    assert.ok(String(voidReceived.json().message).includes(job1No), `Expected job_no ${job1No} in ${voidReceived.body}`);

    // 3) توب محجوز للفحص (inspection_hold_ref غير فارغ): إلغاء فاتورة الشراء مرفوض مع ذكر مرجع الفحص
    const pInsp = await buyRaw(80, 4);
    await q("UPDATE fabric_rolls SET inspection_hold_ref='INSP-0084', inspection_hold_at=now() WHERE id=$1", [pInsp.rollId]);
    const voidInsp = await raw('POST', `/api/purchase-invoices/${pInsp.inv}/void`, {});
    assert.equal(voidInsp.statusCode, 400, voidInsp.body);
    assert.ok(String(voidInsp.json().message).includes('INSP-0084'), `Expected INSP-0084 in ${voidInsp.body}`);

    // 4) فاتورة شراء بلا سعر توبها في المصبغة: التسعير ينجح وطول التوب وحالته لا يتغيران؛ وتغيير الكمية أو الحذف مرفوض
    const pUnpriced = await buyRaw(120, 0);
    const job2 = (await call('POST', '/api/external-jobs/processing', {
      supplierId: dyer, fabricStage: 'RAW', sourceWarehouseId: whRaw, rollIds: [pUnpriced.rollId],
      services: [{ serviceId: dyeSvc.id, quantity: 120, basis: 'METER' }],
    })).data as { id: string };
    const job2No = (await q('SELECT job_no FROM external_jobs WHERE id=$1', [job2.id]))[0].job_no as string;

    await call('PUT', `/api/purchase-invoices/${pUnpriced.inv}/confirmed`, {
      invoiceNo: 'AUTO', supplierId: supp, warehouseId: whRaw, currencyCode: 'USD', invoiceDate: '2026-12-20',
      subtotal: 840, discountTotal: 0, taxTotal: 0, totalAmount: 840, paidAmount: 0, remainingAmount: 840,
      lines: [{
        fabricRollId: pUnpriced.rollId, warehouseId: whRaw, description: 'خام قطن', quantity: 120, unit: 'meter', unitPrice: 7, lineTotal: 840,
        metadata: { materialName: 'خام قطن', designCode: 'RW-84', colorName: 'خام', colorCode: 'RAW1', fabricStage: 'RAW' },
      }],
    });
    const afterPrice = (await q('SELECT status, length_m::float AS len, unit_cost::float AS cost FROM fabric_rolls WHERE id=$1', [pUnpriced.rollId]))[0];
    assert.equal(afterPrice.status, 'AT_EXTERNAL_JOB', 'حالة التوب في المصبغة لم تتغير عند التسعير');
    assert.equal(afterPrice.len, 120, 'طول التوب لم يتغير عند التسعير');
    assert.equal(afterPrice.cost, 7);

    // تغيير كمية التوب وهو في المصبغة: مرفوض مع ذكر المهمة
    const badQty = await raw('PUT', `/api/purchase-invoices/${pUnpriced.inv}/confirmed`, {
      invoiceNo: 'AUTO', supplierId: supp, warehouseId: whRaw, currencyCode: 'USD', invoiceDate: '2026-12-20',
      subtotal: 700, discountTotal: 0, taxTotal: 0, totalAmount: 700, paidAmount: 0, remainingAmount: 700,
      lines: [{
        fabricRollId: pUnpriced.rollId, warehouseId: whRaw, description: 'خام قطن', quantity: 100, unit: 'meter', unitPrice: 7, lineTotal: 700,
        metadata: { materialName: 'خام قطن', designCode: 'RW-84', colorName: 'خام', colorCode: 'RAW1', fabricStage: 'RAW' },
      }],
    });
    assert.equal(badQty.statusCode, 400, badQty.body);
    assert.ok(String(badQty.json().message).includes(job2No), `Expected ${job2No} in ${badQty.body}`);

    // 5) فاتورة لم يتحرك توبها: تُلغى كما هي اليوم
    const pPlain = await buyRaw(60, 5);
    await call('POST', `/api/purchase-invoices/${pPlain.inv}/void`, {});
    assert.equal((await q('SELECT document_status FROM purchase_invoices WHERE id=$1', [pPlain.inv]))[0].document_status, 'VOIDED');
  } finally {
    await db.query('ROLLBACK').catch(() => undefined);
    setPoolOverrideForTests(null);
    await db.end();
  }
});
