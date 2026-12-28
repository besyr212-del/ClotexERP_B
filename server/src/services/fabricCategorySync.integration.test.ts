import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('category sync builds from live data only; guard blocks duplicate codes but allows corrections', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href, connectionTimeoutMillis: 3000 });
  await db.connect();
  try {
    await db.query('BEGIN');
    const schema = 'sy_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const f of (await readdir(dir)).filter((x) => x.endsWith('.sql')).sort()) await db.query(await readFile(new URL(f, dir), 'utf8'));
    const { syncCategoriesFromMaterials } = await import('./fabricCategorySyncService.js');
    const { checkCategoryNode } = await import('./fabricCategoryGuard.js');
    const client = db as unknown as import('pg').PoolClient;
    const q = async (s: string, p: unknown[] = []) => (await db.query(s, p)).rows;
    const co = randomUUID();
    await q("INSERT INTO companies(id,code,name) VALUES ($1,'E','مصر')", [co]);
    const item = async (name: string, internal: string, sup: string | null, active = true) => (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,is_active,fabric_stage) VALUES ($1,$2,$3,$4,$5,'FINISHED') RETURNING id", [co, internal, sup, name, active]))[0].id as string;
    const color = async (n: string, code: string, active = true) => (await q("INSERT INTO fabric_colors(company_id,name_ar,color_code,is_active) VALUES ($1,$2,$3,$4) RETURNING id", [co, n, code, active]))[0].id as string;
    const variant = async (it: string, cl: string, vc: string, active = true) => (await q("INSERT INTO fabric_item_variants(company_id,item_id,color_id,variant_code,is_active) VALUES ($1,$2,$3,$4,$5) RETURNING id", [co, it, cl, vc, active]))[0].id as string;
    const A = await item('GABARDEEN POPLIN', 'IMP-GABARDEEN-POPLIN-264400', '264400');
    await variant(A, await color('كافيه', 'V3'), 'A1'); await variant(A, await color('كافيه', 'V1002', false), 'A2'); await variant(A, await color('اسود', 'V1000'), 'A3', false);
    await item('OLD', '4400', '4400', false);
    await item('TECH', 'IMP-AUTO-123', null);
    await item('PREPARED', '777', '777');
    // باركود توب محفوظ ككود خامة لا يدخل الشجرة؛ رقم طويل ليس باركود توب يبقى كوداً عادياً
    const wh = (await q("INSERT INTO warehouses(company_id,code,name) VALUES ($1,'W','مخزن') RETURNING id", [co]))[0].id;
    const BC = await item('BARCODE CODE', '0014054', null);
    await q("INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m) VALUES ($1,'0014054',$2,$3,10)", [co, BC, wh]);
    await item('LONG CODE', '7777123', null);
    // اختلاف المسافات في الاسم لا يصنع جذراً ثانياً
    await item('LONG  CODE', '7777124', null);

    const r1 = await syncCategoriesFromMaterials(client, co);
    const paths = (await q(`SELECT concat_ws(' > ',a.name,b.name,c.name,d.name) p FROM fabric_categories d
      LEFT JOIN fabric_categories c ON c.id=d.parent_id LEFT JOIN fabric_categories b ON b.id=c.parent_id LEFT JOIN fabric_categories a ON a.id=b.parent_id
      WHERE d.company_id=$1`, [co])).map((x) => x.p as string);
    const all = (await q('SELECT name FROM fabric_categories WHERE company_id=$1', [co])).map((x) => x.name as string);
    assert.ok(all.includes('264400') && all.includes('V3') && all.includes('777'), 'الحيّ والمجهَّز يُنشآن');
    assert.ok(!all.some((n) => /IMP-/.test(n)), 'لا أكواد تقنية');
    assert.ok(!all.includes('0014054') && !all.includes('BARCODE CODE'), 'باركود التوب ليس كود خامة');
    assert.ok(all.includes('7777123') && all.includes('7777124'), 'الكود الرقمي العادي يُنشأ');
    assert.equal(all.filter((n) => /^LONG\s+CODE$/.test(n)).length, 1, 'جذر واحد رغم اختلاف المسافات');
    assert.ok(!all.includes('4400') && !all.includes('OLD'), 'صنف معطّل لا يُعاد');
    assert.ok(!all.includes('V1002') && !all.includes('V1000'), 'لون/متغيّر معطّل لا يُنشأ');
    assert.equal(r1.skippedNoCommercialCode >= 1, true);
    assert.ok(paths.length > 0);
    // إعادة المزامنة لا تُنشئ شيئاً
    assert.equal((await syncCategoriesFromMaterials(client, co)).totalCreated, 0);
    // عقدة مؤرشفة (معطّلة) لا يُنشأ تحتها شيء ولا يُعاد إنشاؤها
    await q("UPDATE fabric_categories SET is_active=false WHERE company_id=$1 AND name='777'", [co]);
    const P = (await q("SELECT id FROM fabric_items WHERE company_id=$1 AND name='PREPARED'", [co]))[0].id;
    await variant(P, await color('ازرق', 'V5'), 'P1');
    const r2 = await syncCategoriesFromMaterials(client, co);
    assert.equal(r2.totalCreated, 0); assert.ok(r2.skippedUnderArchived >= 1);

    // الحاجز
    const cafe = (await q("SELECT id FROM fabric_categories WHERE company_id=$1 AND name='كافيه'", [co]))[0].id;
    const v3 = (await q("SELECT id FROM fabric_categories WHERE company_id=$1 AND name='V3'", [co]))[0].id;
    const multi = await checkCategoryNode(client, co, { parentId: cafe, name: 'V9' });
    assert.equal(multi?.kind, 'MULTI_CODE_FOR_COLOR'); assert.equal(multi?.details.existingCode, 'V3');
    assert.equal(await checkCategoryNode(client, co, { parentId: cafe, name: 'V6', excludeId: v3 }), null, 'تصحيح V3→V6 مسموح');
    const dsan = (await q("SELECT id FROM fabric_categories WHERE company_id=$1 AND name='264400'", [co]))[0].id;
    const red = (await q("INSERT INTO fabric_categories(company_id,parent_id,code,name) VALUES ($1,$2,'احمر','احمر') RETURNING id", [co, dsan]))[0].id;
    assert.equal((await checkCategoryNode(client, co, { parentId: red, name: 'V3' }))?.kind, 'CODE_USED_BY_OTHER_COLOR');
    // لون معطّل (خطأ إدخال سابق) لا يحجز كوده على لون آخر
    await q('UPDATE fabric_categories SET is_active=false WHERE id=$1', [cafe]);
    assert.notEqual((await checkCategoryNode(client, co, { parentId: red, name: 'V3' }))?.kind, 'CODE_USED_BY_OTHER_COLOR');
    await q('UPDATE fabric_categories SET is_active=true WHERE id=$1', [cafe]);
    assert.equal((await checkCategoryNode(client, co, { parentId: dsan, name: 'كافيه' }))?.kind, 'DUPLICATE_COLOR_NAME');
    assert.equal(await checkCategoryNode(client, co, { parentId: red, name: 'V8' }), null);
    // الأقمشة الخام: «خام» بلا كود أو بالكود 0 متكافئان ولا يمنعهما حارس أكواد الجاهز
    const rawDsan = (await q("INSERT INTO fabric_categories(company_id,parent_id,code,name) VALUES ($1,$2,'888','888') RETURNING id", [co, (await q("SELECT id FROM fabric_categories WHERE company_id=$1 AND parent_id IS NULL LIMIT 1", [co]))[0].id]))[0].id;
    const rawColor = (await q("INSERT INTO fabric_categories(company_id,parent_id,code,name) VALUES ($1,$2,'خام','خام') RETURNING id", [co, rawDsan]))[0].id;
    await q("INSERT INTO fabric_categories(company_id,parent_id,code,name) VALUES ($1,$2,'0','0')", [co, rawColor]);
    assert.equal(await checkCategoryNode(client, co, { parentId: rawColor, name: '0' }), null, 'خام + 0 مسموح');
    assert.equal(await checkCategoryNode(client, co, { parentId: rawColor, name: '', code: '' }), null, 'خام بلا كود مسموح');
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});
