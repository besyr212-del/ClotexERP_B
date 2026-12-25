import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import { getPool } from '../db/pool.js';
import { signAuthToken } from '../middleware/auth.js';
import { createLegacyReceipt, setLegacyReceiptEnabled } from '../services/externalMfgService.js';
import { setCompanyActivationStatus } from '../services/activationService.js';

describe('N-0264 — Branch Policy Currency (EG=EGP, SY/TR=USD), Non-Null Billing Lines & Optional Per-Roll lotNo', () => {
  const pool = getPool();
  const suffix = crypto.randomBytes(4).toString('hex');
  let app: FastifyInstance;

  interface BranchCtx {
    companyId: string;
    userId: string;
    token: string;
    whId: string;
    itemId: string;
    colorId: string;
    supplierId: string;
    svcDyeId: string;
    svcFinishId: string;
    jobId: string;
    batchId: string;
    rollId1: string;
    rollId2: string;
  }

  let eg: BranchCtx;
  let sy: BranchCtx;
  let tr: BranchCtx;

  async function seedBranch(
    code: string,
    name: string,
    storedDefaultCurrency: string | null,
    receiptNo: string,
  ): Promise<BranchCtx> {
    const companyId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    const whId = crypto.randomUUID();
    const itemId = crypto.randomUUID();
    const colorId = crypto.randomUUID();
    const supplierId = crypto.randomUUID();
    const svcDyeId = crypto.randomUUID();
    const svcFinishId = crypto.randomUUID();

    await pool.query(
      `INSERT INTO companies (id, code, name, base_currency_code, default_currency_code, is_active)
       VALUES ($1, $2, $3, 'USD', $4, true)`,
      [companyId, code, name, storedDefaultCurrency],
    );
    await pool.query(
      `INSERT INTO users (id, company_id, username, full_name, password_hash, role, is_active)
       VALUES ($1, $2, $3, $4, 'x', 'admin', true)`,
      [userId, companyId, `admin_${code.toLowerCase()}`, `Admin ${name}`],
    );
    await pool.query(
      `INSERT INTO warehouses (id, company_id, code, name, is_active, fabric_stage)
       VALUES ($1, $2, $3, 'المستودع الجاهز', true, 'FINISHED')`,
      [whId, companyId, `WH-${suffix}`],
    );
    await pool.query(
      `INSERT INTO fabric_items (id, company_id, internal_code, name, fabric_stage, unit, is_active)
       VALUES ($1, $2, $3, $4, 'FINISHED', 'meter', true)`,
      [itemId, companyId, `ITM-${code}`, `COTTON SLUP ${code}`],
    );
    await pool.query(
      `INSERT INTO fabric_colors (id, company_id, name_ar, color_code, is_active)
       VALUES ($1, $2, 'أبيض', $3, true)`,
      [colorId, companyId, `V1-${code}`],
    );
    await pool.query(
      `INSERT INTO suppliers (id, company_id, code, name, is_active, is_processing_party)
       VALUES ($1, $2, $3, $4, true, true)`,
      [supplierId, companyId, `SUP-${code}`, `مصبغة ${name}`],
    );
    await pool.query(
      `INSERT INTO external_job_preparation_types (id, company_id, name, domain, is_active)
       VALUES ($1, $2, 'صباغة', 'FABRIC', true), ($3, $2, 'تجهيز نهائي', 'FABRIC', true)`,
      [svcDyeId, companyId, svcFinishId],
    );
    await pool.query(
      `INSERT INTO supplier_external_services (company_id, supplier_id, service_id, is_active)
       VALUES ($1, $2, $3, true), ($1, $2, $4, true)`,
      [companyId, supplierId, svcDyeId, svcFinishId],
    );

    const client = await pool.connect();
    let jobId = '';
    let batchId = '';
    let rollIds: string[] = [];
    try {
      await client.query('BEGIN');
      await setCompanyActivationStatus(client, companyId, { planCode: 'TEST', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
      await setLegacyReceiptEnabled(client, companyId, userId, true);
      const res = await createLegacyReceipt(client, companyId, userId, {
        requestId: crypto.randomUUID(),
        supplierId,
        serviceIds: [svcDyeId],
        supplierReceiptNo: receiptNo,
        billingStatus: 'UNBILLED',
        destinationWarehouseId: whId,
        lines: [
          {
            itemId,
            colorId,
            barcode: `BC-${code}-1`,
            lotNo: '1',
            entryBasis: 'LENGTH',
            lengthM: 100,
            weightKg: 22.5,
          },
          {
            itemId,
            colorId,
            barcode: `BC-${code}-2`,
            lotNo: '',
            entryBasis: 'LENGTH',
            lengthM: 80,
            weightKg: 18.0,
          },
        ],
      });
      await client.query('COMMIT');
      jobId = res.jobId;
      batchId = res.batchId;
      rollIds = res.rollIds;
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }

    const token = signAuthToken({
      sub: userId,
      companyId,
      username: `admin_${code.toLowerCase()}`,
      role: 'admin',
      permissions: [],
    });

    return {
      companyId,
      userId,
      token,
      whId,
      itemId,
      colorId,
      supplierId,
      svcDyeId,
      svcFinishId,
      jobId,
      batchId,
      rollId1: rollIds[0],
      rollId2: rollIds[1],
    };
  }

  before(async () => {
    app = await buildApp();
    await app.ready();
    // Intentionally test NULL stored currency for Egypt & Syria, and 'TRY' for Turkey
    eg = await seedBranch(`EG264-${suffix}`, `فرع مصر ${suffix}`, null, '3544');
    sy = await seedBranch(`SY264-${suffix}`, `فرع سوريا ${suffix}`, null, 'SY-101');
    tr = await seedBranch(`TR264-${suffix}`, `فرع تركيا ${suffix}`, 'TRY', 'TR-202');
  });

  after(async () => {
    await app.close();
  });

  test('1. Egypt (مصر) resolves to EGP automatically, emits non-null EGP lines, and rejects USD', async () => {
    const meRes = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${eg.token}` },
    });
    assert.equal(meRes.statusCode, 200, meRes.body);
    assert.equal(meRes.json().user.companyDefaultCurrency, 'EGP');

    const linesRes = await app.inject({
      method: 'GET',
      url: `/api/external-billing/lines?jobId=${eg.jobId}`,
      headers: { authorization: `Bearer ${eg.token}` },
    });
    assert.equal(linesRes.statusCode, 200, linesRes.body);
    const lines = linesRes.json().data as Array<{
      id: string;
      suggested_currency: string | null;
      currency_code: string | null;
    }>;
    assert.equal(lines.length, 1);
    assert.equal(lines[0].suggested_currency, 'EGP');
    assert.equal(lines[0].currency_code, 'EGP');

    // Pricing in USD must be rejected for Egypt
    const badPrice = await app.inject({
      method: 'POST',
      url: '/api/external-billing/lines/price',
      headers: { authorization: `Bearer ${eg.token}` },
      payload: { lines: [{ id: lines[0].id, unitPrice: 5, currencyCode: 'USD' }] },
    });
    assert.equal(badPrice.statusCode, 400, badPrice.body);

    // Adding a PENDING service in USD must be rejected for Egypt
    const badAdd = await app.inject({
      method: 'POST',
      url: '/api/external-billing/documents/services',
      headers: { authorization: `Bearer ${eg.token}` },
      payload: {
        requestId: crypto.randomUUID(),
        jobId: eg.jobId,
        batchId: eg.batchId,
        serviceId: eg.svcFinishId,
        scope: { type: 'DOC' },
        pricingUnit: 'ROLL',
        currencyCode: 'USD',
        reason: 'محاولة عملة مخالفة في مصر',
        mode: 'PENDING_LINE',
      },
    });
    assert.equal(badAdd.statusCode, 400, badAdd.body);

    // Adding a PENDING service without currencyCode defaults to EGP (non-null)
    const okAdd = await app.inject({
      method: 'POST',
      url: '/api/external-billing/documents/services',
      headers: { authorization: `Bearer ${eg.token}` },
      payload: {
        requestId: crypto.randomUUID(),
        jobId: eg.jobId,
        batchId: eg.batchId,
        serviceId: eg.svcFinishId,
        scope: { type: 'DOC' },
        pricingUnit: 'ROLL',
        reason: 'إضافة خدمة بعملة الفرع التلقائية',
        mode: 'PENDING_LINE',
      },
    });
    assert.equal(okAdd.statusCode, 201, okAdd.body);
    const addedRow = (await pool.query<{ suggested_currency: string | null; currency_code: string | null }>(
      `SELECT suggested_currency, currency_code FROM external_service_billing_lines WHERE id=$1`,
      [okAdd.json().data.billingLineId],
    )).rows[0];
    assert.equal(addedRow.suggested_currency, 'EGP');
    assert.equal(addedRow.currency_code, 'EGP');

    // Pricing in EGP (even omitting currencyCode) succeeds and stores EGP
    const okPrice = await app.inject({
      method: 'POST',
      url: '/api/external-billing/lines/price',
      headers: { authorization: `Bearer ${eg.token}` },
      payload: { lines: [{ id: lines[0].id, unitPrice: 12.5 }] },
    });
    assert.equal(okPrice.statusCode, 200, okPrice.body);
    const pricedRow = (await pool.query<{ currency_code: string | null; total: string }>(
      `SELECT currency_code, total FROM external_service_billing_lines WHERE id=$1`,
      [lines[0].id],
    )).rows[0];
    assert.equal(pricedRow.currency_code, 'EGP');
    assert.equal(Number(pricedRow.total), 2250);
  });

  test('2. Syria & Turkey (even stored TRY/NULL) resolve to USD automatically, never emit NULL currency, and preserve USD across service change', async () => {
    for (const [label, ctx] of [['SY', sy], ['TR', tr]] as const) {
      const meRes = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { authorization: `Bearer ${ctx.token}` },
      });
      assert.equal(meRes.statusCode, 200, `${label} /me: ${meRes.body}`);
      assert.equal(meRes.json().user.companyDefaultCurrency, 'USD', `${label} /me currency`);

      const linesRes = await app.inject({
        method: 'GET',
        url: `/api/external-billing/lines?jobId=${ctx.jobId}`,
        headers: { authorization: `Bearer ${ctx.token}` },
      });
      assert.equal(linesRes.statusCode, 200, `${label} /lines: ${linesRes.body}`);
      const lines = linesRes.json().data as Array<{
        id: string;
        suggested_currency: string | null;
        currency_code: string | null;
      }>;
      assert.equal(lines.length, 1);
      assert.equal(lines[0].suggested_currency, 'USD', `${label} suggested_currency`);
      assert.equal(lines[0].currency_code, 'USD', `${label} currency_code`);

      // Add pending service without currencyCode => must store USD, never NULL
      const addRes = await app.inject({
        method: 'POST',
        url: '/api/external-billing/documents/services',
        headers: { authorization: `Bearer ${ctx.token}` },
        payload: {
          requestId: crypto.randomUUID(),
          jobId: ctx.jobId,
          batchId: ctx.batchId,
          serviceId: ctx.svcFinishId,
          scope: { type: 'DOC' },
          pricingUnit: 'ROLL',
          reason: `إضافة خدمة بدون عملة ${label}`,
          mode: 'PENDING_LINE',
        },
      });
      assert.equal(addRes.statusCode, 201, `${label} add service: ${addRes.body}`);
      const addedRow = (await pool.query<{ suggested_currency: string | null; currency_code: string | null }>(
        `SELECT suggested_currency, currency_code FROM external_service_billing_lines WHERE id=$1`,
        [addRes.json().data.billingLineId],
      )).rows[0];
      assert.equal(addedRow.suggested_currency, 'USD', `${label} added suggested_currency`);
      assert.equal(addedRow.currency_code, 'USD', `${label} added currency_code`);

      // Change service on the synced line => currency_code stays non-null ('USD')
      const chgRes = await app.inject({
        method: 'POST',
        url: '/api/external-billing/lines/service',
        headers: { authorization: `Bearer ${ctx.token}` },
        payload: {
          lineId: lines[0].id,
          serviceId: ctx.svcFinishId,
          reason: 'تصحيح الخدمة من فاتورة المصبغة',
        },
      });
      assert.equal(chgRes.statusCode, 200, `${label} change service: ${chgRes.body}`);
      const changedRow = (await pool.query<{ suggested_currency: string | null; currency_code: string | null }>(
        `SELECT suggested_currency, currency_code FROM external_service_billing_lines WHERE id=$1`,
        [lines[0].id],
      )).rows[0];
      assert.equal(changedRow.suggested_currency, 'USD', `${label} changed suggested_currency`);
      assert.equal(changedRow.currency_code, 'USD', `${label} changed currency_code`);
    }
  });

  test('3. Optional per-roll lotNo is preserved independently (filled kept, empty stays NULL without copying 3544 or previous roll)', async () => {
    const legRolls = (await pool.query<{ barcode: string; lot_no: string | null }>(
      `SELECT barcode, lot_no FROM fabric_rolls WHERE company_id=$1 AND id = ANY($2::uuid[]) ORDER BY barcode`,
      [eg.companyId, [eg.rollId1, eg.rollId2]],
    )).rows;
    assert.deepEqual(legRolls.map((r) => r.lot_no), ['1', null]);

    const batchRes = await app.inject({
      method: 'POST',
      url: '/api/inventory/rolls/batch',
      headers: { authorization: `Bearer ${eg.token}` },
      payload: {
        rolls: [
          {
            itemId: eg.itemId,
            colorId: eg.colorId,
            warehouseId: eg.whId,
            barcode: `LOTB-${suffix}-1`,
            lengthM: 55,
            entryBasis: 'LENGTH',
            lotNo: '2',
            batchNo: '2',
          },
          {
            itemId: eg.itemId,
            colorId: eg.colorId,
            warehouseId: eg.whId,
            barcode: `LOTB-${suffix}-2`,
            lengthM: 45,
            entryBasis: 'LENGTH',
            lotNo: '',
            batchNo: null,
          },
        ],
      },
    });
    assert.equal(batchRes.statusCode, 201, batchRes.body);
    const savedBatch = (await pool.query<{ barcode: string; lot_no: string | null; batch_no: string | null }>(
      `SELECT barcode, lot_no, batch_no FROM fabric_rolls WHERE company_id=$1 AND barcode IN ($2, $3) ORDER BY barcode`,
      [eg.companyId, `LOTB-${suffix}-1`, `LOTB-${suffix}-2`],
    )).rows;
    assert.deepEqual(savedBatch.map((r) => ({ lot_no: r.lot_no, batch_no: r.batch_no })), [
      { lot_no: '2', batch_no: '2' },
      { lot_no: null, batch_no: null },
    ]);
  });
});
