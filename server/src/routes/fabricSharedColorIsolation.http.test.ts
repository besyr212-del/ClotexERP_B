import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('tree code edit on one material must not change the shared color master used by other materials', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'rr_' + randomUUID().replaceAll('-', '');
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
    const co = randomUUID(), user = randomUUID(), box = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'TR','تركيا تجريبي',true,'TRY')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [user, co]);
    const wk = randomUUID(), ac = randomUUID(), nobody = randomUUID();
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,full_name) VALUES ($1,$4,'wk','x','warehouse',true,'موظف مخزن'),($2,$4,'ac','x','accountant',true,'محاسب'),($3,$4,'nb','x','viewer',true,'بلا صلاحيات')", [wk, ac, nobody, co]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const token = signAuthToken({ sub: user, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const tok = (id: string, role: string, permissions: string[]) => signAuthToken({ sub: id, companyId: co, username: role, role, permissions, isPlatformAdmin: false });
    const T = { admin: token, wk: tok(wk, 'warehouse', ['inventory.view', 'inventory.manage']), ac: tok(ac, 'accountant', ['sales.view']), nb: tok(nobody, 'viewer', []) };
    const as = (who: keyof typeof T) => (method: 'GET' | 'PUT' | 'POST' | 'PATCH', path: string, payload?: unknown) => app.inject({ method, url: path, headers: { authorization: `Bearer ${T[who]}` }, payload: payload as never });

    const adm = as('admin');
    const cat = async (parent: string | null, code: string, name: string) =>
      (await q('INSERT INTO fabric_categories(company_id,parent_id,code,name,fabric_stage) VALUES ($1,$2,$3,$4,$5) RETURNING id', [co, parent, code, name, 'FINISHED']))[0].id as string;
    const mk = async (mat: string, dsan: string) => { const l1 = await cat(null, '', mat), l2 = await cat(l1, dsan, ''), l3 = await cat(l2, '', 'بيج'); return { l3, l4: await cat(l3, 'V1', '') }; };
    const A = await mk('MAT A', '100'), B = await mk('MAT B', '200');
    const item = async (n: string, c: string) => (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,$2,$2,$3,'FINISHED') RETURNING id", [co, c, n]))[0].id as string;
    const iA = await item('MAT A', '100'), iB = await item('MAT B', '200');
    const master = (await q("INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES ($1,'بيج','','V1',true) RETURNING id", [co]))[0].id as string;
    const wh = (await q("INSERT INTO warehouses(company_id,code,name,fabric_stage) VALUES ($1,'FW','الجاهز','FINISHED') RETURNING id", [co]))[0].id as string;
    let bc = 100;
    const roll = async (it: string) => (await q("INSERT INTO fabric_rolls(id,company_id,barcode,item_id,color_id,warehouse_id,length_m,status,entry_basis) VALUES ($1,$2,$3,$4,$5,$6,100,'AVAILABLE','LENGTH') RETURNING id", [randomUUID(), co, String(++bc).padStart(7, '0'), it, master, wh]))[0].id as string;
    await roll(iA); await roll(iA); await roll(iB); await roll(iB);
    const snap = async () => (await q('SELECT barcode, length_m::float qty, status, entry_basis FROM fabric_rolls WHERE company_id=$1 ORDER BY barcode', [co]));
    const before = await snap();
    const codeOf = async (it: string) => (await q('SELECT DISTINCT c.color_code, c.id::text FROM fabric_rolls r JOIN fabric_colors c ON c.id=r.color_id WHERE r.item_id=$1', [it]));

    // تعديل كود لون الخامة A فقط: V1 -> V9
    const put = await adm('PUT', `/api/fabric/categories/${A.l4}`, { code: 'V9', name: '', parent_id: A.l3 });
    assert.equal(put.statusCode, 200, put.body);
    const a = await codeOf(iA), b = await codeOf(iB);
    assert.deepEqual(a.map((x: any) => x.color_code), ['V9'], 'الخامة المعدّلة تتبع الشجرة');
    assert.deepEqual(b.map((x: any) => [x.color_code, x.id]), [['V1', master]], 'الخامة الأخرى لا تتأثر والسجل المشترك لم يتغيّر');
    assert.equal((await q('SELECT color_code FROM fabric_colors WHERE id=$1', [master]))[0].color_code, 'V1');
    assert.deepEqual(await snap(), before, 'لا تغيير بالباركودات/الكميات/الحالات');
    const op = (await q("SELECT id FROM taxonomy_operations WHERE company_id=$1 AND op_type='TREE_EDIT_DETACH'", [co]));
    assert.equal(op.length, 1, 'العملية مسجّلة وقابلة للتراجع');
    const { undoOperation } = await import('../services/fabricTaxonomyService.js');
    await undoOperation(fakeClient as never, co, op[0].id, user);
    assert.deepEqual((await codeOf(iA)).map((x: any) => [x.color_code, x.id]), [['V1', master]]);

    // لون غير مشترك: يُعدَّل السجل نفسه (السلوك السابق)
    const C = await mk('MAT C', '300'); const iC = await item('MAT C', '300');
    const m2 = (await q("INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES ($1,'بيج','','V1',true) RETURNING id", [co]))[0].id as string;
    await q("INSERT INTO fabric_rolls(id,company_id,barcode,item_id,color_id,warehouse_id,length_m,status,entry_basis) VALUES ($1,$2,'0000999',$3,$4,$5,10,'AVAILABLE','LENGTH')", [randomUUID(), co, iC, m2, wh]);
    const put2 = await adm('PUT', `/api/fabric/categories/${C.l4}`, { code: 'V5', name: '', parent_id: C.l3 }); assert.equal(put2.statusCode, 200, put2.body);
    assert.equal((await q('SELECT color_code FROM fabric_colors WHERE id=$1', [m2]))[0].color_code, 'V5');
    assert.equal((await q('SELECT color_code FROM fabric_colors WHERE id=$1', [master]))[0].color_code, 'V1');

    await app.close(); setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});
