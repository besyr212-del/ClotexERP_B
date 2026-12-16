import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('stock reservation workflow: send to accounting, one linked draft, rolls stay reserved, send-back/resend, partial & full sale, notifications', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href, connectionTimeoutMillis: 3000 });
  await db.connect();
  try {
    await db.query('BEGIN');
    const schema = 'sw_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const f of (await readdir(dir)).filter((x) => x.endsWith('.sql')).sort()) await db.query(await readFile(new URL(f, dir), 'utf8'));
    const svc = await import('./stockReservationService.js');
    const { createDraftSalesInvoiceForRolls } = await import('./draftSaleFromRollsService.js');
    const { confirmSalesInvoice, voidSalesInvoice } = await import('./salesInvoiceService.js');
    const client = db as unknown as import('pg').PoolClient;
    const q = async (s: string, p: unknown[] = []) => (await db.query(s, p)).rows;
    const co = randomUUID(), wk = randomUUID(), acc = randomUUID(), cust = randomUUID(), wh = randomUUID(), item = randomUUID();
    await q("INSERT INTO companies(id,code,name,default_currency_code) VALUES ($1,'T1','تركيا','TRY')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,full_name) VALUES ($1,$3,'wk','x','warehouse','موظف مخزن'),($2,$3,'ac','x','accountant','محاسب')", [wk, acc, co]);
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل أ')", [cust, co]);
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W','مستودع')", [wh, co]);
    await q("INSERT INTO fabric_items(id,company_id,internal_code,name) VALUES ($1,$2,'D1','POPLIN')", [item, co]);
    const roll = async (bc: string) => (await q("INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,status) VALUES ($1,$2,$3,$4,50,'AVAILABLE') RETURNING id", [co, bc, item, wh]))[0].id as string;
    const [a, b, c, d] = [await roll('W1'), await roll('W2'), await roll('W3'), await roll('W4')];
    const status = async (id: string) => (await q('SELECT status FROM fabric_rolls WHERE id=$1', [id]))[0].status as string;
    const price = async (invoiceId: string) => {
      await q("UPDATE sales_invoice_lines SET unit_price=10,line_total=quantity*10 WHERE invoice_id=$1", [invoiceId]);
      await q("UPDATE sales_invoices SET subtotal=(SELECT SUM(line_total) FROM sales_invoice_lines WHERE invoice_id=$1),total_amount=(SELECT SUM(line_total) FROM sales_invoice_lines WHERE invoice_id=$1),remaining_amount=(SELECT SUM(line_total) FROM sales_invoice_lines WHERE invoice_id=$1) WHERE id=$1", [invoiceId]);
    };

    const r = await svc.createReservation(client, co, wk, { customerId: cust, rollIds: [a, b, c], confirm: true, allowOverOrder: false });
    // قبل الإرسال لا تظهر في طابور المحاسب ولا إشعار له
    assert.equal((await svc.listReservations(client, co, { statuses: ['PENDING_PRICING', 'IN_PROCESS'] })).items.length, 0);
    assert.equal((await svc.listNotifications(client, co, acc, true)).items.length, 0);

    // 12) الإرسال: مسودة واحدة مرتبطة، الأتواب تبقى محجوزة، إشعار للمحاسب
    const s1 = await svc.sendToAccounting(client, co, wk, r.id);
    assert.ok(s1.invoiceId);
    for (const id of [a, b, c]) assert.equal(await status(id), 'RESERVED');
    const again = await svc.sendToAccounting(client, co, wk, r.id).catch((e) => e);
    assert.match(String(again.message), /هذه الحالة/, 'لا إرسال مكرر');
    assert.equal((await q("SELECT count(*)::int n FROM sales_invoices WHERE stock_reservation_id=$1", [r.id]))[0].n, 1);
    assert.equal((await svc.listReservations(client, co, { pendingAccounting: true })).items[0].status, 'PENDING_PRICING');
    const n1 = await svc.listNotifications(client, co, acc, true);
    assert.equal(n1.unread, 1);
    assert.equal((await svc.listNotifications(client, co, wk, false)).items.length, 0, 'إشعار المحاسبة لا يصل للمخزن');
    await svc.markNotificationRead(client, co, acc, n1.items[0].id);
    assert.equal((await svc.listNotifications(client, co, acc, true)).unread, 0);

    // 10/15) أثناء التسعير: منع تعديل المخزن، ومنع بيع التوب في فاتورة مستقلة، والحجز مستمر
    await assert.rejects(svc.removeRolls(client, co, wk, r.id, [a]), /هذه الحالة/);
    await q('SAVEPOINT x');
    await assert.rejects(createDraftSalesInvoiceForRolls(client, co, acc, { customerId: cust, rolls: [{ rollId: a }], notes: 'x' }), /غير متاح/);
    await q('ROLLBACK TO SAVEPOINT x');
    await svc.startProcessing(client, co, acc, r.id);
    assert.equal((await svc.getReservationDetail(client, co, r.id)).header.status, 'IN_PROCESS');
    await svc.addNote(client, co, acc, r.id, 'السعر بانتظار موافقة المدير');
    await price(s1.invoiceId!);
    await q("UPDATE sales_invoices SET notes='ملاحظة المحاسب', currency_code='USD' WHERE id=$1", [s1.invoiceId]);

    // 14) إعادة للمخزن: الأتواب محجوزة، مسودة الفاتورة تبقى بأسعارها (لا حذف ولا تكرار)، إشعار لموظف المخزن
    await svc.sendBackToWarehouse(client, co, acc, r.id, 'الكمية ناقصة توب');
    for (const id of [a, b, c]) assert.equal(await status(id), 'RESERVED');
    let det = await svc.getReservationDetail(client, co, r.id, { events: true });
    assert.equal(det.header.status, 'RETURNED');
    assert.equal(det.header.invoiceId, s1.invoiceId, 'المسودة تبقى مرتبطة');
    assert.equal((await q('SELECT count(*)::int n FROM sales_invoices WHERE id=$1', [s1.invoiceId]))[0].n, 1);
    assert.ok(det.notes.some((n: any) => /الكمية ناقصة/.test(n.body)));
    assert.equal((await svc.listNotifications(client, co, wk, false)).items[0].kind, 'RETURNED');
    // المخزن يزيل توباً ويضيف آخر: المسودة تتبع، الأسعار تبقى، الجديد بلا سعر مع سعر مقترح
    await svc.removeRolls(client, co, wk, r.id, [c]);
    assert.equal(await status(c), 'AVAILABLE');
    const inv = (await q('SELECT subtotal::float st,total_amount::float tt,notes,currency_code FROM sales_invoices WHERE id=$1', [s1.invoiceId]))[0];
    assert.equal(inv.tt, 1000, 'إجمالي مُعاد حسابه بعد إزالة سطر');
    assert.equal(inv.notes, 'ملاحظة المحاسب'); assert.equal(inv.currency_code, 'USD');
    await svc.addRolls(client, co, wk, r.id, [d]);
    const ln = (await q("SELECT unit_price::float p, metadata FROM sales_invoice_lines WHERE invoice_id=$1 AND fabric_roll_id=$2", [s1.invoiceId, d]))[0];
    assert.equal(ln.p, 0, 'السطر الجديد يحتاج تسعيراً');
    assert.equal(ln.metadata.suggestedUnitPrice, 10, 'سعر مقترح فقط');
    assert.equal((await q("SELECT count(*)::int n FROM sales_invoice_lines WHERE invoice_id=$1 AND unit_price=10", [s1.invoiceId]))[0].n, 2, 'الأسطر غير المتغيرة تحتفظ بسعرها');
    const s2 = await svc.sendToAccounting(client, co, wk, r.id);
    assert.equal(s2.invoiceId, s1.invoiceId, 'نفس المسودة لا نسخة جديدة');
    assert.equal((await q("SELECT count(*)::int n FROM sales_invoices WHERE stock_reservation_id=$1", [r.id]))[0].n, 1);
    assert.equal((await q('SELECT count(*)::int n FROM sales_invoice_lines WHERE invoice_id=$1', [s2.invoiceId]))[0].n, 3);
    det = await svc.getReservationDetail(client, co, r.id, { events: true });
    assert.ok(det.notes.some((n: any) => /تعديلات المخزن/.test(n.body) && /W3/.test(n.body) && /W4/.test(n.body)), 'ملخص تغييرات المخزن للمحاسب');
    assert.ok((await svc.listNotifications(client, co, acc, true)).items[0].detail?.includes('تعديلات المخزن'));

    // 17) بيع جزئي: اعتماد الفاتورة لتوب واحد فقط يُبقي الآخر محجوزاً
    await q('DELETE FROM sales_invoice_lines WHERE invoice_id=$1 AND fabric_roll_id = ANY($2::uuid[])', [s2.invoiceId, [b, d]]);
    await price(s2.invoiceId!);
    await confirmSalesInvoice(client, co, acc, s2.invoiceId!);
    assert.equal(await status(a), 'SOLD');
    assert.equal(await status(b), 'RESERVED', 'التوب غير المباع يبقى محجوزاً');
    det = await svc.getReservationDetail(client, co, r.id, { events: true });
    assert.equal(det.header.status, 'PARTIALLY_SOLD');
    assert.equal(det.rolls.find((x) => x.barcode === 'W1')!.sold, true);
    assert.ok(det.events!.some((e: any) => e.event_type === 'INVOICE_APPROVED'));
    assert.equal((await svc.listNotifications(client, co, wk, false)).items[0].kind, 'SOLD');
    // 19) لا خصم مكرر: توب واحد مباع = حركة بيع واحدة
    assert.equal((await q("SELECT count(*)::int n FROM inventory_movements WHERE roll_id=$1 AND movement_type='SALE'", [a]))[0].n, 1);

    // 16) إرسال المتبقي ثم اعتماد → محول بالكامل
    const s3 = await svc.sendToAccounting(client, co, wk, r.id);
    assert.notEqual(s3.invoiceId, s2.invoiceId);
    await price(s3.invoiceId!);
    await confirmSalesInvoice(client, co, acc, s3.invoiceId!);
    assert.equal(await status(b), 'SOLD'); assert.equal(await status(d), 'SOLD');
    det = await svc.getReservationDetail(client, co, r.id);
    assert.equal(det.header.status, 'SOLD');
    await assert.rejects(svc.cancelReservation(client, co, wk, r.id, 'x'), /منتهٍ/);
    // المبيع يُحتسب في الأوردر لا كمحجوز
    const fin = await svc.getInvoiceFinance(client, co, s3.invoiceId!);
    assert.equal(fin!.status, 'CONFIRMED');

    // 5) إلغاء فاتورة مؤكدة مرتبطة بالحجز: الأتواب تعود للحجز (الحي) ويُحدَّث حالته
    await voidSalesInvoice(client, co, acc, s3.invoiceId!);
    for (const id of [b, d]) assert.equal(await status(id), 'RESERVED', 'التوب يعود محجوزاً لحجزه');
    assert.equal((await q("SELECT count(*)::int n FROM inventory_roll_reservations WHERE reference_type='STOCK_RESERVATION' AND reference_id=$1 AND released_at IS NULL", [r.id]))[0].n, 2);
    det = await svc.getReservationDetail(client, co, r.id, { events: true });
    assert.equal(det.header.status, 'PARTIALLY_SOLD');
    assert.equal(det.rolls.find((x: any) => x.barcode === 'W2')!.sold, false);
    assert.equal(det.rolls.find((x: any) => x.barcode === 'W1')!.sold, true);
    assert.ok(det.events!.some((e: any) => e.event_type === 'INVOICE_VOIDED'));
    assert.equal((await q("SELECT count(*)::int n FROM inventory_movements WHERE roll_id=$1 AND movement_type='RETURN'", [b]))[0].n, 1);
    const s4 = await svc.sendToAccounting(client, co, wk, r.id);
    assert.notEqual(s4.invoiceId, s3.invoiceId);

    // 4) إلغاء حجز مرتبط بمسودة: تحذير + موافقة المحاسبة + عملية واحدة تلغي المسودة وتحرر الأتواب
    const e1 = await roll('W5');
    const r2 = await svc.createReservation(client, co, wk, { customerId: cust, rollIds: [e1], confirm: true, allowOverOrder: false });
    const sx = await svc.sendToAccounting(client, co, wk, r2.id);
    await q('SAVEPOINT c1');
    const noAcc = await svc.cancelReservation(client, co, wk, r2.id, 'ألغى العميل', { cancelDraftInvoice: true }).catch((e) => e);
    assert.equal(noAcc.code, 'ACCOUNTING_APPROVAL');
    await q('ROLLBACK TO SAVEPOINT c1'); await q('SAVEPOINT c2');
    const noFlag = await svc.cancelReservation(client, co, acc, r2.id, 'ألغى العميل', { canAccount: true }).catch((e) => e);
    assert.equal(noFlag.code, 'DRAFT_INVOICE_LINKED');
    await q('ROLLBACK TO SAVEPOINT c2');
    await svc.requestCancellation(client, co, wk, r2.id, 'العميل ألغى');
    assert.equal((await svc.listNotifications(client, co, acc, true)).items[0].kind, 'CANCEL_REQUEST');
    const done = await svc.cancelReservation(client, co, acc, r2.id, 'ألغى العميل', { cancelDraftInvoice: true, canAccount: true });
    assert.equal(done.cancelledDraftInvoice != null, true);
    assert.equal((await q('SELECT document_status FROM sales_invoices WHERE id=$1', [sx.invoiceId]))[0]?.document_status, 'VOIDED', 'المسودة تبقى مستنداً ملغى لا تُحذف');
    assert.equal(await status(e1), 'AVAILABLE');
    assert.equal((await q("SELECT count(*)::int n FROM inventory_roll_reservations WHERE roll_id=$1 AND released_at IS NULL", [e1]))[0].n, 0);
    det = await svc.getReservationDetail(client, co, r2.id, { events: true });
    assert.equal(det.header.status, 'CANCELLED');
    assert.ok(det.events!.some((x: any) => x.event_type === 'CANCELLED' && x.details.cancelledDraftInvoice));
    assert.equal((await svc.listNotifications(client, co, wk, false)).items[0].kind, 'CANCELLED');

    // 1) حجز قديم (مسودة بيع حاجزة): معاينة ثم تحويل لحجز مُدار بلا نسخ ولا تغيير رقم المسودة
    const g1 = await roll('W7'), g2 = await roll('W8');
    const legacyDraft = await createDraftSalesInvoiceForRolls(client, co, wk, { customerId: cust, rolls: [{ rollId: g1 }, { rollId: g2 }], notes: 'قديم' });
    const ld = await svc.getLegacyDetail(client, co, 'DRAFT_SALE', legacyDraft.id);
    assert.equal(ld.rolls.length, 2); assert.equal(ld.header.reservationNo, legacyDraft.invoiceNo);
    assert.equal((await svc.listReservations(client, co, { kind: 'DRAFT_SALE' })).items.some((x: any) => x.id === legacyDraft.id), true);
    const ad = await svc.adoptDraftSale(client, co, wk, legacyDraft.id);
    assert.equal(ad.invoiceNo, legacyDraft.invoiceNo, 'رقم المسودة الأصلي لا يتغير');
    assert.equal((await q("SELECT count(*)::int n FROM sales_invoices WHERE id=$1", [legacyDraft.id]))[0].n, 1, 'لا نسخ');
    assert.equal((await q("SELECT count(*)::int n FROM inventory_roll_reservations WHERE roll_id = ANY($1::uuid[]) AND released_at IS NULL", [[g1, g2]]))[0].n, 2, 'لا فجوة ولا تكرار في القفل');
    assert.equal((await svc.listReservations(client, co, { kind: 'DRAFT_SALE' })).items.some((x: any) => x.id === legacyDraft.id), false, 'لم تعد قديمة');
    await assert.rejects(svc.adoptDraftSale(client, co, wk, legacyDraft.id), /بالفعل/);
    const ad2 = await svc.getReservationDetail(client, co, ad.id, { events: true });
    assert.equal(ad2.header.invoiceId, legacyDraft.id); assert.equal(ad2.header.externalRef, legacyDraft.invoiceNo);
    await svc.removeRolls(client, co, wk, ad.id, [g2]);
    assert.equal(await status(g2), 'AVAILABLE');
    assert.equal((await q('SELECT count(*)::int n FROM sales_invoice_lines WHERE invoice_id=$1', [legacyDraft.id]))[0].n, 1, 'السطر يتبع الحجز');
    const adSend = await svc.sendToAccounting(client, co, wk, ad.id);
    assert.equal(adSend.invoiceId, legacyDraft.id);

    // 2) التوفر الموحّد: الفعلي = المحجوز + المتاح، ويطابق حالات الأتواب مباشرة
    const { getAvailability } = await import('./inventoryAvailabilityService.js');
    const av = await getAvailability(client, co, { itemId: item });
    const direct = (await q("SELECT count(*) FILTER (WHERE status='AVAILABLE')::int a, count(*) FILTER (WHERE status='RESERVED')::int r, COALESCE(SUM(length_m) FILTER (WHERE status='RESERVED'),0)::float rm FROM fabric_rolls WHERE company_id=$1 AND item_id=$2 AND length_m>0", [co, item]))[0];
    assert.equal(av.rolls.available, direct.a); assert.equal(av.rolls.reserved, direct.r); assert.equal(av.meters.reserved, direct.rm);
    assert.equal(av.rolls.physical, av.rolls.available + av.rolls.reserved);
    assert.equal(av.reservedBy.reservation + av.reservedBy.draftSale + av.reservedBy.order, av.rolls.reserved, 'كل محجوز له مالك واحد');
    const grouped = await getAvailability(client, co, { groupBy: 'item_color' });
    assert.equal((grouped as any[]).reduce((n, x) => n + x.rolls.physical, 0), av.rolls.physical, 'مجموع المجموعات = الإجمالي');

    // 7) إشعار الحجز المتأخر: مرة واحدة لكل تاريخ انتهاء، لا تحرير تلقائي
    const f1 = await roll('W6');
    const r3 = await svc.createReservation(client, co, wk, { customerId: cust, rollIds: [f1], confirm: true, allowOverOrder: false });
    await q("UPDATE stock_reservations SET expires_on=current_date-3 WHERE id=$1", [r3.id]);
    assert.equal(await svc.scanOverdueReservations(client, co, true), 1);
    assert.equal(await svc.scanOverdueReservations(client, co, true), 0, 'لا تكرار/إزعاج');
    const ov = (await svc.listNotifications(client, co, wk, false)).items.find((x: any) => x.kind === 'OVERDUE')!;
    assert.equal(ov.reservationId, r3.id);
    assert.equal(await status(f1), 'RESERVED', 'لا تحرير تلقائي');
    await q("UPDATE stock_reservations SET expires_on=current_date-1 WHERE id=$1", [r3.id]); // بعد تمديد ثم تأخر مجدداً
    assert.equal(await svc.scanOverdueReservations(client, co, true), 1);
    // مسودة جديدة (كما RS000004): تأكيد ← إرسال للمحاسبة ← بدء المعالجة بنفس الأتواب دون إعادة إدخال
    const d9 = await roll('W9');
    const dr = await svc.createReservation(client, co, wk, { customerId: cust, rollIds: [d9], confirm: false, allowOverOrder: false });
    assert.equal((await svc.getReservationDetail(client, co, dr.id)).header.status, 'DRAFT');
    await assert.rejects(svc.sendToAccounting(client, co, wk, dr.id), /أكّد الحجز أولاً/);
    await svc.updateReservation(client, co, wk, dr.id, { confirm: true });
    assert.equal((await svc.getReservationDetail(client, co, dr.id)).header.status, 'RESERVED');
    const ds = await svc.sendToAccounting(client, co, wk, dr.id);
    assert.ok(ds.invoiceId);
    const dl = await q('SELECT fabric_roll_id FROM sales_invoice_lines WHERE invoice_id=$1', [ds.invoiceId]);
    assert.deepEqual(dl.map((x) => x.fabric_roll_id), [d9], 'الأتواب انتقلت للفاتورة تلقائياً');
    assert.equal((await q('SELECT customer_id FROM sales_invoices WHERE id=$1', [ds.invoiceId]))[0].customer_id, cust);
    await assert.rejects(svc.sendToAccounting(client, co, wk, dr.id), /هذه الحالة/);
    assert.equal((await q('SELECT count(*)::int n FROM sales_invoices WHERE stock_reservation_id=$1', [dr.id]))[0].n, 1, 'لا فاتورة مكررة');
    await svc.startProcessing(client, co, acc, dr.id);
    assert.equal((await svc.getReservationDetail(client, co, dr.id)).header.status, 'IN_PROCESS');
    await svc.sendBackToWarehouse(client, co, acc, dr.id, 'تعديل قبل الاعتماد');
    assert.equal((await svc.getReservationDetail(client, co, dr.id)).header.status, 'RETURNED');
    const evs = (await svc.getReservationDetail(client, co, dr.id, { events: true })).events.map((e: { type?: string; eventType?: string }) => e.type ?? e.eventType);
    assert.ok(evs.length >= 4, 'سجل العمليات يغطي كل المراحل');
  } finally {
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
