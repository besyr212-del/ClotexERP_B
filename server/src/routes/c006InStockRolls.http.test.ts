import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { buildPartyDuesFooter } from '../services/htmlPrintPdfService.js';

test('C-006: PDF page numbers for the stocktake report only', () => {
  const doc = (kind: string) => `<!DOCTYPE html>\n<html lang="ar" dir="rtl" data-clotex-doc="${kind}" data-page-label="صفحة" data-of-label="من">`;
  assert.match(buildPartyDuesFooter(doc('inventory-rolls-report')) ?? '', /صفحة <span class="pageNumber"><\/span> من <span class="totalPages">/);
  assert.equal(buildPartyDuesFooter(doc('voucher-a5')), null);
});

const SKIP = process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1';

async function runAllMigrations(client: pg.Client): Promise<void> {
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
    await client.query(await readFile(new URL(file, dir), 'utf8'));
  }
}

test('C-006: فلتر المخزون الفعلي لكشف الجرد', { skip: SKIP }, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '55483');
  process.env.DATABASE_URL = url.href;
  process.env.JWT_SECRET ||= 'c006-local-test-jwt-secret-32-chars-min';
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'c006_' + randomUUID().replaceAll('-', '');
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
      release: () => undefined, on: () => undefined,
    };
    setPoolOverrideForTests({ connect: async () => fakeClient, query: (sql: string, params?: unknown[]) => db.query(sql, params), on: () => undefined });

    const co = randomUUID(), other = randomUUID(), wh1 = randomUUID(), wh2 = randomUUID(), whO = randomUUID(), item = randomUUID(), itemO = randomUUID(), admin = randomUUID(), keeper = randomUUID();
    await db.query("INSERT INTO companies(id,code,name,is_active) VALUES ($1,'A','أ',true),($2,'B','ب',true)", [co, other]);
    await db.query("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$3,'adm','x','admin',true),($2,$3,'keeper','x','warehouse',true)", [admin, keeper, co]);
    await db.query("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$4,'W1','م1'),($2,$4,'W2','م2'),($3,$5,'W3','م3')", [wh1, wh2, whO, co, other]);
    await db.query('INSERT INTO user_warehouses(user_id,warehouse_id,company_id,granted_by) VALUES ($1,$2,$3,$4)', [keeper, wh2, co, admin]);
    await db.query("INSERT INTO fabric_items(id,company_id,name,internal_code,unit,is_active) VALUES ($1,$2,'كتان','LN','meter',true),($3,$4,'كتان','LN','meter',true)", [item, co, itemO, other]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const roll = (barcode: string, status: string, length = 10, hold: string | null = null, wh = wh1, company = co, it = item) => db.query(
      'INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,status,inspection_hold_ref) VALUES ($1,$2,$3,$4,$5,$6,$7)', [company, barcode, it, wh, length, status, hold]);
    for (const status of ['AVAILABLE', 'RESERVED', 'DAMAGED', 'SOLD', 'INACTIVE', 'TRANSFERRED', 'AT_EXTERNAL_JOB']) await roll(status, status);
    await roll('HELD', 'AVAILABLE', 10, 'QC-1');
    await roll('EMPTY', 'AVAILABLE', 0);
    await roll('W2', 'AVAILABLE', 10, null, wh2);
    await roll('OTHER', 'AVAILABLE', 10, null, whO, other, itemO);

    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const codes = async (sub: string, username: string, role: string, query: string) => {
      const token = signAuthToken({ sub, companyId: co, username, role, permissions: ['inventory.view'], isPlatformAdmin: false } as never);
      const res = await app.inject({ method: 'GET', url: `/api/inventory/rolls?${query}`, headers: { authorization: `Bearer ${token}` } });
      assert.equal(res.statusCode, 200, res.body);
      const body = res.json() as { total: number; pageSize: number; data: Array<{ barcode: string }> };
      assert.equal(body.total, body.data.length);
      return { size: body.pageSize, list: body.data.map((r) => r.barcode).sort() };
    };
    const all = await codes(admin, 'adm', 'admin', 'inStock=true&pageSize=2000');
    assert.deepEqual(all.list, ['AVAILABLE', 'DAMAGED', 'HELD', 'RESERVED', 'W2'], 'موجود بكمية فقط، ولا توب من فرع آخر');
    assert.equal(all.size, 2000, 'لا تقطيع عند 200');
    assert.deepEqual((await codes(admin, 'adm', 'admin', `inStock=true&warehouseId=${wh1}&pageSize=2000`)).list, ['AVAILABLE', 'DAMAGED', 'HELD', 'RESERVED']);
    assert.deepEqual((await codes(keeper, 'keeper', 'warehouse', 'inStock=true&pageSize=2000')).list, ['W2'], 'مستخدم مقيّد بمستودع لا يرى غيره');
    assert.deepEqual((await codes(keeper, 'keeper', 'warehouse', `inStock=true&warehouseId=${wh1}&pageSize=2000`)).list, [], 'ولو طلب مستودعا آخر');
    assert.deepEqual((await codes(admin, 'adm', 'admin', 'onlyAvailable=true&inStock=true&pageSize=2000')).list, ['AVAILABLE', 'RESERVED', 'W2'], 'المتاح كما كان');
    await app.close();
  } finally {
    setPoolOverrideForTests(null);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
