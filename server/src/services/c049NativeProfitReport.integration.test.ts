import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('C-049: profit and sales reports convert unconverted branch-currency (EGP) invoices at current active rate without altering USD or converted invoices', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();

  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    const { createSalesInvoice } = await import('./salesInvoiceService.js');
    const {
      reportProfitDetails,
      reportSalesByColor,
      reportSalesByItem,
      reportSalesByItemColorForCustomer,
      reportSalesMargins,
      reportSalesSummary,
    } = await import('./reportServiceMore.js');

    const clientProxy = {
      query: (sql: string, params?: unknown[]) => db.query(sql, params),
      release: () => undefined,
      on: () => undefined,
    } as unknown as pg.PoolClient;

    await db.query('BEGIN');
    const schema = 'c049_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
      await db.query(await readFile(new URL(file, dir), 'utf8'));
    }
    setPoolOverrideForTests({
      connect: async () => clientProxy,
      query: (sql: string, params?: unknown[]) => db.query(sql, params),
      on: () => undefined,
    });

    // ── Branch 1: Egypt (EGP native ledger, usd_converted = false) ──
    const egCo = randomUUID();
    const egUser = randomUUID();
    const egWh = randomUUID();
    const egCust = randomUUID();
    const egItem = randomUUID();
    const egColor = randomUUID();

    await db.query(
      `INSERT INTO companies (id, code, name, base_currency_code, default_currency_code, is_active)
       VALUES ($1, 'EG-049', 'فرع مصر اختبار', 'USD', 'EGP', true)`,
      [egCo],
    );
    await db.query(
      `INSERT INTO users (id, company_id, username, full_name, password_hash, role, is_active)
       VALUES ($1, $2, 'eg_u049', 'مستخدم اختبار', 'x', 'admin', true)`,
      [egUser, egCo],
    );
    await db.query(
      `INSERT INTO warehouses (id, company_id, code, name, type, fabric_stage, is_active)
       VALUES ($1, $2, 'WH-EG', 'مستودع مصر', 'FINISHED', 'FINISHED', true)`,
      [egWh, egCo],
    );
    await db.query(
      `INSERT INTO customers (id, company_id, code, name, is_active)
       VALUES ($1, $2, 'C-EG', 'عميل فرع مصر', true)`,
      [egCust, egCo],
    );
    await db.query(
      `INSERT INTO fabric_colors (id, company_id, color_code, name_ar, is_active)
       VALUES ($1, $2, 'V1', 'أسود', true)`,
      [egColor, egCo],
    );
    await db.query(
      `INSERT INTO fabric_items (id, company_id, internal_code, supplier_code, name, unit, fabric_stage, is_active)
       VALUES ($1, $2, 'IT-049', '049', 'خامة كريب', 'meter', 'FINISHED', true)`,
      [egItem, egCo],
    );
    await db.query(
      `INSERT INTO exchange_rates (company_id, currency_code, currency_name_ar, exchange_rate_to_usd, is_base, is_active)
       VALUES ($1, 'USD', 'دولار', 1, true, true),
              ($1, 'EGP', 'جنيه مصري', 50, false, true)
       ON CONFLICT (company_id, currency_code) DO UPDATE
       SET exchange_rate_to_usd = EXCLUDED.exchange_rate_to_usd, is_active = true`,
      [egCo],
    );

    // 1) Sale 500 EGP (10m @ 50 EGP), cost 2.94 USD (10m @ 0.294 USD) -> sale 10.00, profit 7.06
    const roll1 = randomUUID();
    await db.query(
      `INSERT INTO fabric_rolls (id, company_id, barcode, item_id, color_id, warehouse_id, length_m, unit_cost, currency_code, status, entry_basis)
       VALUES ($1, $2, 'R049-01', $3, $4, $5, 10, 0.294, 'USD', 'AVAILABLE', 'LENGTH')`,
      [roll1, egCo, egItem, egColor, egWh],
    );
    const inv1 = await createSalesInvoice(clientProxy, egCo, egUser, {
      invoiceNo: 'AUTO',
      customerId: egCust,
      warehouseId: egWh,
      invoiceDate: '2026-12-28',
      currencyCode: 'EGP',
      exchangeRateToUsd: 50,
      convertToUsd: true, // nativeLedgerPolicy forces usd_converted=false on EGP!
      subtotal: 500,
      discountTotal: 0,
      taxTotal: 0,
      totalAmount: 500,
      paidAmount: 0,
      remainingAmount: 500,
      confirm: true,
      lines: [
        {
          description: 'خامة كريب - أسود',
          fabricItemId: egItem,
          fabricRollId: roll1,
          quantity: 10,
          unit: 'meter',
          unitPrice: 50,
          lineDiscount: 0,
          lineTax: 0,
          lineTotal: 500,
        },
      ],
    });

    // Verify nativeLedgerPolicy saved usd_converted=false and *_usd=0
    const storedInv1 = (
      await db.query(
        `SELECT usd_converted, exchange_rate_to_usd::float AS rate, total_amount_usd::float AS total_usd
           FROM sales_invoices WHERE id = $1`,
        [inv1.id],
      )
    ).rows[0];
    assert.equal(storedInv1.usd_converted, false);
    assert.equal(storedInv1.total_usd, 0);

    const prof1 = await reportProfitDetails(egCo, {});
    assert.equal(prof1.rows.length, 1);
    assert.equal(prof1.rows[0].sales_amount, '10.00');
    assert.equal(prof1.rows[0].cost_amount, '2.94');
    assert.equal(prof1.rows[0].gross_profit, '7.06');
    assert.equal(prof1.rows[0].remaining_amount, '10.00');
    assert.equal(prof1.rows[0].receivable_profit, '7.06');
    assert.equal(prof1.totals?.sales_amount, '10.00');
    assert.equal(prof1.totals?.cost_amount, '2.94');
    assert.equal(prof1.totals?.gross_profit, '7.06');
    const rateWarn1 = prof1.warnings?.find((w) => w.code === 'BRANCH_CURRENCY_CURRENT_RATE');
    assert.ok(rateWarn1, 'must emit BRANCH_CURRENCY_CURRENT_RATE warning');
    assert.equal(rateWarn1.message, 'فواتير بعملة الفرع محسوبة بسعر الصرف الحالي: 50 EGP');

    const profLine1 = await reportProfitDetails(egCo, { detailLevel: 'line' });
    assert.equal(profLine1.rows[0].sales_amount, '10.00');
    assert.equal(profLine1.rows[0].cost_amount, '2.94');
    assert.equal(profLine1.rows[0].gross_profit, '7.06');

    const margins1 = await reportSalesMargins(egCo, {});
    assert.equal(Number(margins1.rows[0].revenue), 10);
    assert.equal(Number(margins1.rows[0].cost), 2.94);
    assert.equal(Number(margins1.rows[0].margin), 7.06);

    const byItem1 = await reportSalesByItem(egCo, {});
    assert.equal(byItem1.rows[0].net_sales_amount, '10.00');
    assert.equal(byItem1.rows[0].cost_amount, '2.94');
    assert.equal(byItem1.rows[0].gross_profit, '7.06');

    const byColor1 = await reportSalesByColor(egCo, {});
    assert.equal(Number(byColor1.rows[0].amount), 10);

    const summary1 = await reportSalesSummary(egCo);
    const usdSummaryRow = summary1.rows.find((r) => r.k === 'إجمالي فواتير بيع (USD)');
    assert.equal(usdSummaryRow?.v, 'USD 10.00');

    // 2) Partial return on inv1: return 2m = 100 EGP (unconverted: usd_converted=false, *_usd=0)
    const inv1LineId = (
      await db.query(`SELECT id FROM sales_invoice_lines WHERE invoice_id = $1 LIMIT 1`, [inv1.id])
    ).rows[0].id as string;
    const retId = randomUUID();
    await db.query(
      `INSERT INTO return_invoices (
         id, company_id, return_no, return_type, customer_id, original_sales_invoice_id,
         settlement_type, return_date, currency_code, exchange_rate_to_usd,
         subtotal, discount_total, tax_total, total_amount,
         subtotal_usd, discount_total_usd, tax_total_usd, total_amount_usd,
         status, usd_converted
       ) VALUES ($1, $2, 'SR-049-1', 'SALES_RETURN', $3, $4, 'CREDIT_BALANCE', '2026-12-29', 'EGP', 1, 100, 0, 0, 100, 0, 0, 0, 0, 'CONFIRMED', false)`,
      [retId, egCo, egCust, inv1.id],
    );
    await db.query(
      `INSERT INTO return_invoice_lines (
         company_id, return_invoice_id, description, fabric_item_id, fabric_roll_id,
         original_sales_invoice_line_id, quantity, unit, unit_price, line_total, unit_price_usd, line_total_usd
       ) VALUES ($1, $2, 'مرتجع جزئي', $3, $4, $5, 2, 'meter', 50, 100, 0, 0)`,
      [egCo, retId, egItem, roll1, inv1LineId],
    );

    const profAfterRet = await reportProfitDetails(egCo, {});
    assert.equal(profAfterRet.rows[0].sales_amount, '8.00');
    assert.equal(profAfterRet.rows[0].cost_amount, '2.35');
    assert.equal(profAfterRet.rows[0].gross_profit, '5.65');
    assert.equal(profAfterRet.rows[0].remaining_amount, '8.00');

    const profLineAfterRet = await reportProfitDetails(egCo, { detailLevel: 'line' });
    assert.equal(profLineAfterRet.rows[0].sales_amount, '8.00');
    assert.equal(profLineAfterRet.rows[0].cost_amount, '2.35');
    assert.equal(profLineAfterRet.rows[0].gross_profit, '5.65');

    const custTreeAfterRet = await reportSalesByItemColorForCustomer(egCo, egCust, '2026-12-01', '2026-12-31');
    assert.equal(custTreeAfterRet[0].net_sales_amount, '10.00');
    assert.equal(custTreeAfterRet[0].returned_amount, '2.00');
    assert.equal(custTreeAfterRet[0].net_amount_after_returns, '8.00');

    // Remove the partial return via savepoint/delete inside isolated schema to test discount cleanly
    await db.query(`DELETE FROM return_invoice_lines WHERE return_invoice_id = $1`, [retId]);
    await db.query(`DELETE FROM return_invoices WHERE id = $1`, [retId]);

    // 3) Discounted EGP invoice + EGP-denominated roll cost (147 EGP / 50 = 2.94 USD; 500 - 50 = 450 EGP -> 9.00 USD, profit 6.06)
    const roll2 = randomUUID();
    await db.query(
      `INSERT INTO fabric_rolls (id, company_id, barcode, item_id, color_id, warehouse_id, length_m, unit_cost, currency_code, status, entry_basis)
       VALUES ($1, $2, 'R049-02', $3, $4, $5, 10, 14.7, 'EGP', 'AVAILABLE', 'LENGTH')`,
      [roll2, egCo, egItem, egColor, egWh],
    );
    const inv2 = await createSalesInvoice(clientProxy, egCo, egUser, {
      invoiceNo: 'AUTO',
      customerId: egCust,
      warehouseId: egWh,
      invoiceDate: '2026-12-29',
      currencyCode: 'EGP',
      exchangeRateToUsd: 50,
      subtotal: 500,
      discountTotal: 50,
      taxTotal: 0,
      totalAmount: 450,
      paidAmount: 0,
      remainingAmount: 450,
      confirm: true,
      lines: [
        {
          description: 'خامة كريب مخصومة',
          fabricItemId: egItem,
          fabricRollId: roll2,
          quantity: 10,
          unit: 'meter',
          unitPrice: 50,
          lineDiscount: 0,
          lineTax: 0,
          lineTotal: 500,
        },
      ],
    });
    await db.query(
      `UPDATE sales_invoices SET paid_amount = 450, remaining_amount = 0, payment_status = 'paid' WHERE id = $1`,
      [inv2.id],
    );

    const profWithDisc = await reportProfitDetails(egCo, {});
    const rowInv2 = profWithDisc.rows.find((r) => r.invoice_id === inv2.id);
    assert.ok(rowInv2);
    assert.equal(rowInv2.sales_amount, '9.00');
    assert.equal(rowInv2.cost_amount, '2.94');
    assert.equal(rowInv2.gross_profit, '6.06');
    assert.equal(rowInv2.realized_profit, '6.06');
    assert.equal(profWithDisc.totals?.sales_amount, '19.00');
    assert.equal(profWithDisc.totals?.cost_amount, '5.88');
    assert.equal(profWithDisc.totals?.gross_profit, '13.12');

    // Verify EGP cost uses SAME active rate when active rate changes (e.g. 50 -> 49: 450/49=9.18, 147/49=3.00, profit 6.18)
    await db.query(`UPDATE exchange_rates SET exchange_rate_to_usd = 49 WHERE company_id = $1 AND currency_code = 'EGP'`, [egCo]);
    const profRate49 = await reportProfitDetails(egCo, {});
    const rowInv2At49 = profRate49.rows.find((r) => r.invoice_id === inv2.id);
    assert.equal(rowInv2At49?.sales_amount, '9.18');
    assert.equal(rowInv2At49?.cost_amount, '3.00');
    assert.equal(rowInv2At49?.gross_profit, '6.18');
    await db.query(`UPDATE exchange_rates SET exchange_rate_to_usd = 50 WHERE company_id = $1 AND currency_code = 'EGP'`, [egCo]);

    // 4) Uncosted goods («بلا تكلفة بعد») preserved
    const roll3 = randomUUID();
    await db.query(
      `INSERT INTO fabric_rolls (id, company_id, barcode, item_id, color_id, warehouse_id, length_m, unit_cost, currency_code, status, entry_basis)
       VALUES ($1, $2, 'R049-03', $3, $4, $5, 10, NULL, 'EGP', 'AVAILABLE', 'LENGTH')`,
      [roll3, egCo, egItem, egColor, egWh],
    );
    const inv3 = await createSalesInvoice(clientProxy, egCo, egUser, {
      invoiceNo: 'AUTO',
      customerId: egCust,
      warehouseId: egWh,
      invoiceDate: '2026-12-30',
      currencyCode: 'EGP',
      subtotal: 500,
      discountTotal: 0,
      taxTotal: 0,
      totalAmount: 500,
      paidAmount: 0,
      remainingAmount: 500,
      confirm: true,
      lines: [
        {
          description: 'بضاعة بلا تكلفة بعد',
          fabricItemId: egItem,
          fabricRollId: roll3,
          quantity: 10,
          unit: 'meter',
          unitPrice: 50,
          lineDiscount: 0,
          lineTax: 0,
          lineTotal: 500,
        },
      ],
    });
    const profUncosted = await reportProfitDetails(egCo, {});
    const rowInv3 = profUncosted.rows.find((r) => r.invoice_id === inv3.id);
    assert.equal(rowInv3?.sales_amount, '10.00');
    assert.equal(rowInv3?.cost_quality, 'MISSING_COST');
    assert.equal(rowInv3?.cost_quality_label, 'بلا تكلفة بعد');
    assert.equal(rowInv3?.gross_profit, null);
    assert.equal(profUncosted.totals?.gross_profit, '13.12', 'uncosted invoice must not enter total profit');

    // 5) Missing active exchange rate: neither 0 nor a loss (-2.94), labeled «بلا سعر صرف», excluded from total profit, warning with invoice count
    await db.query(`UPDATE exchange_rates SET is_active = false WHERE company_id = $1 AND currency_code = 'EGP'`, [egCo]);
    const profNoRate = await reportProfitDetails(egCo, {});
    for (const r of profNoRate.rows) {
      assert.equal(r.cost_quality, 'MISSING_EXCHANGE_RATE');
      assert.equal(r.cost_quality_label, 'بلا سعر صرف');
      assert.equal(r.sales_amount, null);
      assert.equal(r.gross_profit, null);
      assert.equal(r.realized_profit, null);
      assert.equal(r.receivable_profit, null);
    }
    assert.equal(profNoRate.totals?.gross_profit, '0.00', 'must not be negative (-2.94 loss)');
    const missingRateWarn = profNoRate.warnings?.find((w) => w.code === 'MISSING_EXCHANGE_RATE');
    assert.ok(missingRateWarn, 'must emit MISSING_EXCHANGE_RATE warning');
    assert.equal(missingRateWarn.count, 3);
    assert.equal(
      profNoRate.warnings?.some((w) => w.code === 'BRANCH_CURRENCY_CURRENT_RATE'),
      false,
      'must not claim conversion by current rate when no active rate exists',
    );

    const marginsNoRate = await reportSalesMargins(egCo, {});
    assert.equal(Number(marginsNoRate.totals?.margin ?? 0), 0, 'margins must not show negative loss when rate is missing');

    // ── Branch 2: USD branch with USD invoice and usd_converted=true foreign invoice — numbers unchanged ──
    const trCo = randomUUID();
    const trUser = randomUUID();
    const trWh = randomUUID();
    const trCust = randomUUID();
    const trItem = randomUUID();

    await db.query(
      `INSERT INTO companies (id, code, name, base_currency_code, default_currency_code, is_active)
       VALUES ($1, 'TR-049', 'فرع دولاري اختبار', 'USD', 'USD', true)`,
      [trCo],
    );
    await db.query(
      `INSERT INTO users (id, company_id, username, full_name, password_hash, role, is_active)
       VALUES ($1, $2, 'tr_u049', 'مستخدم دولاري', 'x', 'admin', true)`,
      [trUser, trCo],
    );
    await db.query(
      `INSERT INTO warehouses (id, company_id, code, name, type, fabric_stage, is_active)
       VALUES ($1, $2, 'WH-TR', 'مستودع رئيسي', 'FINISHED', 'FINISHED', true)`,
      [trWh, trCo],
    );
    await db.query(
      `INSERT INTO customers (id, company_id, code, name, is_active)
       VALUES ($1, $2, 'C-TR', 'عميل دولاري', true)`,
      [trCust, trCo],
    );
    await db.query(
      `INSERT INTO fabric_items (id, company_id, internal_code, supplier_code, name, unit, fabric_stage, is_active)
       VALUES ($1, $2, 'IT-TR', 'TR1', 'خامة بوبلين', 'meter', 'FINISHED', true)`,
      [trItem, trCo],
    );
    await db.query(
      `INSERT INTO exchange_rates (company_id, currency_code, currency_name_ar, exchange_rate_to_usd, is_base, is_active)
       VALUES ($1, 'USD', 'دولار', 1, true, true),
              ($1, 'TRY', 'ليرة تركية', 30, false, true)
       ON CONFLICT (company_id, currency_code) DO UPDATE
       SET exchange_rate_to_usd = EXCLUDED.exchange_rate_to_usd, is_active = true`,
      [trCo],
    );

    const trRollUsd = randomUUID();
    const trRollTry = randomUUID();
    await db.query(
      `INSERT INTO fabric_rolls (id, company_id, barcode, item_id, warehouse_id, length_m, unit_cost, currency_code, status, entry_basis)
       VALUES ($1, $2, 'R-USD-1', $3, $4, 10, 6, 'USD', 'AVAILABLE', 'LENGTH'),
              ($5, $2, 'R-TRY-1', $3, $4, 10, 5, 'USD', 'AVAILABLE', 'LENGTH')`,
      [trRollUsd, trCo, trItem, trWh, trRollTry],
    );

    await createSalesInvoice(clientProxy, trCo, trUser, {
      invoiceNo: 'AUTO',
      customerId: trCust,
      warehouseId: trWh,
      invoiceDate: '2026-12-28',
      currencyCode: 'USD',
      subtotal: 100,
      discountTotal: 0,
      taxTotal: 0,
      totalAmount: 100,
      paidAmount: 0,
      remainingAmount: 100,
      confirm: true,
      lines: [
        {
          description: 'بيع دولاري',
          fabricItemId: trItem,
          fabricRollId: trRollUsd,
          quantity: 10,
          unit: 'meter',
          unitPrice: 10,
          lineDiscount: 0,
          lineTax: 0,
          lineTotal: 100,
        },
      ],
    });

    await createSalesInvoice(clientProxy, trCo, trUser, {
      invoiceNo: 'AUTO',
      customerId: trCust,
      warehouseId: trWh,
      invoiceDate: '2026-12-29',
      currencyCode: 'TRY',
      exchangeRateToUsd: 30,
      convertToUsd: true,
      subtotal: 3000,
      discountTotal: 0,
      taxTotal: 0,
      totalAmount: 3000,
      paidAmount: 0,
      remainingAmount: 3000,
      confirm: true,
      lines: [
        {
          description: 'بيع محول للدولار',
          fabricItemId: trItem,
          fabricRollId: trRollTry,
          quantity: 10,
          unit: 'meter',
          unitPrice: 300,
          lineDiscount: 0,
          lineTax: 0,
          lineTotal: 3000,
        },
      ],
    });

    // Change active TRY rate to 40 — usd_converted=true invoice MUST keep its historical 100.00 USD!
    await db.query(`UPDATE exchange_rates SET exchange_rate_to_usd = 40 WHERE company_id = $1 AND currency_code = 'TRY'`, [trCo]);

    const trProf = await reportProfitDetails(trCo, {});
    assert.equal(trProf.totals?.sales_amount, '200.00');
    assert.equal(trProf.totals?.cost_amount, '110.00');
    assert.equal(trProf.totals?.gross_profit, '90.00');
    assert.equal(
      trProf.warnings?.some((w) => w.code === 'BRANCH_CURRENCY_CURRENT_RATE' || w.code === 'MISSING_EXCHANGE_RATE'),
      false,
    );

    setPoolOverrideForTests(null);
  } finally {
    setPoolOverrideForTests(null);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
