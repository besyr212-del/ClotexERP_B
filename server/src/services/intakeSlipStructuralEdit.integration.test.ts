import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('intake slip: structural edit before posting (add/remove rolls, change item/colour/warehouse) with guards and audit', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  try {
    await db.query('BEGIN');
    const schema = 'se_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const f of (await readdir(dir)).filter((x) => x.endsWith('.sql')).sort()) await db.query(await readFile(new URL(f, dir), 'utf8'));
    const { editIntakeDispatchSlip, getSlipHistory } = await import('./intakeDispatchSlipService.js');
    const q = async (s: string, p: unknown[] = []) => (await db.query(s, p)).rows;
    const pool = { connect: async () => ({ query: (s: string, p?: unknown[]) => (/^(BEGIN|COMMIT|ROLLBACK)$/.test(s.trim()) ? Promise.resolve({ rows: [] }) : db.query(s, p)), release() {} }) } as unknown as import('pg').Pool;
    const co = randomUUID(), user = randomUUID(), sup = randomUUID(), wh1 = randomUUID(), wh2 = randomUUID(), i1 = randomUUID(), i2 = randomUUID(), c1 = randomUUID();
    await q("INSERT INTO companies(id,code,name) VALUES ($1,'SE','a')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash) VALUES ($1,$2,'u','x')", [user, co]);
    await q("INSERT INTO suppliers(id,company_id,code,name) VALUES ($1,$2,'S1','a')", [sup, co]);
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$3,'W1','المستودع الأول'),($2,$3,'W2','المستودع الثاني')", [wh1, wh2, co]);
    await q("INSERT INTO fabric_items(id,company_id,internal_code,name) VALUES ($1,$3,'I1','POPLIN'),($2,$3,'I2','SATIN')", [i1, i2, co]);
    await q("INSERT INTO fabric_colors(id,name_ar,color_code) VALUES ($1,'أحمر','R1')", [c1]);
    const op = (await q("INSERT INTO intake_operations(company_id,order_no,supplier_id,warehouse_id,action_type,status) VALUES ($1,'IN1',$2,$3,'STOCK','COMPLETED') RETURNING id", [co, sup, wh1]))[0].id as string;
    const slip = (await q("INSERT INTO intake_dispatch_slips(company_id,intake_operation_id,slip_no,slip_type,warehouse_id,supplier_id) VALUES ($1,$2,'DS1','STOCK',$3,$4) RETURNING id", [co, op, wh1, sup]))[0].id as string;
    const roll = async (bc: string, len: number) => {
      const id = (await q("INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,entry_basis,status,intake_operation_id) VALUES ($1,$2,$3,$4,$5,'LENGTH','AVAILABLE',$6) RETURNING id", [co, bc, i1, wh1, len, op]))[0].id as string;
      await q("INSERT INTO inventory_movements(company_id,roll_id,movement_type,to_warehouse_id,new_status) VALUES ($1,$2,'MANUAL_CREATE',$3,'AVAILABLE')", [co, id, wh1]);
      const line = (await q('INSERT INTO intake_dispatch_slip_lines(slip_id,fabric_roll_id) VALUES ($1,$2) RETURNING id', [slip, id]))[0].id as string;
      return { id, line };
    };
    const a = await roll('B1', 100), b = await roll('B2', 50), c = await roll('B3', 30);
    const movCount = async () => Number((await q('SELECT count(*)::int n FROM inventory_movements'))[0].n);

    // تغيير الخامة واللون لتوب
    await editIntakeDispatchSlip(pool, co, user, slip, { rolls: [{ lineId: a.line, itemId: i2, colorId: c1 }], reason: 'خامة خاطئة' });
    const ra = (await q('SELECT item_id, color_id FROM fabric_rolls WHERE id=$1', [a.id]))[0];
    assert.deepEqual([ra.item_id, ra.color_id], [i2, c1]);
    assert.equal((await q('SELECT barcode FROM fabric_rolls WHERE id=$1', [a.id]))[0].barcode, 'B1', 'الباركود الأصلي ثابت');

    // إضافة توب جديد (باركود جديد، حركة إنشاء، سطر بالإرسالية، المستودع نفسه)
    const before = await movCount();
    await editIntakeDispatchSlip(pool, co, user, slip, { addRolls: [{ itemId: i1, lengthM: 77, widthCm: 150, gsm: 200 }, { itemId: i1, weightKg: 12 }], reason: 'توبان ناقصان' });
    assert.equal(await movCount(), before + 2, 'حركة إنشاء لكل توب جديد فقط');
    assert.equal((await q('SELECT count(*)::int n FROM intake_dispatch_slip_lines WHERE slip_id=$1', [slip]))[0].n, 5);
    const added = await q("SELECT barcode, length_m::float l, entry_basis, warehouse_id, intake_operation_id FROM fabric_rolls WHERE company_id=$1 AND barcode NOT IN ('B1','B2','B3') ORDER BY entry_basis DESC, length_m", [co]);
    assert.equal(added.length, 2);
    assert.ok(added.every((r) => r.warehouse_id === wh1 && r.intake_operation_id === op));
    assert.deepEqual(added.map((r) => r.entry_basis).sort(), ['LENGTH', 'WEIGHT']);
    await assert.rejects(editIntakeDispatchSlip(pool, co, user, slip, { addRolls: [{ itemId: i1 }], reason: 'اختبار' }), /الطول أو الوزن/);

    // إضافة توب بتصنيف محلول من الشجرة: يُحفظ variant_id والملاحظات، وتعريف يتبع خامة أخرى يُرفض، ولا تتكرر حركة/سطر
    const v1 = (await q("INSERT INTO fabric_item_variants(company_id,item_id,color_id,variant_code) VALUES ($1,$2,$3,'V-I1-R1') RETURNING id", [co, i1, c1]))[0].id as string;
    const mv = await movCount();
    await editIntakeDispatchSlip(pool, co, user, slip, { addRolls: [{ itemId: i1, colorId: c1, variantId: v1, lengthM: 33, lotNo: 'L9', notes: 'عيب بسيط' }], reason: 'توب بتصنيف' });
    const vr = (await q("SELECT variant_id, color_id, notes, lot_no FROM fabric_rolls WHERE company_id=$1 AND notes='عيب بسيط'", [co]))[0];
    assert.deepEqual([vr.variant_id, vr.color_id, vr.lot_no], [v1, c1, 'L9']);
    assert.equal(await movCount(), mv + 1);
    const lc = Number((await q('SELECT count(*)::int n FROM intake_dispatch_slip_lines WHERE slip_id=$1', [slip]))[0].n);
    await assert.rejects(editIntakeDispatchSlip(pool, co, user, slip, { addRolls: [{ itemId: i2, variantId: v1, lengthM: 5 }], reason: 'تعريف خاطئ' }), /تعريف الصنف/);
    assert.equal(Number((await q('SELECT count(*)::int n FROM intake_dispatch_slip_lines WHERE slip_id=$1', [slip]))[0].n), lc);

    // إزالة توب أُضيف بالخطأ: يُعطَّل ويُحذف سطره ويبقى باركوده
    await editIntakeDispatchSlip(pool, co, user, slip, { removeLineIds: [c.line], reason: 'أُضيف بالخطأ' });
    assert.equal((await q('SELECT status FROM fabric_rolls WHERE id=$1', [c.id]))[0].status, 'INACTIVE');
    assert.equal((await q('SELECT count(*)::int n FROM intake_dispatch_slip_lines WHERE id=$1', [c.line]))[0].n, 0);
    await assert.rejects(editIntakeDispatchSlip(pool, co, user, slip, { removeLineIds: [c.line], reason: 'مرة ثانية' }), /غير ضمن/);

    // حركة لاحقة (نقل) تمنع التعديل/الإزالة
    await q("INSERT INTO inventory_movements(company_id,roll_id,movement_type,old_status,new_status) VALUES ($1,$2,'TRANSFER_OUT','AVAILABLE','AVAILABLE')", [co, b.id]);
    await assert.rejects(editIntakeDispatchSlip(pool, co, user, slip, { removeLineIds: [b.line], reason: 'اختبار' }), /حركات لاحقة/);
    await assert.rejects(editIntakeDispatchSlip(pool, co, user, slip, { rolls: [{ lineId: b.line, itemId: i2 }], reason: 'اختبار' }), /حركات لاحقة/);
    await assert.rejects(editIntakeDispatchSlip(pool, co, user, slip, { warehouseId: wh2, reason: 'اختبار' }), /حركات لاحقة/);
    await q("DELETE FROM inventory_movements WHERE roll_id=$1 AND movement_type='TRANSFER_OUT'", [b.id]);

    // نقل الإرسالية لمستودع آخر: كل الأتواب النشطة + العملية + حركة لكل توب
    const m0 = await movCount();
    await editIntakeDispatchSlip(pool, co, user, slip, { warehouseId: wh2, reason: 'مستودع خاطئ' });
    assert.equal((await q('SELECT count(*)::int n FROM fabric_rolls WHERE company_id=$1 AND warehouse_id=$2 AND status=$3', [co, wh2, 'AVAILABLE']))[0].n, 5);
    assert.equal((await q('SELECT warehouse_id FROM intake_operations WHERE id=$1', [op]))[0].warehouse_id, wh2);
    assert.equal((await q('SELECT warehouse_id FROM intake_dispatch_slips WHERE id=$1', [slip]))[0].warehouse_id, wh2);
    assert.equal(await movCount(), m0 + 5);

    // توب غير متاح (محجوز) يمنع
    await q("UPDATE fabric_rolls SET status='RESERVED' WHERE id=$1", [b.id]);
    await assert.rejects(editIntakeDispatchSlip(pool, co, user, slip, { removeLineIds: [b.line], reason: 'اختبار' }), /RESERVED/);
    await q("UPDATE fabric_rolls SET status='AVAILABLE' WHERE id=$1", [b.id]);

    // السجل: كل التغييرات بقيم سابقة/جديدة مفهومة
    const hist = await getSlipHistory(db as unknown as import('pg').Pool, co, slip, { showPrices: false });
    const labels = hist.filter((h) => h.label === 'تعديل الإرسالية').flatMap((h) => h.changes).map((x) => `${x.label}:${x.before}>${x.after}`);
    assert.ok(labels.some((x) => x.startsWith('التوب B1 — الخامة/اللون:')), labels.join('|'));
    assert.ok(labels.some((x) => /إضافة للإرسالية/.test(x)), labels.join('|'));
    assert.ok(labels.some((x) => x.startsWith('التوب B3 — إزالة من الإرسالية')), labels.join('|'));
    assert.ok(labels.some((x) => x.startsWith('المستودع:المستودع الأول>المستودع الثاني')), labels.join('|'));

    // إنشاء مادة (بلا عملية إدخال): إضافة/إزالة/نقل مستودع
    const ic = (await q("INSERT INTO intake_dispatch_slips(company_id,slip_no,slip_type,warehouse_id) VALUES ($1,'IC1','ITEM_CREATION',$2) RETURNING id", [co, wh1]))[0].id as string;
    const icRoll = (await q("INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,entry_basis,status) VALUES ($1,'IC-B1',$2,$3,10,'LENGTH','AVAILABLE') RETURNING id", [co, i1, wh1]))[0].id as string;
    const icLine = (await q('INSERT INTO intake_dispatch_slip_lines(slip_id,fabric_roll_id) VALUES ($1,$2) RETURNING id', [ic, icRoll]))[0].id as string;
    await editIntakeDispatchSlip(pool, co, user, ic, { addRolls: [{ itemId: i2, lengthM: 25 }], reason: 'توب ناقص' });
    assert.equal((await q('SELECT count(*)::int n FROM intake_dispatch_slip_lines WHERE slip_id=$1', [ic]))[0].n, 2);
    await editIntakeDispatchSlip(pool, co, user, ic, { warehouseId: wh2, reason: 'مستودع خاطئ' });
    assert.equal((await q('SELECT warehouse_id FROM intake_dispatch_slips WHERE id=$1', [ic]))[0].warehouse_id, wh2);
    assert.equal((await q('SELECT count(*)::int n FROM fabric_rolls WHERE id=$1 AND warehouse_id=$2', [icRoll, wh2]))[0].n, 1);
    await editIntakeDispatchSlip(pool, co, user, ic, { removeLineIds: [icLine], reason: 'أُضيف بالخطأ' });
    assert.equal((await q('SELECT status FROM fabric_rolls WHERE id=$1', [icRoll]))[0].status, 'INACTIVE');

    // بعد ترحيل الإرسالية لفاتورة شراء: مرفوض افتراضياً؛ بإذن/صلاحية: تاريخ وبيانات الأتواب فقط، لا كميات ولا هيكلة
    const pinv = randomUUID();
    await q("INSERT INTO purchase_invoices(id,company_id,invoice_no,supplier_id,invoice_date,currency_code,subtotal,total_amount) VALUES ($1,$2,'PX1',$3,current_date,'USD',0,0)", [pinv, co, sup]);
    const op2 = (await q("INSERT INTO intake_operations(company_id,order_no,supplier_id,warehouse_id,action_type,status) VALUES ($1,'IN2',$2,$3,'PURCHASE','COMPLETED') RETURNING id", [co, sup, wh1]))[0].id as string;
    const ps = (await q("INSERT INTO intake_dispatch_slips(company_id,intake_operation_id,slip_no,slip_type,warehouse_id,supplier_id,purchase_invoice_id) VALUES ($1,$2,'DS2','PURCHASE',$3,$4,$5) RETURNING id", [co, op2, wh1, sup, pinv]))[0].id as string;
    const pr = (await q("INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,entry_basis,status,intake_operation_id) VALUES ($1,'P-B1',$2,$3,40,'LENGTH','SOLD',$4) RETURNING id", [co, i1, wh1, op2]))[0].id as string;
    const pl = (await q('INSERT INTO intake_dispatch_slip_lines(slip_id,fabric_roll_id) VALUES ($1,$2) RETURNING id', [ps, pr]))[0].id as string;
    await assert.rejects(editIntakeDispatchSlip(pool, co, user, ps, { rolls: [{ lineId: pl, lotNo: 'X1' }], reason: 'اختبار' }), /إذن تعديل معتمد/);
    await editIntakeDispatchSlip(pool, co, user, ps, { rolls: [{ lineId: pl, lotNo: 'X1', widthCm: 150 }], reason: 'تصحيح بيانات' }, { allowPosted: true });
    assert.deepEqual((await q('SELECT lot_no, width_cm::float w FROM fabric_rolls WHERE id=$1', [pr]))[0], { lot_no: 'X1', w: 150 });
    await assert.rejects(editIntakeDispatchSlip(pool, co, user, ps, { rolls: [{ lineId: pl, lengthM: 45 }], reason: 'اختبار' }, { allowPosted: true }), /الكميات|بعد الترحيل/);
    await assert.rejects(editIntakeDispatchSlip(pool, co, user, ps, { addRolls: [{ itemId: i1, lengthM: 5 }], reason: 'اختبار' }, { allowPosted: true }), /بعد الترحيل/);
    await assert.rejects(editIntakeDispatchSlip(pool, co, user, ps, { removeLineIds: [pl], reason: 'اختبار' }, { allowPosted: true }), /بعد الترحيل/);
    // طلب الإذن لإرسالية: يُقبل نوع الكيان
    const { createEditRequest } = await import('./editRequestService.js');
    const er = await createEditRequest(db as unknown as import('pg').PoolClient, { companyId: co, userId: user, entityType: 'INTAKE_SLIP', entityId: ps, reason: 'تصحيح لوط' });
    assert.equal(er.entityLabel, 'DS2');

    // بعد الترحيل/البيع: لا تعديل هيكلي
    await q("UPDATE intake_dispatch_slips SET purchase_invoice_id=NULL WHERE id=$1", [slip]);
    await q("UPDATE intake_operations SET status='VOID' WHERE id=$1", [op]);
    await assert.rejects(editIntakeDispatchSlip(pool, co, user, slip, { addRolls: [{ itemId: i1, lengthM: 5 }], reason: 'اختبار' }), /ملغاة/);
  } finally { await db.query('ROLLBACK').catch(() => undefined); await db.end(); }
});
