import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('re-saving a confirmed purchase keeps a roll material and colour corrected after the invoice', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  try {
    await db.query('BEGIN');
    const schema = 'n0315_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const f of (await readdir(dir)).filter((x) => x.endsWith('.sql')).sort()) await db.query(await readFile(new URL(f, dir), 'utf8'));
    const { createPurchaseInvoice, confirmPurchaseInvoice, getPurchaseInvoiceById, updatePurchaseInvoiceConfirmed } = await import('./purchaseInvoiceService.js');
    const { buildInvoiceFormLineDraftsFromDbLines } = await import('../../../src/lib/invoiceDbMappers.js');
    const client = db as unknown as pg.PoolClient;
    const q = async (s: string, p: unknown[] = []) => (await db.query(s, p)).rows;
    const co = randomUUID(), user = randomUUID(), sup = randomUUID(), wh = randomUUID();
    await q("INSERT INTO companies(id,code,name,default_currency_code) VALUES ($1,'KC','مصر','USD')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role) VALUES ($1,$2,'u','x','admin')", [user, co]);
    await q("INSERT INTO suppliers(id,company_id,code,name) VALUES ($1,$2,'S1','مورد')", [sup, co]);
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W1','مخزن')", [wh, co]);

    type Line = Record<string, unknown> & { metadata: Record<string, unknown> };
    const head = (lines: Line[]) => {
      const total = lines.reduce((n, l) => n + Number(l.lineTotal), 0);
      return { invoiceNo: 'x', invoiceDate: '2026-12-09', supplierId: sup, warehouseId: wh, currencyCode: 'USD', subtotal: total, discountTotal: 0, taxTotal: 0, totalAmount: total, paidAmount: 0, remainingAmount: total, lines };
    };
    const line = (metadata: Record<string, unknown>): Line => ({ description: 'UDINE', quantity: 20, unit: 'meter', unitPrice: 2, lineDiscount: 0, lineTax: 0, lineTotal: 40, metadata: { materialName: 'UDINE', designCode: '265900', ...metadata } });
    const inv = await createPurchaseInvoice(client, co, user, { ...head([line({ colorName: 'بيج', colorCode: 'V1' }), line({ colorName: 'زيتي', colorCode: 'V2' }), line({})]), confirm: false } as never);
    await confirmPurchaseInvoice(client, co, user, inv.id);
    /** ما ترسله شاشة التعديل بعد فتح الفاتورة (الصفحة المفتوحة قبل النشر لا ترسل اللون المعروض). */
    let sendsShown = true;
    const formLines = async (): Promise<Line[]> => buildInvoiceFormLineDraftsFromDbLines((await getPurchaseInvoiceById(db as never, co, inv.id))!.lines).map((d) => ({
      fabricRollId: d.internalRollId, description: d.materialName, quantity: Number(d.length), unit: d.unit, unitPrice: Number(d.price), lineDiscount: 0, lineTax: 0,
      lineTotal: Number(d.length) * Number(d.price),
      metadata: { materialName: d.materialName, designCode: d.dsamNumber, colorName: d.colorName, colorCode: d.colorCode, ...(sendsShown ? { shownColorName: d.shownColor.name, shownColorCode: d.shownColor.code } : {}) },
    }));
    const save = (lines: Line[]) => updatePurchaseInvoiceConfirmed(client, co, user, inv.id, head(lines));
    const rollIds = (await formLines()).map((l) => String(l.fabricRollId));
    const identity = async () => (await q(
      `SELECT r.item_id, i.internal_code, c.name_ar AS color, c.color_code AS code FROM fabric_rolls r JOIN fabric_items i ON i.id=r.item_id LEFT JOIN fabric_colors c ON c.id=r.color_id
        WHERE r.id=ANY($1::uuid[]) ORDER BY array_position($1::uuid[], r.id)`, [rollIds]));
    const counts = async () => (await q('SELECT (SELECT count(*)::int FROM fabric_items WHERE company_id=$1) i, (SELECT count(*)::int FROM fabric_colors WHERE company_id=$1) c, (SELECT count(*)::int FROM fabric_categories WHERE company_id=$1) n', [co]))[0];

    // تصحيح بعد الفاتورة: لون التوب الأول، وخامة التوب الثاني (كود آخر)
    const newColor = randomUUID(), newItem = randomUUID();
    await q("INSERT INTO fabric_colors(id,company_id,name_ar,color_code) VALUES ($1,$2,'بيج خامي','V9')", [newColor, co]);
    await q("INSERT INTO fabric_items(id,company_id,internal_code,name) VALUES ($1,$2,'265901','UDINE NEW')", [newItem, co]);
    await q('UPDATE fabric_rolls SET color_id=$2 WHERE id=$1', [rollIds[0], newColor]);
    await q('UPDATE fabric_rolls SET item_id=$2 WHERE id=$1', [rollIds[1], newItem]);
    const corrected = await identity(), before = await counts();
    assert.deepEqual(corrected.map((r) => [r.internal_code, r.color, r.code]), [['265900', 'بيج خامي', 'V9'], ['265901', 'زيتي', 'V2'], ['265900', null, null]]);

    const colorsOf = (lines: Line[]) => lines.map((l) => [l.metadata.colorName, l.metadata.colorCode]);
    const stored = async () => (await q("SELECT metadata->>'colorName' n, metadata->>'colorCode' c FROM purchase_invoice_lines WHERE invoice_id=$1 ORDER BY line_no", [inv.id])).map((r) => [r.n, r.c]);
    const opened = await formLines();
    assert.deepEqual(colorsOf(opened).slice(0, 2), [['بيج خامي', 'V9'], ['زيتي', 'V2']], 'الفاتورة تعرض لون التوب المصحّح');
    assert.deepEqual((await stored())[0], ['بيج', 'V1'], 'الفتح وحده لا يكتب شيئاً');
    await save(opened);
    assert.deepEqual((await stored())[0], ['بيج خامي', 'V9'], 'والحفظ يثبّته على السطر');
    assert.deepEqual(await identity(), corrected, 'حفظ بلا تغيير');
    await save((await formLines()).map((l) => ({ ...l, unitPrice: 3, lineTotal: 60 })));
    assert.deepEqual(await identity(), corrected, 'تغيير السعر وحده، وحفظ متكرر');
    assert.deepEqual(await counts(), before, 'لا خامة ولا لون ولا عقدة جديدة');

    // تغيير المستخدم للون السطر يُطبَّق على توبه وحده، ويبقى على خامته الحالية
    const edited = await formLines();
    edited[0].metadata.colorName = 'كحلي'; edited[0].metadata.colorCode = 'V7';
    await save(edited);
    const after = await identity();
    assert.deepEqual([after[0].item_id, after[0].color, after[0].code], [corrected[0].item_id, 'كحلي', 'V7']);
    assert.deepEqual(after.slice(1), corrected.slice(1));
    // تصحيح جديد والشاشة مفتوحة: الحفظ لا يرجّعه، والأصل الأول يبقى مقروءاً
    const later = randomUUID();
    await q("INSERT INTO fabric_colors(id,company_id,name_ar,color_code) VALUES ($1,$2,'بيج فاتح','V10')", [later, co]);
    await q('UPDATE fabric_rolls SET color_id=$2 WHERE id=$1', [rollIds[0], newColor]);
    const openScreen = await formLines();
    await q('UPDATE fabric_rolls SET color_id=$2 WHERE id=$1', [rollIds[0], later]);
    await save(openScreen);
    assert.deepEqual([(await identity())[0].color, (await identity())[0].code], ['بيج فاتح', 'V10'], 'تصحيح أثناء فتح الشاشة');
    assert.deepEqual((await stored())[0], ['بيج فاتح', 'V10']);
    const { itemRolls } = await import('./fabricTaxonomyColorTableService.js');
    const original = async () => { const x = (await itemRolls(db as never, co, corrected[0].item_id)).find((r: { id: string }) => r.id === rollIds[0]); return [x.orig_name, x.orig_code]; };
    const kept = await original();
    assert.deepEqual(kept, ['كحلي', 'V7'], 'الأصل = آخر لون كتبه المستخدم');
    await save(await formLines());
    assert.deepEqual(await original(), kept);
    // المستخدم يعيد لون الشراء بيده: يُنفَّذ ولا يُعد «بلا تغيير»
    const back = await formLines();
    back[0].metadata.colorName = 'كحلي'; back[0].metadata.colorCode = 'V7';
    await save(back);
    assert.deepEqual([(await identity())[0].color, (await identity())[0].code], ['كحلي', 'V7']);
    // صفحة قديمة لا ترسل اللون المعروض: السلوك السابق محفوظ
    sendsShown = false;
    await save(await formLines());
    assert.deepEqual((await identity())[0].color, 'كحلي');
    sendsShown = true;

    // تغيير كود الخامة على السطر لا يعيد اللون القديم
    await q('UPDATE fabric_rolls SET color_id=$2 WHERE id=$1', [rollIds[0], newColor]);
    const moved = await formLines();
    moved[0].metadata.designCode = '265955';
    await save(moved);
    const [first] = await identity();
    assert.deepEqual([first.internal_code, first.color, first.code], ['265955', 'بيج خامي', 'V9']);

    // توب صُبغ عند مصنعية: سطر الشراء يبقى بلون الشراء
    const job = randomUUID();
    await q("INSERT INTO external_jobs(id,company_id,job_no,supplier_id,sent_date,document_status) VALUES ($1,$2,'EJ1',$3,'2026-12-10','CONFIRMED')", [job, co, sup]);
    await q("INSERT INTO external_job_lines(company_id,job_id,roll_id,line_status,new_color_id) VALUES ($1,$2,$3,'RECEIVED',$4)", [co, job, rollIds[1], newColor]);
    await q('UPDATE fabric_rolls SET color_id=$2 WHERE id=$1', [rollIds[1], newColor]);
    assert.deepEqual(colorsOf(await formLines())[1], ['زيتي', 'V2'], 'التوب المصبوغ');
    const [gl] = await q('SELECT sum(l.debit)::float d, sum(l.credit)::float c FROM journal_lines l JOIN journal_entries e ON e.id=l.entry_id WHERE e.company_id=$1', [co]);
    assert.ok(gl.d > 0); assert.equal(gl.d, gl.c);
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});
