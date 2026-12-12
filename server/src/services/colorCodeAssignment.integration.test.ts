import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('assign commercial code to an existing USED colour: same row, links intact, audited, revertible, conflicts rejected', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  try {
    await db.query('BEGIN');
    const schema = 'cca_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const f of (await readdir(dir)).filter((x) => x.endsWith('.sql')).sort()) await db.query(await readFile(new URL(f, dir), 'utf8'));
    const { assignColorCode, revertColorCodeAssignment } = await import('./colorCodeAssignmentService.js');
    const q = async (s: string, p: unknown[] = []) => (await db.query(s, p)).rows;
    const sp = async (name: string, fn: () => Promise<unknown>) => { await db.query(`SAVEPOINT ${name}`); try { return await fn(); } finally { await db.query(`ROLLBACK TO SAVEPOINT ${name}`); } };
    const co = randomUUID(), other = randomUUID();
    await q("INSERT INTO companies(id,code,name) VALUES ($1,'C1','c'),($2,'C2','d')", [co, other]);
    const user = (await q("INSERT INTO users(company_id,username,password_hash,full_name,role) VALUES ($1,'u1','x','u','admin') RETURNING id", [co]))[0].id as string;
    const wh = (await q("INSERT INTO warehouses(company_id,code,name) VALUES ($1,'W','w') RETURNING id", [co]))[0].id;
    const item = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name) VALUES ($1,'200','200','Kumasal') RETURNING id", [co]))[0].id as string;
    // لون «وردة كبيرة» بلا كود، مستعمل: 50 توباً + متغير + كارتيلة بلون فرعي
    const red = (await q("INSERT INTO fabric_colors(company_id,name_ar) VALUES ($1,'وردة كبيرة') RETURNING id", [co]))[0].id as string;
    for (let i = 0; i < 50; i += 1) await q("INSERT INTO fabric_rolls(company_id,barcode,item_id,color_id,warehouse_id,length_m,status,unit_cost) VALUES ($1,$2,$3,$4,$5,40,'AVAILABLE',1.5)", [co, `RB${i}`, item, red, wh]);
    await q("INSERT INTO fabric_item_variants(company_id,item_id,color_id,variant_code) VALUES ($1,$2,$3,'V-R')", [co, item, red]);
    const cart = (await q("INSERT INTO cartela_labels(company_id,title,art_code,serial_no,fabric_item_id) VALUES ($1,'c','Kumasal','0001',$2) RETURNING id", [co, item]))[0].id as string;
    await q("INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,color_code,barcode_code,name_ar,fabric_color_id,sort_order) VALUES ($1,$2,1,'X1','0001-X1','وردة كبيرة',$3,1)", [co, cart, red]);

    const snap = async () => ({
      rolls: await q('SELECT id,barcode,color_id,length_m::text,unit_cost::text,status FROM fabric_rolls WHERE company_id=$1 ORDER BY barcode', [co]),
      variants: await q('SELECT id,color_id,variant_code FROM fabric_item_variants WHERE company_id=$1', [co]),
      cartela: await q('SELECT id,fabric_color_id,color_code,barcode_code,sort_order FROM cartela_label_colors WHERE company_id=$1', [co]),
      colors: Number((await q('SELECT count(*) n FROM fabric_colors WHERE company_id=$1', [co]))[0].n),
    });
    const before = await snap();

    // رفض: كود فارغ/0/اسم اللون
    for (const bad of ['', '0', 'وردة كبيرة']) await sp('b' + bad.length, async () => assert.rejects(assignColorCode(db as never, { companyId: co, userId: user, colorId: red, code: bad }), /كوداً تجارياً صالحاً/));
    // رفض: لون من شركة أخرى (استقلال الفروع)
    await assert.rejects(assignColorCode(db as never, { companyId: other, userId: null, colorId: red, code: 'V4' }), /غير موجود/);

    // نجاح: V4 على اللون نفسه المستعمل
    const res = await assignColorCode(db as never, { companyId: co, userId: user, colorId: red, code: ' V4 ' });
    assert.equal(res.newCode, 'V4'); assert.equal(res.unchanged, false);
    assert.deepEqual([res.usage.rolls, res.usage.variants, res.usage.cartelaColors], [50, 1, 1]);
    const after = await snap();
    assert.equal((await q('SELECT color_code FROM fabric_colors WHERE id=$1', [red]))[0].color_code, 'V4');
    assert.deepEqual(after, before, 'لا لون جديد؛ الأتواب/الباركودات/الأمتار/التكاليف/المتغيرات/الكارتيلات كما هي');
    const audit = await q("SELECT id, details FROM audit_logs WHERE company_id=$1 AND action='COLOR_CODE_ASSIGNED'", [co]);
    assert.equal(audit.length, 1); assert.equal(audit[0].details.newCode, 'V4'); assert.equal(audit[0].details.usage.rolls, 50);

    // إعادة نفس الكود: بلا تغيير ولا تدقيق إضافي؛ كود مختلف على لون له كود: مرفوض
    assert.equal((await assignColorCode(db as never, { companyId: co, userId: user, colorId: red, code: 'v4' })).unchanged, true);
    await assert.rejects(assignColorCode(db as never, { companyId: co, userId: user, colorId: red, code: 'V9' }), /له كود تجاري/);
    assert.equal((await q("SELECT count(*) n FROM audit_logs WHERE company_id=$1 AND action='COLOR_CODE_ASSIGNED'", [co]))[0].n, '1');

    // التراجع
    const rv = await revertColorCodeAssignment(db as never, { companyId: co, userId: user, auditId: audit[0].id });
    assert.equal(rv.restoredCode, null);
    assert.equal((await q('SELECT color_code FROM fabric_colors WHERE id=$1', [red]))[0].color_code, null);
    assert.deepEqual(await snap(), before);
    await assert.rejects(revertColorCodeAssignment(db as never, { companyId: co, userId: user, auditId: audit[0].id }), /سبق التراجع/);

    // درجتان من الأحمر باسمين مختلفين وكودين مستقلين
    const r2 = (await q("INSERT INTO fabric_colors(company_id,name_ar) VALUES ($1,'احمر 2') RETURNING id", [co]))[0].id as string;
    await assignColorCode(db as never, { companyId: co, userId: user, colorId: red, code: 'V4' });
    await assignColorCode(db as never, { companyId: co, userId: user, colorId: r2, code: 'V5' });
    // تعارض حقيقي: لون آخر بالاسم نفسه والكود نفسه
    const dupe = (await q("INSERT INTO fabric_colors(company_id,name_ar) VALUES ($1,'ازرق') RETURNING id", [co]))[0].id as string;
    await q("INSERT INTO fabric_colors(company_id,name_ar,color_code) VALUES ($1,'ازرق','V7')", [co]);
    await assert.rejects(assignColorCode(db as never, { companyId: co, userId: user, colorId: dupe, code: 'V7' }), /يوجد لون بالاسم نفسه/);
  } finally {
    await db.query('ROLLBACK');
    await db.end();
  }
});
