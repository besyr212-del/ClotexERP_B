import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('C-085: منع إلغاء الهالك المعتمد إذا تحرك التوب بعده (حجز، مصنع خارجي، فحص، مستودع آخر، تعطيل، أو بيع المتبقي) مع القفل الذري', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '55483');
  const schema = 'c085_' + randomUUID().replaceAll('-', '');

  const setupClient = new pg.Client({ connectionString: url.href });
  await setupClient.connect();
  try {
    await setupClient.query(`CREATE SCHEMA ${schema}`);
    await setupClient.query(`SET search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
      await setupClient.query(await readFile(new URL(file, dir), 'utf8'));
    }
  } finally {
    await setupClient.end();
  }

  const pool = new pg.Pool({
    connectionString: url.href,
    max: 4,
    options: `-c search_path=${schema},public`,
  });
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  setPoolOverrideForTests(pool as never);

  try {
    const q = async (sql: string, p: unknown[] = []) => (await pool.query(sql, p)).rows;
    const co = randomUUID(), adm = randomUUID(), wh1 = randomUUID(), wh2 = randomUUID(), cust = randomUUID(), itemId = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'SY','فرع تجريبي',true,'USD')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [adm, co]);
    await q("INSERT INTO warehouses(id,company_id,code,name,fabric_stage) VALUES ($1,$3,'W1','مستودع رئيسي','FINISHED'),($2,$3,'W2','مستودع فرعي','FINISHED')", [wh1, wh2, co]);
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل تجريبي')", [cust, co]);
    const rootCat = randomUUID(), subCat = randomUUID();
    await q("INSERT INTO fabric_categories(id,company_id,name,code,fabric_stage,is_active) VALUES ($1,$2,'قطن','ROOT85','FINISHED',true)", [rootCat, co]);
    await q("INSERT INTO fabric_categories(id,company_id,parent_id,name,code,fabric_stage,is_active) VALUES ($1,$2,$3,'قطن','CT-85','FINISHED',true)", [subCat, co, rootCat]);
    await q("INSERT INTO fabric_items(id,company_id,name,internal_code,category_id,unit,fabric_stage,is_active) VALUES ($1,$2,'قطن','CT-85',$3,'meter','FINISHED',true)", [itemId, co, subCat]);

    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(pool as never, co, { planCode: 'FULL', activatedAt: new Date().toISOString(), keySuffix: 'C085' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const token = signAuthToken({ sub: adm, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const headers = { authorization: `Bearer ${token}` };

    const raw = (method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, payload?: unknown) =>
      app.inject({ method, url: path, headers, ...(payload !== undefined ? { payload: payload as never } : {}) });
    const call = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, payload?: unknown) => {
      const r = await raw(method, path, payload);
      assert.ok(r.statusCode >= 200 && r.statusCode < 300, `${method} ${path} (${r.statusCode}): ${r.body}`);
      return r.json();
    };

    let seq = 0;
    const makeRoll = async (len = 50, wt = 12.5) => {
      seq += 1;
      const r = await call('POST', '/api/inventory/rolls', {
        itemId,
        warehouseId: wh1,
        lengthM: len,
        actualWeightKg: wt,
        unitCost: 2,
        currencyCode: 'USD',
        barcode: `W85-${String(seq).padStart(4, '0')}`,
      });
      return r.data.id as string;
    };

    const makeConfirmedWaste = async (lines: Array<{ fabricRollId: string; wasteLengthM?: number }>) => {
      const created = await call('POST', '/api/inventory/waste', {
        warehouseId: wh1,
        wasteType: 'DAMAGE',
        lines: lines.map((l) => ({ fabricRollId: l.fabricRollId, quantity: 1, ...(l.wasteLengthM != null ? { wasteLengthM: l.wasteLengthM } : {}) })),
      });
      const wasteId = created.data.id as string;
      await call('PATCH', `/api/inventory/waste/${wasteId}/confirm`);
      return wasteId;
    };

    const assertWasteUncancelled = async (wasteId: string) => {
      const st = (await q('SELECT status FROM inventory_waste_records WHERE id=$1', [wasteId]))[0].status;
      assert.equal(st, 'CONFIRMED');
      const rev = (await q("SELECT COUNT(*)::int AS c FROM journal_entries WHERE company_id=$1 AND source_type='INVENTORY_WASTE_REVERSAL' AND source_id=$2", [co, wasteId]))[0].c;
      assert.equal(rev, 0);
    };

    // 1) هالك جزئي وهالك كامل لم يتحرك التوب بعدهما: يُلغيان ويعود الطول والوزن والحالة والقيد
    const rPartialOk = await makeRoll(50, 12.5);
    const wPartialOk = await makeConfirmedWaste([{ fabricRollId: rPartialOk, wasteLengthM: 10 }]);
    await call('PATCH', `/api/inventory/waste/${wPartialOk}/cancel`);
    const afterPartialOk = (await q('SELECT status, length_m::float AS l, actual_weight_kg::float AS w FROM fabric_rolls WHERE id=$1', [rPartialOk]))[0];
    assert.equal(afterPartialOk.status, 'AVAILABLE');
    assert.equal(afterPartialOk.l, 50);
    assert.equal(afterPartialOk.w, 12.5);

    const rFullOk = await makeRoll(50, 12.5);
    const wFullOk = await makeConfirmedWaste([{ fabricRollId: rFullOk, wasteLengthM: 50 }]);
    assert.equal((await q('SELECT status FROM fabric_rolls WHERE id=$1', [rFullOk]))[0].status, 'DAMAGED');
    await call('PATCH', `/api/inventory/waste/${wFullOk}/cancel`);
    const afterFullOk = (await q('SELECT status, length_m::float AS l, actual_weight_kg::float AS w FROM fabric_rolls WHERE id=$1', [rFullOk]))[0];
    assert.equal(afterFullOk.status, 'AVAILABLE');
    assert.equal(afterFullOk.l, 50);
    assert.equal(afterFullOk.w, 12.5);

    // 2) حجز بعد هالك جزئي: يُرفض الإلغاء ولا يتغير التوب
    const rReserved = await makeRoll(50, 12.5);
    const wReserved = await makeConfirmedWaste([{ fabricRollId: rReserved, wasteLengthM: 10 }]);
    const { reserveRoll } = await import('../services/rollReservationService.js');
    const cRes = await pool.connect();
    try {
      await cRes.query('BEGIN');
      await reserveRoll(cRes, co, adm, rReserved, { type: 'STOCK_RESERVATION', id: randomUUID(), number: 'RSV-85' });
      await cRes.query('COMMIT');
    } finally {
      cRes.release();
    }
    const resCancelReserved = await raw('PATCH', `/api/inventory/waste/${wReserved}/cancel`);
    assert.equal(resCancelReserved.statusCode, 409, resCancelReserved.body);
    await assertWasteUncancelled(wReserved);
    const stateReserved = (await q('SELECT status, length_m::float AS l FROM fabric_rolls WHERE id=$1', [rReserved]))[0];
    assert.equal(stateReserved.status, 'RESERVED');
    assert.equal(stateReserved.l, 40);

    // 3) إرسال إلى مصنع خارجي (AT_EXTERNAL_JOB): يُرفض الإلغاء
    const rExt = await makeRoll(50, 12.5);
    const wExt = await makeConfirmedWaste([{ fabricRollId: rExt, wasteLengthM: 10 }]);
    await q("UPDATE fabric_rolls SET status='AT_EXTERNAL_JOB' WHERE id=$1", [rExt]);
    const resCancelExt = await raw('PATCH', `/api/inventory/waste/${wExt}/cancel`);
    assert.equal(resCancelExt.statusCode, 409, resCancelExt.body);
    await assertWasteUncancelled(wExt);

    // 4) حجز فحص (inspection_hold_ref): يُرفض الإلغاء
    const rInsp = await makeRoll(50, 12.5);
    const wInsp = await makeConfirmedWaste([{ fabricRollId: rInsp, wasteLengthM: 10 }]);
    await q("UPDATE fabric_rolls SET inspection_hold_ref='INSP-0085', inspection_hold_at=now() WHERE id=$1", [rInsp]);
    const resCancelInsp = await raw('PATCH', `/api/inventory/waste/${wInsp}/cancel`);
    assert.equal(resCancelInsp.statusCode, 409, resCancelInsp.body);
    assert.ok(String(resCancelInsp.json().message).includes('INSP-0085'), resCancelInsp.body);
    await assertWasteUncancelled(wInsp);

    // 5) التوب معطّل (INACTIVE): يُرفض الإلغاء
    const rInact = await makeRoll(50, 12.5);
    const wInact = await makeConfirmedWaste([{ fabricRollId: rInact, wasteLengthM: 10 }]);
    await q("UPDATE fabric_rolls SET status='INACTIVE' WHERE id=$1", [rInact]);
    const resCancelInact = await raw('PATCH', `/api/inventory/waste/${wInact}/cancel`);
    assert.equal(resCancelInact.statusCode, 409, resCancelInact.body);
    await assertWasteUncancelled(wInact);

    // 6) نقل إلى مستودع آخر: يُرفض الإلغاء
    const rMovedWh = await makeRoll(50, 12.5);
    const wMovedWh = await makeConfirmedWaste([{ fabricRollId: rMovedWh, wasteLengthM: 10 }]);
    await q('UPDATE fabric_rolls SET warehouse_id=$2 WHERE id=$1', [rMovedWh, wh2]);
    await q(
      `INSERT INTO inventory_movements (company_id, roll_id, movement_type, from_warehouse_id, to_warehouse_id, old_status, new_status, reference_type, reference_id, reference_no, created_by_user_id)
       VALUES ($1,$2,'TRANSFER_OUT',$3,$4,'AVAILABLE','AVAILABLE','INVENTORY_TRANSFER',$5,'TR-0085',$6)`,
      [co, rMovedWh, wh1, wh2, randomUUID(), adm],
    );
    const resCancelMovedWh = await raw('PATCH', `/api/inventory/waste/${wMovedWh}/cancel`);
    assert.equal(resCancelMovedWh.statusCode, 409, resCancelMovedWh.body);
    await assertWasteUncancelled(wMovedWh);

    // 7) بيع المتبقي بالكامل (40 م) أو بيع جزء منه (قص 15 م): يُرفض الإلغاء في الحالتين
    const rSoldAll = await makeRoll(50, 12.5);
    const wSoldAll = await makeConfirmedWaste([{ fabricRollId: rSoldAll, wasteLengthM: 10 }]);
    await call('POST', '/api/sales-invoices', {
      invoiceNo: 'AUTO', invoiceDate: '2026-12-26', customerId: cust, warehouseId: wh1, currencyCode: 'USD',
      subtotal: 200, discountTotal: 0, taxTotal: 0, totalAmount: 200, paidAmount: 0, remainingAmount: 200, confirm: true,
      lines: [{ fabricRollId: rSoldAll, description: 'قطن', quantity: 40, unit: 'meter', unitPrice: 5, lineTotal: 200 }],
    });
    assert.equal((await q('SELECT status FROM fabric_rolls WHERE id=$1', [rSoldAll]))[0].status, 'SOLD');
    const resCancelSoldAll = await raw('PATCH', `/api/inventory/waste/${wSoldAll}/cancel`);
    assert.equal(resCancelSoldAll.statusCode, 409, resCancelSoldAll.body);
    await assertWasteUncancelled(wSoldAll);
    assert.equal((await q('SELECT status, length_m::float AS l FROM fabric_rolls WHERE id=$1', [rSoldAll]))[0].l, 0);

    const rSoldPart = await makeRoll(50, 12.5);
    const wSoldPart = await makeConfirmedWaste([{ fabricRollId: rSoldPart, wasteLengthM: 10 }]);
    await call('POST', '/api/sales-invoices', {
      invoiceNo: 'AUTO', invoiceDate: '2026-12-26', customerId: cust, warehouseId: wh1, currencyCode: 'USD',
      subtotal: 75, discountTotal: 0, taxTotal: 0, totalAmount: 75, paidAmount: 0, remainingAmount: 75, confirm: true,
      lines: [{ fabricRollId: rSoldPart, cutMeters: 15, description: 'قطن مقصوص', quantity: 15, unit: 'meter', unitPrice: 5, lineTotal: 75 }],
    });
    assert.equal((await q('SELECT status, length_m::float AS l FROM fabric_rolls WHERE id=$1', [rSoldPart]))[0].l, 25);
    const resCancelSoldPart = await raw('PATCH', `/api/inventory/waste/${wSoldPart}/cancel`);
    assert.equal(resCancelSoldPart.statusCode, 409, resCancelSoldPart.body);
    await assertWasteUncancelled(wSoldPart);
    assert.equal((await q('SELECT length_m::float AS l FROM fabric_rolls WHERE id=$1', [rSoldPart]))[0].l, 25);

    // 8) هالك من توبين تحرك أحدهما فقط: يُرفض الإلغاء كله ولا يتغير أي توب
    const rTwoA = await makeRoll(50, 12.5);
    const rTwoB = await makeRoll(50, 12.5);
    const wTwo = await makeConfirmedWaste([
      { fabricRollId: rTwoA, wasteLengthM: 10 },
      { fabricRollId: rTwoB, wasteLengthM: 10 },
    ]);
    await q("UPDATE fabric_rolls SET status='AT_EXTERNAL_JOB' WHERE id=$1", [rTwoB]);
    const resCancelTwo = await raw('PATCH', `/api/inventory/waste/${wTwo}/cancel`);
    assert.equal(resCancelTwo.statusCode, 409, resCancelTwo.body);
    await assertWasteUncancelled(wTwo);
    assert.equal((await q('SELECT length_m::float AS l FROM fabric_rolls WHERE id=$1', [rTwoA]))[0].l, 40, 'التوب الأول لم يتغير');
    assert.equal((await q('SELECT length_m::float AS l FROM fabric_rolls WHERE id=$1', [rTwoB]))[0].l, 40, 'التوب الثاني لم يتغير');

    // 9) إلغاء مزدوج بالتوازي: ينجح طلب واحد فقط وتعود الكمية مرة واحدة
    const rRace = await makeRoll(50, 12.5);
    const wRace = await makeConfirmedWaste([{ fabricRollId: rRace, wasteLengthM: 10 }]);
    const [race1, race2] = await Promise.all([
      raw('PATCH', `/api/inventory/waste/${wRace}/cancel`),
      raw('PATCH', `/api/inventory/waste/${wRace}/cancel`),
    ]);
    const codes = [race1.statusCode, race2.statusCode].sort();
    assert.equal(codes[0], 200, `race1=${race1.body}, race2=${race2.body}`);
    assert.ok(codes[1] === 400 || codes[1] === 409, `Expected second cancel rejected, got ${codes[1]}`);
    assert.equal((await q('SELECT length_m::float AS l FROM fabric_rolls WHERE id=$1', [rRace]))[0].l, 50);
    assert.equal(
      (await q("SELECT COUNT(*)::int AS c FROM journal_entries WHERE company_id=$1 AND source_type='INVENTORY_WASTE_REVERSAL' AND source_id=$2", [co, wRace]))[0].c,
      1,
    );
  } finally {
    setPoolOverrideForTests(null);
    await pool.end();
  }
});
