import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('cartela phase 2: colour suggestions from the tree, stock only for quantities, link + add colours, no duplicates, no stock created', {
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
    const cat = async (parent: string | null, code: string, name: string, active = true) =>
      (await q('INSERT INTO fabric_categories(company_id,parent_id,code,name,is_active) VALUES ($1,$2,$3,$4,$5) RETURNING id', [co, parent, code, name, active]))[0].id as string;
    const l1 = await cat(null, '', 'GABARDEEN POPLIN'), l2 = await cat(l1, '264400', '');
    const colour = async (name: string, codes: string[], active = true) => { const c3 = await cat(l2, '', name, active); for (const k of codes) await cat(c3, k, ''); return c3; };
    const cV1 = await colour('ابيض', ['V1']), cV2 = await colour('ازرق', ['V2']), cV10 = await colour('بيج', ['V10']);
    const cMulti = await colour('مكرر الكود', ['V3', 'V4']); await colour('بلا كود', []); await colour('خامل', ['V5'], false);
    // مخزون لـ ابيض V1 فقط (كميات)
    const item = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,'IMP-GABARDEEN-POPLIN-264400','264400','GABARDEEN POPLIN','FINISHED') RETURNING id", [co]))[0].id;
    const fcw = (await q("INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES ($1,'ابيض','','V1',true) RETURNING id", [co]))[0].id;
    const wh = (await q("INSERT INTO warehouses(company_id,code,name,fabric_stage) VALUES ($1,'FW','الجاهز','FINISHED') RETURNING id", [co]))[0].id;
    await q("INSERT INTO fabric_rolls(id,company_id,barcode,item_id,color_id,warehouse_id,length_m,status,entry_basis) VALUES ($1,$2,'R1',$3,$4,$5,113,'AVAILABLE','LENGTH')", [randomUUID(), co, item, fcw, wh]);
    const rollsBefore = (await q('SELECT count(*)::int n FROM fabric_rolls'))[0].n, itemsBefore = (await q('SELECT count(*)::int n FROM fabric_items'))[0].n;

    // كارتيلة خارجية غير مرتبطة: مطابقة دقيقة (خامة + دسان) مع الشجرة حتى لو لم تُرتبط بالمخزون
    const ext = (await adm('POST', '/api/cartela', { artCode: 'GABARDEEN POPLIN', designNo: '264400', title: 'x' })).json().data;
    const other = (await adm('POST', '/api/cartela', { artCode: 'GABARDEEN POPLIN', designNo: '264401', title: 'y' })).json().data;
    const sug = async (id: string) => (await adm('GET', `/api/cartela/${id}/color-suggestions`)).json().data;
    let s = await sug(ext.id);
    assert.equal(s.treeMatched, true); assert.deepEqual(s.candidates.map((c: any) => c.colorCode), ['V1', 'V2', 'V3', 'V4', 'V10'], 'ترتيب طبيعي V2 قبل V10، بلا الخامل؛ اللون بعدة أكواد (V3/V4) يظهر كل كود كدرجة مستقلة');
    assert.deepEqual(s.candidates.map((c: any) => c.source), ['STOCK', 'TREE', 'TREE', 'TREE', 'TREE'], 'المخزون مصدر كميات فقط');
    assert.equal(s.candidates[0].stockRolls, 1); assert.equal(s.candidates[0].stockMeters, 113);
    assert.deepEqual(s.blocked.map((b: any) => b.reason).sort(), ['NO_CODE']);
    s = await sug(other.id);
    assert.equal(s.treeMatched, false); assert.equal(s.candidates.length, 0, 'دسان مختلف: لا اقتراح');

    // تنبيه الربط: عدد الألوان المطابقة الفعالة (لا عدد الأتواب)، وكارتيلة خامتها/دسانها بالشجرة فقط (بلا صنف مخزون) تُقترح أيضاً
    const l2b = await cat(l1, '264500', ''); const l3b = await cat(l2b, '', 'احمر'); await cat(l3b, 'V1', '');
    const treeOnly = (await adm('POST', '/api/cartela', { artCode: 'GABARDEEN POPLIN', designNo: '264500', title: 'z' })).json().data;
    // الإنشاء يربط تلقائياً عند تطابق واحد مؤكد؛ نُعيد الحالة «خارجية قديمة غير مرتبطة» لاختبار شاشة الاقتراحات/الربط اليدوي
    assert.ok((await q('SELECT fabric_item_id FROM cartela_labels WHERE id=ANY($1::uuid[])', [[ext.id, treeOnly.id]])).every((r: any) => r.fabric_item_id === null), 'لا ربط تلقائي أبداً: القرار للمستخدم');
    assert.equal((await q('SELECT fabric_item_id FROM cartela_labels WHERE id=$1', [other.id]))[0].fabric_item_id, null, 'بلا تطابق: تبقى خارجية');
    const ls = (await adm('GET', '/api/cartela/link-suggestions')).json().data as Array<Record<string, any>>;
    const a1 = ls.find((x) => x.cartela_id === ext.id)!, a2 = ls.find((x) => x.cartela_id === treeOnly.id)!;
    assert.equal(a1.tree_colors_count, 5); assert.equal(a1.tree_colors_in_stock, 1);
    assert.equal(a2.rolls_in_stock, 0); assert.equal(a2.tree_colors_count, 1); assert.equal(a2.tree_colors_in_stock, 0);
    assert.ok(!ls.some((x) => x.cartela_id === other.id), 'دسان غير موجود بالشجرة: لا اقتراح');
    const lk2 = await adm('POST', `/api/cartela/${treeOnly.id}/link-tree`, {}); assert.equal(lk2.statusCode, 200, lk2.body);
    assert.equal((await q('SELECT count(*)::int n FROM fabric_rolls'))[0].n, rollsBefore, 'الربط بالتصنيف لا ينشئ أتواباً');
    assert.equal((await q('SELECT serial_no FROM cartela_labels WHERE id=$1', [treeOnly.id]))[0].serial_no, treeOnly.serial_no);

    // لا إضافة قبل التطابق المؤكد
    const rejected = await adm('POST', `/api/cartela/${other.id}/color-suggestions`, { categoryIds: [cV1] });
    assert.equal(rejected.statusCode, 400);

    // ربط ثم إضافة (لون لا يوجد له مخزون يُضاف أيضاً)
    const lk = await adm('POST', `/api/cartela/${ext.id}/link-tree`, {}); assert.equal(lk.statusCode, 200, lk.body);
    assert.equal(lk.json().data.itemId, item, 'يرتبط بالصنف الموجود نفسه');
    const add = await adm('POST', `/api/cartela/${ext.id}/color-suggestions`, { categoryIds: [cV1, cV2] });
    assert.equal(add.statusCode, 201, add.body); const created = add.json().data.created;
    assert.deepEqual(created.map((c: any) => [c.colorCode, c.colorName]), [['V1', 'ابيض'], ['V2', 'ازرق']], 'الاسم والكود من الشجرة');
    assert.ok(created.every((c: any) => c.barcodeCode.startsWith(`${ext.serial_no}-`)), 'باركود مستقل بنظام الترقيم الحالي');
    const again = await adm('POST', `/api/cartela/${ext.id}/color-suggestions`, { categoryIds: [cV1] });
    assert.equal(again.json().data.created.length, 0, 'لا إضافة مكررة'); assert.equal(again.json().data.skipped.length, 1);
    s = await sug(ext.id); assert.deepEqual(s.candidates.map((c: any) => c.colorCode), ['V3', 'V4', 'V10']); assert.equal(s.alreadyAdded, 2);

    // نقرتان متتاليتان لنفس اللون (القفل FOR UPDATE + قيد الفرادة يحميان التزامن الفعلي): لون واحد فقط
    const p1 = await adm('POST', `/api/cartela/${ext.id}/color-suggestions`, { categoryIds: [cV10] }); const p2 = await adm('POST', `/api/cartela/${ext.id}/color-suggestions`, { categoryIds: [cV10] });
    assert.equal(p1.json().data.created.length + p2.json().data.created.length, 1, 'نقرة مزدوجة لا تكرر اللون');
    // لون بدرجتين (V3/V4): اختيار معرّف اللون الملتبس لا يضيف شيئاً؛ واختيار معرّفي الكودين يضيف الدرجتين (لبني V2 لا يخفي لبني V7)
    const amb = await adm('POST', `/api/cartela/${ext.id}/color-suggestions`, { categoryIds: [cMulti] });
    assert.equal(amb.json().data.created.length, 0, 'معرّف لون بعدة أكواد ملتبس: لا إضافة');
    const multiCodes = (await q('SELECT id FROM fabric_categories WHERE parent_id=$1 ORDER BY code', [cMulti])).map((r: any) => r.id as string);
    const addM = await adm('POST', `/api/cartela/${ext.id}/color-suggestions`, { categoryIds: multiCodes });
    assert.deepEqual(addM.json().data.created.map((c: any) => c.colorCode), ['V3', 'V4'], 'الدرجتان بكودين مختلفين لنفس اسم اللون');
    assert.equal((await q('SELECT count(*)::int n FROM cartela_label_colors WHERE cartela_label_id=$1', [ext.id]))[0].n, 5);
    assert.equal((await q('SELECT count(DISTINCT barcode_code)::int n FROM cartela_label_colors WHERE cartela_label_id=$1', [ext.id]))[0].n, 5, 'لا تكرار باركودات');

    // تعريف لون جديد بالشجرة بعد الحفظ => يظهر فوراً كاقتراح، ثم يُلغى بخموله
    const cNew = await colour('اخضر', ['V11']);
    assert.deepEqual((await sug(ext.id)).candidates.map((c: any) => c.colorCode), ['V11']);
    const sum = (await adm('GET', '/api/cartela/color-suggestions-summary')).json().data as Array<{ cartelaId: string; available: number }>;
    assert.equal(sum.find((x) => x.cartelaId === ext.id)!.available, 1); assert.equal(sum.find((x) => x.cartelaId === other.id)!.available, 0);
    // تنبيه للألوان الجديدة بالتصنيفات غير المضافة (يظهر بالجرس/تنبيهات الكارتيلات) برابط مباشر لنافذة الاقتراح
    const { computeAlerts, DEFAULT_ALERT_SETTINGS } = await import('../services/alertCenterService.js');
    const al = (await computeAlerts(db as never, co, DEFAULT_ALERT_SETTINGS)).filter((a) => a.type === 'CARTELA_NEW_COLORS');
    const mine = al.find((a) => a.key === `CARTELA_NEW_COLORS:${ext.id}`);
    assert.ok(mine && mine.title.startsWith('1 لون جديد') && mine.href.includes(`cartela=${ext.id}&suggest=1`), JSON.stringify(al));
    await q('UPDATE fabric_categories SET is_active=false WHERE id=$1', [cNew]);
    assert.ok(!(await computeAlerts(db as never, co, DEFAULT_ALERT_SETTINGS)).some((a) => a.key === `CARTELA_NEW_COLORS:${ext.id}`), 'يختفي التنبيه بعد إلغاء اللون');
    assert.equal((await sug(ext.id)).candidates.length, 0, 'الخامل لا يُقترح');

    // لا أتواب ولا مخزون ولا حركات ناتجة، ولا صنف جديد (الصنف موجود)، والرقم التسلسلي ثابت
    assert.equal((await q('SELECT count(*)::int n FROM fabric_rolls'))[0].n, rollsBefore);
    assert.equal((await q('SELECT count(*)::int n FROM fabric_items'))[0].n, itemsBefore + 1, 'صنف تعريفي واحد فقط للدسان 264500 (بلا مخزون)');
    assert.equal((await q('SELECT serial_no FROM cartela_labels WHERE id=$1', [ext.id]))[0].serial_no, ext.serial_no);
    assert.equal((await q("SELECT count(*)::int n FROM cashbox_movements"))[0].n, 0);
    await app.close(); setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});
