import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { getPool } from '../db/pool.js';
import { createIntakeOperation } from '../services/intakeOperationService.js';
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

    // Seed entry_drafts
    await pool.query(
      `INSERT INTO entry_drafts (id, company_id, user_id, kind, title, payload, roll_count, status)
       VALUES
         ($1, $5, $6, 'ROLL_INTAKE', 'DOT-QA draft', $7::jsonb, 1, 'OPEN'),
         ($2, $5, $6, 'ROLL_INTAKE', 'Duplicate roll draft', $8::jsonb, 1, 'OPEN'),
         ($3, $5, $6, 'ROLL_INTAKE', 'Complete new draft', $9::jsonb, 1, 'OPEN'),
         ($4, $5, $6, 'ROLL_INTAKE', 'Incomplete draft', $10::jsonb, 1, 'OPEN')`,
      [
        dotQaDraftId,
        dupDraftId,
        completeDraftId,
        incompleteDraftId,
        companyId,
        userId,
        JSON.stringify({ warehouseId: whId, supplierId, draftRolls: [{ barcode: `DOT-QA-D-${suffix}`, itemId, lengthM: 20 }] }),
        JSON.stringify({ warehouseId: whId, supplierId, draftRolls: [{ barcode: dupBarcode, itemId, lengthM: 50 }] }),
        JSON.stringify({ warehouseId: whId, supplierId, draftRolls: [{ barcode: newDraftBarcode, itemId, colorId, lengthM: 35 }] }),
        JSON.stringify({ warehouseId: '', supplierId: '', draftRolls: [{ barcode: `INC-${suffix}`, lengthM: 0 }] }),
      ],
    );
  });

  after(async () => {
    await pool.query(`UPDATE intake_operations SET result_dispatch_slip_id = NULL WHERE company_id = $1`, [companyId]);
    await pool.query(`DELETE FROM intake_dispatch_slip_lines WHERE slip_id IN (SELECT id FROM intake_dispatch_slips WHERE company_id = $1)`, [companyId]);
    await pool.query(`DELETE FROM intake_dispatch_slips WHERE company_id = $1`, [companyId]);
    await pool.query(`DELETE FROM entry_drafts WHERE company_id = $1`, [companyId]);
    await pool.query(`DELETE FROM fabric_rolls WHERE company_id = $1`, [companyId]);
    await pool.query(`DELETE FROM intake_operations WHERE company_id = $1`, [companyId]);
    await pool.query(`DELETE FROM companies WHERE id = $1`, [companyId]);
    await pool.end();
  });

  test('finalizePendingIntakesAndDrafts is safe, excludes DOT-QA, deduplicates, and is 100% idempotent', async () => {
    // First run
    const r1 = await finalizePendingIntakesAndDrafts(pool, { companyIds: [companyId] });
    assert.equal(r1.summary.intakesFinalized, 1, `real pending IN op finalized once: ${JSON.stringify(r1.intakes)}`);
    assert.equal(r1.summary.intakesVoidedEmpty, 1, `empty IN op voided cleanly: ${JSON.stringify(r1.intakes)}`);
    assert.equal(r1.summary.intakesSkippedDotQa, 1, 'DOT-QA IN op untouched');
    assert.equal(r1.summary.intakesErrors, 0);

    assert.equal(r1.summary.draftsSkippedDotQa, 1, 'DOT-QA draft untouched');
    assert.equal(r1.summary.draftsAlreadyInStock, 1, 'duplicate barcode skipped');
    assert.equal(r1.summary.draftsFinalizedOnce, 1, 'complete new draft finalized once');
    assert.equal(r1.summary.draftsNeedsManualInfo, 1, 'incomplete draft kept for manual review');
    assert.equal(r1.summary.draftsErrors, 0);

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
});
