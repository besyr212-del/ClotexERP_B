import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('intake slip: edit before posting (supplier, meters, kg) with audit; blocked after posting/void/non-available', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  try {
    await db.query('BEGIN');
    const schema = 'ie_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const f of (await readdir(dir)).filter((x) => x.endsWith('.sql')).sort()) await db.query(await readFile(new URL(f, dir), 'utf8'));
    const { editIntakeDispatchSlip } = await import('./intakeDispatchSlipService.js');
    const q = async (s: string, p: unknown[] = []) => (await db.query(s, p)).rows;
    // pool مزيّف: يمرّر الاستعلامات لنفس الاتصال ويتجاهل BEGIN/COMMIT/ROLLBACK (الاختبار كله داخل معاملة)
    const pool = { connect: async () => ({ query: (s: string, p?: unknown[]) => (/^(BEGIN|COMMIT|ROLLBACK)$/.test(s.trim()) ? Promise.resolve({ rows: [] }) : db.query(s, p)), release() {} }) } as unknown as import('pg').Pool;
    const co = randomUUID(), user = randomUUID(), s1 = randomUUID(), s2 = randomUUID(), wh = randomUUID(), item = randomUUID();
    await q("INSERT INTO companies(id,code,name) VALUES ($1,'IE','a')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash) VALUES ($1,$2,'u','x')", [user, co]);
    await q("INSERT INTO suppliers(id,company_id,code,name) VALUES ($1,$3,'S1','a'),($2,$3,'S2','b')", [s1, s2, co]);
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W','w')", [wh, co]);
    await q("INSERT INTO fabric_items(id,company_id,internal_code,name) VALUES ($1,$2,'I1','POPLIN')", [item, co]);
    const roll = async (bc: string, len: number, basis = 'LENGTH') => (await q("INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,actual_weight_kg,entry_basis,status) VALUES ($1,$2,$3,$4,$5,$6,$7,'AVAILABLE') RETURNING id", [co, bc, item, wh, len, basis === 'WEIGHT' ? 20 : null, basis]))[0].id as string;
    const mk = async (type: string, rolls: string[], supplier: string) => {
      const op = (await q("INSERT INTO intake_operations(company_id,order_no,supplier_id,warehouse_id,action_type,status) VALUES ($1,$2,$3,$4,$5,'COMPLETED') RETURNING id", [co, 'IN' + randomUUID().slice(0, 6), supplier, wh, type]))[0].id as string;
      const slip = (await q("INSERT INTO intake_dispatch_slips(company_id,intake_operation_id,slip_no,slip_type,warehouse_id,supplier_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id", [co, op, 'DS' + randomUUID().slice(0, 6), type, wh, supplier]))[0].id as string;
      const lines: string[] = [];
      for (const r of rolls) lines.push((await q("INSERT INTO intake_dispatch_slip_lines(slip_id,fabric_roll_id,unit_price,price_basis,line_total) VALUES ($1,$2,2,'METER',200) RETURNING id", [slip, r]))[0].id as string);
      return { op, slip, lines };
    };
    const ra = await roll('B1', 100), rw = await roll('B2', 50, 'WEIGHT');
    const A = await mk('STOCK', [ra, rw], s1);
    // تعديل مقبول: مورد + طول + وزن
    const r = await editIntakeDispatchSlip(pool, co, user, A.slip, { supplierId: s2, rolls: [{ lineId: A.lines[0], lengthM: 120 }, { lineId: A.lines[1], weightKg: 25 }], reason: 'خطأ إدخال' });
    assert.equal(r.changed, 3);
    assert.equal((await q('SELECT length_m::float l FROM fabric_rolls WHERE id=$1', [ra]))[0].l, 120);
    assert.deepEqual((await q('SELECT actual_weight_kg::float k, length_m::float l FROM fabric_rolls WHERE id=$1', [rw]))[0], { k: 25, l: 25 }, 'رصيد توب الكيلو يتبع وزنه');
    assert.equal((await q('SELECT supplier_id FROM intake_dispatch_slips WHERE id=$1', [A.slip]))[0].supplier_id, s2);
    assert.equal((await q('SELECT supplier_id FROM intake_operations WHERE id=$1', [A.op]))[0].supplier_id, s2);
    assert.equal((await q('SELECT line_total::float t FROM intake_dispatch_slip_lines WHERE id=$1', [A.lines[0]]))[0].t, 240, 'إعادة حساب السطر المسعّر: 120 × 2');
    assert.equal((await q("SELECT count(*)::int n FROM inventory_movements WHERE reference_id=$1 AND movement_type='ADJUSTMENT'", [A.slip]))[0].n, 2, 'حركتا تدقيق');
    // تاريخ الحركة: بصلاحية فقط، لا مستقبلي، ولا يمس created_at
    const createdBefore = (await q('SELECT created_at FROM intake_dispatch_slips WHERE id=$1', [A.slip]))[0].created_at;
    await assert.rejects(editIntakeDispatchSlip(pool, co, user, A.slip, { movementDate: '2020-01-05', rolls: [], reason: 'تصحيح التاريخ' }), /صلاحية تعديل تاريخ/);
    await assert.rejects(editIntakeDispatchSlip(pool, co, user, A.slip, { movementDate: '2999-01-01', rolls: [], reason: 'تصحيح التاريخ' }, { canChangeDate: true }), /المستقبل/);
    await editIntakeDispatchSlip(pool, co, user, A.slip, { movementDate: '2020-01-05', rolls: [], reason: 'تصحيح التاريخ' }, { canChangeDate: true });
    assert.equal((await q('SELECT movement_date::text d FROM intake_dispatch_slips WHERE id=$1', [A.slip]))[0].d, '2020-01-05');
    assert.equal(String((await q('SELECT created_at FROM intake_dispatch_slips WHERE id=$1', [A.slip]))[0].created_at), String(createdBefore), 'تاريخ التسجيل الفعلي لا يتغير');
    // سجل العمليات: تفاصيل مفهومة (قيمة سابقة/جديدة) لا JSON
    const { getSlipHistory } = await import('./intakeDispatchSlipService.js');
    const hist = await getSlipHistory(db as unknown as import('pg').Pool, co, A.slip, { showPrices: false });
    assert.equal(hist[0].label, 'إنشاء الإرسالية');
    const edits = hist.filter((h) => h.label === 'تعديل الإرسالية');
    assert.equal(edits.length, 2);
    const main = edits.find((e) => e.reason === 'خطأ إدخال')!;
    const dateEdit = edits.find((e) => e !== main)!;
    const first = main.changes.map((c) => c.label + ':' + c.before + '>' + c.after);
    assert.ok(first.includes('المورد:a>b'), first.join('|'));
    assert.ok(first.some((x) => x.startsWith('التوب B1:100 م>120 م')), first.join('|'));
    assert.ok(first.some((x) => x.startsWith('التوب B2:20 كغ>25 كغ')), first.join('|'));
    assert.ok(main);
    assert.deepEqual(dateEdit.changes.map((c) => c.label), ['تاريخ الحركة']);
    assert.ok(hist.every((h) => h.changes.every((c) => !/[{}]/.test(c.before + c.after))));
    // حقل خاطئ لنوع الإدخال
    await assert.rejects(editIntakeDispatchSlip(pool, co, user, A.slip, { rolls: [{ lineId: A.lines[1], lengthM: 10 }], reason: 'اختبار' }), /بالوزن/);
    await assert.rejects(editIntakeDispatchSlip(pool, co, user, A.slip, { rolls: [], reason: 'اختبار' }), /لا توجد تغييرات/);
    await assert.rejects(editIntakeDispatchSlip(pool, co, user, A.slip, { rolls: [{ lineId: A.lines[0], lengthM: 5 }] }), undefined);
    // خصائص لا تمسّ الكمية: عرض/GSM/لوط/ملاحظات — تُسجَّل بالسجل ولا تنشئ حركة مخزون جديدة
    const movBefore = Number((await q("SELECT count(*)::int n FROM inventory_movements WHERE reference_id=$1", [A.slip]))[0].n);
    await editIntakeDispatchSlip(pool, co, user, A.slip, { rolls: [{ lineId: A.lines[0], widthCm: 150, gsm: 200, lotNo: 'L-77', notes: 'فحص أولي' }], reason: 'استكمال بيانات التوب' });
    const rr = (await q('SELECT width_cm::float w, gsm::float g, lot_no, notes FROM fabric_rolls WHERE id=$1', [ra]))[0];
    assert.deepEqual([rr.w, rr.g, rr.lot_no, rr.notes], [150, 200, 'L-77', 'فحص أولي']);
    assert.equal(Number((await q("SELECT count(*)::int n FROM inventory_movements WHERE reference_id=$1", [A.slip]))[0].n), movBefore, 'لا حركة مخزون لتعديل خصائص لا تمسّ الكمية');
    assert.equal((await q('SELECT length_m::float l FROM fabric_rolls WHERE id=$1', [ra]))[0].l, 120, 'الكمية لم تتغير');
    const hist2 = await getSlipHistory(db as unknown as import('pg').Pool, co, A.slip, { showPrices: false });
    const lbls = hist2.filter((h) => h.label === 'تعديل الإرسالية').flatMap((h) => h.changes).map((c) => c.label + ':' + c.before + '>' + c.after);
    assert.ok(lbls.includes('التوب B1 — العرض (سم):—>150'), lbls.join('|'));
    assert.ok(lbls.includes('التوب B1 — اللوط:—>L-77'), lbls.join('|'));
    // لا تغيير فعلي بنفس القيم = لا تعديل
    await assert.rejects(editIntakeDispatchSlip(pool, co, user, A.slip, { rolls: [{ lineId: A.lines[0], widthCm: 150 }], reason: 'اختبار' }), /لا توجد تغييرات/);
    // توب غير متاح
    await q("UPDATE fabric_rolls SET status='SOLD' WHERE id=$1", [ra]);
    await assert.rejects(editIntakeDispatchSlip(pool, co, user, A.slip, { rolls: [{ lineId: A.lines[0], lengthM: 5 }], reason: 'اختبار' }), /SOLD/);
    await q("UPDATE fabric_rolls SET status='AVAILABLE' WHERE id=$1", [ra]);
    // بعد الإلغاء
    await q("UPDATE intake_operations SET status='VOID' WHERE id=$1", [A.op]);
    await assert.rejects(editIntakeDispatchSlip(pool, co, user, A.slip, { supplierId: s1, reason: 'اختبار' }), /ملغاة/);
    // بعد الترحيل لفاتورة شراء
    const rp = await roll('B3', 10); const P = await mk('PURCHASE', [rp], s1);
    await q("INSERT INTO purchase_invoices(id,company_id,invoice_no,supplier_id,invoice_date,currency_code,subtotal,total_amount) VALUES ($1,$2,'P1',$3,current_date,'USD',0,0)", [randomUUID(), co, s1]).catch(() => undefined);
    const inv = (await q('SELECT id FROM purchase_invoices WHERE company_id=$1 LIMIT 1', [co]))[0]?.id;
    if (inv) { await q('UPDATE intake_dispatch_slips SET purchase_invoice_id=$2 WHERE id=$1', [P.slip, inv]); await assert.rejects(editIntakeDispatchSlip(pool, co, user, P.slip, { rolls: [{ lineId: P.lines[0], lengthM: 11 }], reason: 'اختبار' }), /بعد الترحيل/); }
    // إرسالية «إنشاء مادة» (بلا عملية إدخال): تعديل الكمية والخصائص والتاريخ مسموح؛ المورد مرفوض (بلا مورد)
    const ri = await roll('B9', 40);
    const IC = (await q("INSERT INTO intake_dispatch_slips(company_id,slip_no,slip_type,warehouse_id) VALUES ($1,$2,'ITEM_CREATION',$3) RETURNING id", [co, 'IC' + randomUUID().slice(0, 6), wh]))[0].id as string;
    const icLine = (await q("INSERT INTO intake_dispatch_slip_lines(slip_id,fabric_roll_id) VALUES ($1,$2) RETURNING id", [IC, ri]))[0].id as string;
    await assert.rejects(editIntakeDispatchSlip(pool, co, user, IC, { supplierId: s1, rolls: [], reason: 'اختبار' }), /بلا مورد/);
    await editIntakeDispatchSlip(pool, co, user, IC, { rolls: [{ lineId: icLine, lengthM: 99 }], reason: 'تصحيح الطول' });
    await editIntakeDispatchSlip(pool, co, user, IC, { movementDate: '2020-02-02', rolls: [{ lineId: icLine, widthCm: 140, lotNo: 'Z1' }], reason: 'تصحيح' }, { canChangeDate: true });
    assert.equal((await q('SELECT movement_date::text d FROM intake_dispatch_slips WHERE id=$1', [IC]))[0].d, '2020-02-02');
    assert.equal((await q('SELECT length_m::float l, width_cm::float w, lot_no FROM fabric_rolls WHERE id=$1', [ri]))[0].w, 140);
    assert.equal((await q('SELECT length_m::float l FROM fabric_rolls WHERE id=$1', [ri]))[0].l, 99);
    const hIc = await getSlipHistory(db as unknown as import('pg').Pool, co, IC, { showPrices: false });
    assert.ok(hIc.some((h) => h.label === 'تعديل الإرسالية' && h.changes.some((c) => c.label === 'تاريخ الحركة')));
    // إقفال الفترات المحاسبية
    const { setPeriodLock, getPeriodLock } = await import('./accountingPeriodLockService.js');
    const { createItemCreationSlip } = await import('./intakeDispatchSlipService.js');
    const lk = await setPeriodLock(pool, co, user, { lockedThrough: '2020-06-30', reason: 'إقفال اختبار' });
    assert.equal(lk.lockedThrough, '2020-06-30');
    await assert.rejects(editIntakeDispatchSlip(pool, co, user, IC, { rolls: [{ lineId: icLine, gsm: 180 }], reason: 'اختبار' }), /مقفلة/);
    await assert.rejects(createItemCreationSlip(db as unknown as import('pg').PoolClient, { companyId: co, userId: user, rollIds: [ri], movementDate: '2020-03-01' }), /مقفلة/);
    await assert.rejects(setPeriodLock(pool, co, user, { lockedThrough: '2020-07-31', reason: '' }), /السبب/);
    await setPeriodLock(pool, co, user, { lockedThrough: null, reason: 'فتح الفترة' });
    assert.equal((await getPeriodLock(db as unknown as import('pg').Pool, co)).lockedThrough, null);
    await editIntakeDispatchSlip(pool, co, user, IC, { rolls: [{ lineId: icLine, gsm: 180 }], reason: 'بعد الفتح' });
    await db.query('ROLLBACK');
  } finally { await db.query('ROLLBACK').catch(() => undefined); await db.end(); }
});
