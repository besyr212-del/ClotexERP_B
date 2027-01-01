import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('C-058 / C-049 TEST-EG scenario: 160 EGP sale with 100 EGP cost at branch rate 50 reports 3.20 / 2.00 / 1.20, and raising cost to 108 EGP reports profit 1.04', {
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
    const { setGeneralFabricCost } = await import('./generalFabricCostService.js');
    const { reportProfitDetails } = await import('./reportServiceMore.js');

    const clientProxy = {
      query: (sql: string, params?: unknown[]) => db.query(sql, params),
      release: () => undefined,
      on: () => undefined,
    } as unknown as pg.PoolClient;

    await db.query('BEGIN');
    const schema = 'c058_' + randomUUID().replaceAll('-', '');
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

    const egCo = randomUUID();
    const egUser = randomUUID();
    const egWh = randomUUID();
    const egCust = randomUUID();
    const egItem = randomUUID();
    const egColor = randomUUID();
    const egRoll = randomUUID();

    await db.query(
      `INSERT INTO companies (id, code, name, base_currency_code, default_currency_code, is_active)
       VALUES ($1, 'TEST-EG', 'فرع مصر تجريبي', 'USD', 'EGP', true)`,
      [egCo],
    );
    await db.query(
      `INSERT INTO users (id, company_id, username, full_name, password_hash, role, is_active)
       VALUES ($1, $2, 'test_eg_u058', 'محاسب مصر', 'x', 'admin', true)`,
      [egUser, egCo],
    );
    await db.query(
      `INSERT INTO warehouses (id, company_id, code, name, type, fabric_stage, is_active)
       VALUES ($1, $2, 'WH-EG', 'مستودع مصر', 'FINISHED', 'FINISHED', true)`,
      [egWh, egCo],
    );
    await db.query(
      `INSERT INTO customers (id, company_id, code, name, is_active)
       VALUES ($1, $2, 'C-EG-058', 'عميل مصر', true)`,
      [egCust, egCo],
    );
    await db.query(
      `INSERT INTO fabric_colors (id, company_id, color_code, name_ar, is_active)
       VALUES ($1, $2, 'V1', 'كحلي', true)`,
      [egColor, egCo],
    );
    await db.query(
      `INSERT INTO fabric_items (id, company_id, internal_code, supplier_code, name, unit, fabric_stage, is_active)
       VALUES ($1, $2, 'IT-058', '058', 'خامة اختبار مصر', 'meter', 'FINISHED', true)`,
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
    await db.query(
      `INSERT INTO fabric_rolls (id, company_id, barcode, item_id, color_id, warehouse_id, length_m, entry_basis, status)
       VALUES ($1, $2, 'R-058-EG', $3, $4, $5, 10, 'LENGTH', 'AVAILABLE')`,
      [egRoll, egCo, egItem, egColor, egWh],
    );

    // 1) Set general fabric cost = 10 EGP/m -> 10m roll total cost = 100 EGP
    await setGeneralFabricCost(clientProxy, egCo, egUser, {
      itemId: egItem,
      basis: 'METER',
      unitCost: 10,
    });

    // 2) Sell 10m for 160 EGP (16 EGP/m) even if caller passes convertToUsd=true, exchangeRateToUsd=50
    const sale = await createSalesInvoice(clientProxy, egCo, egUser, {
      invoiceNo: '-',
      customerId: egCust,
      warehouseId: egWh,
      invoiceDate: '2026-12-30',
      currencyCode: 'EGP',
      exchangeRateToUsd: 50,
      convertToUsd: true,
      subtotal: 160,
      discountTotal: 0,
      taxTotal: 0,
      totalAmount: 160,
      paidAmount: 0,
      remainingAmount: 160,
      confirm: true,
      lines: [
        {
          description: 'بيع 160 جنيه',
          fabricItemId: egItem,
          fabricRollId: egRoll,
          quantity: 10,
          unit: 'meter',
          unitPrice: 16,
          lineDiscount: 0,
          lineTax: 0,
          lineTotal: 160,
        },
      ],
    });

    // Verify nativeLedgerPolicy remained completely unchanged (usd_converted=false, rate=1, total_amount_usd=0)
    const savedInv = (await db.query<{ usd_converted: boolean; rate: number; total_usd: number }>(
      `SELECT usd_converted, exchange_rate_to_usd::float AS rate, total_amount_usd::float AS total_usd
       FROM sales_invoices WHERE id = $1 AND company_id = $2`,
      [sale.id, egCo],
    )).rows[0];
    assert.equal(savedInv.usd_converted, false);
    assert.equal(savedInv.rate, 1);
    assert.equal(savedInv.total_usd, 0);

    // 3) Profit report at active branch rate 50: sales 3.20, cost 2.00, profit 1.20
    for (const detailLevel of ['invoice', 'line'] as const) {
      const rep1 = await reportProfitDetails(egCo, { detailLevel });
      assert.equal(rep1.totals?.sales_amount, '3.20', `${detailLevel} sales_amount at cost 100 EGP`);
      assert.equal(rep1.totals?.cost_amount, '2.00', `${detailLevel} cost_amount at cost 100 EGP`);
      assert.equal(rep1.totals?.gross_profit, '1.20', `${detailLevel} gross_profit at cost 100 EGP`);
    }

    // 4) Raise cost from 100 EGP (10/m) to 108 EGP (10.8/m) -> cost 2.16, profit 1.04
    await setGeneralFabricCost(clientProxy, egCo, egUser, {
      itemId: egItem,
      basis: 'METER',
      unitCost: 10.8,
    });

    for (const detailLevel of ['invoice', 'line'] as const) {
      const rep2 = await reportProfitDetails(egCo, { detailLevel });
      assert.equal(rep2.totals?.sales_amount, '3.20', `${detailLevel} sales_amount after cost raised to 108 EGP`);
      assert.equal(rep2.totals?.cost_amount, '2.16', `${detailLevel} cost_amount after cost raised to 108 EGP`);
      assert.equal(rep2.totals?.gross_profit, '1.04', `${detailLevel} gross_profit after cost raised to 108 EGP`);
    }

    setPoolOverrideForTests(null);
  } finally {
    setPoolOverrideForTests(null);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
