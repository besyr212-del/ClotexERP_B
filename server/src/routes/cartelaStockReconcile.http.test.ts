import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('cartela stock reconcile: MOSOLIN LINEN 2601 — compare, resolve (all options), undo, approve, totals unchanged', {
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
    const m = await cat(null, '', 'MOSOLIN LINEN'), d = await cat(m, '2601', '');
    const tcol: Record<string, { l3: string; l4: string }> = {};
    for (const [n, c] of [['بيج', 'V1'], ['لبني', 'V2'], ['بينك', 'V3'], ['أصفر', 'V6']]) { const l3 = await cat(d, '', n); tcol[c] = { l3, l4: await cat(l3, c, '') }; }
    const item = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,'2601','2601','MOSOLIN LINEN','FINISHED') RETURNING id", [co]))[0].id as string;
    const fc = async (n: string, c: string) => (await q("INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES ($1,$2,'',$3,true) RETURNING id", [co, n, c]))[0].id as string;
    const cBeige4 = await fc('بيج', 'V4'), cBlue7 = await fc('لبني', 'v7'), cYellow6 = await fc('أصفر', 'V6');
    const wh = (await q("INSERT INTO warehouses(company_id,code,name,fabric_stage) VALUES ($1,'FW','الجاهز','FINISHED') RETURNING id", [co]))[0].id as string;
    let bc = 3960;
    const roll = async (color: string, qty: number, status = 'AVAILABLE', basis = 'LENGTH', bypass = true) => {
      // يحاكي بيانات قديمة متعارضة مع الشجرة (حارس 294 يمنع الإدخال الجديد المتعارض عادةً)
      if (bypass) await db.query("SET LOCAL app.taxonomy_bulk = 'on'");
      let rid: string;
      try { rid = (await q("INSERT INTO fabric_rolls(id,company_id,barcode,item_id,color_id,warehouse_id,length_m,status,entry_basis) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id", [randomUUID(), co, String(++bc).padStart(7, '0'), item, color, wh, qty, status, basis]))[0].id as string; } finally { if (bypass) await db.query("SET LOCAL app.taxonomy_bulk = 'off'"); }
      return rid;
    };
    const beigeRolls: string[] = [];
    for (let i = 0; i < 5; i++) beigeRolls.push(await roll(cBeige4, 100 + i));
    beigeRolls.push(await roll(cBeige4, 90, 'RESERVED'));
    beigeRolls.push(await roll(cBeige4, 55.5, 'AVAILABLE', 'WEIGHT'));
    await roll(cBlue7, 120); await roll(cYellow6, 80);
    const snapshot = async () => (await q("SELECT barcode, length_m::float qty, status, entry_basis FROM fabric_rolls WHERE company_id=$1 ORDER BY barcode", [co]));
    const before = await snapshot();

    // كارتيلة 0039 مرتبطة بالصنف، بألوان الكارتيلة V1,V2,V3,V6 (كما بمثال المالك)
    const g = await adm('POST', '/api/cartela/generate', { title: 'MOSOLIN', artCode: 'MOSOLIN LINEN', designNo: '2601', fabricItemId: item, colour: 'x', serialNo: '0039' });
    assert.equal(g.statusCode, 201, g.body); const cid = g.json().data.id as string;
    const addCol = await adm('POST', `/api/cartela/${cid}/color-suggestions`, { categoryIds: [tcol.V1.l4, tcol.V2.l4, tcol.V3.l4, tcol.V6.l4] });
    assert.equal(addCol.statusCode, 201, addCol.body);

    const get = async () => (await adm('GET', `/api/cartela/${cid}/stock-reconcile`)).json().data as any;
    const rowOf = (r: any, name: string, code: string) => r.rows.find((x: any) => x.colorName === name && (x.treeCode === code || x.stockCode === code || x.cartelaCode === code));

    // 1) المقارنة: لا يُخفى أي لون؛ بيج V1 و V4 صفّان منفصلان
    let r = await get();
    assert.equal(r.treeMatched, true);
    assert.equal(rowOf(r, 'بيج', 'V1').status, 'DIFFERS'); assert.equal(rowOf(r, 'بيج', 'V4').status, 'DIFFERS');
    assert.equal(rowOf(r, 'لبني', 'V2').status, 'DIFFERS'); assert.equal(rowOf(r, 'لبني', 'V7').status, 'DIFFERS');
    assert.equal(rowOf(r, 'بينك', 'V3').status, 'TREE_NO_STOCK');
    assert.equal(rowOf(r, 'أصفر', 'V6').status, 'MATCHED');
    const b4 = rowOf(r, 'بيج', 'V4');
    assert.equal(b4.qty.rolls, 7); assert.equal(b4.qty.reservedRolls, 1); assert.equal(b4.qty.kg, 55.5); assert.equal(b4.qty.meters, 100 + 101 + 102 + 103 + 104 + 90);
    assert.equal(r.review.state, 'NEEDS_RECONCILE'); assert.equal(r.remaining, 4);
    const totalsBefore = r.totals;
    // تفاصيل الأتواب والباركودات
    const det = (await adm('GET', `/api/cartela/${cid}/stock-reconcile/rolls?rowKey=${encodeURIComponent(b4.key)}`)).json().data;
    assert.equal(det.rolls.length, 7);

    // 2) موظف الكارتيلات: يرى التعارضات لكن لا يعالج المخزون/الشجرة
    assert.equal((await wkr('GET', `/api/cartela/${cid}/stock-reconcile`)).statusCode, 200);
    const deny = await wkr('POST', `/api/cartela/${cid}/stock-reconcile/resolve`, { action: 'ADOPT_TREE', rowKey: b4.key, targetCodeCategoryId: tcol.V1.l4, reason: 'اختبار', requestKey: 'k-deny-0001', preview: true });
    assert.equal(deny.statusCode, 403, deny.body);

    // 3) المعاينة لا تكتب شيئاً
    const rv = await adm('POST', `/api/cartela/${cid}/stock-reconcile/resolve`, { action: 'ADOPT_TREE', rowKey: b4.key, targetCodeCategoryId: tcol.V1.l4, rollIds: beigeRolls.slice(0, 3), reason: 'معاينة', requestKey: 'k-prev-00001', preview: true });
    assert.equal(rv.statusCode, 200, rv.body); assert.equal(rv.json().data.preview, true);
    assert.deepEqual(await snapshot(), before);
    assert.equal((await q('SELECT count(*)::int n FROM cartela_reconcile_actions'))[0].n, 0);
    assert.equal((await q('SELECT count(*)::int n FROM taxonomy_operations WHERE company_id=$1', [co]))[0].n, 0);
    assert.equal((await q('SELECT color_id FROM fabric_rolls WHERE id=$1', [beigeRolls[0]]))[0].color_id, cBeige4);

    // 4) اعتماد الشجرة لأتواب محددة فقط (3 من 7)
    const ap = await adm('POST', `/api/cartela/${cid}/stock-reconcile/resolve`, { action: 'ADOPT_TREE', rowKey: b4.key, targetCodeCategoryId: tcol.V1.l4, rollIds: beigeRolls.slice(0, 3), reason: 'مراجعة البضاعة: بيج V1', requestKey: 'k-adopt-0001', preview: false });
    assert.equal(ap.statusCode, 201, ap.body); const act1 = ap.json().data.actionId as string; assert.ok(ap.json().data.operationId);
    assert.deepEqual(await snapshot(), before, 'الباركودات والكميات والحالات والأوزان لا تتغير');
    r = await get();
    assert.equal(rowOf(r, 'بيج', 'V1').qty.rolls, 3); assert.equal(rowOf(r, 'بيج', 'V4').qty.rolls, 4);
    assert.equal(r.totals.rolls, totalsBefore.rolls); assert.equal(r.totals.meters, totalsBefore.meters); assert.equal(r.totals.kg, totalsBefore.kg);
    assert.equal(r.review.state, 'PARTIAL');
    // تراجع
    const un = await adm('POST', `/api/cartela/${cid}/stock-reconcile/undo`, { actionId: act1 }); assert.equal(un.statusCode, 200, un.body);
    assert.equal((await q('SELECT color_id FROM fabric_rolls WHERE id=$1', [beigeRolls[0]]))[0].color_id, cBeige4);
    assert.deepEqual(await snapshot(), before);
    assert.equal((await adm('POST', `/api/cartela/${cid}/stock-reconcile/undo`, { actionId: act1 })).statusCode, 409);

    // 5) درجة جديدة: لبني v7 درجة مستقلة (V2 لا يُخفي V7). قبلها الحارس يمنع ربط توب لبني V2 بالصنف نفسه
    const cBlue2 = await fc('لبني', 'V2');
    await q("SELECT set_config('app.taxonomy_bulk','off',true)"); // الاختبار كله معاملة واحدة؛ بالإنتاج لكل طلب معاملته
    await q('SAVEPOINT g1');
    await assert.rejects(roll(cBlue2, 10, 'AVAILABLE', 'LENGTH', false), /تعارض تصنيف/);
    await q('ROLLBACK TO SAVEPOINT g1');
    const bl = rowOf(r, 'لبني', 'V7');
    const sh = await adm('POST', `/api/cartela/${cid}/stock-reconcile/resolve`, { action: 'ADD_SHADE', rowKey: bl.key, reason: 'درجة لبني مستقلة بعد مراجعة البضاعة', requestKey: 'k-shade-0001', preview: false });
    assert.equal(sh.statusCode, 201, sh.body);
    r = await get();
    assert.equal(rowOf(r, 'لبني', 'V7').status, 'MATCHED', JSON.stringify(rowOf(r, 'لبني', 'V7')));
    assert.ok(['TREE_NO_STOCK', 'MATCHED'].includes(rowOf(r, 'لبني', 'V2').status));
    assert.equal((await q('SELECT count(*)::int n FROM fabric_color_shades WHERE company_id=$1', [co]))[0].n >= 2, true);
    await q("SELECT set_config('app.taxonomy_bulk','off',true)");
    await roll(cBlue2, 10); // الآن مسموح (درجة معتمدة صراحةً)
    await q('DELETE FROM fabric_rolls WHERE company_id=$1 AND barcode=$2', [co, String(bc).padStart(7, '0')]); bc -= 1;
    assert.deepEqual(await snapshot(), before, 'الدرجة الجديدة لا تغيّر أي توب');

    // 6) اعتماد المخزون: تعريف الشجرة بيج V1 -> V4 (تُعدَّل الشجرة وكود لون الكارتيلة؛ الباركود المطبوع ثابت)
    const bg = rowOf(r, 'بيج', 'V4');
    const prev = await adm('POST', `/api/cartela/${cid}/stock-reconcile/resolve`, { action: 'ADOPT_STOCK', rowKey: bg.key, reason: 'معاينة', requestKey: 'k-stock-prev1', preview: true });
    assert.equal(prev.statusCode, 200, prev.body); assert.equal(prev.json().data.summary.after.code, 'V4');
    assert.equal((await q('SELECT code FROM fabric_categories WHERE id=$1', [tcol.V1.l4]))[0].code, 'V1');
    const as1 = await adm('POST', `/api/cartela/${cid}/stock-reconcile/resolve`, { action: 'ADOPT_STOCK', rowKey: bg.key, reason: 'البضاعة الفعلية بيج V4 (نفس الدرجة)', requestKey: 'k-stock-apply', preview: false });
    assert.equal(as1.statusCode, 201, as1.body); const act2 = as1.json().data.actionId as string;
    assert.equal((await q('SELECT code FROM fabric_categories WHERE id=$1', [tcol.V1.l4]))[0].code, 'V4');
    const cartBeige = (await q("SELECT color_code, barcode_code FROM cartela_label_colors WHERE cartela_label_id=$1 AND name_ar='بيج'", [cid]))[0];
    assert.equal(cartBeige.color_code, 'V4'); assert.equal(cartBeige.barcode_code, '0039-V1', 'الباركود المطبوع لا يتغير');
    assert.deepEqual(await snapshot(), before);
    r = await get(); assert.equal(rowOf(r, 'بيج', 'V4').status, 'MATCHED');
    assert.equal((await adm('POST', `/api/cartela/${cid}/stock-reconcile/undo`, { actionId: act2 })).statusCode, 200);
    assert.equal((await q('SELECT code FROM fabric_categories WHERE id=$1', [tcol.V1.l4]))[0].code, 'V1');
    assert.equal((await q("SELECT color_code FROM cartela_label_colors WHERE cartela_label_id=$1 AND name_ar='بيج'", [cid]))[0].color_code, 'V1');

    // 7) إضافة للكارتيلة فقط + تأجيل بملاحظة
    const l3g = await cat(d, '', 'اخضر'); const l4g = await cat(l3g, 'V9', '');
    const cGreen = await fc('اخضر', 'V9'); await roll(cGreen, 70); const before2 = await snapshot();
    r = await get(); const gr = rowOf(r, 'اخضر', 'V9'); assert.equal(gr.status, 'TREE_STOCK_NOT_IN_CARTELA');
    const co1 = await adm('POST', `/api/cartela/${cid}/stock-reconcile/resolve`, { action: 'CARTELA_ONLY', rowKey: gr.key, reason: 'إضافة للكارتيلة', requestKey: 'k-cart-00001', preview: false });
    assert.equal(co1.statusCode, 201, co1.body); r = await get(); assert.equal(rowOf(r, 'اخضر', 'V9').status, 'MATCHED');
    assert.deepEqual(await snapshot(), before2);
    const df = await adm('POST', `/api/cartela/${cid}/stock-reconcile/resolve`, { action: 'DEFER', rowKey: bg.key, note: 'نراجع البضاعة بالمستودع غداً', reason: 'تأجيل', requestKey: 'k-defer-0001', preview: false });
    assert.equal(df.statusCode, 201, df.body); r = await get(); assert.equal(rowOf(r, 'بيج', 'V4').deferredNote, 'نراجع البضاعة بالمستودع غداً');
    assert.equal(rowOf(r, 'بيج', 'V4').status, 'DIFFERS', 'التأجيل لا يخفي اللون');

    // 8) الاعتماد مرفوض مع بقاء اختلاف، ثم يُقبل بعد المعالجة، ثم يظهر اختلاف جديد عند دخول لون
    assert.equal((await adm('POST', `/api/cartela/${cid}/stock-reconcile/approve`, {})).statusCode, 409);
    const fin = await adm('POST', `/api/cartela/${cid}/stock-reconcile/resolve`, { action: 'ADOPT_TREE', rowKey: bg.key, targetCodeCategoryId: tcol.V1.l4, reason: 'بيج V4 هو نفسه V1 بعد مراجعة البضاعة', requestKey: 'k-adopt-0002', preview: false });
    assert.equal(fin.statusCode, 201, fin.body);
    r = await get(); assert.equal(r.remaining, 0, JSON.stringify(r.rows.filter((x: any) => !['MATCHED', 'TREE_NO_STOCK'].includes(x.status)).map((x: any) => [x.colorName, x.status])));
    const apr = await adm('POST', `/api/cartela/${cid}/stock-reconcile/approve`, {}); assert.equal(apr.statusCode, 200, apr.body);
    assert.equal(apr.json().data.review.state, 'APPROVED');
    assert.equal(r.totals.rolls + 0, (await get()).totals.rolls);
    const cNew = await fc('احمر', 'V8'); await roll(cNew, 33);
    r = await get(); assert.equal(r.review.state, 'NEW_DIFFERENCES'); assert.ok(r.review.newKeys.length >= 1);
    const { computeAlerts, DEFAULT_ALERT_SETTINGS } = await import('../services/alertCenterService.js');
    const alerts = (await computeAlerts(db as never, co, DEFAULT_ALERT_SETTINGS)).filter((x) => x.type === 'CARTELA_STOCK_DIFFERENCES');
    assert.ok(alerts.some((x) => x.key === `CARTELA_STOCK_DIFFERENCES:${cid}` && x.href.includes('reconcile=1')), JSON.stringify(alerts));
    const sum = (await adm('GET', '/api/cartela/stock-reconcile-summary')).json().data as any[];
    assert.equal(sum.find((x) => x.cartelaId === cid).state, 'NEW_DIFFERENCES');

    // 9) إجماليات المخزون لم تتغير (باستثناء الأتواب التي أضفناها عمداً للاختبار)
    const after = (await snapshot()).filter((x: any) => before.some((b: any) => b.barcode === x.barcode));
    assert.deepEqual(after, before);

    await app.close(); setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});
