import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('category guard per stage: same name+dsan in both stages, raw colours need no code, finished keeps one code', {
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
    const post = async (body: Record<string, unknown>) => { const r = await adm('POST', '/api/fabric/categories', body); return { status: r.statusCode, data: JSON.parse(r.body) }; };
    const root = (await post({ name: 'MAT STAGE' })).data.data.id as string;
    const fin = await post({ name: '100', code: '100', parent_id: root, fabric_stage: 'FINISHED' });
    assert.equal(fin.status, 201);
    // نفس الدسان في المرحلة الأخرى مسموح، وفي المرحلة نفسها مرفوض
    const rawD = await post({ name: '100', code: '100', parent_id: root, fabric_stage: 'RAW' });
    assert.equal(rawD.status, 201, JSON.stringify(rawD.data));
    assert.equal(rawD.data.data.fabric_stage, 'RAW');
    assert.equal((await post({ name: '100', code: '100', parent_id: root, fabric_stage: 'FINISHED' })).status, 409);
    assert.equal((await post({ name: '100', code: '100', parent_id: root, fabric_stage: 'RAW' })).status, 409);
    // الخام: لون «خام» بكود 0 ثم كود آخر — مقبول، لا تُطبَّق قواعد الجاهز
    const rawColor = (await post({ name: 'خام', code: 'خام', parent_id: rawD.data.data.id })).data.data.id as string;
    assert.equal((await post({ name: '0', code: '0', parent_id: rawColor })).status, 201);
    assert.equal((await post({ name: 'V9', code: 'V9', parent_id: rawColor })).status, 201);
    // الجاهز: كود تجاري واحد للون
    const red = (await post({ name: 'احمر', code: 'احمر', parent_id: fin.data.data.id })).data.data.id as string;
    assert.equal((await post({ name: 'V1', code: 'V1', parent_id: red })).status, 201);
    const second = await post({ name: 'V2', code: 'V2', parent_id: red });
    assert.equal(second.status, 409);
    assert.equal(second.data.code, 'MULTI_CODE_FOR_COLOR');
    await app.close();
  } finally { await db.end(); }
});
