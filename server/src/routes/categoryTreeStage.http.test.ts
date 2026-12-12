import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('category tree by stage: raw entry never lists colours used only by finished stock, and vice versa', {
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
    const cat = async (parent: string | null, code: string | null, name: string | null, stage: string | null = null) =>
      (await q('INSERT INTO fabric_categories(company_id,parent_id,code,name,fabric_stage) VALUES ($1,$2,$3,$4,$5) RETURNING id', [co, parent, code ?? '', name ?? '', stage]))[0].id as string;
    const l1 = await cat(null, null, 'ORIGINAL OXFORD'), l2 = await cat(l1, '261600', null);
    const white = await cat(l2, null, 'ابيض'), whiteCode = await cat(white, 'V1', null);
    const fresh = await cat(l2, null, 'لون جديد للكارتيلة');
    const rawC = await cat(l2, null, 'خام', 'RAW');
    const it = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,'IMP-ORIGINAL-OXFORD-261600','261600','ORIGINAL OXFORD','FINISHED') RETURNING id", [co]))[0].id;
    const fc = (await q("INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES ($1,'ابيض','','V1',true) RETURNING id", [co]))[0].id;
    const wh = (await q("INSERT INTO warehouses(company_id,code,name,fabric_stage) VALUES ($1,'FW','الجاهز','FINISHED') RETURNING id", [co]))[0].id;
    await q("INSERT INTO fabric_rolls(id,company_id,barcode,item_id,color_id,warehouse_id,length_m,status,entry_basis) VALUES ($1,$2,'B1',$3,$4,$5,10,'AVAILABLE','LENGTH')", [randomUUID(), co, it, fc, wh]);
    const ids = (nodes: any[]): string[] => nodes.flatMap((n) => [n.id, ...ids(n.children ?? [])]);
    const tree = async (qs: string) => ids(JSON.parse((await adm('GET', `/api/fabric/categories/tree${qs}`)).body).data);
    // خامة بنفس الاسم والدسان بالمرحلتين: عقدة X (جاهز) وعقدة X-RAW (خام قديمة غير موسومة) + تعريفا خامة
    const m1 = await cat(null, null, 'MASSIMO NEW'), m2 = await cat(m1, '262950', null), m2r = await cat(m1, '262950-RAW', null);
    const mcF = await cat(m2, null, 'احمر'), mcR = await cat(m2r, null, 'خام');
    await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,'262950','262950','MASSIMO NEW','FINISHED'),($1,'262950-RAW','262950','MASSIMO NEW','RAW')", [co]);
    const raw = await tree('?stage=RAW'), fin = await tree('?stage=FINISHED'), all = await tree('');
    // الفصل تعريفي لا بالأتواب: L2 ORIGINAL OXFORD تعريفه جاهز => خام لا يراه ولا ألوانه (بما فيها بلا أتواب)
    assert.ok(!raw.includes(white) && !raw.includes(whiteCode) && !raw.includes(fresh) && !raw.includes(l2) && !raw.includes(l1), 'raw hides finished classification subtree');
    assert.ok(fin.includes(white) && fin.includes(whiteCode) && fin.includes(fresh) && fin.includes(l1), 'finished keeps its colours (with or without stock)');
    assert.ok(fin.includes(rawC) === false, 'explicit RAW tag never appears in finished');
    // نفس الاسم+الدسان بالمرحلتين: كل شاشة ترى مرحلتها فقط
    assert.ok(raw.includes(m1) && raw.includes(m2r) && raw.includes(mcR) && !raw.includes(m2) && !raw.includes(mcF), 'raw sees only -RAW dsan');
    assert.ok(fin.includes(m1) && fin.includes(m2) && fin.includes(mcF) && !fin.includes(m2r) && !fin.includes(mcR), 'finished sees only plain dsan');
    assert.ok(all.includes(white) && all.includes(rawC) && all.includes(m2) && all.includes(m2r), 'no stage = everything');
    // تصنيف جديد يُسجَّل بمرحلة المختارة ويرث الفرع مرحلة أصله
    const created = JSON.parse((await adm('POST', '/api/fabric/categories', { name: 'NEW MAT', fabric_stage: 'RAW' })).body).data;
    assert.equal(created.fabric_stage, 'RAW');
    const child = JSON.parse((await adm('POST', '/api/fabric/categories', { code: '555', parent_id: created.id })).body).data;
    assert.equal(child.fabric_stage, 'RAW');
    assert.ok((await tree('?stage=RAW')).includes(created.id) && !(await tree('?stage=FINISHED')).includes(created.id));
    await app.close();
  } finally { await db.end(); }
});
