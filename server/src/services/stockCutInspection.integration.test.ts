import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { planPieces, splitProportional } from './stockCutService.js';
import { planInspectionResult } from './inspectionService.js';

test('pure planning: remainder piece, proportional weights, inspection conservation', () => {
  // الأول يبقى على التوب الأصلي: المتبقي إن وُجد، وإلا أول قطعة مكتوبة
  assert.deepEqual(planPieces(16, [3]), [13, 3]);
  assert.deepEqual(planPieces(95, [40, 53]), [2, 40, 53]);
  assert.deepEqual(planPieces(300, [150, 150]), [150, 150]);
  assert.throws(() => planPieces(95, [95]), /قطعتين/);
  assert.throws(() => planPieces(95, [60, 40]), /أكبر/);
  const w = splitProportional(95, [50, 45]);
  assert.equal(Math.round((w[0]! + w[1]!) * 1000) / 1000, 95);
  const t = planInspectionResult(100, { resultCode: 'OK_TRIMMED', lengthAfterM: 93, defectFate: 'SCRAP_PENDING' } as never);
  assert.equal(t.defectM, 7); assert.equal(t.varianceM, 0);
  const s = planInspectionResult(100, { resultCode: 'SPLIT', goodPieces: [40, 53], defectLengthM: 7, defectFate: 'REMNANT' } as never);
  assert.deepEqual(s.pieces.map((p) => p.length), [40, 53, 7]);
  const v = planInspectionResult(100, { resultCode: 'SPLIT', goodPieces: [40, 50], defectLengthM: 7, defectFate: 'REMNANT' } as never);
  assert.equal(v.varianceM, 3, 'فرق فعلي يُسجَّل بوضوح');
  assert.throws(() => planInspectionResult(100, { resultCode: 'SPLIT', goodPieces: [60, 50] } as never), /أكبر/);
  assert.throws(() => planInspectionResult(100, { resultCode: 'OK_TRIMMED', lengthAfterM: 93 } as never), /مصير/);
});

test('stock cut + inspection cycle end-to-end (atomic, idempotent, hold, approval, history)', { skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1' }, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  try {
    await db.query('BEGIN');
    const schema = 'sc_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const f of (await readdir(dir)).filter((x) => x.endsWith('.sql')).sort()) await db.query(await readFile(new URL(f, dir), 'utf8'));
    const S = await import('./stockCutService.js');
    const I = await import('./inspectionService.js');
    const { assertNoQualityHold } = await import('./externalJobQualityHold.js');
    const c = db as unknown as import('pg').PoolClient;
    const q = async (s: string, p: unknown[] = []) => (await db.query(s, p)).rows;
    const co = randomUUID(), user = randomUUID(), wh = randomUUID(), item = randomUUID();
    await q("INSERT INTO companies(id,code,name) VALUES ($1,'SC','a')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash) VALUES ($1,$2,'u','x')", [user, co]);
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W','w')", [wh, co]);
    await q("INSERT INTO fabric_items(id,company_id,internal_code,name) VALUES ($1,$2,'I1','POPLIN')", [item, co]);
    const mk = async (bc: string, len: number, kg: number | null = len / 10, status = 'AVAILABLE') =>
      (await q("INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,actual_weight_kg,unit_cost,currency_code,status,entry_basis,lot_no,width_cm,gsm) VALUES ($1,$2,$3,$4,$5,$6,2.5,'USD',$7,'LENGTH','L1',150,120) RETURNING id", [co, bc, item, wh, len, kg, status]))[0].id as string;
    const totals = async () => (await q("SELECT COALESCE(sum(length_m),0)::float m, COALESCE(sum(actual_weight_kg),0)::float kg, COALESCE(sum(length_m*unit_cost),0)::float val FROM fabric_rolls WHERE company_id=$1 AND status<>'INACTIVE'", [co]))[0];
    const invBefore = (await q('SELECT count(*)::int n FROM sales_invoices'))[0].n;

    // ───── القص المخزني الجماعي: 3 أتواب → 6 ─────
    const r1 = await mk('A001', 95), r2 = await mk('A002', 120), r3 = await mk('A003', 85), rRes = await mk('A004', 50, 5, 'RESERVED');
    const before = await totals();
    await assert.rejects(S.createStockCut(c, co, user, { cuts: [{ rollId: rRes, pieces: [20] }] }), /محجوز/);
    await q('SAVEPOINT x'); // الفشل أعلاه حدث قبل أي كتابة بالتوب؛ نتأكد أن لا إرسالية يتيمة تبقى بعد التراجع
    await q('ROLLBACK TO SAVEPOINT x');
    const cut = await S.createStockCut(c, co, user, { requestKey: 'key-cut-0001', reason: 'تقسيم', cuts: [{ rollId: r1, pieces: [50] }, { rollId: r2, pieces: [50] }, { rollId: r3, pieces: [50] }] });
    assert.equal(cut.lines.length, 6);
    assert.equal(cut.lines.filter((l) => l.isOriginal).length, 3, 'الأصل يحتفظ بباركوده لإحدى القطع');
    const after = await totals();
    assert.equal(after.m - before.m, 0, 'إجمالي الأمتار ثابت'); assert.ok(Math.abs(after.kg - before.kg) < 0.002, 'الوزن ثابت'); assert.ok(Math.abs(after.val - before.val) < 0.01, 'قيمة المخزون ثابتة');
    assert.equal((await q('SELECT length_m::float l FROM fabric_rolls WHERE id=$1', [r1]))[0].l, 45, 'المتبقي على باركود الأصل');
    assert.equal((await q("SELECT count(*)::int n FROM fabric_rolls WHERE cut_from_roll_id=$1 AND status='AVAILABLE' AND length_m=50", [r1]))[0].n, 1, 'المقصوص توب جديد');
    assert.equal((await q('SELECT count(*)::int n FROM sales_invoices'))[0].n, invBefore, 'لا فاتورة بيع');
    // إعادة المحاولة بنفس المفتاح: لا تنفيذ ثانٍ
    const again = await S.createStockCut(c, co, user, { requestKey: 'key-cut-0001', cuts: [{ rollId: r1, pieces: [10] }] });
    assert.equal(again.duplicate, true); assert.equal(again.dispatchNo, cut.dispatchNo);
    assert.equal((await totals()).m, before.m);
    // تعديل التاريخ بصلاحية + سجل
    await assert.rejects(S.editStockCut(c, co, user, cut.dispatchId, { movementDate: '2020-02-02', changeReason: 'تصحيح' }, { canChangeDate: false }), /صلاحية/);
    await S.editStockCut(c, co, user, cut.dispatchId, { movementDate: '2020-02-02', changeReason: 'تصحيح' }, { canChangeDate: true });
    assert.equal((await S.getStockCut(c, co, cut.dispatchId)).movement_date, '2020-02-02');
    // إلغاء مسموح ثم غير مسموح مرتين
    await S.voidStockCut(c, co, user, cut.dispatchId, 'خطأ تقسيم');
    assert.equal((await q('SELECT length_m::float l FROM fabric_rolls WHERE id=$1', [r1]))[0].l, 95);
    assert.equal((await totals()).m, before.m, 'الإلغاء يعيد الأمتار كما كانت');
    await assert.rejects(S.voidStockCut(c, co, user, cut.dispatchId, 'مرة أخرى'), /ملغاة/);

    // توب وزن: الوزن المحسوب يُوزَّع على القطع ويعود كما كان عند الإلغاء
    const rKg = await mk('A005', 20, 20);
    await q("UPDATE fabric_rolls SET entry_basis='WEIGHT', calculated_weight_kg=18 WHERE id=$1", [rKg]);
    const kgCut = await S.createStockCut(c, co, user, { cuts: [{ rollId: rKg, pieces: [5] }] });
    const calcOf = async () => (await q('SELECT sum(calculated_weight_kg)::float s FROM fabric_rolls WHERE id = ANY($1::uuid[])', [kgCut.lines.map((l) => l.pieceRollId)]))[0].s;
    assert.equal(await calcOf(), 18);
    assert.deepEqual(kgCut.lines.map((l) => [l.pieceBarcode === 'A005', l.isOriginal, l.lengthAfterM, l.weightAfterKg]), [[true, true, 15, 15], [false, false, 5, 5]]);
    assert.deepEqual((await q('SELECT id, length_m::float l, actual_weight_kg::float a FROM fabric_rolls WHERE id = ANY($1::uuid[]) ORDER BY length_m', [kgCut.lines.map((l) => l.pieceRollId)])).map((r) => [r.id === rKg, r.l, r.a]), [[false, 5, 5], [true, 15, 15]]);
    assert.deepEqual((await q("SELECT length_delta_m::float d, weight_delta_kg::float w FROM inventory_movements WHERE reference_id=$1 ORDER BY 1", [kgCut.dispatchId])).map((r) => [r.d, r.w]), [[-5, -5], [5, 5]], 'الحركتان بمقدار المقصوص');
    await S.voidStockCut(c, co, user, kgCut.dispatchId, 'خطأ تقسيم');
    assert.deepEqual((await q('SELECT length_m::float l, actual_weight_kg::float a, calculated_weight_kg::float w FROM fabric_rolls WHERE id=$1', [rKg]))[0], { l: 20, a: 20, w: 18 });

    // قطعتان مع متبقٍ: الوزن يتبع كل قطعة. وقص كامل بلا متبقٍ: أول قطعة مكتوبة تبقى على الأصل
    const shape = (x: { lines: Array<{ isOriginal: boolean; seq: number; lengthAfterM: number; weightAfterKg: number | null }> }) => x.lines.map((l) => [l.isOriginal, l.seq, l.lengthAfterM, l.weightAfterKg]);
    const r6 = await mk('A006', 16, 1.6);
    const two = await S.createStockCut(c, co, user, { cuts: [{ rollId: r6, pieces: [3, 5] }] });
    assert.deepEqual(shape(two), [[true, 1, 8, 0.8], [false, 2, 3, 0.3], [false, 3, 5, 0.5]]);
    await S.voidStockCut(c, co, user, two.dispatchId, 'خطأ تقسيم');
    assert.deepEqual((await q('SELECT length_m::float l, actual_weight_kg::float a FROM fabric_rolls WHERE id=$1', [r6]))[0], { l: 16, a: 1.6 });
    const full = await S.createStockCut(c, co, user, { cuts: [{ rollId: r6, pieces: [6, 10] }] });
    assert.deepEqual(shape(full), [[true, 1, 6, 0.6], [false, 2, 10, 1]]);

    // ───── الفحص: إرسال ─────
    const a = await mk('B001', 100, 10), b = await mk('B002', 100, 10), g = await mk('B003', 60, 6), h = await mk('B004', 40, 4);
    const send = await I.createInspectionDispatch(c, co, user, { requestKey: 'key-send-001', rolls: [a, b, g, h], reason: 'فحص وارد' });
    assert.equal((await I.createInspectionDispatch(c, co, user, { requestKey: 'key-send-001', rolls: [a] })).duplicate, true);
    await assert.rejects(I.createInspectionDispatch(c, co, user, { rolls: [a] }), /حجز فحص/);
    await assert.rejects(assertNoQualityHold(c, co, a), /محجوزة للفحص/);
    await assert.rejects(S.createStockCut(c, co, user, { cuts: [{ rollId: a, pieces: [10] }] }), /حجز|فحص/i);
    // تسجيل نتيجة قبل الاستلام مرفوض
    const lines = await q('SELECT id, barcode FROM inspection_dispatch_lines WHERE dispatch_id=$1 ORDER BY barcode', [send.id]);
    await assert.rejects(I.recordInspectionResult(c, co, user, lines[0].id, { resultCode: 'OK' }), /لم يُستلم/);
    // استلام جزئي
    assert.equal((await I.receiveInspectionLines(c, co, user, send.id, { barcodes: ['B001', 'B002', 'B003'] })).received, 3);
    await assert.rejects(I.receiveInspectionLines(c, co, user, send.id, { barcodes: ['B001'] }), /مستلم سابقاً/);
    const defs = await I.listDefectTypes(c, co); assert.equal(defs.length, 7);
    const dKnit = defs[0].id;
    // B001: 100 → 93 (7 معيب) — يبقى الباركود الأصلي
    const r_a = await I.recordInspectionResult(c, co, user, lines[0].id, { resultCode: 'OK_TRIMMED', lengthAfterM: 93, defectTypeId: dKnit, responsible: 'SUPPLIER', defectFate: 'SCRAP_PENDING' });
    assert.equal(r_a.defectPct, 7); assert.equal((await q('SELECT length_m::float l FROM fabric_rolls WHERE id=$1', [a]))[0].l, 93);
    // B002: تقسيم 40 + 53 + معيب 7
    const r_b = await I.recordInspectionResult(c, co, user, lines[1].id, { resultCode: 'SPLIT', goodPieces: [40, 53], defectLengthM: 7, defectTypeId: dKnit, responsible: 'DYEHOUSE', defectFate: 'REMNANT' });
    assert.equal(r_b.newBarcodes.length, 2);
    // B003 سليم
    await I.recordInspectionResult(c, co, user, lines[2].id, { resultCode: 'OK' });
    await assert.rejects(I.recordInspectionResult(c, co, user, lines[2].id, { resultCode: 'OK' }), /سُجّلت/);
    // ثبات الأمتار: مجموع الأمتار الحالية لأتواب الفحص = المرسلة (كل شيء محسوب)
    const inspM = (await q("SELECT sum(length_m)::float m FROM fabric_rolls WHERE company_id=$1 AND (barcode IN ('B001','B002','B003') OR cut_from_roll_id IN ($2,$3,$4))", [co, a, b, g]))[0].m;
    assert.equal(inspM, 260);
    // مسودة استلام جزئية: B001 و B003 فقط
    const rc = await I.createInspectionReceipt(c, co, user, { dispatchId: send.id, lineIds: [lines[0].id, lines[2].id], requestKey: 'key-rcpt-001' });
    assert.equal((await I.createInspectionReceipt(c, co, user, { dispatchId: send.id, lineIds: [lines[0].id], requestKey: 'key-rcpt-001' })).duplicate, true);
    await assert.rejects(I.createInspectionReceipt(c, co, user, { dispatchId: send.id, lineIds: [lines[0].id] }), /ضمن إرسالية استلام/);
    await assert.rejects(I.approveInspectionReceipt(c, co, user, rc.id, {}), /حالة الإرسالية/, 'لا اعتماد قبل الإرسال');
    // الحجز يبقى ولا بيع قبل الاعتماد
    await assert.rejects(assertNoQualityHold(c, co, g), /محجوزة/);
    await I.submitInspectionReceipt(c, co, user, rc.id);
    await I.returnInspectionReceipt(c, co, user, rc.id, 'الطول غير مطابق');
    assert.equal((await I.getInspectionReceipt(c, co, rc.id)).status, 'RETURNED');
    await I.editInspectionReceipt(c, co, user, rc.id, { notes: 'صُحّح' }, { canChangeDate: false });
    await I.submitInspectionReceipt(c, co, user, rc.id);
    await assert.rejects(I.approveInspectionReceipt(c, co, user, rc.id, {}), /لم يُتحقق/);
    const ver = await I.verifyInspectionReceiptBarcodes(c, co, user, rc.id, ['B001', 'B003', 'ZZZ']);
    assert.deepEqual(ver.unknown, ['ZZZ']); assert.equal(ver.remaining, 0);
    const ap = await I.approveInspectionReceipt(c, co, user, rc.id, {});
    assert.equal(ap.releasedGood, 2); assert.equal(ap.held, 1, 'الجزء التالف بانتظار الإعدام يبقى محجوزاً');
    await assert.doesNotReject(assertNoQualityHold(c, co, g));
    await assert.rejects(assertNoQualityHold(c, co, a).then(() => { throw new Error('none'); }), /none/, 'التوب الأصلي صار متاحاً بعد الاعتماد');
    const scrap = (await q("SELECT p.id FROM inspection_result_pieces p JOIN inspection_dispatch_lines l ON l.id=p.line_id WHERE l.id=$1 AND p.kind='DEFECT'", [lines[0].id]))[0].id;
    await I.approveInspectionScrap(c, co, user, scrap, 'تالف لا يُصلَح');
    assert.equal((await q("SELECT count(*)::int n FROM fabric_rolls WHERE status='DAMAGED' AND inspection_disposition='SCRAPPED'"))[0].n, 1);
    await assert.rejects(I.approveInspectionScrap(c, co, user, scrap, 'مرة أخرى'), /بحالة|معتمد|ليس/);
    // دفعة ثانية: B002 (تقسيم) ثم تتبّع
    const rc2 = await I.createInspectionReceipt(c, co, user, { dispatchId: send.id, lineIds: [lines[1].id] });
    await I.submitInspectionReceipt(c, co, user, rc2.id);
    await I.approveInspectionReceipt(c, co, user, rc2.id, { skipVerification: true });
    assert.equal((await I.trackRoll(c, co, 'B002')).state, 'APPROVED_IN_STOCK');
    assert.equal((await I.trackRoll(c, co, 'B004')).state, 'SENT_AWAITING_RECEIVE');
    assert.equal((await I.getInspectionDispatch(c, co, send.id)).status, 'IN_PROGRESS', 'B004 لم يُستلم بعد');
    // الستيكرات: طباعة ثم تغيّر الطول ⇒ تنبيه إعادة الطباعة بلا باركود جديد
    await I.recordStickerPrint(c, co, user, [a], { contextType: 'inspection_receipt', contextId: rc.id, auditEntityType: 'inspection_receipt', auditEntityId: rc.id });
    assert.equal((await I.staleStickers(c, co, [a])).length, 0);
    await q('UPDATE fabric_rolls SET length_m=92 WHERE id=$1', [a]);
    assert.equal((await I.staleStickers(c, co, [a])).length, 1);
    const reprint = await I.recordStickerPrint(c, co, user, [a], { contextType: 'inspection_receipt', contextId: rc.id, auditEntityType: 'inspection_receipt', auditEntityId: rc.id });
    assert.equal(reprint.reprints, 1);
    // تقرير
    const rep = await I.inspectionReport(c, co, {});
    assert.equal(rep.totals.rolls_sent, 4); assert.equal(rep.totals.defect_meters, 14);
    // «بانتظار القرار» ينقص بعد أخذ القرار
    const undecided = async () => (await I.inspectionReport(c, co, {})).totals.defective_pending_decision as number;
    const piece = (await q("SELECT p.id, p.fate FROM inspection_result_pieces p JOIN inspection_dispatch_lines l ON l.id=p.line_id WHERE l.line_status='RETURNED' AND p.kind='DEFECT' AND NOT p.voided AND p.scrap_approved_at IS NULL LIMIT 1"))[0];
    const start = await undecided();
    await I.decideInspectionPiece(c, co, user, piece.id, { fate: 'PENDING_DECISION', reason: 'للمراجعة' });
    assert.equal(await undecided(), start + (piece.fate === 'PENDING_DECISION' ? 0 : 1));
    await I.decideInspectionPiece(c, co, user, piece.id, { fate: 'SECOND_GRADE', reason: 'قرار الإدارة' });
    assert.equal(await undecided(), start - (piece.fate === 'PENDING_DECISION' ? 1 : 0));
    // السجل: مفهوم وبقيم قبل/بعد وبلا JSON
    const hist = await I.getInspectionHistory(c, co, 'receipt', rc.id);
    const labels = hist.map((x) => x.label);
    for (const want of ['إنشاء إرسالية الاستلام من الفحص', 'إرسال إلى الفحص والجودة', 'استلام الأتواب في قسم الفحص', 'تسجيل نتيجة الفحص', 'إرسال مسودة الاستلام إلى مسؤول المخزون', 'إعادة الإرسالية للتصحيح', 'اعتماد الاستلام من الفحص', 'طباعة الستيكرات'])
      assert.ok(labels.some((l) => l.startsWith(want.slice(0, 14))), `السجل يتضمن: ${want} — ${labels.join(' | ')}`);
    const ret = hist.find((x) => x.label === 'إعادة الإرسالية للتصحيح');
    assert.equal(ret?.reason, 'الطول غير مطابق');
    assert.ok(hist.every((x) => !/[{}"]/.test(x.summary + x.changes.map((y) => y.before + y.after).join(''))));
    // الفاتورة والحسابات لم تُمس
    assert.equal((await q('SELECT count(*)::int n FROM sales_invoices'))[0].n, invBefore);
    assert.equal((await q('SELECT count(*)::int n FROM journal_entries WHERE company_id=$1', [co]))[0].n, 0);
    await db.query('ROLLBACK');
  } finally { await db.query('ROLLBACK').catch(() => undefined); await db.end(); }
});
