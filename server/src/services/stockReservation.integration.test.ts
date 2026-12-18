import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('stock reservations: standalone/order-linked, add/remove rolls, double-booking protection, over-order, cancel, search & legacy rows', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href, connectionTimeoutMillis: 3000 });
  await db.connect();
  try {
    await db.query('BEGIN');
    const schema = 'sr_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const f of (await readdir(dir)).filter((x) => x.endsWith('.sql')).sort()) await db.query(await readFile(new URL(f, dir), 'utf8'));
    const svc = await import('./stockReservationService.js');
    const { createDraftSalesInvoiceForRolls } = await import('./draftSaleFromRollsService.js');
    const client = db as unknown as import('pg').PoolClient;
    const q = async (s: string, p: unknown[] = []) => (await db.query(s, p)).rows;
    const co = randomUUID(), co2 = randomUUID(), user = randomUUID(), cust = randomUUID(), cust2 = randomUUID(), wh = randomUUID(), item = randomUUID(), color = randomUUID();
    await q("INSERT INTO companies(id,code,name,default_currency_code) VALUES ($1,'T1','تركيا','TRY'),($2,'T2','آخر','TRY')", [co, co2]);
    await q("INSERT INTO users(id,company_id,username,password_hash,full_name) VALUES ($1,$2,'u','x','موظف مخزن')", [user, co]);
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل أ'),($3,$2,'C2','عميل ب')", [cust, co, cust2]);
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W','مستودع')", [wh, co]);
    await q("INSERT INTO fabric_items(id,company_id,internal_code,name) VALUES ($1,$2,'D100','POPLIN')", [item, co]);
    const kgItem = randomUUID(); // توب الوزن لخامة بالكيلو بنفس الكود (وحدة الحجز من تعريف الخامة)
    await q("INSERT INTO fabric_items(id,company_id,internal_code,name,unit) VALUES ($1,$2,'D100K','POPLIN','kg')", [kgItem, co]);
    await q("INSERT INTO fabric_colors(id,color_code,name_ar) VALUES ($1,'RED1','أحمر')", [color]);
    const roll = async (bc: string, len: number, basis = 'LENGTH', kg: number | null = null) =>
      (await q("INSERT INTO fabric_rolls(company_id,barcode,item_id,color_id,warehouse_id,length_m,actual_weight_kg,entry_basis,status,batch_no) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'AVAILABLE','LOT7') RETURNING id", [co, bc, basis === 'WEIGHT' ? kgItem : item, color, wh, len, kg, basis]))[0].id as string;
    const r = { a: await roll('B1', 100), b: await roll('B2', 100), c: await roll('B3', 100), d: await roll('B4', 100), k: await roll('B5', 40, 'WEIGHT', 24.5), legacy: await roll('B6', 60) };
    // الفشل في المسار الحقيقي يتراجع بكل المعاملة؛ نحاكيه بنقطة حفظ
    const rej = async (fn: Promise<unknown> | (() => Promise<unknown>), re: RegExp) => { await q('SAVEPOINT s'); try { await assert.rejects(typeof fn === 'function' ? fn() : fn, re); } finally { await q('ROLLBACK TO SAVEPOINT s'); } };
    const status = async (id: string) => (await q('SELECT status FROM fabric_rolls WHERE id=$1', [id]))[0].status as string;
    const order = (await q("INSERT INTO customer_orders(company_id,order_no,customer_id,status,created_by_user_id) VALUES ($1,'1',$2,'pending_supply',$3) RETURNING id", [co, cust, user]))[0].id as string;
    const line = (await q("INSERT INTO customer_order_lines(company_id,order_id,line_no,material_name,length,unit_type) VALUES ($1,$2,1,'POPLIN',250,'meter') RETURNING id", [co, order]))[0].id as string;

    // 1) حجز مستقل دون أوردر: الأتواب تصير RESERVED وتختفي من المتاح
    const s1 = await svc.createReservation(client, co, user, { customerId: cust, rollIds: [r.a, r.b], confirm: true, allowOverOrder: false });
    assert.match(s1.reservationNo, /^RS-?\d+/);
    assert.equal(s1.status, 'RESERVED');
    assert.equal(await status(r.a), 'RESERVED');
    const owner = (await q("SELECT reference_type FROM inventory_roll_reservations WHERE roll_id=$1 AND released_at IS NULL", [r.a]))[0];
    assert.equal(owner.reference_type, 'STOCK_RESERVATION');

    // 9/10) منع الحجز المكرر وبيع التوب المحجوز في مسودة مستقلة
    await rej(()=>svc.createReservation(client, co, user, { customerId: cust2, rollIds: [r.a], confirm: true, allowOverOrder: false }), /محجوز|غير متاح/);
    await rej(()=>createDraftSalesInvoiceForRolls(client, co, user, { customerId: cust2, rolls: [{ rollId: r.a }], notes: 'x' }), /غير متاح/);
    // الفشل لا يترك حجزاً جزئياً (savepoint يحاكي ROLLBACK للمعاملة)
    assert.equal((await q("SELECT count(*)::int n FROM inventory_roll_reservations WHERE roll_id=$1 AND released_at IS NULL", [r.a]))[0].n, 1);

    // 2/6) حجز مرتبط بأوردر + ملخص الكميات (المطلوب 250، محجوز 100)
    const s2 = await svc.createReservation(client, co, user, { customerId: cust, customerOrderId: order, rollIds: [r.c], confirm: true, allowOverOrder: false });
    let sum = await svc.getOrderReservationSummary(client, co, order);
    assert.equal(sum.ordered.meters, 250);
    assert.equal(sum.reserved.meters, 100);
    assert.equal(sum.remaining.meters, 150);
    assert.equal(sum.reservations.length, 1);
    // أوردر عميل آخر مرفوض
    await rej(()=>svc.createReservation(client, co, user, { customerId: cust2, customerOrderId: order, rollIds: [], confirm: false, allowOverOrder: false }), /عميلاً آخر/);

    // 4) ربط حجز سابق بأوردر لاحقاً + 5) حجوزات متعددة لنفس الأوردر
    await svc.linkOrder(client, co, user, s1.id, order, true);
    sum = await svc.getOrderReservationSummary(client, co, order);
    assert.equal(sum.reserved.meters, 300);
    assert.equal(sum.over.meters, true, 'المحجوز 300 > المطلوب 250');
    // 20) لا عدّ مزدوج: حجز سطر أوردر بالآلية القديمة لا يتكرر مع الترويسة (أتواب مختلفة)
    await q("INSERT INTO inventory_roll_reservations(company_id,roll_id,reference_type,reference_id,reference_no) VALUES ($1,$2,'CUSTOMER_ORDER_LINE',$3,'1')", [co, r.legacy, line]);
    await q("UPDATE fabric_rolls SET status='RESERVED' WHERE id=$1", [r.legacy]);
    sum = await svc.getOrderReservationSummary(client, co, order);
    assert.equal(sum.reserved.meters, 360);
    await svc.linkOrder(client, co, user, s1.id, null);
    assert.equal((await svc.getOrderReservationSummary(client, co, order)).reserved.meters, 160);
    await q("DELETE FROM inventory_roll_reservations WHERE roll_id=$1", [r.legacy]);
    await q("UPDATE fabric_rolls SET status='AVAILABLE' WHERE id=$1", [r.legacy]);

    // تجاوز الأوردر يُرفض دون تصريح (المعاملة كلها تتراجع في المسار الحقيقي) ويُقبل بتصريح
    await q('SAVEPOINT ov');
    await assert.rejects(svc.linkOrder(client, co, user, s1.id, order, false), /تتجاوز/);
    await q('ROLLBACK TO SAVEPOINT ov');
    const ov = await svc.linkOrder(client, co, user, s1.id, order, true);
    assert.equal(ov.overOrder, true);
    await svc.linkOrder(client, co, user, s1.id, null);

    // 7/8) إضافة أتواب ثم إزالة محددة فقط وتحريرها
    await svc.addRolls(client, co, user, s1.id, [r.d]);
    assert.equal(await status(r.d), 'RESERVED');
    await svc.removeRolls(client, co, user, s1.id, [r.b]);
    assert.equal(await status(r.b), 'AVAILABLE');
    assert.equal(await status(r.a), 'RESERVED');
    assert.equal(await status(r.d), 'RESERVED');
    await assert.rejects(svc.removeRolls(client, co, user, s1.id, [r.b]), /ليس ضمن/);

    // توب الوزن يُحسب بالكيلو لا بالأمتار
    await svc.addRolls(client, co, user, s1.id, [r.k]);
    let det = await svc.getReservationDetail(client, co, s1.id, { events: true });
    assert.equal(det.totals.rolls, 3);
    assert.equal(det.totals.meters, 200);
    assert.equal(det.totals.kg, 24.5);
    assert.deepEqual(det.rolls.filter((x) => !x.removed).map((x) => x.seq), [1, 3, 4], 'الترقيم التسلسلي يبقى ثابتاً بعد الإزالة');
    assert.ok(det.events!.some((e: any) => e.event_type === 'ROLLS_REMOVED'));

    // 21/22) البحث بالباركود/اللوط/اللون/رقم الأوردر/اسم العميل + الملخص يتبع الفلاتر
    const find = async (f: object) => (await svc.listReservations(client, co, f)).items.filter((i) => i.kind === 'RESERVATION').map((i) => i.id);
    assert.deepEqual(await find({ search: 'B4' }), [s1.id]);
    assert.deepEqual((await find({ search: 'LOT7', customerId: cust })).sort(), [s2.id, s1.id].sort());
    assert.ok((await find({ search: 'أحمر' })).includes(s2.id));
    assert.deepEqual(await find({ search: 'عميل ب' }), []);
    assert.deepEqual(await find({ orderLinked: true }), [s2.id]);
    assert.deepEqual(await find({ orderLinked: false }), [s1.id]);
    const filtered = await svc.listReservations(client, co, { orderLinked: true });
    assert.equal(filtered.summary.activeCount, filtered.items.length);

    // الحجوزات القديمة تظهر كما هي (مسودة بيع حاجزة)
    const legacyInv = await createDraftSalesInvoiceForRolls(client, co, user, { customerId: cust2, rolls: [{ rollId: r.legacy }], notes: 'قديم' });
    const all = await svc.listReservations(client, co, {});
    const leg = all.items.find((i) => i.kind === 'DRAFT_SALE' && i.id === legacyInv.id);
    assert.ok(leg, 'مسودة البيع الحاجزة تظهر في الشاشة');
    assert.equal(leg!.no, legacyInv.invoiceNo, 'رقمها لم يتغير');

    // تمديد
    await svc.extendReservation(client, co, user, s1.id, '2099-01-01', 'العميل لم يؤكد');
    await assert.rejects(svc.extendReservation(client, co, user, s1.id, '2000-01-01'), /الماضي/);

    // 18) إلغاء الحجز يحرر غير المباع ويُبقي السجل
    const c = await svc.cancelReservation(client, co, user, s1.id, 'العميل ألغى');
    assert.equal(c.released, 3);
    for (const id of [r.a, r.d, r.k]) assert.equal(await status(id), 'AVAILABLE');
    det = await svc.getReservationDetail(client, co, s1.id, { events: true });
    assert.equal(det.header.status, 'CANCELLED');
    assert.ok(det.events!.some((e: any) => e.event_type === 'CANCELLED'));
    await assert.rejects(svc.addRolls(client, co, user, s1.id, [r.a]), /هذه الحالة/);
    // الأتواب المحررة تُحجز لغيرها
    await svc.createReservation(client, co, user, { customerId: cust2, rollIds: [r.a], confirm: false, allowOverOrder: false });

    // مسودة تُحذف (تُلغى بسجل) وتحرر أتوابها
    const dr = await svc.createReservation(client, co, user, { customerId: cust, rollIds: [r.b], confirm: false, allowOverOrder: false });
    assert.equal(dr.status, 'DRAFT');
    await svc.cancelReservation(client, co, user, dr.id, 'خطأ إدخال');
    assert.equal(await status(r.b), 'AVAILABLE');
    assert.equal((await q('SELECT count(*)::int n FROM stock_reservations WHERE id=$1', [dr.id]))[0].n, 1, 'لا حذف فعلي للسجل');

    // 6) ربط التوب بسطر الأوردر: مطابقة آلية بالخامة/اللون/الوحدة، عدّ واحد، وربط يدوي مقيَّد بالمطابقة
    const order2 = (await q("INSERT INTO customer_orders(company_id,order_no,customer_id,status,created_by_user_id) VALUES ($1,'2',$2,'pending_supply',$3) RETURNING id", [co, cust, user]))[0].id as string;
    const lnRed = (await q("INSERT INTO customer_order_lines(company_id,order_id,line_no,material_name,roll_no,color_code,length,unit_type) VALUES ($1,$2,1,'POPLIN','D100','RED1',150,'meter') RETURNING id", [co, order2]))[0].id as string;
    const lnKg = (await q("INSERT INTO customer_order_lines(company_id,order_id,line_no,material_name,roll_no,color_code,length,unit_type) VALUES ($1,$2,2,'POPLIN','D100K','RED1',50,'kg') RETURNING id", [co, order2]))[0].id as string;
    const lnOther = (await q("INSERT INTO customer_order_lines(company_id,order_id,line_no,material_name,roll_no,color_code,length,unit_type) VALUES ($1,$2,3,'POPLIN','D100','BLUE9',10,'meter') RETURNING id", [co, order2]))[0].id as string;
    const m1 = await roll('M1', 100), m2 = await roll('M2', 100), kk = await roll('K1', 40, 'WEIGHT', 20);
    const s6 = await svc.createReservation(client, co, user, { customerId: cust, customerOrderId: order2, rollIds: [m1, m2, kk], confirm: true, allowOverOrder: true });
    const d6 = await svc.getReservationDetail(client, co, s6.id);
    assert.equal(d6.rolls.find((x: any) => x.barcode === 'M1')!.orderLineId, lnRed);
    assert.equal(d6.rolls.find((x: any) => x.barcode === 'K1')!.orderLineId, lnKg, 'توب الوزن يذهب لسطر الكيلو فقط');
    const sm = await svc.getOrderReservationSummary(client, co, order2);
    const pl = (id: string) => sm.perLine.find((x: any) => x.id === id)!;
    assert.equal(pl(lnRed).ordered, 150); assert.equal(pl(lnRed).reserved, 200); assert.equal(pl(lnRed).reservedRolls, 2); assert.equal(pl(lnRed).remaining, 0);
    assert.equal(pl(lnKg).unit, 'kg'); assert.equal(pl(lnKg).reserved, 20); assert.equal(pl(lnKg).remaining, 30);
    assert.equal(pl(lnOther).reserved, 0); assert.equal(pl(lnOther).remaining, 10);
    assert.equal(sm.unassigned.rolls, 0);
    await rej(() => svc.assignRollToOrderLine(client, co, user, s6.id, m1, lnOther), /لا يطابق/);
    await rej(() => svc.assignRollToOrderLine(client, co, user, s6.id, m1, lnKg), /لا يطابق/);
    await svc.assignRollToOrderLine(client, co, user, s6.id, m2, null);
    assert.equal((await svc.getOrderReservationSummary(client, co, order2)).unassigned.rolls, 1);
    assert.equal(pl(lnRed).reservedRolls, 2, 'الكائن القديم لم يتغير (لقطة)');
    assert.equal((await svc.getOrderReservationSummary(client, co, order2)).perLine.find((x: any) => x.id === lnRed)!.reservedRolls, 1);

    // عزل الشركات
    assert.equal((await svc.listReservations(client, co2, {})).items.length, 0);
    await assert.rejects(svc.getReservationDetail(client, co2, s2.id), /غير موجود/);
  } finally {
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
