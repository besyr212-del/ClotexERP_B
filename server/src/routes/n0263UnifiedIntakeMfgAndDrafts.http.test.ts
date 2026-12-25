import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { getPool } from '../db/pool.js';
import { createIntakeOperation } from '../services/intakeOperationService.js';
import { createLegacyReceipt, setLegacyReceiptEnabled, syncBillingLines, assertNoServiceBilling } from '../services/externalMfgService.js';
import { manufacturingOverview } from '../services/externalManufacturingLifecycle.js';
import { finalizePendingIntakesAndDrafts } from '../scripts/finalizePendingIntakesAndDrafts.js';

describe('N-0263 — Unified Intake Gate, Legacy Receipt & Idempotent Finalization Script', () => {
  const pool = getPool();
  const suffix = crypto.randomBytes(4).toString('hex');
  const companyId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const whId = crypto.randomUUID();
  const itemId = crypto.randomUUID();
  const colorId = crypto.randomUUID();
  const supplierId = crypto.randomUUID();
  const dotQaSupplierId = crypto.randomUUID();

  let realOpId = '';
  let emptyOpId = '';
  let dotQaOpId = '';
  const dupBarcode = `DUP263-${suffix}`;
  const newDraftBarcode = `NEW263-${suffix}`;
  const dotQaDraftId = crypto.randomUUID();
  const dupDraftId = crypto.randomUUID();
  const fpDraftId = crypto.randomUUID();
  const completeDraftId = crypto.randomUUID();
  const incompleteDraftId = crypto.randomUUID();

  before(async () => {
    await pool.query(
      `INSERT INTO companies (id, code, name, base_currency_code, default_currency_code, is_active)
       VALUES ($1, $2, $3, 'USD', 'USD', true)`,
      [companyId, `N263-${suffix}`, `N0263 Co ${suffix}`],
    );
    await pool.query(
      `INSERT INTO users (id, company_id, username, full_name, password_hash, role, is_active)
       VALUES ($1, $2, $3, 'Admin N0263', 'x', 'admin', true)`,
      [userId, companyId, `admin_n263_${suffix}`],
    );
    await pool.query(
      `INSERT INTO warehouses (id, company_id, code, name, is_active, fabric_stage)
       VALUES ($1, $2, $3, 'WH N263', true, 'FINISHED')`,
      [whId, companyId, `WH263-${suffix}`],
    );
    await pool.query(
      `INSERT INTO fabric_items (id, company_id, internal_code, name, fabric_stage, unit, is_active)
       VALUES ($1, $2, $3, $4, 'FINISHED', 'meter', true)`,
      [itemId, companyId, `ITM263-${suffix}`, `Item N263 ${suffix}`],
    );
    await pool.query(
      `INSERT INTO fabric_colors (id, company_id, name_ar, color_code, is_active)
       VALUES ($1, $2, 'أبيض', $3, true)`,
      [colorId, companyId, `C263-${suffix}`],
    );
    await pool.query(
      `INSERT INTO suppliers (id, company_id, code, name, is_active)
       VALUES ($1, $2, $3, $4, true)`,
      [supplierId, companyId, `SUP263-${suffix}`, `Supplier N263 ${suffix}`],
    );
    await pool.query(
      `INSERT INTO suppliers (id, company_id, code, name, is_active)
       VALUES ($1, $2, $3, $4, true)`,
      [dotQaSupplierId, companyId, `DOT-QA-${suffix}`, `DOT-QA Test Supplier ${suffix}`],
    );

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // 1) Real pending IN... op with 1 roll
      const realOp = await createIntakeOperation(client, companyId, userId, {
        supplierId,
        warehouseId: whId,
        actionType: 'STOCK',
      });
      realOpId = realOp.id;
      await client.query(
        `INSERT INTO fabric_rolls (company_id, warehouse_id, item_id, color_id, barcode, length_m, entry_basis, status, intake_operation_id)
         VALUES ($1, $2, $3, $4, $5, 50, 'LENGTH', 'AVAILABLE', $6)`,
        [companyId, whId, itemId, colorId, dupBarcode, realOpId],
      );

      // 2) Empty pending IN... op (0 rolls) — inserted directly so createIntakeOperation doesn't reuse realOp
      const emptyOpIns = await client.query<{ id: string }>(
        `INSERT INTO intake_operations (company_id, order_no, supplier_id, warehouse_id, action_type, status, created_by_user_id)
         VALUES ($1, 'IN-EMPTY-TEST', $2, $3, 'STOCK', 'DRAFT', $4)
         RETURNING id`,
        [companyId, supplierId, whId, userId],
      );
      emptyOpId = emptyOpIns.rows[0].id;

      // 3) DOT-QA pending IN... op (must be skipped!)
      const dotQaOpIns = await client.query<{ id: string }>(
        `INSERT INTO intake_operations (company_id, order_no, supplier_id, warehouse_id, action_type, status, created_by_user_id)
         VALUES ($1, 'IN-DOTQA-TEST', $2, $3, 'STOCK', 'DRAFT', $4)
         RETURNING id`,
        [companyId, dotQaSupplierId, whId, userId],
      );
      dotQaOpId = dotQaOpIns.rows[0].id;
      await client.query(
        `INSERT INTO fabric_rolls (company_id, warehouse_id, item_id, color_id, barcode, length_m, entry_basis, status, intake_operation_id)
         VALUES ($1, $2, $3, $4, $5, 10, 'LENGTH', 'AVAILABLE', $6)`,
        [companyId, whId, itemId, colorId, `DOT-QA-R-${suffix}`, dotQaOpId],
      );

      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }

    // Seed entry_drafts (including barcode-less fingerprint draft matching existing 50m roll)
    await pool.query(
      `INSERT INTO entry_drafts (id, company_id, user_id, kind, title, payload, roll_count, status)
       VALUES
         ($1, $6, $7, 'ROLL_INTAKE', 'DOT-QA draft', $8::jsonb, 1, 'OPEN'),
         ($2, $6, $7, 'ROLL_INTAKE', 'Duplicate roll draft', $9::jsonb, 1, 'OPEN'),
         ($3, $6, $7, 'ROLL_INTAKE', 'Barcode-less fingerprint draft', $10::jsonb, 1, 'OPEN'),
         ($4, $6, $7, 'ROLL_INTAKE', 'Complete new draft', $11::jsonb, 1, 'OPEN'),
         ($5, $6, $7, 'ROLL_INTAKE', 'Incomplete draft', $12::jsonb, 1, 'OPEN')`,
      [
        dotQaDraftId,
        dupDraftId,
        fpDraftId,
        completeDraftId,
        incompleteDraftId,
        companyId,
        userId,
        JSON.stringify({ warehouseId: whId, supplierId, draftRolls: [{ barcode: `DOT-QA-D-${suffix}`, itemId, lengthM: 20 }] }),
        JSON.stringify({ warehouseId: whId, supplierId, draftRolls: [{ barcode: dupBarcode, itemId, lengthM: 50 }] }),
        JSON.stringify({ warehouseId: whId, supplierId, draftRolls: [{ itemId, colorId, lengthM: 50 }] }),
        JSON.stringify({ warehouseId: whId, supplierId, draftRolls: [{ barcode: newDraftBarcode, itemId, colorId, lengthM: 35 }] }),
        JSON.stringify({ warehouseId: '', supplierId: '', draftRolls: [{ barcode: `INC-${suffix}`, lengthM: 0 }] }),
      ],
    );
  });

  after(async () => {
    await pool.query(`DELETE FROM external_service_billing_lines WHERE company_id = $1`, [companyId]);
    await pool.query(`DELETE FROM external_service_invoices WHERE company_id = $1`, [companyId]);
    await pool.query(`DELETE FROM external_job_return_line_services WHERE return_line_id IN (SELECT id FROM external_job_return_lines WHERE company_id = $1)`, [companyId]);
    await pool.query(`DELETE FROM external_job_return_services WHERE batch_id IN (SELECT id FROM external_job_return_batches WHERE company_id = $1)`, [companyId]);
    await pool.query(`DELETE FROM external_job_return_lines WHERE company_id = $1`, [companyId]);
    await pool.query(`UPDATE intake_operations SET result_dispatch_slip_id = NULL WHERE company_id = $1`, [companyId]);
    await pool.query(`DELETE FROM intake_dispatch_slip_lines WHERE slip_id IN (SELECT id FROM intake_dispatch_slips WHERE company_id = $1)`, [companyId]);
    await pool.query(`DELETE FROM intake_dispatch_slips WHERE company_id = $1`, [companyId]);
    await pool.query(`DELETE FROM external_job_return_batches WHERE company_id = $1`, [companyId]);
    await pool.query(`DELETE FROM external_job_services WHERE company_id = $1`, [companyId]);
    await pool.query(`DELETE FROM external_jobs WHERE company_id = $1`, [companyId]);
    await pool.query(`DELETE FROM supplier_external_services WHERE company_id = $1`, [companyId]);
    await pool.query(`DELETE FROM external_job_preparation_types WHERE company_id = $1`, [companyId]);
    await pool.query(`DELETE FROM entry_drafts WHERE company_id = $1`, [companyId]);
    await pool.query(`DELETE FROM fabric_rolls WHERE company_id = $1`, [companyId]);
    await pool.query(`DELETE FROM intake_operations WHERE company_id = $1`, [companyId]);
    await pool.query(`DELETE FROM companies WHERE id = $1`, [companyId]);
    await pool.end();
  });

  test('finalizePendingIntakesAndDrafts is safe, excludes DOT-QA, deduplicates by barcode & fingerprint, and is 100% idempotent', async () => {
    // First run
    const r1 = await finalizePendingIntakesAndDrafts(pool, { companyIds: [companyId] });
    assert.equal(r1.summary.intakesFinalized, 1, `real pending IN op finalized once: ${JSON.stringify(r1.intakes)}`);
    assert.equal(r1.summary.intakesVoidedEmpty, 1, `empty IN op voided cleanly: ${JSON.stringify(r1.intakes)}`);
    assert.equal(r1.summary.intakesSkippedDotQa, 1, 'DOT-QA IN op untouched');
    assert.equal(r1.summary.intakesErrors, 0);

    assert.equal(r1.summary.draftsSkippedDotQa, 1, 'DOT-QA draft untouched');
    assert.equal(r1.summary.draftsAlreadyInStock, 2, 'duplicate barcode + barcode-less fingerprint drafts skipped');
    assert.equal(r1.summary.draftsFinalizedOnce, 1, 'complete new draft finalized once');
    assert.equal(r1.summary.draftsNeedsManualInfo, 1, 'incomplete draft kept for manual review');
    assert.equal(r1.summary.draftsErrors, 0);

    // Verify fingerprint draft closed cleanly
    const fpDraftRow = r1.drafts.find((d) => d.id === fpDraftId);
    assert.equal(fpDraftRow?.outcome, 'SKIPPED_ALREADY_IN_STOCK');
    assert.match(fpDraftRow?.detail ?? '', /fingerprint/);

    // Verify DB state after run 1
    const rollsAfter1 = await pool.query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM fabric_rolls WHERE company_id = $1`, [companyId]);
    const slipsAfter1 = await pool.query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM intake_dispatch_slips WHERE company_id = $1`, [companyId]);
    assert.equal(rollsAfter1.rows[0].cnt, 3, '2 original rolls + 1 new roll from complete draft (no duplicates)');
    assert.equal(slipsAfter1.rows[0].cnt, 2, '1 slip from realOp + 1 slip from completeDraft');

    // DOT-QA records must still be DRAFT / OPEN
    const dotOpStatus = (await pool.query<{ status: string }>(`SELECT status FROM intake_operations WHERE id = $1`, [dotQaOpId])).rows[0].status;
    const dotDraftStatus = (await pool.query<{ status: string }>(`SELECT status FROM entry_drafts WHERE id = $1`, [dotQaDraftId])).rows[0].status;
    const incDraftStatus = (await pool.query<{ status: string }>(`SELECT status FROM entry_drafts WHERE id = $1`, [incompleteDraftId])).rows[0].status;
    assert.equal(dotOpStatus, 'DRAFT');
    assert.equal(dotDraftStatus, 'OPEN');
    assert.equal(incDraftStatus, 'OPEN');

    // Second run — MUST be 100% idempotent
    const r2 = await finalizePendingIntakesAndDrafts(pool, { companyIds: [companyId] });
    assert.equal(r2.summary.intakesFinalized, 0);
    assert.equal(r2.summary.intakesVoidedEmpty, 0);
    assert.equal(r2.summary.draftsFinalizedOnce, 0);
    assert.equal(r2.summary.draftsAlreadyInStock, 0);
    assert.equal(r2.summary.intakesSkippedDotQa, 1);
    assert.equal(r2.summary.draftsSkippedDotQa, 1);
    assert.equal(r2.summary.draftsNeedsManualInfo, 1);

    const rollsAfter2 = await pool.query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM fabric_rolls WHERE company_id = $1`, [companyId]);
    const slipsAfter2 = await pool.query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM intake_dispatch_slips WHERE company_id = $1`, [companyId]);
    assert.equal(rollsAfter2.rows[0].cnt, 3, 'second run created zero duplicate rolls');
    assert.equal(slipsAfter2.rows[0].cnt, 2, 'second run created zero duplicate slips');
  });

  test('legacy external manufacturing receipt supports KG (WEIGHT) and syncs to XI billing center with KG unit and zero purchase invoice', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await setLegacyReceiptEnabled(client, companyId, userId, true);
      const res = await createLegacyReceipt(client, companyId, userId, {
        requestId: crypto.randomUUID(),
        supplierId,
        serviceIds: [],
        newServices: [`صباغة وزن ${suffix}`],
        supplierReceiptNo: `DYE-${suffix}`,
        destinationWarehouseId: whId,
        billingStatus: 'UNBILLED',
        lines: [
          {
            itemId,
            colorId,
            entryBasis: 'WEIGHT',
            lengthM: 18.5,
            weightKg: 18.5,
            barcode: `LEGKG-${suffix}`,
            defective: false,
          },
        ],
      });
      await syncBillingLines(client, companyId, { jobId: res.jobId });
      await client.query('COMMIT');

      const job = (await pool.query<{ job_kind: string; qty_unit: string }>(`SELECT job_kind, qty_unit FROM external_jobs WHERE id = $1`, [res.jobId])).rows[0];
      assert.equal(job.job_kind, 'LEGACY_RECEIPT');
      assert.equal(job.qty_unit, 'KG');

      const roll = (await pool.query<{ entry_basis: string; actual_weight_kg: string }>(`SELECT entry_basis, actual_weight_kg FROM fabric_rolls WHERE id = $1`, [res.rollIds![0]])).rows[0];
      assert.equal(roll.entry_basis, 'WEIGHT');
      assert.equal(Number(roll.actual_weight_kg), 18.5);

      const billingLines = (await pool.query<{ pricing_unit: string; status: string }>(
        `SELECT pricing_unit, status FROM external_service_billing_lines WHERE company_id = $1 AND job_id = $2`,
        [companyId, res.jobId],
      )).rows;
      assert.equal(billingLines.length, 1);
      assert.equal(billingLines[0].pricing_unit, 'KG');
      assert.equal(billingLines[0].status, 'PENDING');

      const purchaseCount = (await pool.query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM purchase_invoices WHERE company_id = $1`, [companyId])).rows[0].cnt;
      assert.equal(purchaseCount, 0, 'legacy receipt must NOT create a fabric purchase invoice');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  });

  test('N-0263b: manufacturingOverview returns unified POSTED status with XI invoice & billingLines, and legacy guard throws CONFLICT', async () => {
    const prepTypeId = crypto.randomUUID();
    const procJobId = crypto.randomUUID();
    const procSvcId = crypto.randomUUID();
    const invId = crypto.randomUUID();
    const invNo = `XI-263B-${suffix}`;

    await pool.query(
      `INSERT INTO external_job_preparation_types (id, company_id, name, sort_order, domain)
       VALUES ($1, $2, $3, 99, 'FABRIC')`,
      [prepTypeId, companyId, `صباغة ${suffix}`],
    );
    await pool.query(
      `INSERT INTO external_jobs (id, company_id, job_no, job_kind, supplier_id, document_status, fabric_stage, preparation_type_id, source_warehouse_id, supplier_order_no, created_by_user_id)
       VALUES ($1, $2, $3, 'PROCESSING', $4, 'CONFIRMED', 'RAW', $5, $6, 1, $7)`,
      [procJobId, companyId, `EJ-263B-${suffix}`, supplierId, prepTypeId, whId, userId],
    );
    await pool.query(
      `INSERT INTO external_job_services (id, company_id, job_id, name, basis, quantity)
       VALUES ($1, $2, $3, 'صباغة', 'METER', 10)`,
      [procSvcId, companyId, procJobId],
    );
    await pool.query(
      `INSERT INTO external_service_invoices (id, company_id, invoice_no, supplier_id, supplier_invoice_no, supplier_invoice_date, currency_code, total, status, created_by)
       VALUES ($1, $2, $3, $4, $5, CURRENT_DATE, 'USD', 2.00, 'POSTED', $6)`,
      [invId, companyId, invNo, supplierId, `SUPINV-${suffix}`, userId],
    );
    await pool.query(
      `INSERT INTO external_service_billing_lines (company_id, job_id, job_service_id, invoice_id, supplier_id, pricing_unit, currency_code, unit_price, total, status, accepted_qty)
       VALUES ($1, $2, $3, $4, $5, 'METER', 'USD', 0.20, 2.00, 'INVOICED', 10)`,
      [companyId, procJobId, procSvcId, invId, supplierId],
    );

    const ov = await manufacturingOverview(pool, companyId, procJobId);
    assert.equal(ov.job.billing_status, 'POSTED');
    assert.equal(ov.job.billed_invoice_no, invNo);
    assert.equal(ov.job.billed_fee_amount, 2);
    assert.equal(ov.job.billed_fee_currency_code, 'USD');
    assert.ok(ov.job.billed_fee_posted_at);
    assert.equal(ov.billingLines.length, 1);
    assert.equal(ov.billingLines[0].invoice_no, invNo);

    await assert.rejects(
      () => assertNoServiceBilling(pool, companyId, procJobId),
      (err: { code?: string; message?: string }) => err.code === 'CONFLICT' && String(err.message).includes(invNo),
      'legacy pricing/posting guard must reject with CONFLICT referencing XI invoice',
    );
  });
});
