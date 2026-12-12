import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('external cartela vs tree: ambiguity needs explicit choice, raw excluded, add colour to tree from cartela, stock arriving later keeps the link', {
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
    const cat = async (parent: string | null, code: string, name: string, stage: string | null = null) =>
      (await q('INSERT INTO fabric_categories(company_id,parent_id,code,name,fabric_stage) VALUES ($1,$2,$3,$4,$5) RETURNING id', [co, parent, code, name, stage]))[0].id as string;
    const sug = async (id: string, lv2?: string) => (await adm('GET', `/api/cartela/${id}/color-suggestions${lv2 ? `?level2Id=${lv2}` : ''}`)).json().data;

    // خامة ودسان معرّفان بالشجرة بلا أي مخزون، ولون بكود، ولون بلا كود
    const m1 = await cat(null, '', 'POPLIN X', 'FINISHED'), d1 = await cat(m1, '265000', '', 'FINISHED');
    const red = await cat(d1, '', 'احمر', 'FINISHED'); await cat(red, 'V1', '', 'FINISHED');
    // خامة خام بنفس الاسم والدسان (مرحلة أخرى): لا تُقترح لكارتيلة
    const mr = await cat(null, '', 'POPLIN X', 'RAW'); await cat(mr, '265000', '', 'RAW');
    const ext = (await adm('POST', '/api/cartela', { artCode: 'POPLIN X', designNo: '265000', title: 'ext' })).json().data;
    let s = await sug(ext.id);
    assert.equal(s.treeMatched, true, 'تطابق خامة+دسان+مرحلة الجاهز فقط (الخام مستبعد)');
    assert.deepEqual(s.candidates.map((c: any) => [c.colorName, c.colorCode, c.source]), [['احمر', 'V1', 'TREE']], 'لون الشجرة بلا مخزون');
    assert.equal(s.ambiguousMatches.length, 0);

    // لون جديد يُضاف للشجرة من داخل الكارتيلة ثم للكارتيلة نفسها، بلا مخزون وبلا تكرار
    const itemsBefore = (await q('SELECT count(*)::int n FROM fabric_items'))[0].n, rollsBefore = (await q('SELECT count(*)::int n FROM fabric_rolls'))[0].n;
    assert.equal((await q('SELECT fabric_item_id FROM cartela_labels WHERE id=$1', [ext.id]))[0].fabric_item_id, null, 'لا ربط تلقائي عند الإنشاء ولا عند التعديل');
    assert.equal((await adm('PUT', `/api/cartela/${ext.id}`, { artCode: 'POPLIN X', designNo: '265000', title: 'ext2', serialNo: ext.serial_no })).statusCode, 200);
    assert.equal((await q('SELECT fabric_item_id FROM cartela_labels WHERE id=$1', [ext.id]))[0].fabric_item_id, null, 'التعديل لا يربط تلقائياً');
    const lk = await adm('POST', `/api/cartela/${ext.id}/link-tree`, {}); assert.equal(lk.statusCode, 200, lk.body); assert.equal(lk.json().data.alreadyLinked, false);
    const nc = await adm('POST', `/api/cartela/${ext.id}/tree-colors`, { name: 'ازرق', code: 'V2' }); assert.equal(nc.statusCode, 201, nc.body);
    assert.equal(nc.json().data.createdColour, true); assert.equal(nc.json().data.createdCode, true);
    assert.equal(nc.json().data.added.created[0].colorCode, 'V2');
    assert.equal((await q("SELECT count(*)::int n FROM fabric_categories WHERE company_id=$1 AND parent_id=$2 AND name='ازرق'", [co, d1]))[0].n, 1);
    // نفس اللون مرة ثانية: لا تكرار بالشجرة ولا بالكارتيلة
    const nc2 = await adm('POST', `/api/cartela/${ext.id}/tree-colors`, { name: 'ازرق', code: 'V2' });
    assert.equal(nc2.json().data.createdColour, false); assert.equal(nc2.json().data.createdCode, false); assert.equal(nc2.json().data.added.created.length, 0);
    assert.equal((await q("SELECT count(*)::int n FROM fabric_categories WHERE company_id=$1 AND name='ازرق'", [co]))[0].n, 1);
    // كود مستعمل بلون آخر (تعارض): مرفوض
    const bad = await adm('POST', `/api/cartela/${ext.id}/tree-colors`, { name: 'اخضر', code: 'V1' });
    assert.ok(bad.statusCode === 409 || bad.statusCode === 400, bad.body);

    // وصول مخزون لاحقاً لنفس الخامة: الكارتيلة ثابتة (لا إعادة إنشاء) والكميات تظهر على نفس الاقتراح
    const it = (await q('SELECT fabric_item_id FROM cartela_labels WHERE id=$1', [ext.id]))[0].fabric_item_id as string;
    const fc = (await q("INSERT INTO fabric_colors(company_id,name_ar,color_code,is_active) VALUES ($1,'احمر','V1',true) RETURNING id", [co]))[0].id;
    const wh = (await q("INSERT INTO warehouses(company_id,code,name,fabric_stage) VALUES ($1,'FW','الجاهز','FINISHED') RETURNING id", [co]))[0].id;
    await q("INSERT INTO fabric_rolls(id,company_id,barcode,item_id,color_id,warehouse_id,length_m,status,entry_basis) VALUES ($1,$2,'S1',$3,$4,$5,70,'AVAILABLE','LENGTH')", [randomUUID(), co, it, fc, wh]);
    s = await sug(ext.id);
    assert.equal(s.linked, true);
    assert.equal((await q('SELECT count(*)::int n FROM cartela_labels WHERE company_id=$1', [co]))[0].n, 1, 'نفس الكارتيلة');
    assert.equal((await q('SELECT fabric_item_id FROM cartela_labels WHERE id=$1', [ext.id]))[0].fabric_item_id, it);
    assert.equal((await q('SELECT count(*)::int n FROM fabric_items WHERE company_id=$1', [co]))[0].n, itemsBefore + 1, 'صنف تعريفي واحد فقط عند الربط اليدوي، بلا تكرار');
    assert.equal((await q('SELECT count(*)::int n FROM fabric_rolls', []))[0].n, rollsBefore + 1);

    // أكثر من تصنيف جاهز محتمل لنفس الخامة+الدسان: لا ربط ولا اقتراح تلقائي، ويُطلب التحديد
    const m2 = await cat(null, '', 'POPLIN Y', 'FINISHED'), m3 = await cat(null, '', 'poplin y', 'FINISHED');
    const dA = await cat(m2, '266000', '', 'FINISHED'), dB = await cat(m3, '266000', '', 'FINISHED');
    await cat(await cat(dA, '', 'ابيض', 'FINISHED'), 'V7', '', 'FINISHED');
    await cat(await cat(dB, '', 'اسود', 'FINISHED'), 'V8', '', 'FINISHED');
    const amb = (await adm('POST', '/api/cartela', { artCode: 'POPLIN Y', designNo: '266000', title: 'amb' })).json().data;
    s = await sug(amb.id);
    assert.equal(s.treeMatched, false); assert.equal(s.ambiguousMatches.length, 2); assert.equal(s.candidates.length, 0);
    assert.equal((await q('SELECT fabric_item_id FROM cartela_labels WHERE id=$1', [amb.id]))[0].fabric_item_id, null, 'الغموض: لا ربط تلقائي عند الإنشاء');
    assert.equal((await adm('POST', `/api/cartela/${amb.id}/link-tree`, {})).statusCode, 400, 'لا ربط تلقائي مع الغموض');
    assert.equal((await adm('POST', `/api/cartela/${amb.id}/color-suggestions`, { categoryIds: [randomUUID()] })).statusCode, 400);
    s = await sug(amb.id, dB); assert.equal(s.treeMatched, true); assert.deepEqual(s.candidates.map((c: any) => c.colorCode), ['V8']);
    const okLink = await adm('POST', `/api/cartela/${amb.id}/link-tree`, { level2Id: dB }); assert.equal(okLink.statusCode, 200, okLink.body);

    await app.close(); setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});
