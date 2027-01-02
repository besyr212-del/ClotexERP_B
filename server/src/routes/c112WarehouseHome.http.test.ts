import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LOCAL_TESTS_OFF, openHrBranches } from '../scripts/testkit/hrBranch.js';

const HOME = '/api/dashboard-layout/warehouse';

test('C-112: لوحة المستودع ضمن مستودعات المستخدم وصلاحياته، وإغلاق طلب الحجز', { skip: LOCAL_TESTS_OFF }, async () => {
  const hr = await openHrBranches();
  try {
    const { q } = hr;
    const b = await hr.branch('TR', 'تركيا', 'TRY');
    const other = await hr.branch('SY', 'سوريا', 'USD');
    const one = async (sql: string, p: unknown[]) => (await q(`${sql} RETURNING id`, p))[0].id as string;
    const w1 = await one("INSERT INTO warehouses(company_id,code,name) VALUES ($1,'W1','أول')", [b.co]);
    const w2 = await one("INSERT INTO warehouses(company_id,code,name) VALUES ($1,'W2','ثاني')", [b.co]);
    const item = await one("INSERT INTO fabric_items(company_id,internal_code,name) VALUES ($1,'M1','قماش')", [b.co]);
    const color = await one("INSERT INTO fabric_colors(company_id,name_ar) VALUES ($1,'أحمر')", [b.co]);
    const roll = (barcode: string, wh: string, len: number, o: { status?: string; basis?: string; created?: string } = {}) =>
      one("INSERT INTO fabric_rolls(company_id,barcode,item_id,color_id,warehouse_id,length_m,status,entry_basis,unit_cost,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,987654,COALESCE($9::timestamptz,now()))",
        [b.co, barcode, item, color, wh, len, o.status ?? 'AVAILABLE', o.basis ?? 'LENGTH', o.created ?? null]);
    const move = (id: string, type: string, was: string | null, now: string | null, x: { from?: string; to?: string; ref?: string } = {}) =>
      q('INSERT INTO inventory_movements(company_id,roll_id,movement_type,old_status,new_status,from_warehouse_id,to_warehouse_id,reference_type,reference_no) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [b.co, id, type, was, now, x.from ?? null, x.to ?? null, x.ref ?? null, x.ref ?? null]);
    const old = '2026-01-01T10:00:00Z';
    await roll('A1', w1, 50); // جديد اليوم
    const a2 = await roll('A2', w1, 30, { status: 'RESERVED', created: old });
    await roll('A3', w1, 12, { basis: 'WEIGHT', created: old });
    await roll('B1', w2, 100, { created: old });
    const sold = await roll('A4', w1, 0, { status: 'SOLD', created: old });
    await move(sold, 'SALE', 'AVAILABLE', 'SOLD', { ref: 'S-1' });
    const piece = await roll('A5', w1, 5); // قطعة قص ليست «دخولاً»
    await move(piece, 'CUT', null, 'AVAILABLE', { ref: 'CUT-1' });
    const moved = await roll('A6', w1, 20, { created: old }); // وصل اليوم من الثاني
    await move(moved, 'TRANSFER_OUT', 'AVAILABLE', 'AVAILABLE', { from: w2, to: w1, ref: 'T-9' });
    await move(moved, 'TRANSFER_IN', 'AVAILABLE', 'AVAILABLE', { from: w2, to: w1, ref: 'T-9' });
    await q("INSERT INTO inventory_transfers(company_id,transfer_no,from_warehouse_id,to_warehouse_id) VALUES ($1,'T1',$2,$2)", [b.co, w2]);
    const session = await one("INSERT INTO stocktake_sessions(company_id,session_no,warehouse_id) VALUES ($1,'J1',$2)", [b.co, w1]);
    await q("INSERT INTO stocktake_scans(session_id,company_id,barcode,roll_id,result) VALUES ($1,$2,'A2',$3,'COUNTED')", [session, b.co, a2]);

    const cust = await one("INSERT INTO customers(company_id,code,name) VALUES ($1,'C','عميل')", [b.co]);
    const order = await one("INSERT INTO customer_orders(company_id,order_no,customer_id,order_date,status) VALUES ($1,'O1',$2,current_date,'pending_supply')", [b.co, cust]);
    const line = await one("INSERT INTO customer_order_lines(company_id,order_id,line_no,material_name,color_name,length,price,unit_type) VALUES ($1,$2,1,'قماش','أحمر',30,987654,'meter')", [b.co, order]);
    const askFor = (user: { id: string }) => one('INSERT INTO order_reservation_requests(company_id,order_id,line_id,qty,requested_by) VALUES ($1,$2,$3,30,$4)', [b.co, order, line, user.id]);
    const reserve = (when: string) => q("INSERT INTO stock_reservation_rolls(company_id,reservation_id,roll_id,seq,order_line_id,added_at) SELECT $1,$2,$3,COALESCE(max(seq),0)+1,$4,now()+$5::interval FROM stock_reservation_rolls WHERE reservation_id=$2", [b.co, res, a2, line, when]);
    const res = await one("INSERT INTO stock_reservations(company_id,reservation_no,customer_id,warehouse_id,status,expires_on) VALUES ($1,'R1',$2,$3,'RESERVED',current_date+3)", [b.co, cust, w1]);
    await q("INSERT INTO stock_reservations(company_id,reservation_no,customer_id,warehouse_id,status,expires_on) VALUES ($1,'R2',$2,$3,'RESERVED',current_date+30),($1,'R3',$2,$4,'RESERVED',current_date+2)", [b.co, cust, w1, w2]);

    const grant = async (name: string, codes: string[], warehouse?: string) => {
      const u = await b.as(name, 'viewer');
      await q("UPDATE users SET perm_mode='CUSTOM' WHERE id=$1", [u.id]);
      for (const c of codes) await q('INSERT INTO user_permission_grants(user_id,company_id,permission_code) VALUES ($1,$2,$3)', [u.id, b.co, c]);
      if (warehouse) await q('INSERT INTO user_warehouses(user_id,company_id,warehouse_id) VALUES ($1,$2,$3)', [u.id, b.co, warehouse]);
      return u;
    };
    const req1 = await askFor(b.admin);

    const a = await b.admin.call('GET', HOME);
    assert.deepEqual(a.stock, { rolls: 6, meters: 205, kg: 12, reserved: { rolls: 1, meters: 30, kg: 0 }, inToday: 1, outToday: 1, cutToday: 0 });
    assert.equal(a.stock.rolls, (await b.admin.call('GET', '/api/stock-reservations/availability')).rolls.physical);
    const screen = async (status: string) => (await b.admin.raw('GET', `/api/inventory/rolls?status=${status}&pageSize=1`)).json().total as number;
    assert.equal(a.stock.rolls, (await screen('AVAILABLE')) + (await screen('RESERVED')), 'كشاشة الأتواب');
    assert.equal(a.warehouses.reduce((n: number, w: any) => n + w.rolls, 0), 6);
    assert.equal(a.waiting.transfers.total, 1);
    assert.equal(a.attention.expiringReservations.total, 2);
    assert.equal(a.attention.withoutLocation.total, 6);
    assert.equal(a.attention.slowStock.total, 2); // A3 وB1: A6 تحرّك اليوم وA2 محجوز
    assert.deepEqual([a.stocktakes[0].expected, a.stocktakes[0].missing, a.stocktakes[0].percent], [5, 4, 20]);
    assert.ok(!JSON.stringify(a).includes('987654'), 'لا سعر ولا تكلفة');

    // مقيّد بالثاني: لا رقم ولا حركة ولا جرد من الأول، عدا طلبات الحجز
    const all = ['p:inventory.rolls.view', 'p:inventory.transfers.view', 'p:inventory.reservations.view', 'p:inventory.reservations.edit', 'p:inventory.warehouses.view', 'p:inventory.movements.view'];
    const keeper = await grant('keeper', all, w2);
    const k = await keeper.call('GET', HOME);
    assert.deepEqual(k.stock, { rolls: 1, meters: 100, kg: 0, reserved: { rolls: 0, meters: 0, kg: 0 }, inToday: 0, outToday: 1, cutToday: 0 }); // خرج منه A6
    assert.deepEqual(k.warehouses.map((w: any) => w.name), ['ثاني']);
    assert.deepEqual(k.stocktakes, []);
    assert.deepEqual(k.movements.map((m: any) => m.no), ['T-9']);
    assert.equal(k.attention.expiringReservations.items[0].no, 'R3');
    assert.equal(k.waiting.reservationRequests.total, 1);
    assert.ok(!('externalLate' in k.attention) && !('inspections' in k.waiting));
    assert.deepEqual([k.actions.scan, k.actions.cut, k.actions.reserve, k.actions.closeRequest], [true, false, false, true]);
    const first = await grant('first', all, w1);
    assert.equal((await first.call('GET', HOME)).stock.inToday, 2); // A1 وA6

    // بلا صلاحية: القسم غائب عن الرد
    const nobody = await grant('nobody', ['p:customers.view']);
    const n = await nobody.call('GET', HOME);
    assert.ok(!('stock' in n) && !('movements' in n) && !('reservationRequests' in n.waiting));
    await (await b.as('hr', 'custom', ['payroll.view'])).refused('GET', HOME, undefined, 403);
    assert.equal((await other.admin.call('GET', HOME)).stock.rolls, 0);

    // DONE: حجز قبل الطلب لا يكفي، وبعده يكفي. من المسارين.
    const close = (id: string) => `/api/stock-reservations/order-requests/${id}/close`;
    await reserve('-1 hour');
    assert.match(await keeper.refused('POST', close(req1), { action: 'DONE' }, 409), /لا يوجد حجز/);
    await b.admin.refused('POST', `/api/customer-orders/reservation-requests/${req1}/close`, { action: 'DONE' }, 409);
    await q('UPDATE stock_reservation_rolls SET removed_at=now() WHERE roll_id=$1', [a2]);
    await reserve('1 hour');
    await nobody.refused('POST', close(req1), { action: 'DONE' }, 403);
    await keeper.call('POST', close(req1), { action: 'DONE' });
    const req2 = await askFor(b.admin);
    await keeper.refused('POST', close(req2), { action: 'REJECT' });
    await other.admin.refused('POST', close(req2), { action: 'REJECT', reason: 'لا' }, 404);
    await keeper.call('POST', close(req2), { action: 'REJECT', reason: 'غير متوفر' });
    assert.equal((await keeper.call('GET', HOME)).waiting.reservationRequests.total, 0);

    // مسودة بيع مربوطة بالبند حجز فعلي أيضاً، والقص المخزني يُعدّ قصاً
    const req3 = await askFor(b.admin);
    const b2 = await roll('B2', w2, 40, { status: 'RESERVED', created: old });
    const inv = await one("INSERT INTO sales_invoices(company_id,invoice_no,customer_id,invoice_date,document_status,currency_code) VALUES ($1,'D1',$2,current_date,'DRAFT','USD')", [b.co, cust]);
    await q('INSERT INTO sales_invoice_lines(company_id,invoice_id,line_no,quantity,unit_price,fabric_roll_id,customer_order_line_id) VALUES ($1,$2,1,40,1,$3,$4)', [b.co, inv, b2, line]);
    await q("UPDATE stock_reservation_rolls SET removed_at=now() WHERE removed_at IS NULL AND roll_id=$1", [a2]);
    await keeper.refused('POST', close(req3), { action: 'DONE' }, 409);
    await q("INSERT INTO inventory_roll_reservations(company_id,roll_id,reference_type,reference_id,reference_no,created_at) VALUES ($1,$2,'DRAFT_SALE',$3,'D1',now()+interval '1 minute')", [b.co, b2, inv]);
    await keeper.call('POST', close(req3), { action: 'DONE' });
    await move(b2, 'CUT', 'AVAILABLE', 'AVAILABLE', { ref: 'STOCK_CUT' });
    assert.equal((await keeper.call('GET', HOME)).stock.cutToday, 1);
  } finally {
    await hr.close();
  }
});
