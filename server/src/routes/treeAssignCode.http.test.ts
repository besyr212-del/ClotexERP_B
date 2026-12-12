import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('tree: adding a code node under a used colour without code updates that colour in place (no new colour, links intact); ambiguous duplicates refused', {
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
      (await q('INSERT INTO fabric_categories(company_id,parent_id,code,name) VALUES ($1,$2,$3,$4) RETURNING id', [co, parent, code, name]))[0].id as string;
    const l1 = await cat(null, '', 'KUMASAL'), l2 = await cat(l1, '200', ''), red = await cat(l2, '', 'احمر'), blue = await cat(l2, '', 'ازرق');
    const item = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name) VALUES ($1,'200','200','KUMASAL') RETURNING id", [co]))[0].id as string;
    const fcRed = (await q("INSERT INTO fabric_colors(company_id,name_ar) VALUES ($1,'احمر') RETURNING id", [co]))[0].id as string;
    const wh = (await q("INSERT INTO warehouses(company_id,code,name) VALUES ($1,'W','w') RETURNING id", [co]))[0].id;
    for (let i = 0; i < 50; i += 1) await q("INSERT INTO fabric_rolls(id,company_id,barcode,item_id,color_id,warehouse_id,length_m,status,entry_basis,unit_cost) VALUES ($1,$2,$3,$4,$5,$6,40,'AVAILABLE','LENGTH',2.25)", [randomUUID(), co, `RB${i}`, item, fcRed, wh]);
    const snap = async () => JSON.stringify([await q('SELECT barcode,color_id,length_m::text,unit_cost::text FROM fabric_rolls ORDER BY barcode'), (await q('SELECT count(*)::int n FROM fabric_colors'))[0].n]);
    const before = await snap();

    const r = await adm('POST', '/api/fabric/categories', { parent_id: red, code: 'V4', name: '' });
    assert.equal(r.statusCode, 201, r.body); 
    assert.equal(r.json().colorCodeAssigned.colorId, fcRed, 'اللون نفسه');
    assert.equal((await q('SELECT color_code FROM fabric_colors WHERE id=$1', [fcRed]))[0].color_code, 'V4');
    assert.equal(await snap(), before, 'لا لون جديد ولا تغيير بالأتواب/الأمتار/التكاليف/الباركودات');
    assert.equal((await q("SELECT count(*)::int n FROM audit_logs WHERE action='COLOR_CODE_ASSIGNED' AND entity_id=$1", [fcRed]))[0].n, 1);
    // التراجع
    const aid = (await q("SELECT id FROM audit_logs WHERE action='COLOR_CODE_ASSIGNED'"))[0].id;
    const rv = await adm('POST', `/api/fabric/colors/assign-code/${aid}/revert`, {}); assert.equal(rv.statusCode, 200, rv.body);
    assert.equal((await q('SELECT color_code FROM fabric_colors WHERE id=$1', [fcRed]))[0].color_code, null);

    // لونان بلا كود بالاسم نفسه ومستعملان: لا اختيار تلقائي
    const fcB1 = (await q("INSERT INTO fabric_colors(company_id,name_ar) VALUES ($1,'ازرق') RETURNING id", [co]))[0].id, fcB2 = (await q("INSERT INTO fabric_colors(company_id,name_ar) VALUES ($1,'ازرق') RETURNING id", [co]))[0].id;
    await q("INSERT INTO fabric_rolls(id,company_id,barcode,item_id,color_id,warehouse_id,length_m,status,entry_basis) VALUES ($1,$2,'B1',$3,$4,$5,10,'AVAILABLE','LENGTH'),($6,$2,'B2',$3,$7,$5,10,'AVAILABLE','LENGTH')", [randomUUID(), co, item, fcB1, wh, randomUUID(), fcB2]);
    const amb = await adm('POST', '/api/fabric/categories', { parent_id: blue, code: 'V5', name: '' });
    assert.equal(amb.statusCode, 409, amb.body); assert.equal(amb.json().code, 'AMBIGUOUS_LEGACY_COLOR');
    assert.equal((await q("SELECT count(*)::int n FROM fabric_categories WHERE parent_id=$1", [blue]))[0].n, 0, 'لا عقدة أُنشئت');
    await app.close(); setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});
