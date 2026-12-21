import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('cartela reconcile: SAFIR/102N/0162 — same code under a different name is explained, not suggested, and fixable by moving rolls (isolated, undoable)', {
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

    const adm = as('admin'), wkr = as('wk');

    const cat = async (parent: string | null, code: string, name: string) =>
      (await q('INSERT INTO fabric_categories(company_id,parent_id,code,name,fabric_stage) VALUES ($1,$2,$3,$4,$5) RETURNING id', [co, parent, code, name, 'FINISHED']))[0].id as string;
    const m = await cat(null, '', 'SAFIR'), d = await cat(m, '102N', '');
    const colour = async (n: string, c: string) => { const l3 = await cat(d, '', n); return { l3, l4: await cat(l3, c, '') }; };
    const jeans = await colour('جينز', 'V1'), typo = await colour('حينز', 'V1'), black = await colour('اسود', 'V2');
    const mkItem = async (code: string) => (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,$2,$2,'SAFIR','FINISHED') RETURNING id", [co, code]))[0].id as string;
    const item = await mkItem('102N'), other = await mkItem('103N');
    const fc = async (n: string, c: string) => (await q("INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES ($1,$2,'',$3,true) RETURNING id", [co, n, c]))[0].id as string;
    const cJeans = await fc('جينز', 'V1'), cTypo = await fc('حينز', 'V1'), cBlack = await fc('اسود', 'V2');
    const wh = (await q("INSERT INTO warehouses(company_id,code,name,fabric_stage) VALUES ($1,'FW','الجاهز','FINISHED') RETURNING id", [co]))[0].id as string;
    let bc = 1620;
    const roll = async (it: string, color: string, qty: number, status = 'AVAILABLE', basis = 'LENGTH') => {
      await db.query("SET LOCAL app.taxonomy_bulk = 'on'");
      return (await q("INSERT INTO fabric_rolls(id,company_id,barcode,item_id,color_id,warehouse_id,length_m,status,entry_basis) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id", [randomUUID(), co, String(bc++).padStart(7, '0'), it, color, wh, qty, status, basis]))[0].id as string;
    };
    const typoRolls: string[] = [];
    for (let i = 0; i < 7; i++) typoRolls.push(await roll(item, cTypo, 60 + i));
    typoRolls.push(await roll(item, cTypo, 40, 'RESERVED')); typoRolls.push(await roll(item, cTypo, 25.5, 'AVAILABLE', 'WEIGHT'));
    await roll(item, cBlack, 90);
    const otherRoll = await roll(other, cTypo, 77); // نفس اللون الرئيسي لكن دسان آخر: يجب ألا يتأثر أبداً
    // كما بالإنتاج: أتواب «حينز» عليها تعريف خامة-لون خاص بها
    const typoVariant = (await q("INSERT INTO fabric_item_variants(company_id,item_id,color_id,variant_code,is_active) VALUES ($1,$2,$3,'TYPO-V1',true) RETURNING id", [co, item, cTypo]))[0].id as string;
    await db.query("SET LOCAL app.taxonomy_bulk = 'on'"); await q("UPDATE fabric_rolls SET variant_id=$1 WHERE item_id=$2 AND color_id=$3", [typoVariant, item, cTypo]);
    const snapshot = async () => (await q("SELECT barcode, length_m::float qty, status, entry_basis, item_id FROM fabric_rolls WHERE company_id=$1 ORDER BY barcode", [co]));
    const before = await snapshot();

    const g = await adm('POST', '/api/cartela/generate', { title: 'SAFIR', artCode: 'SAFIR', designNo: '102N', fabricItemId: item, colour: 'x', serialNo: '0162' });
    assert.equal(g.statusCode, 201, g.body); const cid = g.json().data.id as string;
    assert.equal((await adm('POST', `/api/cartela/${cid}/color-suggestions`, { categoryIds: [jeans.l4, black.l4] })).statusCode, 201);
    const get = async () => (await adm('GET', `/api/cartela/${cid}/stock-reconcile`)).json().data as any;
    const rowOf = (r: any, name: string) => r.rows.find((x: any) => x.colorName === name && (x.treeCode === 'V1' || x.stockCode === 'V1' || x.cartelaCode === 'V1'));

    // 1) السطران منفصلان بسبب اسم مختلف لنفس الكود (جينز/حينز) — والواجهة لا تقترح إضافة ما سيرفضه الخادم
    let r = await get();
    const bad = rowOf(r, 'حينز'), good = rowOf(r, 'جينز');
    assert.equal(good.status, 'TREE_NO_STOCK'); assert.equal(good.cartelaCode, 'V1'); assert.equal(good.qty.rolls, 0);
    assert.equal(bad.qty.rolls, 9); assert.equal(bad.qty.reservedRolls, 1); assert.equal(bad.qty.kg, 25.5);
    assert.equal(bad.status, 'DIFFERS');
    assert.ok(!bad.allowedActions.includes('CARTELA_ONLY'), 'لا يُقترح إضافة لون سيرفضه الخادم');
    assert.ok(bad.allowedActions.includes('ADOPT_TREE'));
    assert.match(bad.blockedReason, /مضاف للكارتيلة مسبقاً باسم «جينز»/);
    assert.equal(bad.suggestedTargetCodeCategoryId, jeans.l4);
    assert.ok(!good.allowedActions.includes('CARTELA_ONLY'));

    // 2) تنفيذ الإضافة المرفوضة يعطي السبب الفعلي لا الرسالة العامة (مسار الإجراء + مسار نافذة إضافة الألوان)
    const direct = await adm('POST', `/api/cartela/${cid}/stock-reconcile/resolve`, { action: 'CARTELA_ONLY', rowKey: bad.key, reason: 'محاولة', requestKey: 'k-safir-0001', preview: false });
    assert.equal(direct.statusCode, 409, direct.body); assert.match(direct.body, /باسم «جينز»/); assert.doesNotMatch(direct.body, /مضاف مسبقاً أو غير فعّال أو غير مطابق/);
    const viaDialog = await adm('POST', `/api/cartela/${cid}/color-suggestions`, { categoryIds: [typo.l4] });
    assert.doesNotMatch(viaDialog.body, /مضاف مسبقاً أو غير فعّال أو غير مطابق/); assert.match(viaDialog.body, /باسم «جينز»/);

    // 3) المعاينة لا تكتب؛ ثم نقل الأتواب (كلها) إلى اللون الموجود
    const pv = await adm('POST', `/api/cartela/${cid}/stock-reconcile/resolve`, { action: 'ADOPT_TREE', rowKey: bad.key, targetCodeCategoryId: jeans.l4, reason: 'معاينة', requestKey: 'k-safir-0002', preview: true });
    assert.equal(pv.statusCode, 200, pv.body); assert.deepEqual(await snapshot(), before);
    assert.equal((await q('SELECT count(*)::int n FROM cartela_reconcile_actions'))[0].n, 0);
    const ap = await adm('POST', `/api/cartela/${cid}/stock-reconcile/resolve`, { action: 'ADOPT_TREE', rowKey: bad.key, targetCodeCategoryId: jeans.l4, reason: 'مراجعة البضاعة: جينز V1', requestKey: 'k-safir-0003', preview: false });
    assert.equal(ap.statusCode, 201, ap.body); const act = ap.json().data.actionId as string;
    assert.deepEqual(await snapshot(), before, 'الباركودات والكميات والحالات والأوزان لا تتغير');
    r = await get();
    assert.equal(rowOf(r, 'جينز').status, 'MATCHED'); assert.equal(rowOf(r, 'جينز').qty.rolls, 9);
    assert.equal(rowOf(r, 'حينز').qty.rolls, 0); assert.ok(!rowOf(r, 'حينز').allowedActions.includes('CARTELA_ONLY'));
    // عزل: توب الدسان الآخر بقي على اللون الرئيسي نفسه
    assert.equal((await q('SELECT color_id FROM fabric_rolls WHERE id=$1', [otherRoll]))[0].color_id, cTypo);
    assert.equal((await q('SELECT count(*)::int n FROM fabric_colors WHERE company_id=$1', [co]))[0].n, 3, 'لا لون رئيسي جديد');
    assert.equal((await q("SELECT count(*)::int n FROM fabric_item_variants WHERE item_id=$1 AND color_id=$2", [item, cJeans]))[0].n, 1, 'تعريف خامة+لون واحد دون تكرار');

    // 4) تراجع آمن
    const un = await adm('POST', `/api/cartela/${cid}/stock-reconcile/undo`, { actionId: act }); assert.equal(un.statusCode, 200, un.body);
    assert.deepEqual(await snapshot(), before);
    assert.equal((await q('SELECT count(*)::int n FROM fabric_rolls WHERE company_id=$1 AND color_id=$2', [co, cTypo]))[0].n, 10);
    r = await get(); assert.equal(rowOf(r, 'حينز').qty.rolls, 9);


    // 5) دمج «حينز» في «جينز» من نافذة المطابقة: قرار صريح، بصلاحية الدمج، ويُعطَّل الخاطئ بعد التأكد من خلوّه
    const mergeBody = (extra: object) => ({ action: 'MERGE_INTO', rowKey: rowOf(r, 'حينز').key, targetCodeCategoryId: jeans.l4, reason: 'جينز هو الصحيح (خطأ إملائي بالحاء)', ...extra });
    const resolveUrl = `/api/cartela/${cid}/stock-reconcile/resolve`;
    assert.equal((await wkr('POST', resolveUrl, mergeBody({ requestKey: 'k-m-deny-001', preview: true }))).statusCode, 403, 'موظف بلا صلاحية الدمج');
    assert.equal((await adm('POST', resolveUrl, mergeBody({ targetCodeCategoryId: black.l4, requestKey: 'k-m-code-0001', preview: true }))).statusCode, 400, 'لا دمج لمجرد اختلاف الكود: يلزم الكود نفسه');
    const stateOff = async () => (await q('SELECT id, is_active FROM fabric_categories WHERE id = ANY($1::uuid[])', [[typo.l3, typo.l4, jeans.l3, jeans.l4]])).map((x: any) => x.id + x.is_active).sort();
    const offBefore = await stateOff();
    const mp = await adm('POST', resolveUrl, mergeBody({ requestKey: 'k-m-prev-0001', preview: true }));
    assert.equal(mp.statusCode, 200, mp.body); assert.equal(mp.json().data.summary.merge.willDeactivate, true); assert.equal(mp.json().data.summary.after.rolls, 9);
    assert.deepEqual(await snapshot(), before); assert.deepEqual(await stateOff(), offBefore, 'المعاينة لا تعطّل شيئاً');
    const cartelaBefore = await q('SELECT id, name_ar, color_code, barcode_code, fabric_color_id FROM cartela_label_colors WHERE cartela_label_id=$1 ORDER BY color_no', [cid]);
    const mg = await adm('POST', resolveUrl, mergeBody({ requestKey: 'k-m-apply-001', preview: false }));
    assert.equal(mg.statusCode, 201, mg.body); const mact = mg.json().data.actionId as string;
    assert.deepEqual(await snapshot(), before, 'الباركودات والكميات والحالات لا تتغير');
    assert.deepEqual(await q('SELECT id, name_ar, color_code, barcode_code, fabric_color_id FROM cartela_label_colors WHERE cartela_label_id=$1 ORDER BY color_no', [cid]), cartelaBefore, 'الكارتيلة وباركوداتها كما هي');
    assert.equal((await q('SELECT count(*)::int n FROM fabric_rolls WHERE company_id=$1 AND color_id=$2', [co, cJeans]))[0].n, 9);
    assert.equal((await q('SELECT is_active FROM fabric_categories WHERE id=$1', [typo.l4]))[0].is_active, false);
    assert.equal((await q('SELECT is_active FROM fabric_categories WHERE id=$1', [typo.l3]))[0].is_active, false);
    assert.equal((await q('SELECT is_active FROM fabric_item_variants WHERE item_id=$1 AND color_id=$2', [item, cTypo]))[0].is_active, false);
    assert.equal((await q('SELECT is_active FROM fabric_categories WHERE id=$1', [jeans.l4]))[0].is_active, true);
    assert.equal((await q('SELECT color_id FROM fabric_rolls WHERE id=$1', [otherRoll]))[0].color_id, cTypo, 'دسان آخر لم يتأثر');
    assert.equal((await q('SELECT count(*)::int n FROM fabric_colors WHERE company_id=$1', [co]))[0].n, 3);
    r = await get();
    assert.equal(r.rows.filter((x: any) => x.treeCode === 'V1' || x.stockCode === 'V1' || x.cartelaCode === 'V1').length, 1, 'اللون بسطر واحد بعد المعالجة');
    assert.equal(rowOf(r, 'جينز').status, 'MATCHED'); assert.equal(rowOf(r, 'جينز').qty.rolls, 9);
    // تراجع كامل
    assert.equal((await adm('POST', `/api/cartela/${cid}/stock-reconcile/undo`, { actionId: mact })).statusCode, 200);
    assert.deepEqual(await stateOff(), offBefore); assert.deepEqual(await snapshot(), before);
    assert.equal((await q('SELECT count(*)::int n FROM fabric_rolls WHERE company_id=$1 AND color_id=$2', [co, cJeans]))[0].n, 0);
    assert.equal((await q('SELECT is_active FROM fabric_item_variants WHERE item_id=$1 AND color_id=$2', [item, cTypo]))[0].is_active, true);

    // 6) بقاء ارتباط تاريخي (توب مباع على «حينز»): يُنقل المتاح لكن لا يُعطَّل التعريف الخاطئ، والسبب يُعرض
    await roll(item, cTypo, 33, 'SOLD');
    r = await get();
    const mp2 = await adm('POST', resolveUrl, { ...mergeBody({ requestKey: 'k-m-hist-0001', preview: false }), rowKey: rowOf(r, 'حينز').key });
    assert.equal(mp2.statusCode, 201, mp2.body); assert.equal(mp2.json().data.summary.merge.willDeactivate, false); assert.ok(mp2.json().data.warnings.some((w: string) => w.includes('لم يُعطَّل')));
    assert.equal((await q('SELECT is_active FROM fabric_categories WHERE id=$1', [typo.l4]))[0].is_active, true);
    assert.equal((await q("SELECT count(*)::int n FROM fabric_rolls WHERE company_id=$1 AND color_id=$2 AND status<>'SOLD'", [co, cJeans]))[0].n, 9);

    await app.close(); setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});
