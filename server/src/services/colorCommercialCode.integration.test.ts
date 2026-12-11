import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { commercialColorCode, isNoCommercialCode } from '../utils/colorIdentity.js';

test('colorIdentity: name/0/blank are not commercial codes', () => {
  assert.equal(isNoCommercialCode('احمر', ['احمر']), true);
  assert.equal(isNoCommercialCode('0'), true);
  assert.equal(isNoCommercialCode(''), true);
  assert.equal(isNoCommercialCode('V4', ['احمر']), false);
  assert.equal(commercialColorCode('احمر', 'احمر'), '');
  assert.equal(commercialColorCode(' V4 ', 'احمر'), 'V4');
});

test('commercial color code: no name→code copy, tree prevents duplicates, guard asks to link (no auto-pick)', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  try {
    await db.query('BEGIN');
    const schema = 'ccc_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const f of (await readdir(dir)).filter((x) => x.endsWith('.sql')).sort()) await db.query(await readFile(new URL(f, dir), 'utf8'));
    const { findOrCreateColor } = await import('./purchaseInvoiceService.js');
    const { checkCategoryNode } = await import('./fabricCategoryGuard.js');
    const q = async (s: string, p: unknown[] = []) => (await db.query(s, p)).rows;
    const co = randomUUID();
    await q("INSERT INTO companies(id,code,name) VALUES ($1,'C1','c')", [co]);
    const wh = (await q("INSERT INTO warehouses(company_id,code,name) VALUES ($1,'W','w') RETURNING id", [co]))[0].id;
    const item = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name) VALUES ($1,'200','200','Kumasal') RETURNING id", [co]))[0].id as string;
    const roll = (bc: string, cl: string, it = item) => db.query(`INSERT INTO fabric_rolls(company_id,barcode,item_id,color_id,warehouse_id,length_m,status) VALUES ($1,$2,$3,$4,$5,50,'AVAILABLE')`, [co, bc, it, cl, wh]);
    const sp = async (name: string, fn: () => Promise<unknown>) => { await db.query(`SAVEPOINT ${name}`); try { return await fn(); } finally { await db.query(`ROLLBACK TO SAVEPOINT ${name}`); } };

    // 1) لون بلا كود لا يُنسخ اسمه كوداً
    const red = (await findOrCreateColor(db as never, co, 'احمر', ''))!;
    assert.equal((await q('SELECT color_code FROM fabric_colors WHERE id=$1', [red]))[0].color_code, null);
    assert.equal(await findOrCreateColor(db as never, co, 'احمر', ''), red, 'إعادة الاستخدام بلا لون مكرر');
    assert.equal(await findOrCreateColor(db as never, co, 'احمر', 'احمر'), red, 'الاسم كوداً = بلا كود');
    await roll('R1', red);

    // 2) وصول كود تجاري للون مستخدم بلا كود: تعارض بلا إنشاء لون ولا اختيار تلقائي، والحارس يرفض بعبارة الربط
    const before = Number((await q('SELECT count(*) n FROM fabric_colors'))[0].n);
    await assert.rejects(findOrCreateColor(db as never, co, 'احمر', 'V4', item), /بلا كود تجاري/);
    assert.equal(Number((await q('SELECT count(*) n FROM fabric_colors'))[0].n), before);
    const v4 = (await q("INSERT INTO fabric_colors(company_id,name_ar,color_code) VALUES ($1,'احمر','V4') RETURNING id", [co]))[0].id as string;
    await sp('s1', async () => assert.rejects(roll('R2', v4), /بلا كود تجاري/));

    // 3) لون قديم كوده = اسمه يُعامل كبلا كود
    await q("UPDATE fabric_colors SET color_code='احمر' WHERE id=$1", [red]);
    await sp('s2', async () => assert.rejects(roll('R3', v4), /بلا كود تجاري/));
    await q("UPDATE fabric_colors SET color_code=NULL WHERE id=$1", [red]);

    // 4) لا يختار النظام أحد الأكواد المحتملة تلقائياً عند بلا كود في المستند
    await q("INSERT INTO fabric_colors(company_id,name_ar,color_code) VALUES ($1,'ازرق','V1'),($1,'ازرق','V2')", [co]);
    await assert.rejects(findOrCreateColor(db as never, co, 'ازرق', ''), /أكثر من كود تجاري محتمل/);

    // 5) الشجرة تمنع التكرار عند الإنشاء (لا نسمح بإنشاء العقدة ثم الرفض عند الاستلام)
    const cat = async (parent: string | null, name: string) => (await q('INSERT INTO fabric_categories(company_id,parent_id,code,name) VALUES ($1,$2,$3,$3) RETURNING id', [co, parent, name]))[0].id as string;
    const l1 = await cat(null, 'Kumasal'), l2 = await cat(l1, '200'), l3 = await cat(l2, 'احمر');
    const c = await checkCategoryNode(db as never, co, { parentId: l3, name: 'V4', code: 'V4' });
    assert.equal(c?.kind, 'LEGACY_COLOR_WITHOUT_CODE');
    // لون جديد بلا مخزون: يُسمح
    const l3b = await cat(l2, 'اخضر');
    assert.equal(await checkCategoryNode(db as never, co, { parentId: l3b, name: 'V1', code: 'V1' }), null);
    // لون مستعمل بكود آخر: كود ثانٍ مرفوض
    const g = (await q("INSERT INTO fabric_colors(company_id,name_ar,color_code) VALUES ($1,'اخضر','V1') RETURNING id", [co]))[0].id as string;
    await roll('R4', g);
    assert.equal((await checkCategoryNode(db as never, co, { parentId: l3b, name: 'V9', code: 'V9' }))?.kind, 'COLOR_USED_WITH_OTHER_CODE');
    // شاشة التعارضات: اللون القديم (كوده = اسمه) يظهر «بلا كود» ويُجمَع مع الكودي في مجموعة واحدة للقرار
    await q("UPDATE fabric_colors SET color_code='احمر' WHERE id=$1", [red]);
    await q("SELECT set_config('app.taxonomy_bulk','on',true)");
    await roll('R5', v4);
    await q("SELECT set_config('app.taxonomy_bulk','off',true)");
    const { listConflictGroups } = await import('./fabricTaxonomyDecisionService.js');
    const grp = (await listConflictGroups(co, db as never)).find((x) => x.kind === 'COLOR_MULTI_CODES' && x.options.some((o) => o.name === 'احمر'));
    assert.ok(grp && grp.options.some((o) => o.code === '') && grp.options.some((o) => o.code === 'V4'), 'تعارض مرئي بلا اختيار تلقائي');
    // الخام: كود 0 مسموح
    const lr = await cat(l2, 'خام');
    assert.equal(await checkCategoryNode(db as never, co, { parentId: lr, name: '0', code: '0' }), null);
  } finally {
    await db.query('ROLLBACK');
    await db.end();
  }
});
