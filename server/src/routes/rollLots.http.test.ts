import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('roll lots: lot filter + search by lot + lots list, and the label DTO carries the effective lot (lot_no or manual batch_no)', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'rl_' + randomUUID().replaceAll('-', '');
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
    const a = randomUUID(), b = randomUUID(), admin = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active) VALUES ($1,'A','أ',true),($2,'B','ب',true)", [a, b]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [admin, a]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    for (const c of [a, b]) await setCompanyActivationStatus(fakeClient as never, c, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const wh = randomUUID(), whB = randomUUID();
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W','مخزن'),($3,$4,'X','مخزن ب')", [wh, a, whB, b]);
    const itA = randomUUID(), itB = randomUUID();
    await q("INSERT INTO fabric_items(id,company_id,internal_code,name) VALUES ($1,$2,'F1','فرو'),($3,$2,'F2','قماش آخر')", [itA, a, itB]);
    // لوط مستورد (lot_no)، لوط يدوي (batch_no بلا دفعة استيراد)، بلا لوط، ولوط بفرع آخر
    const roll = (barcode: string, item: string, extra: Record<string, unknown>, co = a, w = wh) =>
      q('INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,status,lot_no,batch_no) VALUES ($1,$2,$3,$4,10,$5,$6,$7) RETURNING id',
        [co, barcode, item, w, 'AVAILABLE', extra.lot ?? null, extra.batch ?? null]);
    const r1 = (await roll('L1', itA, { lot: 'LOT-77' }))[0].id as string;
    await roll('L2', itA, { lot: 'LOT-77' });
    await roll('L3', itA, { batch: 'MAN-5' });
    await roll('L4', itA, {});
    await roll('L5', itB, { lot: 'LOT-88' });
    await roll('LB', itA, { lot: 'LOT-77' }, b, whB);

    const { signAuthToken } = await import('../middleware/auth.js');
    const tok = signAuthToken({ sub: admin, companyId: a, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const get = async (path: string) => (await app.inject({ method: 'GET', url: path, headers: { authorization: `Bearer ${tok}` } })).json();

    // فلتر اللوط
    let r = await get('/api/inventory/rolls?lotNo=LOT-77&pageSize=50');
    assert.deepEqual(r.data.map((x: { barcode: string }) => x.barcode).sort(), ['L1', 'L2'], 'لوط مستورد، وفرع آخر لا يظهر');
    r = await get('/api/inventory/rolls?lotNo=MAN-5&pageSize=50');
    assert.deepEqual(r.data.map((x: { barcode: string }) => x.barcode), ['L3'], 'اللوط اليدوي (batch_no بلا استيراد) يُفلتر أيضاً');
    r = await get('/api/inventory/rolls?lotNo=LOT&pageSize=50');
    assert.equal(r.total, 3, 'مطابقة جزئية: LOT-77×2 + LOT-88');
    // البحث العام يجد اللوط
    r = await get('/api/inventory/rolls?search=LOT-88&pageSize=50');
    assert.deepEqual(r.data.map((x: { barcode: string }) => x.barcode), ['L5']);
    // الفلتر مع الخامة
    r = await get(`/api/inventory/rolls?lotNo=LOT&itemId=${itB}&pageSize=50`);
    assert.deepEqual(r.data.map((x: { barcode: string }) => x.barcode), ['L5']);

    // قائمة اللوطات (لفلتر اللوط): للخامة، بعدد الأتواب، فرعه فقط
    const lots = await get(`/api/inventory/rolls/lots?itemId=${itA}`);
    assert.deepEqual(lots.data, [{ lot: 'LOT-77', rolls: 2 }, { lot: 'MAN-5', rolls: 1 }]);
    const lotsSearch = await get('/api/inventory/rolls/lots?search=' + encodeURIComponent('قماش'));
    assert.deepEqual(lotsSearch.data, [{ lot: 'LOT-88', rolls: 1 }]);

    // اللصاقة: اللوط الفعلي يصل لبيانات اللصاقة (كان batch_no فقط فيضيع لوط الاستيراد)
    const prev = (await app.inject({ method: 'POST', url: '/api/labels/rolls/preview', headers: { authorization: `Bearer ${tok}` }, payload: { rollIds: [r1] } as object })).json();
    assert.equal(prev.data[0].lotNo, 'LOT-77');
    // إعادة طباعة من المستند: توب مباع يُرفض بالمسار العادي ويُقبل بـ reprint (بلا تغيير حالة ولا حركة)
    await db.query("UPDATE fabric_rolls SET status='SOLD' WHERE id=$1", [r1]);
    const norm = (await app.inject({ method: 'POST', url: '/api/labels/rolls/preview', headers: { authorization: `Bearer ${tok}` }, payload: { rollIds: [r1] } as object })).json();
    assert.equal(norm.data.length, 0);
    const mv = Number((await db.query('SELECT count(*)::int n FROM inventory_movements')).rows[0].n);
    const rep = (await app.inject({ method: 'POST', url: '/api/labels/rolls/preview', headers: { authorization: `Bearer ${tok}` }, payload: { rollIds: [r1], reprint: true } as object })).json();
    assert.equal(rep.data.length, 1);
    assert.equal(rep.data[0].barcode, prev.data[0].barcode, 'نفس الباركود الأصلي');
    assert.equal(Number((await db.query('SELECT count(*)::int n FROM inventory_movements')).rows[0].n), mv, 'لا حركة مخزون');
    assert.equal((await db.query('SELECT status FROM fabric_rolls WHERE id=$1', [r1])).rows[0].status, 'SOLD');
    await app.close();
  } finally {
    setPoolOverrideForTests(null);
    await db.query('ROLLBACK');
    await db.end();
  }
});
