import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/** جرد المخزن: مسح الأتواب يعلّمها مجرودة، والتقرير يبيّن الناقص والزائد، والإغلاق يمنع المسح. */
test('stocktake: scan marks rolls, report lists missing/extras, close locks', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'st_' + randomUUID().replaceAll('-', '');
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

    const co = randomUUID(), adm = randomUUID(), wh = randomUUID(), wh2 = randomUUID(), it = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active) VALUES ($1,'A','فرع',true)", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [adm, co]);
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$3,'W1','الرئيسي'),($2,$3,'W2','الثاني')", [wh, wh2, co]);
    await q("INSERT INTO fabric_items(id,company_id,name,internal_code,is_active) VALUES ($1,$2,'خامة','A1',true)", [it, co]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const token = signAuthToken({ sub: adm, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const call = (method: 'GET' | 'POST', path: string, payload?: unknown) => app.inject({ method, url: path, headers: { authorization: `Bearer ${token}` }, payload: payload as never });
    const mk = async (w: string, barcode: string) => { const r = await call('POST', '/api/inventory/rolls', { itemId: it, warehouseId: w, lengthM: 50, widthCm: 150, gsm: 150, unitCost: 2, barcode }); assert.equal(r.statusCode, 201, r.body); };
    await mk(wh, '0003001'); await mk(wh, '0003002'); await mk(wh, '0003003'); await mk(wh2, '0003004');

    const created = await call('POST', '/api/stocktake', { warehouseId: wh });
    assert.equal(created.statusCode, 201, created.body);
    const id = created.json().data.id as string;
    assert.match(created.json().data.sessionNo, /^ST\d{7}$/);
    assert.equal((await call('GET', `/api/stocktake/${id}`)).json().data.expected, 3);

    const sc = await call('POST', `/api/stocktake/${id}/scan`, { barcodes: ['0003001', '0003002', '0003004', '9999999'] });
    assert.equal(sc.statusCode, 200, sc.body);
    const res = Object.fromEntries((sc.json().data.results as Array<{ barcode: string; result: string }>).map((r) => [r.barcode, r.result]));
    assert.deepEqual(res, { '0003001': 'COUNTED', '0003002': 'COUNTED', '0003004': 'OTHER_WAREHOUSE', '9999999': 'UNKNOWN' });
    const again = await call('POST', `/api/stocktake/${id}/scan`, { barcodes: ['0003001'] });
    assert.equal(again.json().data.results[0].result, 'DUPLICATE');
    const sum = again.json().data.summary;
    assert.deepEqual([sum.expected, sum.counted, sum.missing, sum.extras], [3, 2, 1, 2]);

    const repRes = await call('GET', `/api/stocktake/${id}/report`); assert.equal(repRes.statusCode, 200, repRes.body); const rep = repRes.json().data;
    assert.deepEqual(rep.missing.map((r: { barcode: string }) => r.barcode), ['0003003']);
    assert.equal(rep.counted.length, 2);
    assert.equal(rep.extras.length, 2);
    // فلتر التصنيف الداخلي على تقرير الجرد: الموسم الشتوي لا يطابق أي خامة (الكل غير مصنف) فتفرغ القوائم، والإجماليات تتبع الفلتر
    const filt = (await call('GET', `/api/stocktake/${id}/report?season=WINTER`)).json().data;
    assert.equal(filt.missing.length + filt.counted.length + filt.extras.length, 0, 'فلتر التصنيف يؤثر على نتائج التقرير');
    assert.equal(filt.session.expected, 0); assert.equal(filt.session.counted, 0);
    const unc = (await call('GET', `/api/stocktake/${id}/report?season=UNCLASSIFIED`)).json().data;
    assert.equal(unc.counted.length, 2); assert.equal(unc.session.counted, 2);

    // توب جُرد ثم بيع: يخرج من المتوقع ويبقى مجروداً، والتوب غير الممسوح يبقى ناقصاً
    await q("UPDATE fabric_rolls SET status='SOLD' WHERE company_id=$1 AND barcode='0003002'", [co]);
    const sold = (await call('GET', `/api/stocktake/${id}`)).json().data;
    assert.deepEqual([sold.expected, sold.counted, sold.missing], [2, 2, 1]);
    await q("UPDATE fabric_rolls SET status='AVAILABLE' WHERE company_id=$1 AND barcode='0003002'", [co]);

    assert.equal((await call('POST', `/api/stocktake/${id}/close`)).statusCode, 200);
    const frozen = (await call('GET', `/api/stocktake/${id}/report`)).json().data;
    assert.deepEqual((await call('GET', `/api/stocktake/${id}/report?availableOnly=true&season=WINTER`)).json().data, frozen, 'الجرد المغلق لا يُحسب من مخزون اليوم');
    assert.equal((await call('POST', `/api/stocktake/${id}/scan`, { barcodes: ['0003003'] })).statusCode, 409);
    assert.equal((await q("SELECT count(*)::int AS n FROM fabric_rolls WHERE company_id=$1 AND status='AVAILABLE'", [co]))[0].n, 4, 'الجرد لا يغيّر المخزون');

    // جرد كبير: كل النواقص تصل كاملة قبل الإغلاق وبعده، لا أول 5000 منها
    const big = randomUUID();
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W3','الكبير')", [big, co]);
    await q("INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,status) SELECT $1,'B'||lpad(n::text,6,'0'),$2,$3,10,'AVAILABLE' FROM generate_series(1,5200) n", [co, it, big]);
    const bigRes = await call('POST', '/api/stocktake', { warehouseId: big });
    assert.equal(bigRes.statusCode, 201, bigRes.body);
    const bigId = bigRes.json().data.id as string;
    assert.equal((await call('GET', `/api/stocktake/${bigId}/report`)).json().data.missing.length, 5200);
    assert.equal((await call('POST', `/api/stocktake/${bigId}/close`)).statusCode, 200);
    const bigReport = (await call('GET', `/api/stocktake/${bigId}/report`)).json().data;
    assert.deepEqual([bigReport.missing.length, bigReport.session.missing], [5200, 5200]);
  } finally {
    setPoolOverrideForTests(null);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
