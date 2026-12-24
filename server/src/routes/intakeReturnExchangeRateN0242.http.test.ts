import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('N-0242 intake & returns exchange-rate safety: no fallback to 1 when conversion required, respects original currency & Egypt EGP native policy', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');

  try {
    await db.query('BEGIN');
    const schema = 'exrate_n0242_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
      await db.query(await readFile(new URL(file, dir), 'utf8'));
    }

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

    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();

    const coEg = randomUUID();
    const coTr = randomUUID();
    const coSy = randomUUID();
    await q(`INSERT INTO companies (id, code, name, is_active, default_currency_code) VALUES ($1,'EG','مصر',true,'EGP'),($2,'TR','تركيا',true,NULL),($3,'SY','سوريا',true,NULL)`, [coEg, coTr, coSy]);

    const userEg = randomUUID();
    const userTr = randomUUID();
    const userSy = randomUUID();
    await q(`INSERT INTO users (id, company_id, username, password_hash, role, is_active) VALUES ($1,$2,'eg_adm','x','admin',true),($3,$4,'tr_adm','x','admin',true),($5,$6,'sy_adm','x','admin',true)`, [userEg, coEg, userTr, coTr, userSy, coSy]);
    for (const cid of [coEg, coTr, coSy]) {
      await setCompanyActivationStatus(fakeClient as never, cid, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    }

    const tokEg = signAuthToken({ sub: userEg, companyId: coEg, username: 'eg_adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const tokTr = signAuthToken({ sub: userTr, companyId: coTr, username: 'tr_adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const tokSy = signAuthToken({ sub: userSy, companyId: coSy, username: 'sy_adm', role: 'admin', permissions: [], isPlatformAdmin: false });

    const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT', path: string, token: string, payload?: unknown) =>
      app.inject({ method, url: path, headers: { authorization: `Bearer ${token}` }, payload: payload as never });

    // Seed warehouses, items, customers, exchange rates
    const whEg = (await q(`INSERT INTO warehouses (company_id, code, name) VALUES ($1,'WEG','مخزن مصر') RETURNING id`, [coEg]))[0].id as string;
    const whTr = (await q(`INSERT INTO warehouses (company_id, code, name) VALUES ($1,'WTR','مخزن تركيا') RETURNING id`, [coTr]))[0].id as string;
    const whSy = (await q(`INSERT INTO warehouses (company_id, code, name) VALUES ($1,'WSY','مخزن سوريا') RETURNING id`, [coSy]))[0].id as string;

    const itemEg = (await q(`INSERT INTO fabric_items (company_id, name, internal_code, is_active) VALUES ($1,'خامة مصر','EG-1',true) RETURNING id`, [coEg]))[0].id as string;
    const itemTr = (await q(`INSERT INTO fabric_items (company_id, name, internal_code, is_active) VALUES ($1,'خامة تركيا','TR-1',true) RETURNING id`, [coTr]))[0].id as string;
    const itemSy = (await q(`INSERT INTO fabric_items (company_id, name, internal_code, is_active) VALUES ($1,'خامة سوريا','SY-1',true) RETURNING id`, [coSy]))[0].id as string;

    const custEg = (await q(`INSERT INTO customers (company_id, code, name) VALUES ($1,'C-EG','عميل مصر') RETURNING id`, [coEg]))[0].id as string;
    const custTr = (await q(`INSERT INTO customers (company_id, code, name) VALUES ($1,'C-TR','عميل تركيا') RETURNING id`, [coTr]))[0].id as string;
    const custSy = (await q(`INSERT INTO customers (company_id, code, name) VALUES ($1,'C-SY','عميل سوريا') RETURNING id`, [coSy]))[0].id as string;

    await q(`INSERT INTO exchange_rates (company_id, currency_code, currency_name_ar, exchange_rate_to_usd, is_base, is_active)
             VALUES ($1,'EGP','جنيه مصري',50,false,true),($1,'TRY','ليرة تركية',32,false,true),($1,'USD','دولار',1,true,true),
                    ($2,'TRY','ليرة تركية',32,false,true),($2,'USD','دولار',1,true,true),
                    ($3,'SYP','ليرة سورية',15000,false,true),($3,'USD','دولار',1,true,true)`, [coEg, coTr, coSy]);

    // ------------------------------------------------------------------
    // 1. Egypt unlinked intake return -> EGP preserved, usd_converted = false
    // ------------------------------------------------------------------
    const opEgExtRes = await call('POST', '/api/intake-operations', tokEg, {
      warehouseId: whEg, actionType: 'RETURN', customerId: custEg, externalInvoiceNo: 'EXT-EG-01',
    });
    assert.equal(opEgExtRes.statusCode, 201, opEgExtRes.body);
    const opEgExtId = opEgExtRes.json().data.id as string;
    await q(`INSERT INTO fabric_rolls (company_id, item_id, warehouse_id, barcode, length_m, status, intake_operation_id) VALUES ($1,$2,$3,'EG-EXT-01',40,'AVAILABLE',$4)`, [coEg, itemEg, whEg, opEgExtId]);
    const finEgExt = await call('POST', `/api/intake-operations/${opEgExtId}/finalize`, tokEg, {});
    assert.equal(finEgExt.statusCode, 200, finEgExt.body);
    const retEgExt = (await q(`SELECT currency_code, usd_converted, exchange_rate_to_usd, total_amount_usd FROM return_invoices WHERE id=$1`, [finEgExt.json().data.returnInvoice.id]))[0];
    assert.equal(retEgExt.currency_code, 'EGP');
    assert.equal(retEgExt.usd_converted, false);
    assert.equal(Number(retEgExt.total_amount_usd), 0);

    // ------------------------------------------------------------------
    // 2. Egypt linked to EGP native invoice -> preserves EGP, usd_converted = false
    //    AND Egypt linked to USD invoice -> respects original USD currency!
    // ------------------------------------------------------------------
    const invEgNative = (await q(`INSERT INTO sales_invoices (company_id, invoice_no, customer_id, currency_code, exchange_rate_to_usd, usd_converted, subtotal, total_amount, remaining_amount, document_status, confirmed_at)
                                  VALUES ($1,'FB-EG-NAT',$2,'EGP',1,false,1000,1000,1000,'CONFIRMED',now()) RETURNING id`, [coEg, custEg]))[0].id as string;
    await q(`INSERT INTO sales_invoice_lines (company_id, invoice_id, line_no, fabric_item_id, description, quantity, unit, unit_price, line_total)
             VALUES ($1,$2,1,$3,'خامة مصر',50,'meter',20,1000)`, [coEg, invEgNative, itemEg]);
    const opEgNatRes = await call('POST', '/api/intake-operations', tokEg, {
      warehouseId: whEg, actionType: 'RETURN', customerId: custEg, originalSalesInvoiceId: invEgNative,
    });
    assert.equal(opEgNatRes.statusCode, 201, opEgNatRes.body);
    const opEgNatId = opEgNatRes.json().data.id as string;
    await q(`INSERT INTO fabric_rolls (company_id, item_id, warehouse_id, barcode, length_m, status, intake_operation_id) VALUES ($1,$2,$3,'EG-NAT-01',10,'AVAILABLE',$4)`, [coEg, itemEg, whEg, opEgNatId]);
    const finEgNat = await call('POST', `/api/intake-operations/${opEgNatId}/finalize`, tokEg, {});
    assert.equal(finEgNat.statusCode, 200, finEgNat.body);
    const retEgNat = (await q(`SELECT currency_code, usd_converted, total_amount, total_amount_usd FROM return_invoices WHERE id=$1`, [finEgNat.json().data.returnInvoice.id]))[0];
    assert.equal(retEgNat.currency_code, 'EGP');
    assert.equal(retEgNat.usd_converted, false);
    assert.equal(Number(retEgNat.total_amount), 200);
    assert.equal(Number(retEgNat.total_amount_usd), 0);

    // Linked to USD original invoice in Egypt -> respects original invoice USD currency
    const invEgUsd = (await q(`INSERT INTO sales_invoices (company_id, invoice_no, customer_id, currency_code, exchange_rate_to_usd, usd_converted, subtotal, total_amount, remaining_amount, document_status, confirmed_at)
                               VALUES ($1,'FB-EG-USD',$2,'USD',1,true,500,500,500,'CONFIRMED',now()) RETURNING id`, [coEg, custEg]))[0].id as string;
    await q(`INSERT INTO sales_invoice_lines (company_id, invoice_id, line_no, fabric_item_id, description, quantity, unit, unit_price, line_total)
             VALUES ($1,$2,1,$3,'خامة مصر',50,'meter',10,500)`, [coEg, invEgUsd, itemEg]);
    const opEgUsdRes = await call('POST', '/api/intake-operations', tokEg, {
      warehouseId: whEg, actionType: 'RETURN', customerId: custEg, originalSalesInvoiceId: invEgUsd,
    });
    assert.equal(opEgUsdRes.statusCode, 201, opEgUsdRes.body);
    const opEgUsdId = opEgUsdRes.json().data.id as string;
    await q(`INSERT INTO fabric_rolls (company_id, item_id, warehouse_id, barcode, length_m, status, intake_operation_id) VALUES ($1,$2,$3,'EG-USD-01',10,'AVAILABLE',$4)`, [coEg, itemEg, whEg, opEgUsdId]);
    const finEgUsd = await call('POST', `/api/intake-operations/${opEgUsdId}/finalize`, tokEg, {});
    assert.equal(finEgUsd.statusCode, 200, finEgUsd.body);
    const retEgUsd = (await q(`SELECT currency_code, usd_converted, exchange_rate_to_usd, total_amount, total_amount_usd FROM return_invoices WHERE id=$1`, [finEgUsd.json().data.returnInvoice.id]))[0];
    assert.equal(retEgUsd.currency_code, 'USD');
    assert.equal(retEgUsd.usd_converted, true);
    assert.equal(Number(retEgUsd.total_amount), 100);
    assert.equal(Number(retEgUsd.total_amount_usd), 100);

    // ------------------------------------------------------------------
    // 3. Turkey & Syria conversion policy + strict rejection when rate invalid/missing/inactive (NEVER falls back to 1)
    // ------------------------------------------------------------------
    // Turkey: linked TRY invoice with usd_converted = false -> keeps TRY & usd_converted = false without requiring rate
    const invTrNoConv = (await q(`INSERT INTO sales_invoices (company_id, invoice_no, customer_id, currency_code, exchange_rate_to_usd, usd_converted, subtotal, total_amount, remaining_amount, document_status, confirmed_at)
                                  VALUES ($1,'FB-TR-NC',$2,'TRY',1,false,1600,1600,1600,'CONFIRMED',now()) RETURNING id`, [coTr, custTr]))[0].id as string;
    await q(`INSERT INTO sales_invoice_lines (company_id, invoice_id, line_no, fabric_item_id, description, quantity, unit, unit_price, line_total)
             VALUES ($1,$2,1,$3,'خامة تركيا',20,'meter',80,1600)`, [coTr, invTrNoConv, itemTr]);
    const opTrNcRes = await call('POST', '/api/intake-operations', tokTr, {
      warehouseId: whTr, actionType: 'RETURN', customerId: custTr, originalSalesInvoiceId: invTrNoConv,
    });
    assert.equal(opTrNcRes.statusCode, 201);
    const opTrNcId = opTrNcRes.json().data.id as string;
    await q(`INSERT INTO fabric_rolls (company_id, item_id, warehouse_id, barcode, length_m, status, intake_operation_id) VALUES ($1,$2,$3,'TR-NC-01',5,'AVAILABLE',$4)`, [coTr, itemTr, whTr, opTrNcId]);
    const finTrNc = await call('POST', `/api/intake-operations/${opTrNcId}/finalize`, tokTr, {});
    assert.equal(finTrNc.statusCode, 200, finTrNc.body);
    const retTrNc = (await q(`SELECT currency_code, usd_converted, total_amount_usd FROM return_invoices WHERE id=$1`, [finTrNc.json().data.returnInvoice.id]))[0];
    assert.equal(retTrNc.currency_code, 'TRY');
    assert.equal(retTrNc.usd_converted, false);
    assert.equal(Number(retTrNc.total_amount_usd), 0);

    // Turkey: linked TRY invoice requiring USD conversion (usd_converted=true, missing stored invoice rate 0), with TRY rate deactivated -> MUST REJECT (400), NEVER fallback to 1!
    const invTrBad = (await q(`INSERT INTO sales_invoices (company_id, invoice_no, customer_id, currency_code, exchange_rate_to_usd, usd_converted, subtotal, total_amount, remaining_amount, document_status, confirmed_at)
                               VALUES ($1,'FB-TR-BAD',$2,'TRY',0,true,3200,3200,3200,'CONFIRMED',now()) RETURNING id`, [coTr, custTr]))[0].id as string;
    const lnTrBad = (await q(`INSERT INTO sales_invoice_lines (company_id, invoice_id, line_no, fabric_item_id, description, quantity, unit, unit_price, line_total)
                              VALUES ($1,$2,1,$3,'خامة تركيا',100,'meter',32,3200) RETURNING id`, [coTr, invTrBad, itemTr]))[0].id as string;
    await q(`UPDATE exchange_rates SET is_active = false WHERE company_id=$1 AND currency_code='TRY'`, [coTr]);

    const opTrBadRes = await call('POST', '/api/intake-operations', tokTr, {
      warehouseId: whTr, actionType: 'RETURN', customerId: custTr, originalSalesInvoiceId: invTrBad,
    });
    assert.equal(opTrBadRes.statusCode, 201);
    const opTrBadId = opTrBadRes.json().data.id as string;
    await q(`INSERT INTO fabric_rolls (company_id, item_id, warehouse_id, barcode, length_m, status, intake_operation_id) VALUES ($1,$2,$3,'TR-BAD-01',10,'AVAILABLE',$4)`, [coTr, itemTr, whTr, opTrBadId]);
    const finTrBad = await call('POST', `/api/intake-operations/${opTrBadId}/finalize`, tokTr, {});
    assert.equal(finTrBad.statusCode, 400, `Expected 400 rejection without valid active rate, got ${finTrBad.statusCode}: ${finTrBad.body}`);
    assert.match(finTrBad.json().message ?? finTrBad.body, /سعر صرف/);

    // Direct /api/returns POST for linked TRY invoice when rate is inactive and source rate=0 -> MUST REJECT (400), NEVER fallback to 1!
    const directBadRet = await call('POST', '/api/returns', tokTr, {
      returnType: 'SALES_RETURN',
      customerId: custTr,
      originalSalesInvoiceId: invTrBad,
      settlementType: 'CREDIT_BALANCE',
      lines: [{ description: 'مرتجع', quantity: 10, unitPrice: 32, unit: 'meter', originalSalesInvoiceLineId: lnTrBad }],
    });
    assert.equal(directBadRet.statusCode, 400, directBadRet.body);
    assert.match(directBadRet.json().message ?? directBadRet.body, /سعر صرف/);

    // Reactivate TRY rate = 32 -> same linked return now succeeds with exact 32 rate and USD equivalent 320/32 = 10!
    await q(`UPDATE exchange_rates SET is_active = true WHERE company_id=$1 AND currency_code='TRY'`, [coTr]);
    const finTrOk = await call('POST', `/api/intake-operations/${opTrBadId}/finalize`, tokTr, {});
    assert.equal(finTrOk.statusCode, 200, finTrOk.body);
    const retTrOk = (await q(`SELECT currency_code, usd_converted, exchange_rate_to_usd, total_amount, total_amount_usd FROM return_invoices WHERE id=$1`, [finTrOk.json().data.returnInvoice.id]))[0];
    assert.equal(retTrOk.currency_code, 'TRY');
    assert.equal(retTrOk.usd_converted, true);
    assert.equal(Number(retTrOk.exchange_rate_to_usd), 32);
    assert.equal(Number(retTrOk.total_amount), 320);
    assert.equal(Number(retTrOk.total_amount_usd), 10);

    // Syria: unsupported currency (e.g. EUR) linked invoice requiring USD conversion -> MUST REJECT (400), NEVER fallback to 1!
    const invSyEur = (await q(`INSERT INTO sales_invoices (company_id, invoice_no, customer_id, currency_code, exchange_rate_to_usd, usd_converted, subtotal, total_amount, remaining_amount, document_status, confirmed_at)
                               VALUES ($1,'FB-SY-EUR',$2,'EUR',0,true,100,100,100,'CONFIRMED',now()) RETURNING id`, [coSy, custSy]))[0].id as string;
    await q(`INSERT INTO sales_invoice_lines (company_id, invoice_id, line_no, fabric_item_id, description, quantity, unit, unit_price, line_total)
             VALUES ($1,$2,1,$3,'خامة سوريا',10,'meter',10,100)`, [coSy, invSyEur, itemSy]);
    const opSyEur = await call('POST', '/api/intake-operations', tokSy, {
      warehouseId: whSy, actionType: 'RETURN', customerId: custSy, originalSalesInvoiceId: invSyEur,
    });
    assert.equal(opSyEur.statusCode, 201);
    const opSyEurId = opSyEur.json().data.id as string;
    await q(`INSERT INTO fabric_rolls (company_id, item_id, warehouse_id, barcode, length_m, status, intake_operation_id) VALUES ($1,$2,$3,'SY-EUR-01',5,'AVAILABLE',$4)`, [coSy, itemSy, whSy, opSyEurId]);
    const finSyEur = await call('POST', `/api/intake-operations/${opSyEurId}/finalize`, tokSy, {});
    assert.equal(finSyEur.statusCode, 400, finSyEur.body);
    assert.match(finSyEur.json().message ?? finSyEur.body, /سعر صرف/);

    // Direct draft return saved with usd_converted=true & bad exchange_rate_to_usd=0 on non-USD cannot be confirmed (400)
    const badDraftRetId = (await q(
      `INSERT INTO return_invoices (company_id, return_no, return_type, customer_id, settlement_type, return_date, currency_code, exchange_rate_to_usd, usd_converted, subtotal, total_amount, status)
       VALUES ($1,'RTN-BAD-CONF','SALES_RETURN',$2,'CREDIT_BALANCE',current_date,'EUR',0,true,100,100,'DRAFT') RETURNING id`,
      [coSy, custSy],
    ))[0].id as string;
    await q(
      `INSERT INTO return_invoice_lines (company_id, return_invoice_id, fabric_item_id, description, quantity, unit, unit_price, line_total)
       VALUES ($1,$2,$3,'بند اختبار',10,'meter',10,100)`,
      [coSy, badDraftRetId, itemSy],
    );
    const badConfirmRes = await call('PATCH', `/api/returns/${badDraftRetId}/confirm`, tokSy, {});
    assert.equal(badConfirmRes.statusCode, 400, badConfirmRes.body);
    assert.match(badConfirmRes.json().message ?? badConfirmRes.body, /سعر صرف/);

    await app.close();
  } finally {
    setPoolOverrideForTests(null);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
