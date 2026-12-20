import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/** استعادة الألوان المشتركة المتضررة: المؤكَّد فقط، بلا مساس بالتعديل الصحيح ولا بخامات أخرى ولا بالماستر المشترك. */
test('shared colour restore: restores confirmed items (rolls + variants), leaves correct edits/other materials/master untouched, no quantity changes', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  try {
    await db.query('BEGIN');
    const schema = 'rr_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) await db.query(await readFile(new URL(file, dir), 'utf8'));
    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;
    const co = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active) VALUES ($1,'E','فرع',true)", [co]);
    const cat = async (parent: string | null, code: string, name: string) =>
      (await q('INSERT INTO fabric_categories(company_id,parent_id,code,name,fabric_stage) VALUES ($1,$2,$3,$4,$5) RETURNING id', [co, parent, code, name, 'FINISHED']))[0].id as string;
    // خامة A: الشجرة تحمل الكود القديم V2 (متضررة) ، خامة B: الشجرة تحمل الكود الحالي v7 (تعديل صحيح) ، خامة C: لا عقدة لون
    const mk = async (mat: string, dsan: string, code: string) => { const l1 = await cat(null, '', mat), l2 = await cat(l1, dsan, ''), l3 = await cat(l2, '', 'لبني'); await cat(l3, code, ''); };
    await mk('MAT A', '100', 'V2'); await mk('MAT B', '200', 'v7');
    const item = async (n: string, c: string) => (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,$2,$2,$3,'FINISHED') RETURNING id", [co, c, n]))[0].id as string;
    const iA = await item('MAT A', '100'), iB = await item('MAT B', '200'), iC = await item('MAT C', '300');
    const wh = (await q("INSERT INTO warehouses(company_id,code,name,fabric_stage) VALUES ($1,'FW','الجاهز','FINISHED') RETURNING id", [co]))[0].id as string;
    // الماستر المشترك تضرر: كان V2 وصار v7 (تعديل شجرة B الصحيح غيّره على الجميع)
    const master = (await q("INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES ($1,'لبني','','v7',true) RETURNING id", [co]))[0].id as string;
    await q("SELECT set_config('app.taxonomy_bulk','on',true)");
    let bc = 1000;
    const roll = async (it: string, m: number) => (await q("INSERT INTO fabric_rolls(id,company_id,barcode,item_id,color_id,warehouse_id,length_m,status,entry_basis) VALUES ($1,$2,$3,$4,$5,$6,$7,'AVAILABLE','LENGTH') RETURNING id", [randomUUID(), co, String(++bc), it, master, wh, m]))[0].id as string;
    await roll(iA, 40); await roll(iA, 60); await roll(iB, 50); await roll(iC, 30);
    await q("SELECT set_config('app.taxonomy_bulk','off',true)");
    const vr = async (it: string, code: string) => (await q("INSERT INTO fabric_item_variants(company_id,item_id,color_id,variant_code) VALUES ($1,$2,$3,$4) RETURNING id", [co, it, master, code]))[0].id as string;
    const vA = await vr(iA, 'A-V2'), vB = await vr(iB, 'B-v7');
    const snap = async () => (await q('SELECT barcode, item_id::text, length_m::float qty, status, warehouse_id::text FROM fabric_rolls ORDER BY barcode'));
    const before = await snap();

    const { planSharedColorRestore, applySharedColorRestore } = await import('./sharedColorRestoreService.js');
    const plan = await planSharedColorRestore(db, co, [{ colorId: master, oldCode: 'V2', source: 'test' }]);
    assert.equal(plan.length, 1);
    assert.deepEqual(plan[0].items.map((i) => i.material), ['MAT A'], 'المؤكَّد فقط: الخامة A');
    assert.equal(plan[0].items[0].rolls, 2);
    assert.ok(plan[0].skipped.some((s) => s.material === 'MAT B' && /الكود الحالي/.test(s.reason)), 'B تعديل صحيح لا يُمس');
    assert.ok(plan[0].skipped.some((s) => s.material === 'MAT C' && /لا عقدة/.test(s.reason)), 'C بلا عقدة: مراجعة');

    const done = await applySharedColorRestore(db as never, co, plan, 'موافقة اختبار');
    assert.equal(done[0].detached, 2);
    assert.equal(done[0].variants.length, 1);
    assert.equal(done[0].variants[0].variantId, vA, 'variant الخامة A فقط');
    // الأتواب: A على ماستر V2 جديد، B وC على الماستر القديم v7، والماستر المشترك لم يتغيّر
    const codeOf = async (it: string) => (await q('SELECT DISTINCT lower(c.color_code) code FROM fabric_rolls r JOIN fabric_colors c ON c.id=r.color_id WHERE r.item_id=$1', [it])).map((x: any) => x.code);
    assert.deepEqual(await codeOf(iA), ['v2']);
    assert.deepEqual(await codeOf(iB), ['v7']); assert.deepEqual(await codeOf(iC), ['v7']);
    assert.equal((await q('SELECT color_code FROM fabric_colors WHERE id=$1', [master]))[0].color_code, 'v7', 'الماستر المشترك لم يُعدَّل');
    assert.deepEqual(await snap(), before, 'لا تغيير بالباركود/الخامة/الكمية/الحالة/المستودع');
    const vc = async (id: string) => (await q('SELECT lower(c.color_code) code FROM fabric_item_variants v JOIN fabric_colors c ON c.id=v.color_id WHERE v.id=$1', [id]))[0].code;
    assert.equal(await vc(vA), 'v2'); assert.equal(await vc(vB), 'v7', 'variant الخامة B لم يُمس');
    assert.equal(Number((await q("SELECT count(*)::int n FROM taxonomy_operations WHERE company_id=$1 AND op_type='TREE_EDIT_DETACH'", [co]))[0].n), 1, 'عملية قابلة للتراجع للأتواب');
    // تشغيل ثانٍ: لا شيء يتغيّر (idempotent)
    const plan2 = await planSharedColorRestore(db, co, [{ colorId: master, oldCode: 'V2', source: 'test' }]);
    assert.equal(plan2[0].items.length, 0, 'لا حالات مؤكدة متبقية');
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});
