import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

const SKIP = process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1';

async function runAllMigrations(client: pg.Client): Promise<void> {
  const dir = new URL('../db/migrations/', import.meta.url);
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  for (const file of files) {
    await client.query(await readFile(new URL(file, dir), 'utf8'));
  }
}

function getLocalTestDbUrl(): URL {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1', 'Test DB must be 127.0.0.1');
  assert.equal(url.port, '55483', 'Test DB must be port 55483');
  process.env.DATABASE_URL = url.href;
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'c003-local-test-jwt-secret-32-chars-min';
  return url;
}

test('C-003: cut piece void, return, edit, label, log, report, kg, deferred, dispatch, isolation, and regular partial sale', {
  skip: SKIP,
}, async () => {
  const url = getLocalTestDbUrl();
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'c003_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    await runAllMigrations(db);

    let sp = 0;
    const fakeClient = {
      query: (sql: string, params?: unknown[]) => {
        const t = String(sql).trim().toUpperCase();
        if (t === 'BEGIN' || t.startsWith('BEGIN ')) return db.query(`SAVEPOINT sp${++sp}`);
        if (t === 'COMMIT') return db.query(`RELEASE SAVEPOINT sp${sp--}`);
        if (t === 'ROLLBACK') return db.query(`ROLLBACK TO SAVEPOINT sp${sp--}`);
        return db.query(sql, params);
      },
      release: () => undefined,
      on: () => undefined,
    };
    setPoolOverrideForTests({
      connect: async () => fakeClient,
      query: (sql: string, params?: unknown[]) => db.query(sql, params),
      on: () => undefined,
    });

    const q = async <T = Record<string, unknown>>(sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows as T[];

    const coA = randomUUID(), coB = randomUUID();
    const admA = randomUUID(), whUserA = randomUUID(), noPriceUserA = randomUUID(), admB = randomUUID();
    const wh1 = randomUUID(), wh2 = randomUUID(), whB = randomUUID();
    const cust1 = randomUUID(), cust2 = randomUUID(), custB = randomUUID();
    const cashbox1 = randomUUID();
    const itemM = randomUUID(), itemKg = randomUUID(), itemB = randomUUID();

    await q("INSERT INTO companies(id,code,name,is_active) VALUES ($1,'TR','فرع أ',true),($2,'SY','فرع ب',true)", [coA, coB]);
    await q(
      `INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES
       ($1,$5,'adm_a','x','admin',true),
       ($2,$5,'wh2_a','x','warehouse',true),
       ($3,$5,'noprice_a','x','warehouse',true),
       ($4,$6,'adm_b','x','admin',true)`,
      [admA, whUserA, noPriceUserA, admB, coA, coB],
    );
    await q(
      "INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$4,'W1','مستودع 1'),($2,$4,'W2','مستودع 2'),($3,$5,'WB','مستودع ب')",
      [wh1, wh2, whB, coA, coB],
    );
    await q(
      "INSERT INTO user_warehouses(user_id,warehouse_id,company_id,granted_by) VALUES ($1,$2,$3,$4)",
      [whUserA, wh2, coA, admA],
    );
    await q(
      "INSERT INTO customers(id,company_id,code,name) VALUES ($1,$4,'C1','عميل 1'),($2,$4,'C2','عميل 2'),($3,$5,'CB','عميل ب')",
      [cust1, cust2, custB, coA, coB],
    );
    await q(
      "INSERT INTO cashboxes(id,company_id,code,name,currency_code,is_active) VALUES ($1,$2,'CB1','صندوق دولار','USD',true)",
      [cashbox1, coA],
    );
    await q(
      `INSERT INTO fabric_items(id,company_id,name,internal_code,unit,is_active) VALUES
       ($1,$4,'كتان صيفي','LN-1','meter',true),
       ($2,$4,'قطن كيلو','KG-1','kg',true),
       ($3,$5,'خامة ب','BB-1','meter',true)`,
      [itemM, itemKg, itemB, coA, coB],
    );

    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    for (const co of [coA, coB]) {
      await setCompanyActivationStatus(fakeClient as never, co, {
        planCode: 'FULL',
        activatedAt: new Date().toISOString(),
        keySuffix: 'TEST',
      } as never);
    }

    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const { repairRollStuckAfterVoidedSale } = await import('../services/salesInvoiceService.js');
    const { reportInventoryCuttingEfficiency } = await import('../services/reportServiceMore.js');
    const app = await buildApp();

    const tokA = signAuthToken({ sub: admA, companyId: coA, username: 'adm_a', role: 'admin', permissions: [], isPlatformAdmin: false });
    const tokWh2 = signAuthToken({
      sub: whUserA,
      companyId: coA,
      username: 'wh2_a',
      role: 'warehouse',
      permissions: ['sales.returns', 'sales.returns.view', 'sales.returns.create', 'sales.returns.price', 'inventory.view'],
      isPlatformAdmin: false,
    });
    const tokNoPrice = signAuthToken({
      sub: noPriceUserA,
      companyId: coA,
      username: 'noprice_a',
      role: 'warehouse',
      permissions: ['sales.returns', 'sales.returns.view', 'sales.returns.create', 'inventory.view'],
      isPlatformAdmin: false,
    });
    const tokB = signAuthToken({ sub: admB, companyId: coB, username: 'adm_b', role: 'admin', permissions: [], isPlatformAdmin: false });

    const callAs = (tok: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, payload?: unknown) =>
      app.inject({ method, url: path, headers: { authorization: `Bearer ${tok}` }, payload: payload as never });
    const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, payload?: unknown) =>
      callAs(tokA, method, path, payload);

    const mkRoll = async (opts: { barcode?: string; len: number; weight?: number; item?: string; entryBasis?: 'LENGTH' | 'WEIGHT'; wh?: string; cost?: number }) => {
      const r = await call('POST', '/api/inventory/rolls', {
        itemId: opts.item ?? itemM,
        warehouseId: opts.wh ?? wh1,
        lengthM: opts.len,
        widthCm: 150,
        gsm: 133.33,
        actualWeightKg: opts.weight ?? null,
        entryBasis: opts.entryBasis ?? 'LENGTH',
        unitCost: opts.cost ?? 4,
      });
      assert.equal(r.statusCode, 201, r.body);
      const created = r.json().data as { id: string; barcode: string };
      return created.id;
    };

    const getRoll = async (id: string) =>
      (await q<{ id: string; barcode: string; length_m: string; status: string; actual_weight_kg: string | null; calculated_weight_kg: string | null; entry_basis: string | null }>(
        'SELECT id, barcode, length_m, status, actual_weight_kg, calculated_weight_kg, entry_basis FROM fabric_rolls WHERE id=$1',
        [id],
      ))[0];

    const glDiff = async () => {
      const r = await q<{ diff: string }>(
        `SELECT ROUND(ABS(COALESCE(SUM(jl.debit - jl.credit), 0)), 4)::text AS diff
           FROM journal_lines jl
           JOIN journal_entries je ON je.id = jl.entry_id AND je.company_id = jl.company_id
          WHERE jl.company_id = $1 AND je.status = 'POSTED'`,
        [coA],
      );
      return Number(r[0]?.diff ?? 0);
    };

    // ── 1) Immediate priced cut 15m from 60m (weight 12kg) + cash receipt → void invoice ──
    const orig1 = await mkRoll({ barcode: 'C3-0001', len: 60, weight: 12, cost: 4 });
    const cut1Res = await call('POST', '/api/inventory/rolls/cut', {
      originalRollId: orig1,
      cutLengthM: 15,
      customerId: cust1,
      unitPrice: 10,
      currencyCode: 'USD',
      paidAmount: 50,
      cashboxId: cashbox1,
    });
    assert.equal(cut1Res.statusCode, 201, cut1Res.body);
    const cut1 = cut1Res.json().data as {
      invoice: { id: string; invoiceNo: string };
      originalRoll: { id: string; barcode: string; remainingLengthM: number };
      cutPiece: { id: string; barcode: string; lengthM: number };
      cutLogId: string;
    };
    assert.equal(cut1.originalRoll.remainingLengthM, 45);
    assert.equal(Number((await getRoll(cut1.cutPiece.id)).length_m), 0);
    assert.equal((await getRoll(cut1.cutPiece.id)).status, 'SOLD');

    const void1 = await call('POST', `/api/sales-invoices/${cut1.invoice.id}/void`, {});
    assert.equal(void1.statusCode, 200, void1.body);

    const orig1AfterVoid = await getRoll(orig1);
    const piece1AfterVoid = await getRoll(cut1.cutPiece.id);
    assert.equal(Number(orig1AfterVoid.length_m), 45, 'Original roll must stay at 45m after voiding cut invoice');
    assert.equal(Number(orig1AfterVoid.actual_weight_kg), 9, 'Original roll weight must stay at 9kg');
    assert.equal(orig1AfterVoid.status, 'AVAILABLE');
    assert.equal(Number(piece1AfterVoid.length_m), 15, 'Cut piece must become AVAILABLE with 15m');
    assert.equal(Number(piece1AfterVoid.actual_weight_kg), 3, 'Cut piece weight must be 3kg');
    assert.equal(piece1AfterVoid.status, 'AVAILABLE');
    assert.equal(Number(orig1AfterVoid.length_m) + Number(piece1AfterVoid.length_m), 60, 'Total stock preserved = 60m');

    const orig1VoidMoves = await q<{ n: number }>(
      "SELECT count(*)::int AS n FROM inventory_movements WHERE company_id=$1 AND roll_id=$2 AND reference_type='SALES_INVOICE_VOID'",
      [coA, orig1],
    );
    const piece1VoidMoves = await q<{ n: number; d: string }>(
      "SELECT count(*)::int AS n, COALESCE(SUM(length_delta_m),0)::text AS d FROM inventory_movements WHERE company_id=$1 AND roll_id=$2 AND reference_type='SALES_INVOICE_VOID'",
      [coA, cut1.cutPiece.id],
    );
    assert.equal(orig1VoidMoves[0].n, 0, 'Zero void movements on original roll');
    assert.equal(piece1VoidMoves[0].n, 1, 'Exactly 1 void movement on cut piece');
    assert.equal(Number(piece1VoidMoves[0].d), 15, 'Positive +15m movement on cut piece');
    assert.equal(await glDiff(), 0, 'GL balanced after void');

    // Payment voucher linked to voided cut invoice must be cancelled
    const pv1 = await q<{ status: string }>(
      `SELECT v.status FROM vouchers v JOIN sales_invoices si ON si.payment_voucher_id = v.id WHERE si.id = $1`,
      [cut1.invoice.id],
    );
    assert.equal(pv1[0]?.status, 'CANCELLED', 'Payment voucher cancelled on cut invoice void');

    // Repeat void (idempotency) must fail without doubling stock
    const void1Again = await call('POST', `/api/sales-invoices/${cut1.invoice.id}/void`, {});
    assert.equal(void1Again.statusCode, 400);
    assert.equal(Number((await getRoll(cut1.cutPiece.id)).length_m), 15, 'Repeated void must not double stock');

    // Cut log & cut report must indicate voided invoice
    const logAfterVoid = (await call('GET', `/api/inventory/rolls/cut-log?search=${encodeURIComponent(cut1.cutPiece.barcode)}`)).json().data as Array<Record<string, unknown>>;
    assert.equal(logAfterVoid[0]?.invoice_status, 'VOIDED', 'Cut log must show VOIDED invoice status');
    const cutReportAfterVoid = await reportInventoryCuttingEfficiency(coA, {});
    const repRow1 = cutReportAfterVoid.rows.find((r) => r.cut_barcode === cut1.cutPiece.barcode);
    assert.ok(repRow1 && String(repRow1.cut_status ?? '').includes('ملغاة'), `Cut report must show voided status, got: ${JSON.stringify(repRow1)}`);

    // ── 2) Cut, then sell 5m more & cut 4m more from original, then void first cut invoice ──
    const orig2 = await mkRoll({ barcode: 'C3-0002', len: 60, weight: 12, cost: 4 });
    const cut2a = (await call('POST', '/api/inventory/rolls/cut', {
      originalRollId: orig2, cutLengthM: 15, customerId: cust1, unitPrice: 10, currencyCode: 'USD',
    })).json().data as { invoice: { id: string }; cutPiece: { id: string; barcode: string } };
    // Regular partial sale of 5m from original (45 -> 40)
    const sale2 = await call('POST', '/api/sales-invoices', {
      invoiceNo: 'AUTO', invoiceDate: '2026-12-30', customerId: cust1, warehouseId: wh1, currencyCode: 'USD',
      subtotal: 50, discountTotal: 0, taxTotal: 0, totalAmount: 50, paidAmount: 0, remainingAmount: 50, paymentStatus: 'unpaid',
      confirm: true,
      lines: [{ fabricRollId: orig2, fabricItemId: itemM, warehouseId: wh1, description: 'بيع جزئي', quantity: 5, unit: 'meter', unitPrice: 10, lineTotal: 50 }],
    });
    assert.equal(sale2.statusCode, 201, sale2.body);
    // Second cut of 4m from original (40 -> 36)
    const cut2b = await call('POST', '/api/inventory/rolls/cut', {
      originalRollId: orig2, cutLengthM: 4, customerId: cust2, unitPrice: 10, currencyCode: 'USD',
    });
    assert.equal(cut2b.statusCode, 201, cut2b.body);
    assert.equal(Number((await getRoll(orig2)).length_m), 36);

    const void2a = await call('POST', `/api/sales-invoices/${cut2a.invoice.id}/void`, {});
    assert.equal(void2a.statusCode, 200, void2a.body);
    assert.equal(Number((await getRoll(orig2)).length_m), 36, 'Original roll stays 36m untouched');
    assert.equal(Number((await getRoll(cut2a.cutPiece.id)).length_m), 15, 'First cut piece restored to 15m');
    assert.equal((await getRoll(cut2a.cutPiece.id)).status, 'AVAILABLE');

    // ── 3) Full-roll cut (50m from 50m) → void + repairRollStuckAfterVoidedSale safety ──
    const orig3 = await mkRoll({ barcode: '0030003', len: 50, weight: 10, cost: 4 });
    const orig3Barcode = (await getRoll(orig3)).barcode;
    const cut3 = (await call('POST', '/api/inventory/rolls/cut', {
      originalRollId: orig3, cutLengthM: 50, customerId: cust1, unitPrice: 8, currencyCode: 'USD',
    })).json().data as { invoice: { id: string }; cutPiece: { id: string; barcode: string } };
    assert.equal((await getRoll(orig3)).status, 'SOLD');
    assert.equal(Number((await getRoll(orig3)).length_m), 0);

    const void3 = await call('POST', `/api/sales-invoices/${cut3.invoice.id}/void`, {});
    assert.equal(void3.statusCode, 200, void3.body);
    assert.equal((await getRoll(orig3)).status, 'SOLD', 'Full-cut original stays SOLD');
    assert.equal(Number((await getRoll(orig3)).length_m), 0, 'Full-cut original stays 0m');
    assert.equal((await getRoll(cut3.cutPiece.id)).status, 'AVAILABLE');
    assert.equal(Number((await getRoll(cut3.cutPiece.id)).length_m), 50);

    const repaired = await repairRollStuckAfterVoidedSale(fakeClient as never, coA, admA, orig3Barcode);
    assert.equal(repaired, false, 'repairRollStuckAfterVoidedSale must NOT restore original roll of a voided cut invoice');
    assert.equal(Number((await getRoll(orig3)).length_m), 0);
    assert.equal((await getRoll(orig3)).status, 'SOLD');

    // ── 4) Partial returns (1m + 2m of 3m), label current qty, over-return rejection, cut log/report return status ──
    const orig4 = await mkRoll({ barcode: '0030004', len: 20, weight: 4, cost: 5 });
    const orig4Barcode = (await getRoll(orig4)).barcode;
    const cut4 = (await call('POST', '/api/inventory/rolls/cut', {
      originalRollId: orig4, cutLengthM: 3, customerId: cust1, unitPrice: 12, currencyCode: 'USD',
    })).json().data as { invoice: { id: string; invoiceNo: string }; cutPiece: { id: string; barcode: string } };

    // C-013: كشف الفاتورة يعطي باركود القطعة المباعة ومعه الأصل، ويبقى التوب المربوط بالسطر كما هو
    const invoiceLine = async (id: string) => (await call('GET', `/api/sales-invoices/${id}`)).json().data.lines[0] as Record<string, unknown>;
    const line4 = await invoiceLine(cut4.invoice.id);
    assert.deepEqual([line4.cut_barcode, line4.cut_original_barcode, line4.roll_barcode, line4.fabric_roll_id], [cut4.cutPiece.barcode, orig4Barcode, orig4Barcode, orig4]);
    assert.equal(Number(line4.cut_weight_kg), 0.6, 'C-015: وزن القطعة (3 من 20 م بوزن 4 كغ) لا الباقي على الأصل 3.4');

    // 4a) Lookup by cut piece barcode finds cut4 invoice
    const eligCut4 = await call('GET', `/api/returns/eligible-sales-invoices?search=${encodeURIComponent(cut4.cutPiece.barcode)}`);
    assert.equal(eligCut4.statusCode, 200, eligCut4.body);
    assert.equal(eligCut4.json().total, 1, 'Lookup by cut piece barcode must find the cut invoice');
    assert.equal(eligCut4.json().data[0].id, cut4.invoice.id);

    // 4b) Lookup by original roll barcode must NOT return cut4 invoice, and returns guidance pointing to cut piece barcode
    const eligOrig4 = await call('GET', `/api/returns/eligible-sales-invoices?search=${encodeURIComponent(orig4Barcode)}`);
    assert.equal(eligOrig4.statusCode, 200, eligOrig4.body);
    assert.equal(eligOrig4.json().total, 0, 'Original roll barcode must not match cut invoice for return');
    assert.ok(
      eligOrig4.json().cut_piece_hint?.cut_barcodes?.includes(cut4.cutPiece.barcode),
      `Expected cut_piece_hint naming ${cut4.cutPiece.barcode}, got ${eligOrig4.body}`,
    );

    // 4c) Source invoice lines expose cut piece roll id & barcode + original_barcode
    const src4 = (await call('GET', `/api/returns/source-invoice/sales/${cut4.invoice.id}`)).json().data as {
      lines: Array<{ id: string; fabric_roll_id: string; barcode: string; original_barcode?: string; original_roll_id?: string; is_roll_cut?: boolean }>;
    };
    assert.equal(src4.lines[0].fabric_roll_id, cut4.cutPiece.id, 'Source line fabric_roll_id must be cut piece');
    assert.equal(src4.lines[0].barcode, cut4.cutPiece.barcode, 'Source line barcode must be cut piece barcode');
    assert.equal(src4.lines[0].original_barcode, orig4Barcode, 'Source line must include original_barcode as info');
    assert.equal(src4.lines[0].is_roll_cut, true);

    // 4d) Attempting to submit original_roll_id on cut line is rejected with guidance naming cut barcode
    const badOrigRet = await call('POST', '/api/returns', {
      returnType: 'SALES_RETURN', customerId: cust1, originalSalesInvoiceId: cut4.invoice.id, currencyCode: 'USD',
      lines: [{ description: 'مرتجع قص', quantity: 1, unitPrice: 12, unit: 'meter', fabricRollId: orig4, originalSalesInvoiceLineId: src4.lines[0].id }],
    });
    assert.equal(badOrigRet.statusCode, 400, 'Submitting original roll id on cut line must be rejected');
    assert.ok(badOrigRet.body.includes(cut4.cutPiece.barcode), `Error should guide to cut barcode ${cut4.cutPiece.barcode}: ${badOrigRet.body}`);

    // 4e) Partial return 1m of 3m
    const ret4aCreate = await call('POST', '/api/returns', {
      returnType: 'SALES_RETURN', customerId: cust1, originalSalesInvoiceId: cut4.invoice.id, currencyCode: 'USD',
      lines: [{ description: 'مرتجع قص 1م', quantity: 1, unitPrice: 12, unit: 'meter', fabricRollId: cut4.cutPiece.id, originalSalesInvoiceLineId: src4.lines[0].id }],
    });
    assert.equal(ret4aCreate.statusCode, 201, ret4aCreate.body);
    const ret4aId = ret4aCreate.json().data.id as string;
    const ret4aConfirm = await call('PATCH', `/api/returns/${ret4aId}/confirm`, {});
    assert.equal(ret4aConfirm.statusCode, 200, ret4aConfirm.body);

    assert.equal(Number((await getRoll(orig4)).length_m), 17, 'Original roll stays 17m after partial return');
    assert.equal(Number((await getRoll(cut4.cutPiece.id)).length_m), 1, 'Cut piece becomes 1m');
    assert.equal((await getRoll(cut4.cutPiece.id)).status, 'AVAILABLE');
    assert.equal(Number((await getRoll(cut4.cutPiece.id)).actual_weight_kg), 0.2, 'Cut piece partial weight = 0.2kg');

    // Label preview for returned cut piece must print current length (1m), not cut_length_m (3m)
    const lbl4 = await call('POST', '/api/labels/rolls/preview-cut', {
      originalRollId: orig4,
      cutPieceRollId: cut4.cutPiece.id,
    });
    assert.equal(lbl4.statusCode, 200, lbl4.body);
    const cutPieceLabel = (lbl4.json().data as Array<{ rollId: string; lengthM: number }>).find((x) => x.rollId === cut4.cutPiece.id);
    assert.equal(Number(cutPieceLabel?.lengthM), 1, 'Cut piece label must print current length 1m after partial return');

    // 4f) Confirmed return exists → voiding cut4 invoice MUST be rejected with cut barcode + reason, zero partial effect
    const voidBlocked4 = await call('POST', `/api/sales-invoices/${cut4.invoice.id}/void`, {});
    assert.equal(voidBlocked4.statusCode, 400, 'Void must be rejected when confirmed return exists');
    assert.ok(voidBlocked4.body.includes(cut4.cutPiece.barcode), `Void error must include cut barcode: ${voidBlocked4.body}`);
    assert.equal((await q<{ document_status: string }>('SELECT document_status FROM sales_invoices WHERE id=$1', [cut4.invoice.id]))[0].document_status, 'CONFIRMED');
    assert.equal(Number((await getRoll(cut4.cutPiece.id)).length_m), 1);

    // 4g) Return remaining 2m → piece = 3m, weight = 0.6kg; extra 0.5m rejected
    const ret4bCreate = await call('POST', '/api/returns', {
      returnType: 'SALES_RETURN', customerId: cust1, originalSalesInvoiceId: cut4.invoice.id, currencyCode: 'USD',
      lines: [{ description: 'مرتجع قص 2م', quantity: 2, unitPrice: 12, unit: 'meter', fabricRollId: cut4.cutPiece.id, originalSalesInvoiceLineId: src4.lines[0].id }],
    });
    assert.equal(ret4bCreate.statusCode, 201, ret4bCreate.body);
    assert.equal((await call('PATCH', `/api/returns/${ret4bCreate.json().data.id}/confirm`, {})).statusCode, 200);
    assert.equal(Number((await getRoll(cut4.cutPiece.id)).length_m), 3);
    assert.equal(Number((await getRoll(cut4.cutPiece.id)).actual_weight_kg), 0.6);
    assert.equal(Number((await getRoll(orig4)).length_m), 17);

    const ret4cOver = await call('POST', '/api/returns', {
      returnType: 'SALES_RETURN', customerId: cust1, originalSalesInvoiceId: cut4.invoice.id, currencyCode: 'USD',
      lines: [{ description: 'زيادة', quantity: 0.5, unitPrice: 12, unit: 'meter', fabricRollId: cut4.cutPiece.id, originalSalesInvoiceLineId: src4.lines[0].id }],
    });
    assert.equal(ret4cOver.statusCode, 400, 'Cannot return more than cut length');

    // Cut log & report reflect returned status
    const logRet4 = (await call('GET', `/api/inventory/rolls/cut-log?search=${encodeURIComponent(cut4.cutPiece.barcode)}`)).json().data as Array<Record<string, unknown>>;
    assert.equal(logRet4[0]?.piece_lifecycle_status, 'FULLY_RETURNED');
    const repRet4 = (await reportInventoryCuttingEfficiency(coA, {})).rows.find((r) => r.cut_barcode === cut4.cutPiece.barcode);
    assert.ok(repRet4 && String(repRet4.cut_status ?? '').includes('مرتجع'), `Expected return status in cut report: ${JSON.stringify(repRet4)}`);

    // ── 5) Return cut piece → cancel return (restores SOLD 0m + weight) → then void original cut invoice ──
    const orig5 = await mkRoll({ barcode: 'C3-0005', len: 30, weight: 6, cost: 5 });
    const cut5 = (await call('POST', '/api/inventory/rolls/cut', {
      originalRollId: orig5, cutLengthM: 10, customerId: cust1, unitPrice: 10, currencyCode: 'USD',
    })).json().data as { invoice: { id: string }; cutPiece: { id: string; barcode: string } };
    const src5 = (await call('GET', `/api/returns/source-invoice/sales/${cut5.invoice.id}`)).json().data as { lines: Array<{ id: string }> };
    const ret5Id = (await call('POST', '/api/returns', {
      returnType: 'SALES_RETURN', customerId: cust1, originalSalesInvoiceId: cut5.invoice.id, currencyCode: 'USD',
      lines: [{ description: 'مرتجع 4م', quantity: 4, unitPrice: 10, unit: 'meter', fabricRollId: cut5.cutPiece.id, originalSalesInvoiceLineId: src5.lines[0].id }],
    })).json().data.id as string;
    assert.equal((await call('PATCH', `/api/returns/${ret5Id}/confirm`, {})).statusCode, 200);
    assert.equal(Number((await getRoll(cut5.cutPiece.id)).length_m), 4);
    assert.equal(Number((await getRoll(cut5.cutPiece.id)).actual_weight_kg), 0.8);

    // Cancel/void the return
    const cancel5 = await call('PATCH', `/api/returns/${ret5Id}/cancel`, { cancellationReason: 'تراجع' });
    assert.equal(cancel5.statusCode, 200, cancel5.body);
    assert.equal(Number((await getRoll(cut5.cutPiece.id)).length_m), 0);
    assert.equal((await getRoll(cut5.cutPiece.id)).status, 'SOLD');
    assert.equal(Number((await getRoll(cut5.cutPiece.id)).actual_weight_kg), 2, 'Weight restored to original cut piece weight after return void');

    // Now voiding original cut invoice MUST succeed and restore piece to 10m / 2kg AVAILABLE
    const void5 = await call('POST', `/api/sales-invoices/${cut5.invoice.id}/void`, {});
    assert.equal(void5.statusCode, 200, void5.body);
    assert.equal(Number((await getRoll(orig5)).length_m), 20, 'Original stays 20m');
    assert.equal(Number((await getRoll(cut5.cutPiece.id)).length_m), 10);
    assert.equal(Number((await getRoll(cut5.cutPiece.id)).actual_weight_kg), 2);
    assert.equal((await getRoll(cut5.cutPiece.id)).status, 'AVAILABLE');

    // ── 6) Cut piece resold on INV-2: barcode lookup finds INV-2 (not INV-1); subsequent movement blocks voiding ──
    // cut4.cutPiece is currently AVAILABLE 3m (after full return on cut4.invoice)
    const resale4 = await call('POST', '/api/sales-invoices', {
      invoiceNo: 'AUTO', invoiceDate: '2026-12-30', customerId: cust2, warehouseId: wh1, currencyCode: 'USD',
      subtotal: 45, discountTotal: 0, taxTotal: 0, totalAmount: 45, paidAmount: 0, remainingAmount: 45, paymentStatus: 'unpaid',
      confirm: true,
      lines: [{ fabricRollId: cut4.cutPiece.id, fabricItemId: itemM, warehouseId: wh1, description: 'إعادة بيع قطعة', quantity: 3, unit: 'meter', unitPrice: 15, lineTotal: 45 }],
    });
    assert.equal(resale4.statusCode, 201, resale4.body);
    const resale4Id = resale4.json().data.id as string;
    const lookupResold = await call('GET', `/api/returns/eligible-sales-invoices?search=${encodeURIComponent(cut4.cutPiece.barcode)}`);
    assert.equal(lookupResold.statusCode, 200, lookupResold.body);
    assert.equal(lookupResold.json().total, 1, 'Resold cut piece lookup must find the active resale invoice only');
    assert.equal(lookupResold.json().data[0].id, resale4Id, 'Must return INV-2, not already-returned INV-1');

    // Subsequent movement (transfer / adjustment) on cut piece blocks voiding its cut invoice
    const orig6 = await mkRoll({ barcode: 'C3-0006', len: 40, weight: 8, cost: 4 });
    const cut6 = (await call('POST', '/api/inventory/rolls/cut', {
      originalRollId: orig6, cutLengthM: 10, customerId: cust1, unitPrice: 10, currencyCode: 'USD',
    })).json().data as { invoice: { id: string }; cutPiece: { id: string; barcode: string } };
    // Simulate a subsequent transfer movement on the cut piece
    await q(
      `INSERT INTO inventory_movements (company_id, roll_id, movement_type, old_status, new_status, from_warehouse_id, to_warehouse_id, length_delta_m, notes, created_by_user_id)
       VALUES ($1,$2,'TRANSFER_IN','SOLD','SOLD',$3,$4,0,'نقل لاحق',$5)`,
      [coA, cut6.cutPiece.id, wh1, wh2, admA],
    );
    const voidBlocked6 = await call('POST', `/api/sales-invoices/${cut6.invoice.id}/void`, {});
    assert.equal(voidBlocked6.statusCode, 400, 'Void must be rejected when cut piece has subsequent movement');
    assert.ok(voidBlocked6.body.includes(cut6.cutPiece.barcode), `Must mention cut barcode: ${voidBlocked6.body}`);
    assert.equal((await q<{ document_status: string }>('SELECT document_status FROM sales_invoices WHERE id=$1', [cut6.invoice.id]))[0].document_status, 'CONFIRMED');

    // ── 7) Old return draft saved with original_roll_id on cut line → confirm NEVER increments original roll ──
    const orig7 = await mkRoll({ barcode: 'C3-0007', len: 30, weight: 6, cost: 4 });
    const cut7 = (await call('POST', '/api/inventory/rolls/cut', {
      originalRollId: orig7, cutLengthM: 8, customerId: cust1, unitPrice: 10, currencyCode: 'USD',
    })).json().data as { invoice: { id: string; invoiceNo: string }; cutPiece: { id: string; barcode: string } };
    const src7LineId = (await q<{ id: string }>('SELECT id FROM sales_invoice_lines WHERE company_id=$1 AND invoice_id=$2 LIMIT 1', [coA, cut7.invoice.id]))[0].id;
    const legacyRetId = randomUUID();
    await q(
      `INSERT INTO return_invoices (
         id, company_id, return_no, return_type, customer_id, original_invoice_no, original_sales_invoice_id,
         settlement_type, return_date, currency_code, exchange_rate_to_usd,
         subtotal, discount_total, tax_total, total_amount, subtotal_usd, discount_total_usd, tax_total_usd, total_amount_usd,
         status, created_by_user_id, usd_converted
       ) VALUES ($1,$2,'RTN-LEGACY-1','SALES_RETURN',$3,$4,$5,'CREDIT_BALANCE',CURRENT_DATE,'USD',1,80,0,0,80,80,0,0,80,'DRAFT',$6,true)`,
      [legacyRetId, coA, cust1, cut7.invoice.invoiceNo, cut7.invoice.id, admA],
    );
    await q(
      `INSERT INTO return_invoice_lines (
         company_id, return_invoice_id, fabric_roll_id, fabric_item_id, description, quantity, unit,
         unit_price, line_total, unit_price_usd, line_total_usd, original_sales_invoice_line_id, returned_from_quantity
       ) VALUES ($1,$2,$3,$4,'مسودة قديمة',8,'meter',10,80,10,80,$5,8)`,
      [coA, legacyRetId, orig7, itemM, src7LineId],
    );
    const confirmLegacy = await call('PATCH', `/api/returns/${legacyRetId}/confirm`, {});
    assert.equal(confirmLegacy.statusCode, 200, confirmLegacy.body);
    assert.equal(Number((await getRoll(orig7)).length_m), 22, 'Legacy draft confirm must NEVER increment original roll');
    assert.equal(Number((await getRoll(cut7.cutPiece.id)).length_m), 8, 'Legacy draft confirm must restore cut piece');
    assert.equal((await getRoll(cut7.cutPiece.id)).status, 'AVAILABLE');
    const fixedLineRoll = await q<{ fabric_roll_id: string }>('SELECT fabric_roll_id FROM return_invoice_lines WHERE return_invoice_id=$1', [legacyRetId]);
    assert.equal(fixedLineRoll[0].fabric_roll_id, cut7.cutPiece.id, 'Legacy return line updated to cut_piece_roll_id');

    // ── 8) Confirmed cut invoice edit: qty/roll change rejected; price/notes edit works without touching rolls/cuts ──
    const orig8 = await mkRoll({ barcode: 'C3-0008', len: 50, weight: 10, cost: 4 });
    const cut8 = (await call('POST', '/api/inventory/rolls/cut', {
      originalRollId: orig8, cutLengthM: 10, customerId: cust1, unitPrice: 10, currencyCode: 'USD',
    })).json().data as { invoice: { id: string; invoiceNo: string }; cutPiece: { id: string } };
    const inv8Before = (await call('GET', `/api/sales-invoices/${cut8.invoice.id}`)).json().data;
    const baseLine8 = inv8Before.lines[0];

    // 8a) Reject quantity change
    const badQtyEdit = await call('PUT', `/api/sales-invoices/${cut8.invoice.id}/confirmed`, {
      invoiceNo: cut8.invoice.invoiceNo, invoiceDate: '2026-12-30', customerId: cust1, warehouseId: wh1, currencyCode: 'USD',
      subtotal: 120, discountTotal: 0, taxTotal: 0, totalAmount: 120, paidAmount: 0, remainingAmount: 120, paymentStatus: 'unpaid',
      lines: [{ fabricRollId: baseLine8.fabric_roll_id, fabricItemId: itemM, warehouseId: wh1, description: 'قص توب', quantity: 12, unit: 'meter', unitPrice: 10, lineTotal: 120 }],
    });
    assert.equal(badQtyEdit.statusCode, 400, 'Changing quantity on confirmed cut invoice must be rejected');
    assert.ok(badQtyEdit.body.includes('فاتورة قص مؤكدة'), `Expected cut edit rejection message, got: ${badQtyEdit.body}`);

    // 8b) Reject roll change
    const badRollEdit = await call('PUT', `/api/sales-invoices/${cut8.invoice.id}/confirmed`, {
      invoiceNo: cut8.invoice.invoiceNo, invoiceDate: '2026-12-30', customerId: cust1, warehouseId: wh1, currencyCode: 'USD',
      subtotal: 100, discountTotal: 0, taxTotal: 0, totalAmount: 100, paidAmount: 0, remainingAmount: 100, paymentStatus: 'unpaid',
      lines: [{ fabricRollId: orig1, fabricItemId: itemM, warehouseId: wh1, description: 'قص توب', quantity: 10, unit: 'meter', unitPrice: 10, lineTotal: 100 }],
    });
    assert.equal(badRollEdit.statusCode, 400, 'Changing roll on confirmed cut invoice must be rejected');
    assert.ok(badRollEdit.body.includes('فاتورة قص مؤكدة'), `Expected cut edit rejection message, got: ${badRollEdit.body}`);

    // 8c) Allow price & notes edit (even after another cut on orig8!)
    const movesBeforeEdit = (await q<{ n: number }>('SELECT count(*)::int AS n FROM inventory_movements WHERE company_id=$1 AND roll_id IN ($2,$3)', [coA, orig8, cut8.cutPiece.id]))[0].n;
    const okPriceEdit = await call('PUT', `/api/sales-invoices/${cut8.invoice.id}/confirmed`, {
      invoiceNo: cut8.invoice.invoiceNo, invoiceDate: '2026-12-30', customerId: cust1, warehouseId: wh1, currencyCode: 'USD',
      notes: 'سعر معدل', subtotal: 130, discountTotal: 0, taxTotal: 0, totalAmount: 130, paidAmount: 0, remainingAmount: 130, paymentStatus: 'unpaid',
      lines: [{ fabricRollId: baseLine8.fabric_roll_id, fabricItemId: itemM, warehouseId: wh1, description: 'قص توب', quantity: 10, unit: 'meter', unitPrice: 13, lineTotal: 130 }],
    });
    assert.equal(okPriceEdit.statusCode, 200, okPriceEdit.body);
    const inv8After = (await q<{ total_amount: string; notes: string }>('SELECT total_amount, notes FROM sales_invoices WHERE id=$1', [cut8.invoice.id]))[0];
    assert.equal(Number(inv8After.total_amount), 130);
    assert.equal(inv8After.notes, 'سعر معدل');
    assert.equal(Number((await getRoll(orig8)).length_m), 40);
    assert.equal(Number((await getRoll(cut8.cutPiece.id)).length_m), 0);
    assert.equal((await q<{ n: number }>('SELECT count(*)::int AS n FROM inventory_movements WHERE company_id=$1 AND roll_id IN ($2,$3)', [coA, orig8, cut8.cutPiece.id]))[0].n, movesBeforeEdit, 'Price edit must not create stock movements');
    assert.equal(await glDiff(), 0);

    // ── 9) WEIGHT (kg) roll cut → void AND return ──
    const origKg = await mkRoll({ barcode: 'C3-KG01', len: 40, weight: 40, item: itemKg, entryBasis: 'WEIGHT', cost: 3 });
    const cutKg1 = (await call('POST', '/api/inventory/rolls/cut', {
      originalRollId: origKg, cutLengthM: 10, unit: 'kg', customerId: cust1, unitPrice: 7, currencyCode: 'USD',
    })).json().data as { invoice: { id: string }; cutPiece: { id: string; barcode: string } };
    assert.equal(Number((await getRoll(origKg)).length_m), 30);
    assert.equal((await call('POST', `/api/sales-invoices/${cutKg1.invoice.id}/void`, {})).statusCode, 200);
    assert.equal(Number((await getRoll(origKg)).length_m), 30, 'KG original stays 30kg on void');
    assert.equal(Number((await getRoll(cutKg1.cutPiece.id)).length_m), 10, 'KG cut piece restored to 10kg');
    assert.equal(Number((await getRoll(cutKg1.cutPiece.id)).actual_weight_kg), 10);
    assert.equal((await getRoll(cutKg1.cutPiece.id)).status, 'AVAILABLE');

    const cutKg2 = (await call('POST', '/api/inventory/rolls/cut', {
      originalRollId: origKg, cutLengthM: 6, unit: 'kg', customerId: cust1, unitPrice: 7, currencyCode: 'USD',
    })).json().data as { invoice: { id: string }; cutPiece: { id: string; barcode: string } };
    const srcKg2 = (await call('GET', `/api/returns/source-invoice/sales/${cutKg2.invoice.id}`)).json().data as { lines: Array<{ id: string; fabric_roll_id: string }> };
    assert.equal(srcKg2.lines[0].fabric_roll_id, cutKg2.cutPiece.id);
    const retKgId = (await call('POST', '/api/returns', {
      returnType: 'SALES_RETURN', customerId: cust1, originalSalesInvoiceId: cutKg2.invoice.id, currencyCode: 'USD',
      lines: [{ description: 'مرتجع كيلو', quantity: 4, unitPrice: 7, unit: 'kg', fabricRollId: cutKg2.cutPiece.id, originalSalesInvoiceLineId: srcKg2.lines[0].id }],
    })).json().data.id as string;
    assert.equal((await call('PATCH', `/api/returns/${retKgId}/confirm`, {})).statusCode, 200);
    assert.equal(Number((await getRoll(origKg)).length_m), 24, 'KG original stays 24kg on return');
    assert.equal(Number((await getRoll(cutKg2.cutPiece.id)).length_m), 4, 'KG cut piece restored to 4kg');
    assert.equal(Number((await getRoll(cutKg2.cutPiece.id)).actual_weight_kg), 4);

    // ── 10) Deferred pricing cut & Cut dispatch: void keeps Requirement #10 (PENDING/UNPRICED, no stock move); return restores cut piece ──
    const origDef = await mkRoll({ barcode: 'C3-DEF1', len: 50, weight: 10, cost: 4 });
    const cutDef = (await call('POST', '/api/inventory/rolls/cut', {
      originalRollId: origDef, cutLengthM: 10, customerId: cust1, deferPricing: true, currencyCode: 'USD',
    })).json().data as { cutLogId: string; cutPiece: { id: string; barcode: string } };
    const priceDef1 = (await call('POST', `/api/inventory/rolls/cut/${cutDef.cutLogId}/price`, { unitPrice: 9, currencyCode: 'USD' })).json().data as { invoice: { id: string } };
    // Void deferred invoice → returns to PENDING with NO stock movement
    assert.equal((await call('POST', `/api/sales-invoices/${priceDef1.invoice.id}/void`, {})).statusCode, 200);
    assert.equal((await q<{ pricing_status: string }>('SELECT pricing_status FROM fabric_roll_cuts WHERE id=$1', [cutDef.cutLogId]))[0].pricing_status, 'PENDING');
    assert.equal(Number((await getRoll(cutDef.cutPiece.id)).length_m), 0, 'Deferred void must NOT move stock');
    assert.equal((await getRoll(cutDef.cutPiece.id)).status, 'SOLD');
    // Re-price deferred cut, then return 5m of cut piece → restores cut piece (5m, 1kg), original stays 40m!
    const priceDef2 = (await call('POST', `/api/inventory/rolls/cut/${cutDef.cutLogId}/price`, { unitPrice: 9, currencyCode: 'USD' })).json().data as { invoice: { id: string } };
    const lineDef = await invoiceLine(priceDef2.invoice.id);
    assert.deepEqual([lineDef.cut_barcode, lineDef.cut_original_barcode], [cutDef.cutPiece.barcode, (await getRoll(origDef)).barcode], 'C-013: قص مؤجل');
    assert.equal(Number(lineDef.cut_weight_kg), 2, 'C-015: قص مؤجل');
    const eligDef = await call('GET', `/api/returns/eligible-sales-invoices?search=${encodeURIComponent(cutDef.cutPiece.barcode)}`);
    assert.equal(eligDef.json().total, 1, 'Deferred cut piece barcode lookup must find priced invoice');
    assert.equal(eligDef.json().data[0].id, priceDef2.invoice.id);
    const srcDef = (await call('GET', `/api/returns/source-invoice/sales/${priceDef2.invoice.id}`)).json().data as { lines: Array<{ id: string; fabric_roll_id: string; barcode: string }> };
    assert.equal(srcDef.lines[0].fabric_roll_id, cutDef.cutPiece.id);
    assert.equal(srcDef.lines[0].barcode, cutDef.cutPiece.barcode);
    const retDefId = (await call('POST', '/api/returns', {
      returnType: 'SALES_RETURN', customerId: cust1, originalSalesInvoiceId: priceDef2.invoice.id, currencyCode: 'USD',
      lines: [{ description: 'مرتجع مؤجل', quantity: 5, unitPrice: 9, unit: 'meter', fabricRollId: cutDef.cutPiece.id, originalSalesInvoiceLineId: srcDef.lines[0].id }],
    })).json().data.id as string;
    assert.equal((await call('PATCH', `/api/returns/${retDefId}/confirm`, {})).statusCode, 200);
    assert.equal(Number((await getRoll(origDef)).length_m), 40);
    assert.equal(Number((await getRoll(cutDef.cutPiece.id)).length_m), 5);
    assert.equal(Number((await getRoll(cutDef.cutPiece.id)).actual_weight_kg), 1, 'Deferred cut return restores proportional weight 1kg');
    assert.equal(Number((await invoiceLine(priceDef2.invoice.id)).cut_weight_kg), 2, 'C-015: مرتجع جزئي لا يغيّر الوزن المباع بالفاتورة');
    // Voiding deferred invoice with confirmed return must be rejected
    assert.equal((await call('POST', `/api/sales-invoices/${priceDef2.invoice.id}/void`, {})).statusCode, 400);

    // Cut dispatch (batch)
    const origDisp = await mkRoll({ barcode: 'C3-DSP1', len: 50, weight: 10, cost: 4 });
    const batch = (await call('POST', '/api/inventory/rolls/cut-batch', {
      customerId: cust1, currencyCode: 'USD', cuts: [{ originalRollId: origDisp, cutLengthM: 10 }],
    })).json().data as { dispatch: { id: string }; results: Array<{ cutPiece: { id: string; barcode: string } }> };
    const dispPiece = batch.results[0].cutPiece;
    const priceDisp1 = (await call('POST', `/api/inventory/rolls/cut-dispatches/${batch.dispatch.id}/price`, {
      currencyCode: 'USD', groups: [{ itemId: itemM, colorId: null, unit: 'meter', unitPrice: 11 }],
    })).json().data as { invoice: { id: string } };
    // Void dispatch invoice → dispatch UNPRICED, no stock movement
    assert.equal((await call('POST', `/api/sales-invoices/${priceDisp1.invoice.id}/void`, {})).statusCode, 200);
    assert.equal((await q<{ status: string }>('SELECT status FROM roll_cut_dispatches WHERE id=$1', [batch.dispatch.id]))[0].status, 'UNPRICED');
    assert.equal(Number((await getRoll(dispPiece.id)).length_m), 0);
    // Re-price dispatch, then return cut piece
    const priceDisp2 = (await call('POST', `/api/inventory/rolls/cut-dispatches/${batch.dispatch.id}/price`, {
      currencyCode: 'USD', groups: [{ itemId: itemM, colorId: null, unit: 'meter', unitPrice: 11 }],
    })).json().data as { invoice: { id: string } };
    const lineDisp = await invoiceLine(priceDisp2.invoice.id);
    assert.deepEqual([lineDisp.cut_barcode, lineDisp.cut_original_barcode], [dispPiece.barcode, (await getRoll(origDisp)).barcode], 'C-013: إرسالية قص');
    assert.equal(Number(lineDisp.cut_weight_kg), 2, 'C-015: إرسالية قص');
    const eligDisp = await call('GET', `/api/returns/eligible-sales-invoices?search=${encodeURIComponent(dispPiece.barcode)}`);
    assert.equal(eligDisp.json().total, 1);
    const srcDisp = (await call('GET', `/api/returns/source-invoice/sales/${priceDisp2.invoice.id}`)).json().data as { lines: Array<{ id: string; fabric_roll_id: string }> };
    assert.equal(srcDisp.lines[0].fabric_roll_id, dispPiece.id);
    const retDispId = (await call('POST', '/api/returns', {
      returnType: 'SALES_RETURN', customerId: cust1, originalSalesInvoiceId: priceDisp2.invoice.id, currencyCode: 'USD',
      lines: [{ description: 'مرتجع إرسالية', quantity: 10, unitPrice: 11, unit: 'meter', fabricRollId: dispPiece.id, originalSalesInvoiceLineId: srcDisp.lines[0].id }],
    })).json().data.id as string;
    assert.equal((await call('PATCH', `/api/returns/${retDispId}/confirm`, {})).statusCode, 200);
    assert.equal(Number((await getRoll(origDisp)).length_m), 40);
    assert.equal(Number((await getRoll(dispPiece.id)).length_m), 10);
    assert.equal(Number((await getRoll(dispPiece.id)).actual_weight_kg), 2);

    // ── 11) Tenant, warehouse & price-permission isolation ──
    const origIso = await mkRoll({ barcode: 'C3-ISO1', len: 30, weight: 6, cost: 4, wh: wh1 });
    const cutIso = (await call('POST', '/api/inventory/rolls/cut', {
      originalRollId: origIso, cutLengthM: 5, customerId: cust1, unitPrice: 20, currencyCode: 'USD',
    })).json().data as { invoice: { id: string }; cutPiece: { id: string; barcode: string } };

    // Company B cannot find or view or return Company A's cut piece
    assert.equal((await callAs(tokB, 'GET', `/api/returns/eligible-sales-invoices?search=${encodeURIComponent(cutIso.cutPiece.barcode)}`)).json().total, 0);
    assert.equal((await callAs(tokB, 'GET', `/api/returns/source-invoice/sales/${cutIso.invoice.id}`)).statusCode, 404);
    assert.equal((await callAs(tokB, 'POST', '/api/returns', {
      returnType: 'SALES_RETURN', customerId: custB, originalSalesInvoiceId: cutIso.invoice.id, currencyCode: 'USD',
      lines: [{ description: 'عبر شركة', quantity: 5, unitPrice: 20, unit: 'meter', fabricRollId: cutIso.cutPiece.id }],
    })).statusCode, 404);

    // User restricted to Warehouse 2 cannot find, view, or return Warehouse 1 cut piece (403 naming warehouse)
    assert.equal((await callAs(tokWh2, 'GET', `/api/returns/eligible-sales-invoices?search=${encodeURIComponent(cutIso.cutPiece.barcode)}`)).json().total, 0, 'Warehouse-restricted user must not see W1 cut invoice');
    const wh2SrcRes = await callAs(tokWh2, 'GET', `/api/returns/source-invoice/sales/${cutIso.invoice.id}`);
    assert.equal(wh2SrcRes.statusCode, 403, `Warehouse-restricted user must get 403 on W1 cut source invoice, got ${wh2SrcRes.statusCode}: ${wh2SrcRes.body}`);
    assert.match(String(wh2SrcRes.json().error ?? wh2SrcRes.body), /المستودع/);
    const wh2Create = await callAs(tokWh2, 'POST', '/api/returns', {
      returnType: 'SALES_RETURN', customerId: cust1, originalSalesInvoiceId: cutIso.invoice.id, currencyCode: 'USD',
      lines: [{ description: 'مستودع آخر', quantity: 5, unitPrice: 20, unit: 'meter', fabricRollId: cutIso.cutPiece.id }],
    });
    assert.equal(wh2Create.statusCode, 403, `Expected 403 for W2 user on W1 cut invoice, got ${wh2Create.statusCode}: ${wh2Create.body}`);
    assert.match(String(wh2Create.json().error ?? wh2Create.body), /المستودع/);

    // User without price permission does NOT receive prices in lookup or source invoice
    const noPriceElig = await callAs(tokNoPrice, 'GET', `/api/returns/eligible-sales-invoices?search=${encodeURIComponent(cutIso.cutPiece.barcode)}`);
    assert.equal(noPriceElig.statusCode, 200);
    assert.equal(noPriceElig.json().data[0].money_hidden, true);
    assert.equal(Number(noPriceElig.json().data[0].total_amount), 0);
    const noPriceSrc = await callAs(tokNoPrice, 'GET', `/api/returns/source-invoice/sales/${cutIso.invoice.id}`);
    assert.equal(noPriceSrc.statusCode, 200);
    assert.equal(noPriceSrc.json().data.header.money_hidden, true);
    assert.equal(Number(noPriceSrc.json().data.lines[0].unit_price), 0);
    assert.equal(Number(noPriceSrc.json().data.lines[0].line_total), 0);

    // ── 12) Regular partial sale (NOT roll cut) still restores to the same roll ──
    const regRoll = await mkRoll({ barcode: 'C3-REG1', len: 50, weight: 10, cost: 4 });
    const regSale1 = await call('POST', '/api/sales-invoices', {
      invoiceNo: 'AUTO', invoiceDate: '2026-12-30', customerId: cust1, warehouseId: wh1, currencyCode: 'USD',
      subtotal: 100, discountTotal: 0, taxTotal: 0, totalAmount: 100, paidAmount: 0, remainingAmount: 100, paymentStatus: 'unpaid',
      confirm: true,
      lines: [{ fabricRollId: regRoll, fabricItemId: itemM, warehouseId: wh1, description: 'بيع جزئي عادي', quantity: 10, unit: 'meter', unitPrice: 10, lineTotal: 100 }],
    });
    assert.equal(regSale1.statusCode, 201, regSale1.body);
    assert.equal(Number((await getRoll(regRoll)).length_m), 40);
    assert.equal((await call('POST', `/api/sales-invoices/${regSale1.json().data.id}/void`, {})).statusCode, 200);
    assert.equal(Number((await getRoll(regRoll)).length_m), 50, 'Regular partial sale void must still restore same roll to 50m');

    // Regular partial sale return also restores same roll
    const regSale2 = await call('POST', '/api/sales-invoices', {
      invoiceNo: 'AUTO', invoiceDate: '2026-12-30', customerId: cust1, warehouseId: wh1, currencyCode: 'USD',
      subtotal: 100, discountTotal: 0, taxTotal: 0, totalAmount: 100, paidAmount: 0, remainingAmount: 100, paymentStatus: 'unpaid',
      confirm: true,
      lines: [{ fabricRollId: regRoll, fabricItemId: itemM, warehouseId: wh1, description: 'بيع جزئي عادي 2', quantity: 10, unit: 'meter', unitPrice: 10, lineTotal: 100 }],
    });
    assert.equal(regSale2.statusCode, 201, regSale2.body);
    const regSrc = (await call('GET', `/api/returns/source-invoice/sales/${regSale2.json().data.id}`)).json().data as { lines: Array<{ id: string }> };
    const regRetId = (await call('POST', '/api/returns', {
      returnType: 'SALES_RETURN', customerId: cust1, originalSalesInvoiceId: regSale2.json().data.id, currencyCode: 'USD',
      lines: [{ description: 'مرتجع عادي', quantity: 4, unitPrice: 10, unit: 'meter', fabricRollId: regRoll, originalSalesInvoiceLineId: regSrc.lines[0].id }],
    })).json().data.id as string;
    assert.equal((await call('PATCH', `/api/returns/${regRetId}/confirm`, {})).statusCode, 200);
    assert.equal(Number((await getRoll(regRoll)).length_m), 44, 'Regular partial sale return restores same roll (40 + 4 = 44)');
    assert.equal(await glDiff(), 0, 'Final GL balanced = 0');

    await app.close();
  } finally {
    setPoolOverrideForTests(null);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});

test('C-003 concurrency: two simultaneous void requests on a cut invoice never double stock', {
  skip: SKIP,
}, async () => {
  const url = getLocalTestDbUrl();
  const admin = new pg.Client({ connectionString: url.href });
  const c1 = new pg.Client({ connectionString: url.href });
  const c2 = new pg.Client({ connectionString: url.href });
  await Promise.all([admin.connect(), c1.connect(), c2.connect()]);
  const schema = 'c003_race_' + randomUUID().replaceAll('-', '');
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await admin.query(`SET search_path TO ${schema},public`);
    await c1.query(`SET search_path TO ${schema},public`);
    await c2.query(`SET search_path TO ${schema},public`);
    await runAllMigrations(admin);

    const { cutAndSellRoll } = await import('../services/rollCutService.js');
    const { voidSalesInvoice } = await import('../services/salesInvoiceService.js');

    const co = randomUUID(), user = randomUUID(), wh = randomUUID(), cust = randomUUID(), item = randomUUID(), roll = randomUUID();
    await admin.query("INSERT INTO companies(id,code,name,is_active) VALUES ($1,'TR','سباق',true)", [co]);
    await admin.query("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [user, co]);
    await admin.query("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W1','الرئيسي')", [wh, co]);
    await admin.query("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل')", [cust, co]);
    await admin.query("INSERT INTO fabric_items(id,company_id,name,internal_code,is_active) VALUES ($1,$2,'كتان','LN','true')", [item, co]);
    await admin.query(
      "INSERT INTO fabric_rolls(id,company_id,item_id,warehouse_id,barcode,length_m,actual_weight_kg,unit_cost,currency_code,status) VALUES ($1,$2,$3,$4,'RACE-01',60,12,4,'USD','AVAILABLE')",
      [roll, co, item, wh],
    );

    await admin.query('BEGIN');
    const cut = await cutAndSellRoll(admin as unknown as pg.PoolClient, co, user, {
      originalRollId: roll,
      cutLengthM: 15,
      customerId: cust,
      unitPrice: 10,
      currencyCode: 'USD',
    });
    await admin.query('COMMIT');
    assert.ok(cut.invoice);

    const runVoid = async (client: pg.Client) => {
      await client.query('BEGIN');
      try {
        await voidSalesInvoice(client as unknown as pg.PoolClient, co, user, cut.invoice!.id);
        await client.query('COMMIT');
        return 'ok';
      } catch (e) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw e;
      }
    };

    const settled = await Promise.allSettled([runVoid(c1), runVoid(c2)]);
    assert.equal(settled.filter((s) => s.status === 'fulfilled').length, 1, 'Exactly one concurrent void must win');
    assert.equal(settled.filter((s) => s.status === 'rejected').length, 1, 'Second concurrent void must fail');

    const orig = (await admin.query<{ length_m: string }>('SELECT length_m FROM fabric_rolls WHERE id=$1', [roll])).rows[0];
    const piece = (await admin.query<{ length_m: string; status: string }>('SELECT length_m, status FROM fabric_rolls WHERE id=$1', [cut.cutPiece.id])).rows[0];
    assert.equal(Number(orig.length_m), 45, 'Original stays 45m under concurrent void');
    assert.equal(Number(piece.length_m), 15, 'Cut piece stays 15m (never doubled to 30m!)');
    assert.equal(piece.status, 'AVAILABLE');
  } finally {
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
    await Promise.all([admin.end(), c1.end(), c2.end()]);
  }
});

test('C-003 concurrency: deferred cut invoice void vs return confirm serialize with zero corruption', {
  skip: SKIP,
}, async () => {
  const url = getLocalTestDbUrl();
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  const schema = 'c003_def_race_' + randomUUID().replaceAll('-', '');
  const pool = new pg.Pool({
    connectionString: url.href,
    max: 6,
    options: `-c search_path=${schema},public`,
  });
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await admin.query(`SET search_path TO ${schema},public`);
    await runAllMigrations(admin);

    const co = randomUUID(), user = randomUUID(), wh = randomUUID(), cust = randomUUID(), item = randomUUID(), roll = randomUUID();
    await admin.query("INSERT INTO companies(id,code,name,is_active) VALUES ($1,'TR','سباق مؤجل',true)", [co]);
    await admin.query("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [user, co]);
    await admin.query("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W1','الرئيسي')", [wh, co]);
    await admin.query("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل')", [cust, co]);
    await admin.query("INSERT INTO fabric_items(id,company_id,name,internal_code,is_active) VALUES ($1,$2,'كتان','LN',true)", [item, co]);
    await admin.query(
      "INSERT INTO fabric_rolls(id,company_id,item_id,warehouse_id,barcode,length_m,actual_weight_kg,unit_cost,currency_code,status) VALUES ($1,$2,$3,$4,'DEFR-01',60,12,4,'USD','AVAILABLE')",
      [roll, co, item, wh],
    );
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(admin as unknown as pg.PoolClient, co, {
      planCode: 'FULL',
      activatedAt: new Date().toISOString(),
      keySuffix: 'RACE',
    } as never);

    setPoolOverrideForTests(pool as unknown as Parameters<typeof setPoolOverrideForTests>[0]);
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const tok = signAuthToken({ sub: user, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const h = { authorization: `Bearer ${tok}` };

    // Deferred cut -> price -> create return draft
    const cutRes = await app.inject({
      method: 'POST', url: '/api/inventory/rolls/cut', headers: h,
      payload: { originalRollId: roll, cutLengthM: 15, customerId: cust, deferPricing: true, currencyCode: 'USD' },
    });
    assert.equal(cutRes.statusCode, 201, cutRes.body);
    const cutData = cutRes.json().data as { cutLogId: string; cutPiece: { id: string } };
    const priceRes = await app.inject({
      method: 'POST', url: `/api/inventory/rolls/cut/${cutData.cutLogId}/price`, headers: h,
      payload: { unitPrice: 10, currencyCode: 'USD' },
    });
    assert.equal(priceRes.statusCode, 200, priceRes.body);
    const invId = priceRes.json().data.invoice.id as string;
    const srcRes = await app.inject({ method: 'GET', url: `/api/returns/source-invoice/sales/${invId}`, headers: h });
    const lineId = srcRes.json().data.lines[0].id as string;
    const draftRes = await app.inject({
      method: 'POST', url: '/api/returns', headers: h,
      payload: {
        returnType: 'SALES_RETURN', customerId: cust, originalSalesInvoiceId: invId, currencyCode: 'USD',
        lines: [{ description: 'مرتجع سباق مؤجل', quantity: 10, unitPrice: 10, unit: 'meter', fabricRollId: cutData.cutPiece.id, originalSalesInvoiceLineId: lineId }],
      },
    });
    assert.equal(draftRes.statusCode, 201, draftRes.body);
    const retId = draftRes.json().data.id as string;

    // Race voidSalesInvoice vs confirmReturn simultaneously across real PG pool connections
    const [voidRes, confRes] = await Promise.all([
      app.inject({ method: 'POST', url: `/api/sales-invoices/${invId}/void`, headers: h, payload: { reason: 'سباق إلغاء' } }),
      app.inject({ method: 'PATCH', url: `/api/returns/${retId}/confirm`, headers: h, payload: {} }),
    ]);

    const okCount = [voidRes, confRes].filter((r) => r.statusCode === 200).length;
    assert.equal(okCount, 1, `Exactly one of void (${voidRes.statusCode}) / confirm (${confRes.statusCode}) must succeed`);

    const invRow = (await admin.query<{ document_status: string }>('SELECT document_status FROM sales_invoices WHERE id=$1', [invId])).rows[0];
    const retRow = (await admin.query<{ status: string }>('SELECT status FROM return_invoices WHERE id=$1', [retId])).rows[0];
    const pieceRow = (await admin.query<{ length_m: string; status: string }>('SELECT length_m, status FROM fabric_rolls WHERE id=$1', [cutData.cutPiece.id])).rows[0];
    if (voidRes.statusCode === 200) {
      assert.equal(invRow.document_status, 'VOIDED');
      assert.equal(retRow.status, 'DRAFT');
      assert.equal(Number(pieceRow.length_m), 0);
      assert.equal(pieceRow.status, 'SOLD');
    } else {
      assert.equal(invRow.document_status, 'CONFIRMED');
      assert.equal(retRow.status, 'CONFIRMED');
      assert.equal(Number(pieceRow.length_m), 10);
      assert.equal(pieceRow.status, 'AVAILABLE');
    }

    await app.close();
  } finally {
    setPoolOverrideForTests(null);
    await pool.end().catch(() => undefined);
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
    await admin.end();
  }
});

test('C-003 fix-1..4: sequential partial return cancels, zero-price cut edit, legacy void/return labels, and cut-only warehouse scope', {
  skip: SKIP,
}, async (t) => {
  const url = getLocalTestDbUrl();
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'c003_fix_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    await runAllMigrations(db);

    let sp = 0;
    const fakeClient = {
      query: (sql: string, params?: unknown[]) => {
        const up = String(sql).trim().toUpperCase();
        if (up === 'BEGIN' || up.startsWith('BEGIN ')) return db.query(`SAVEPOINT sp${++sp}`);
        if (up === 'COMMIT') return db.query(`RELEASE SAVEPOINT sp${sp--}`);
        if (up === 'ROLLBACK') return db.query(`ROLLBACK TO SAVEPOINT sp${sp--}`);
        return db.query(sql, params);
      },
      release: () => undefined,
      on: () => undefined,
    };
    setPoolOverrideForTests({
      connect: async () => fakeClient,
      query: (sql: string, params?: unknown[]) => db.query(sql, params),
      on: () => undefined,
    });

    const co = randomUUID(), adm = randomUUID(), wh2User = randomUUID();
    const wh1 = randomUUID(), wh2 = randomUUID(), cust = randomUUID(), supp = randomUUID(), item = randomUUID();
    await db.query("INSERT INTO companies(id,code,name,is_active) VALUES ($1,'TR','تصحيح C003',true)", [co]);
    await db.query(
      `INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES
       ($1,$3,'adm_f','x','admin',true),($2,$3,'wh2_f','x','warehouse',true)`,
      [adm, wh2User, co],
    );
    await db.query("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$3,'W1','م1'),($2,$3,'W2','م2')", [wh1, wh2, co]);
    await db.query("INSERT INTO user_warehouses(user_id,warehouse_id,company_id,granted_by) VALUES ($1,$2,$3,$4)", [wh2User, wh2, co, adm]);
    await db.query("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل')", [cust, co]);
    await db.query("INSERT INTO suppliers(id,company_id,code,name) VALUES ($1,$2,'S1','مورد')", [supp, co]);
    await db.query("INSERT INTO fabric_items(id,company_id,name,internal_code,unit,is_active) VALUES ($1,$2,'كتان','LN-F','meter',true)", [item, co]);

    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'FULL', activatedAt: new Date().toISOString(), keySuffix: 'FIX' } as never);

    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const { reportInventoryCuttingEfficiency } = await import('../services/reportServiceMore.js');
    const app = await buildApp();

    const tokAdm = signAuthToken({ sub: adm, companyId: co, username: 'adm_f', role: 'admin', permissions: [], isPlatformAdmin: false });
    const tokWh2 = signAuthToken({
      sub: wh2User, companyId: co, username: 'wh2_f', role: 'warehouse',
      permissions: ['sales.returns', 'sales.invoices', 'inventory.rolls'], isPlatformAdmin: false,
    });
    const reqAs = (tok: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, payload?: unknown) =>
      app.inject({ method, url: path, headers: { authorization: `Bearer ${tok}` }, ...(payload !== undefined ? { payload } : {}) });
    const getRoll = async (id: string) =>
      (await db.query<{ length_m: string; status: string; actual_weight_kg: string | null }>(
        'SELECT length_m::text, status, actual_weight_kg::text FROM fabric_rolls WHERE id=$1',
        [id],
      )).rows[0];
    const mkRoll = async (len: number, weight: number, wh = wh1) => {
      const r = await reqAs(tokAdm, 'POST', '/api/inventory/rolls', { itemId: item, warehouseId: wh, lengthM: len, actualWeightKg: weight, unitCost: 4 });
      assert.equal(r.statusCode, 201, r.body);
      return r.json().data.id as string;
    };

    await t.test('Point 1: two partial returns cancelled in creation order (1 then 2) and reverse order restore SOLD + full weight + void succeeds (cut piece & normal roll)', async () => {
      // A) Cut piece 3m (weight 1.2kg): return 1m, return 2m, cancel #1 then cancel #2
      const orig1 = await mkRoll(30, 12);
      const cut1 = (await reqAs(tokAdm, 'POST', '/api/inventory/rolls/cut', {
        originalRollId: orig1, cutLengthM: 3, customerId: cust, unitPrice: 10, currencyCode: 'USD',
      })).json().data as { invoice: { id: string }; cutPiece: { id: string } };
      const src1 = (await reqAs(tokAdm, 'GET', `/api/returns/source-invoice/sales/${cut1.invoice.id}`)).json().data as { lines: Array<{ id: string }> };

      const r1Id = (await reqAs(tokAdm, 'POST', '/api/returns', {
        returnType: 'SALES_RETURN', customerId: cust, originalSalesInvoiceId: cut1.invoice.id, currencyCode: 'USD',
        lines: [{ description: 'ج1', quantity: 1, unitPrice: 10, unit: 'meter', fabricRollId: cut1.cutPiece.id, originalSalesInvoiceLineId: src1.lines[0].id }],
      })).json().data.id as string;
      assert.equal((await reqAs(tokAdm, 'PATCH', `/api/returns/${r1Id}/confirm`, {})).statusCode, 200);

      const r2Id = (await reqAs(tokAdm, 'POST', '/api/returns', {
        returnType: 'SALES_RETURN', customerId: cust, originalSalesInvoiceId: cut1.invoice.id, currencyCode: 'USD',
        lines: [{ description: 'ج2', quantity: 2, unitPrice: 10, unit: 'meter', fabricRollId: cut1.cutPiece.id, originalSalesInvoiceLineId: src1.lines[0].id }],
      })).json().data.id as string;
      assert.equal((await reqAs(tokAdm, 'PATCH', `/api/returns/${r2Id}/confirm`, {})).statusCode, 200);

      assert.equal(Number((await getRoll(cut1.cutPiece.id)).length_m), 3);
      assert.equal((await reqAs(tokAdm, 'PATCH', `/api/returns/${r1Id}/cancel`, { cancellationReason: 'إلغاء الأول' })).statusCode, 200);
      assert.equal(Number((await getRoll(cut1.cutPiece.id)).length_m), 2);
      assert.equal((await getRoll(cut1.cutPiece.id)).status, 'AVAILABLE');
      assert.equal((await reqAs(tokAdm, 'PATCH', `/api/returns/${r2Id}/cancel`, { cancellationReason: 'إلغاء الثاني' })).statusCode, 200);

      const afterBothCancelled = await getRoll(cut1.cutPiece.id);
      assert.equal(Number(afterBothCancelled.length_m), 0, 'Cut piece length must be 0 after cancelling both returns');
      assert.equal(afterBothCancelled.status, 'SOLD', 'Cut piece status must be SOLD when length reaches 0 (cancel order 1 -> 2)');
      assert.equal(Number(afterBothCancelled.actual_weight_kg), 1.2, 'Cut piece must restore full weight 1.2kg when back to SOLD/0');

      const voidRes = await reqAs(tokAdm, 'POST', `/api/sales-invoices/${cut1.invoice.id}/void`, { reason: 'إلغاء بعد إلغاء المرتجعين' });
      assert.equal(voidRes.statusCode, 200, `Void must succeed after cancelling both returns: ${voidRes.body}`);
      const afterVoid = await getRoll(cut1.cutPiece.id);
      assert.equal(afterVoid.status, 'AVAILABLE');
      assert.equal(Number(afterVoid.length_m), 3);
      assert.equal(Number(afterVoid.actual_weight_kg), 1.2);

      // B) Reverse cancel order (2 then 1) on another cut piece
      const orig2 = await mkRoll(30, 12);
      const cut2 = (await reqAs(tokAdm, 'POST', '/api/inventory/rolls/cut', {
        originalRollId: orig2, cutLengthM: 3, customerId: cust, unitPrice: 10, currencyCode: 'USD',
      })).json().data as { invoice: { id: string }; cutPiece: { id: string } };
      const src2 = (await reqAs(tokAdm, 'GET', `/api/returns/source-invoice/sales/${cut2.invoice.id}`)).json().data as { lines: Array<{ id: string }> };
      const r2a = (await reqAs(tokAdm, 'POST', '/api/returns', {
        returnType: 'SALES_RETURN', customerId: cust, originalSalesInvoiceId: cut2.invoice.id, currencyCode: 'USD',
        lines: [{ description: 'ع1', quantity: 1, unitPrice: 10, unit: 'meter', fabricRollId: cut2.cutPiece.id, originalSalesInvoiceLineId: src2.lines[0].id }],
      })).json().data.id as string;
      assert.equal((await reqAs(tokAdm, 'PATCH', `/api/returns/${r2a}/confirm`, {})).statusCode, 200);
      const r2b = (await reqAs(tokAdm, 'POST', '/api/returns', {
        returnType: 'SALES_RETURN', customerId: cust, originalSalesInvoiceId: cut2.invoice.id, currencyCode: 'USD',
        lines: [{ description: 'ع2', quantity: 2, unitPrice: 10, unit: 'meter', fabricRollId: cut2.cutPiece.id, originalSalesInvoiceLineId: src2.lines[0].id }],
      })).json().data.id as string;
      assert.equal((await reqAs(tokAdm, 'PATCH', `/api/returns/${r2b}/confirm`, {})).statusCode, 200);
      assert.equal((await reqAs(tokAdm, 'PATCH', `/api/returns/${r2b}/cancel`, { cancellationReason: 'إلغاء 2 أولاً' })).statusCode, 200);
      assert.equal((await reqAs(tokAdm, 'PATCH', `/api/returns/${r2a}/cancel`, { cancellationReason: 'إلغاء 1 ثانياً' })).statusCode, 200);
      assert.equal((await getRoll(cut2.cutPiece.id)).status, 'SOLD');
      assert.equal(Number((await getRoll(cut2.cutPiece.id)).actual_weight_kg), 1.2);
      assert.equal((await reqAs(tokAdm, 'POST', `/api/sales-invoices/${cut2.invoice.id}/void`, {})).statusCode, 200);

      // C) Normal fully-sold roll (10m): partial returns 3m + 7m, cancel #1 then cancel #2 -> status SOLD
      const normRoll = await mkRoll(10, 4);
      const normInv = (await reqAs(tokAdm, 'POST', '/api/sales-invoices', {
        invoiceNo: 'AUTO', invoiceDate: '2026-12-30', customerId: cust, warehouseId: wh1, currencyCode: 'USD',
        subtotal: 100, discountTotal: 0, taxTotal: 0, totalAmount: 100, paidAmount: 0, remainingAmount: 100, paymentStatus: 'unpaid',
        confirm: true,
        lines: [{ fabricRollId: normRoll, fabricItemId: item, warehouseId: wh1, description: 'توب كامل', quantity: 10, unit: 'meter', unitPrice: 10, lineTotal: 100 }],
      })).json().data as { id: string };
      const normSrc = (await reqAs(tokAdm, 'GET', `/api/returns/source-invoice/sales/${normInv.id}`)).json().data as { lines: Array<{ id: string }> };
      const nr1 = (await reqAs(tokAdm, 'POST', '/api/returns', {
        returnType: 'SALES_RETURN', customerId: cust, originalSalesInvoiceId: normInv.id, currencyCode: 'USD',
        lines: [{ description: 'ن1', quantity: 3, unitPrice: 10, unit: 'meter', fabricRollId: normRoll, originalSalesInvoiceLineId: normSrc.lines[0].id }],
      })).json().data.id as string;
      assert.equal((await reqAs(tokAdm, 'PATCH', `/api/returns/${nr1}/confirm`, {})).statusCode, 200);
      const nr2 = (await reqAs(tokAdm, 'POST', '/api/returns', {
        returnType: 'SALES_RETURN', customerId: cust, originalSalesInvoiceId: normInv.id, currencyCode: 'USD',
        lines: [{ description: 'ن2', quantity: 7, unitPrice: 10, unit: 'meter', fabricRollId: normRoll, originalSalesInvoiceLineId: normSrc.lines[0].id }],
      })).json().data.id as string;
      assert.equal((await reqAs(tokAdm, 'PATCH', `/api/returns/${nr2}/confirm`, {})).statusCode, 200);
      assert.equal((await reqAs(tokAdm, 'PATCH', `/api/returns/${nr1}/cancel`, { cancellationReason: 'إلغاء ن1' })).statusCode, 200);
      assert.equal((await reqAs(tokAdm, 'PATCH', `/api/returns/${nr2}/cancel`, { cancellationReason: 'إلغاء ن2' })).statusCode, 200);
      const normAfter = await getRoll(normRoll);
      assert.equal(Number(normAfter.length_m), 0);
      assert.equal(normAfter.status, 'SOLD', 'Normal fully-sold roll must return to SOLD when length reaches 0');
    });

    await t.test('Point 2: confirmed cut-invoice edit rejects zero unitPrice', async () => {
      const orig = await mkRoll(40, 8);
      const cut = (await reqAs(tokAdm, 'POST', '/api/inventory/rolls/cut', {
        originalRollId: orig, cutLengthM: 10, customerId: cust, unitPrice: 10, currencyCode: 'USD',
      })).json().data as { invoice: { id: string; invoiceNo: string } };
      const res = await reqAs(tokAdm, 'PUT', `/api/sales-invoices/${cut.invoice.id}/confirmed`, {
        invoiceNo: cut.invoice.invoiceNo, invoiceDate: '2026-12-30', customerId: cust, currencyCode: 'USD',
        subtotal: 0, discountTotal: 0, taxTotal: 0, totalAmount: 0, paidAmount: 0, remainingAmount: 0, paymentStatus: 'unpaid',
        lines: [{ fabricRollId: orig, fabricItemId: item, description: 'سعر صفر', quantity: 10, unit: 'meter', unitPrice: 0, lineTotal: 0 }],
      });
      assert.equal(res.statusCode, 400, `Expected 400 for zero unitPrice on confirmed cut edit, got ${res.statusCode}: ${res.body}`);
      // C-048: تعديل السعر لا يغيّر وصف سطر القص المحفوظ ولا باركود القطعة
      const lineOf = async () => (await reqAs(tokAdm, 'GET', `/api/sales-invoices/${cut.invoice.id}`)).json().data.lines[0] as Record<string, unknown>;
      const was = await lineOf();
      const priced = await reqAs(tokAdm, 'PUT', `/api/sales-invoices/${cut.invoice.id}/confirmed`, {
        invoiceNo: cut.invoice.invoiceNo, invoiceDate: '2026-12-30', customerId: cust, currencyCode: 'USD',
        subtotal: 110, discountTotal: 0, taxTotal: 0, totalAmount: 110, paidAmount: 0, remainingAmount: 110, paymentStatus: 'unpaid',
        lines: [{ fabricRollId: orig, fabricItemId: item, description: 'اسم الخامة', quantity: 10, unit: 'meter', unitPrice: 11, lineTotal: 110 }],
      });
      assert.equal(priced.statusCode, 200, priced.body);
      const now = await lineOf();
      assert.deepEqual([now.description, now.cut_barcode, Number(now.unit_price), Number(now.line_total)], [was.description, was.cut_barcode, 11, 110]);
      assert.ok(was.cut_barcode && was.cut_barcode !== was.roll_barcode);
    });

    await t.test('Point 3: cut log & inv_cut report distinguish legacy voided (SOLD/0) and legacy return to original roll', async () => {
      // Legacy void: invoice VOIDED while cut piece remained SOLD/0 (pre-C-003 behavior)
      const origLegVoid = await mkRoll(40, 8);
      const cutLegVoid = (await reqAs(tokAdm, 'POST', '/api/inventory/rolls/cut', {
        originalRollId: origLegVoid, cutLengthM: 8, customerId: cust, unitPrice: 10, currencyCode: 'USD',
      })).json().data as { invoice: { id: string }; cutPiece: { id: string; barcode: string }; cutLogId: string };
      await db.query("UPDATE sales_invoices SET document_status='VOIDED', voided_at=now() WHERE id=$1", [cutLegVoid.invoice.id]);
      // Cut piece stays SOLD / 0m (simulating legacy pre-C-003 void)

      // Legacy return: confirmed return line pointing to original_roll_id (cut piece still SOLD/0)
      const origLegRet = await mkRoll(40, 8);
      const cutLegRet = (await reqAs(tokAdm, 'POST', '/api/inventory/rolls/cut', {
        originalRollId: origLegRet, cutLengthM: 6, customerId: cust, unitPrice: 10, currencyCode: 'USD',
      })).json().data as { invoice: { id: string }; cutPiece: { id: string; barcode: string }; cutLogId: string };
      const legLineId = (await db.query<{ id: string }>('SELECT id FROM sales_invoice_lines WHERE invoice_id=$1 LIMIT 1', [cutLegRet.invoice.id])).rows[0].id;
      const legRetId = randomUUID();
      await db.query(
        `INSERT INTO return_invoices(id,company_id,return_no,return_type,status,customer_id,original_sales_invoice_id,return_date,currency_code,exchange_rate_to_usd,subtotal,total_amount,subtotal_usd,total_amount_usd)
         VALUES ($1,$2,'RTN-LEG-OLD','SALES_RETURN','CONFIRMED',$3,$4,'2026-12-30','USD',1,60,60,60,60)`,
        [legRetId, co, cust, cutLegRet.invoice.id],
      );
      await db.query(
        `INSERT INTO return_invoice_lines(company_id,return_invoice_id,description,quantity,unit,unit_price,line_total,fabric_roll_id,fabric_item_id,original_sales_invoice_line_id)
         VALUES ($1,$2,'مرتجع قديم للأصل',6,'meter',10,60,$3,$4,$5)`,
        [co, legRetId, origLegRet, item, legLineId],
      );

      const logRes = await reqAs(tokAdm, 'GET', '/api/inventory/rolls/cut-log?limit=50');
      assert.equal(logRes.statusCode, 200);
      const rows = logRes.json().data as Array<{ id: string; piece_lifecycle_status: string; returned_qty: number }>;
      const legVoidRow = rows.find((r) => r.id === cutLegVoid.cutLogId);
      assert.ok(legVoidRow);
      assert.equal(legVoidRow.piece_lifecycle_status, 'VOIDED_INVOICE', 'Legacy void with SOLD/0 piece must NOT claim piece is in stock (must be VOIDED_INVOICE)');

      const legRetRow = rows.find((r) => r.id === cutLegRet.cutLogId);
      assert.ok(legRetRow);
      assert.equal(legRetRow.returned_qty, 0, 'Legacy return to original roll must NOT count as returned cut piece');
      assert.equal(legRetRow.piece_lifecycle_status, 'SOLD', 'Legacy return to original roll must NOT label cut piece as returned');

      const rpt = await reportInventoryCuttingEfficiency(co, {});
      const rptVoid = rpt.rows.find((r) => r.cut_barcode === cutLegVoid.cutPiece.barcode);
      assert.ok(rptVoid);
      assert.equal(rptVoid.cut_status, 'فاتورة ملغاة', 'inv_cut must show فاتورة ملغاة (without القطعة بالمخزون) when cut piece is SOLD/0');

      const rptRet = rpt.rows.find((r) => r.cut_barcode === cutLegRet.cutPiece.barcode);
      assert.ok(rptRet);
      assert.equal(rptRet.cut_status, 'مباع', 'inv_cut must NOT label legacy original-roll return as returned cut piece');
    });

    await t.test('Point 4: warehouse scope applies ONLY to cut lines (regular sales & purchase returns keep 46140d8f behavior; cut rejection names warehouse)', async () => {
      // Regular sales invoice in wh1 -> wh2User CAN still see & return it (same as base 46140d8f)
      const regRollW1 = await mkRoll(25, 5, wh1);
      const regSale = (await reqAs(tokAdm, 'POST', '/api/sales-invoices', {
        invoiceNo: 'AUTO', invoiceDate: '2026-12-30', customerId: cust, warehouseId: wh1, currencyCode: 'USD',
        subtotal: 250, discountTotal: 0, taxTotal: 0, totalAmount: 250, paidAmount: 0, remainingAmount: 250, paymentStatus: 'unpaid',
        confirm: true,
        lines: [{ fabricRollId: regRollW1, fabricItemId: item, warehouseId: wh1, description: 'بيع عادي م1', quantity: 25, unit: 'meter', unitPrice: 10, lineTotal: 250 }],
      })).json().data as { id: string; invoiceNo?: string; invoice_no?: string };
      const regSaleNo = regSale.invoiceNo ?? regSale.invoice_no ?? '';
      assert.ok(regSaleNo.length > 0, 'regSale invoiceNo must be non-empty');

      const wh2RegElig = await reqAs(tokWh2, 'GET', `/api/returns/eligible-sales-invoices?search=${encodeURIComponent(regSaleNo)}`);
      assert.equal(wh2RegElig.statusCode, 200);
      assert.equal(wh2RegElig.json().total, 1, 'wh2 user must still see regular sales invoice in wh1 (base 46140d8f behavior)');
      const wh2RegSrc = await reqAs(tokWh2, 'GET', `/api/returns/source-invoice/sales/${regSale.id}`);
      assert.equal(wh2RegSrc.statusCode, 200, 'wh2 user must still open regular sales source invoice in wh1');
      const wh2RegRet = await reqAs(tokWh2, 'POST', '/api/returns', {
        returnType: 'SALES_RETURN', customerId: cust, originalSalesInvoiceId: regSale.id, currencyCode: 'USD',
        lines: [{ description: 'مرتجع عادي', quantity: 5, unitPrice: 10, unit: 'meter', fabricRollId: regRollW1, originalSalesInvoiceLineId: wh2RegSrc.json().data.lines[0].id }],
      });
      assert.equal(wh2RegRet.statusCode, 201, `wh2 user must still create regular sales return: ${wh2RegRet.body}`);

      // Purchase invoice in wh1 -> wh2User CAN still see & open it (same as base 46140d8f)
      const purRollW1 = await mkRoll(20, 4, wh1);
      const purInvId = randomUUID();
      await db.query(
        `INSERT INTO purchase_invoices(id,company_id,invoice_no,invoice_date,supplier_id,warehouse_id,currency_code,exchange_rate_to_usd,subtotal,total_amount,subtotal_usd,total_amount_usd,document_status)
         VALUES ($1,$2,'PI-W1-001','2026-12-30',$3,$4,'USD',1,80,80,80,80,'CONFIRMED')`,
        [purInvId, co, supp, wh1],
      );
      await db.query(
        `INSERT INTO purchase_invoice_lines(company_id,invoice_id,line_no,description,quantity,unit,unit_cost,line_total,fabric_roll_id,fabric_item_id)
         VALUES ($1,$2,1,'شراء م1',20,'meter',4,80,$3,$4)`,
        [co, purInvId, purRollW1, item],
      );
      const wh2PurElig = await reqAs(tokWh2, 'GET', '/api/returns/eligible-purchase-invoices?search=PI-W1-001');
      assert.equal(wh2PurElig.statusCode, 200);
      assert.equal(wh2PurElig.json().total, 1, 'wh2 user must still see purchase invoice in wh1 (base 46140d8f behavior)');
      const wh2PurSrc = await reqAs(tokWh2, 'GET', `/api/returns/source-invoice/purchase/${purInvId}`);
      assert.equal(wh2PurSrc.statusCode, 200, 'wh2 user must still open purchase source invoice in wh1');

      // Cut invoice in wh1 -> wh2User MUST be rejected with 403 and explicit warehouse message!
      const origCutW1 = await mkRoll(30, 6, wh1);
      const cutW1 = (await reqAs(tokAdm, 'POST', '/api/inventory/rolls/cut', {
        originalRollId: origCutW1, cutLengthM: 5, customerId: cust, unitPrice: 10, currencyCode: 'USD',
      })).json().data as { invoice: { id: string }; cutPiece: { id: string; barcode: string } };

      const wh2CutSrc = await reqAs(tokWh2, 'GET', `/api/returns/source-invoice/sales/${cutW1.invoice.id}`);
      assert.equal(wh2CutSrc.statusCode, 403, `Expected 403 for wh2 user on wh1 cut source invoice, got ${wh2CutSrc.statusCode}: ${wh2CutSrc.body}`);
      assert.match(String(wh2CutSrc.json().error ?? wh2CutSrc.body), /المستودع/, 'Error message must explicitly mention warehouse');

      const wh2CutRet = await reqAs(tokWh2, 'POST', '/api/returns', {
        returnType: 'SALES_RETURN', customerId: cust, originalSalesInvoiceId: cutW1.invoice.id, currencyCode: 'USD',
        lines: [{ description: 'مرتجع قص خارج المستودع', quantity: 5, unitPrice: 10, unit: 'meter', fabricRollId: cutW1.cutPiece.id }],
      });
      assert.equal(wh2CutRet.statusCode, 403, `Expected 403 for wh2 user creating wh1 cut return, got ${wh2CutRet.statusCode}: ${wh2CutRet.body}`);
      assert.match(String(wh2CutRet.json().error ?? wh2CutRet.body), /المستودع/, 'Create return error message must explicitly mention warehouse');
    });

    await app.close();
  } finally {
    const { setPoolOverrideForTests } = await import('../db/pool.js');
    setPoolOverrideForTests(null);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});

test('C-003 fix-5 perf: listEligibleSalesInvoices stays < 200ms on 6,000 invoices and 60,000 lines', {
  skip: SKIP,
}, async () => {
  const url = getLocalTestDbUrl();
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  const schema = 'c003_perf_' + randomUUID().replaceAll('-', '');
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await admin.query(`SET search_path TO ${schema},public`);
    await runAllMigrations(admin);

    const co = randomUUID(), wh = randomUUID(), cust = randomUUID(), item = randomUUID();
    await admin.query("INSERT INTO companies(id,code,name,is_active) VALUES ($1,'TR','أداء',true)", [co]);
    await admin.query("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W1','م1')", [wh, co]);
    await admin.query("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل')", [cust, co]);
    await admin.query("INSERT INTO fabric_items(id,company_id,name,internal_code,is_active) VALUES ($1,$2,'كتان','LN-P',true)", [item, co]);

    // Bulk seed 6,000 confirmed invoices and 60,000 lines (10 lines each)
    await admin.query(
      `INSERT INTO sales_invoices(id,company_id,invoice_no,invoice_date,customer_id,warehouse_id,currency_code,exchange_rate_to_usd,subtotal,total_amount,subtotal_usd,total_amount_usd,document_status)
       SELECT gen_random_uuid(), $1, 'FB' || lpad(g::text, 7, '0'), DATE '2026-12-01' + (g % 28), $2, $3, 'USD', 1, 100, 100, 100, 100, 'CONFIRMED'
         FROM generate_series(1, 6000) g`,
      [co, cust, wh],
    );
    await admin.query(
      `INSERT INTO sales_invoice_lines(company_id,invoice_id,line_no,description,quantity,unit,unit_price,line_total,fabric_item_id)
       SELECT si.company_id, si.id, n, 'بند ' || n, 10, 'meter', 1, 10, $2
         FROM sales_invoices si
         CROSS JOIN generate_series(1, 10) n
        WHERE si.company_id = $1`,
      [co, item],
    );
    await admin.query('ANALYZE sales_invoices, sales_invoice_lines, fabric_rolls, fabric_roll_cuts, return_invoices, return_invoice_lines');

    const { listEligibleSalesInvoices } = await import('../services/returnInvoiceEligibilityService.js');

    const t0 = performance.now();
    const resSearchAll = await listEligibleSalesInvoices(admin as unknown as pg.PoolClient, {
      companyId: co,
      search: 'FB',
      page: 1,
      pageSize: 20,
    });
    const elapsedSearchAll = performance.now() - t0;
    assert.equal(resSearchAll.total, 6000);
    assert.equal(resSearchAll.rows.length, 20);
    assert.ok(elapsedSearchAll < 200, `listEligibleSalesInvoices(search='FB') took ${elapsedSearchAll.toFixed(1)}ms, expected < 200ms`);

    const t1 = performance.now();
    const resSearchMiss = await listEligibleSalesInvoices(admin as unknown as pg.PoolClient, {
      companyId: co,
      search: '9999999',
      page: 1,
      pageSize: 20,
    });
    const elapsedMiss = performance.now() - t1;
    assert.equal(resSearchMiss.total, 0);
    assert.ok(elapsedMiss < 200, `listEligibleSalesInvoices(search='9999999') took ${elapsedMiss.toFixed(1)}ms, expected < 200ms`);
    console.info(`PERF_6K_60K: search='FB' ${elapsedSearchAll.toFixed(1)}ms, search='9999999' ${elapsedMiss.toFixed(1)}ms`);
  } finally {
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
    await admin.end();
  }
});


