import { pathToFileURL } from 'node:url';
import type { Pool } from 'pg';
import { getPool } from '../db/pool.js';
import { createIntakeOperation, finalizeIntakeOperation } from '../services/intakeOperationService.js';

export type IntakeActionOutcome =
  | 'FINALIZED_IN_OP'
  | 'VOIDED_EMPTY_OP'
  | 'SKIPPED_DOT_QA'
  | 'ERROR';

export type DraftActionOutcome =
  | 'SKIPPED_ALREADY_IN_STOCK'
  | 'DISCARDED_EMPTY_DRAFT'
  | 'FINALIZED_ONCE'
  | 'NEEDS_MANUAL_INFO'
  | 'SKIPPED_DOT_QA'
  | 'ERROR';

export interface IntakeReportRow {
  id: string;
  companyCode: string;
  orderNo: string;
  actionType: string;
  rollCount: number;
  outcome: IntakeActionOutcome;
  detail: string;
}

export interface DraftReportRow {
  id: string;
  companyCode: string;
  kind: string;
  title: string | null;
  rollCount: number;
  outcome: DraftActionOutcome;
  detail: string;
}

export interface FinalizeReport {
  dryRun: boolean;
  companies: string[];
  intakes: IntakeReportRow[];
  drafts: DraftReportRow[];
  summary: {
    intakesFinalized: number;
    intakesVoidedEmpty: number;
    intakesSkippedDotQa: number;
    intakesErrors: number;
    draftsAlreadyInStock: number;
    draftsFinalizedOnce: number;
    draftsDiscardedEmpty: number;
    draftsNeedsManualInfo: number;
    draftsSkippedDotQa: number;
    draftsErrors: number;
  };
}

const DOT_QA_RE = /DOT-QA/i;

function isDotQa(...values: unknown[]): boolean {
  return values.some((v) => v != null && DOT_QA_RE.test(typeof v === 'string' ? v : JSON.stringify(v)));
}

export async function finalizePendingIntakesAndDrafts(
  pool: Pool,
  opts: { dryRun?: boolean; companyIds?: string[]; companyCodes?: string[] } = {},
): Promise<FinalizeReport> {
  const dryRun = Boolean(opts.dryRun);
  const compConds: string[] = [];
  const compParams: unknown[] = [];
  if (opts.companyIds?.length) {
    compParams.push(opts.companyIds);
    compConds.push(`id = ANY($${compParams.length}::uuid[])`);
  }
  if (opts.companyCodes?.length) {
    compParams.push(opts.companyCodes.map((c) => c.toUpperCase()));
    compConds.push(`UPPER(code) = ANY($${compParams.length}::text[])`);
  }
  const compWhere = compConds.length ? `WHERE ${compConds.join(' AND ')}` : '';
  const compRes = await pool.query<{ id: string; code: string }>(`SELECT id, code FROM companies ${compWhere} ORDER BY code`, compParams);
  const companies = compRes.rows;

  const report: FinalizeReport = {
    dryRun,
    companies: companies.map((c) => c.code),
    intakes: [],
    drafts: [],
    summary: {
      intakesFinalized: 0,
      intakesVoidedEmpty: 0,
      intakesSkippedDotQa: 0,
      intakesErrors: 0,
      draftsAlreadyInStock: 0,
      draftsFinalizedOnce: 0,
      draftsDiscardedEmpty: 0,
      draftsNeedsManualInfo: 0,
      draftsSkippedDotQa: 0,
      draftsErrors: 0,
    },
  };

  for (const company of companies) {
    // 1. Open intake_operations (status = 'DRAFT')
    const openOps = await pool.query<{
      id: string;
      order_no: string;
      action_type: string;
      created_by_user_id: string | null;
      external_invoice_no: string | null;
      supplier_name: string | null;
      supplier_code: string | null;
      customer_name: string | null;
      customer_code: string | null;
      roll_count: number;
    }>(
      `SELECT op.id, op.order_no, op.action_type, op.created_by_user_id, op.external_invoice_no,
              s.name AS supplier_name, s.code AS supplier_code,
              c.name AS customer_name, c.code AS customer_code,
              (SELECT COUNT(*)::int FROM fabric_rolls fr WHERE fr.intake_operation_id = op.id AND fr.company_id = op.company_id) AS roll_count
         FROM intake_operations op
         LEFT JOIN suppliers s ON s.id = op.supplier_id
         LEFT JOIN customers c ON c.id = op.customer_id
        WHERE op.company_id = $1 AND op.status = 'DRAFT'
        ORDER BY op.created_at ASC`,
      [company.id],
    );

    for (const op of openOps.rows) {
      if (isDotQa(op.order_no, op.external_invoice_no, op.supplier_name, op.supplier_code, op.customer_name, op.customer_code)) {
        report.intakes.push({ id: op.id, companyCode: company.code, orderNo: op.order_no, actionType: op.action_type, rollCount: op.roll_count, outcome: 'SKIPPED_DOT_QA', detail: 'Excluded DOT-QA record' });
        report.summary.intakesSkippedDotQa += 1;
        continue;
      }

      if (op.roll_count === 0) {
        if (!dryRun) {
          const client = await pool.connect();
          try {
            await client.query('BEGIN');
            await client.query(`UPDATE intake_operations SET status='VOID', updated_at=now() WHERE id=$1 AND company_id=$2 AND status='DRAFT'`, [op.id, company.id]);
            await client.query('COMMIT');
          } catch (e) {
            await client.query('ROLLBACK').catch(() => undefined);
            report.intakes.push({ id: op.id, companyCode: company.code, orderNo: op.order_no, actionType: op.action_type, rollCount: 0, outcome: 'ERROR', detail: (e as Error).message });
            report.summary.intakesErrors += 1;
            continue;
          } finally {
            client.release();
          }
        }
        report.intakes.push({ id: op.id, companyCode: company.code, orderNo: op.order_no, actionType: op.action_type, rollCount: 0, outcome: 'VOIDED_EMPTY_OP', detail: dryRun ? 'Would void empty DRAFT operation' : 'Voided empty DRAFT operation' });
        report.summary.intakesVoidedEmpty += 1;
        continue;
      }

      // Real rolls exist -> call official finalizeIntakeOperation inside its own transaction
      if (dryRun) {
        report.intakes.push({ id: op.id, companyCode: company.code, orderNo: op.order_no, actionType: op.action_type, rollCount: op.roll_count, outcome: 'FINALIZED_IN_OP', detail: `Would finalize ${op.roll_count} existing roll(s)` });
        report.summary.intakesFinalized += 1;
        continue;
      }

      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const res = await finalizeIntakeOperation(client, company.id, op.created_by_user_id, op.id);
        await client.query('COMMIT');
        const docRef = res.dispatchSlip?.slipNo ?? res.externalJob?.jobNo ?? res.returnInvoice?.returnNo ?? res.salesInvoice?.invoiceNo ?? 'COMPLETED';
        report.intakes.push({ id: op.id, companyCode: company.code, orderNo: op.order_no, actionType: op.action_type, rollCount: op.roll_count, outcome: 'FINALIZED_IN_OP', detail: `Finalized via official service -> ${docRef}` });
        report.summary.intakesFinalized += 1;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => undefined);
        report.intakes.push({ id: op.id, companyCode: company.code, orderNo: op.order_no, actionType: op.action_type, rollCount: op.roll_count, outcome: 'ERROR', detail: (e as Error).message });
        report.summary.intakesErrors += 1;
      } finally {
        client.release();
      }
    }

    // 2. Open entry_drafts (ROLL_INTAKE / JOB_RECEIPT / LEGACY_RECEIPT)
    const openDrafts = await pool.query<{
      id: string;
      user_id: string;
      kind: string;
      title: string | null;
      payload: Record<string, unknown>;
      roll_count: number;
      created_at: Date | string;
    }>(
      `SELECT id, user_id, kind, title, payload, roll_count, created_at
         FROM entry_drafts
        WHERE company_id = $1 AND status = 'OPEN' AND kind IN ('ROLL_INTAKE', 'JOB_RECEIPT', 'LEGACY_RECEIPT')
        ORDER BY created_at ASC`,
      [company.id],
    );

    for (const d of openDrafts.rows) {
      if (isDotQa(d.title, d.payload)) {
        report.drafts.push({ id: d.id, companyCode: company.code, kind: d.kind, title: d.title, rollCount: d.roll_count, outcome: 'SKIPPED_DOT_QA', detail: 'Excluded DOT-QA draft' });
        report.summary.draftsSkippedDotQa += 1;
        continue;
      }

      const rawRolls = Array.isArray(d.payload?.draftRolls) ? (d.payload.draftRolls as Array<Record<string, unknown>>) : [];
      if (rawRolls.length === 0) {
        if (!dryRun) {
          await pool.query(`UPDATE entry_drafts SET status='DISCARDED', open_window=NULL, updated_at=now() WHERE id=$1 AND company_id=$2 AND status='OPEN'`, [d.id, company.id]);
        }
        report.drafts.push({ id: d.id, companyCode: company.code, kind: d.kind, title: d.title, rollCount: 0, outcome: 'DISCARDED_EMPTY_DRAFT', detail: dryRun ? 'Would discard empty draft' : 'Discarded empty draft' });
        report.summary.draftsDiscardedEmpty += 1;
        continue;
      }

      // Deduplication check 1: explicit barcode match against fabric_rolls
      const barcodes = rawRolls.map((r) => String(r.barcode ?? '').trim()).filter(Boolean);
      let existingBarcodes = new Set<string>();
      if (barcodes.length > 0) {
        const ex = await pool.query<{ barcode: string }>(
          `SELECT barcode FROM fabric_rolls WHERE company_id = $1 AND barcode = ANY($2::text[])`,
          [company.id, barcodes],
        );
        existingBarcodes = new Set(ex.rows.map((r) => r.barcode));
      }

      const warehouseId = String(d.payload?.warehouseId ?? '').trim();
      const draftDate = d.created_at instanceof Date ? d.created_at.toISOString().slice(0, 10) : String(d.created_at).slice(0, 10);

      // Deduplication check 2: fingerprint match for rolls WITHOUT explicit barcode
      // (same company, warehouse, item, optional color, matching length/weight within 0.001, created on or after draft date)
      let fingerprintMatchedCount = 0;
      const matchedRollIndices = new Set<number>();
      for (let i = 0; i < rawRolls.length; i += 1) {
        const r = rawRolls[i];
        const bc = String(r.barcode ?? '').trim();
        if (bc && existingBarcodes.has(bc)) {
          matchedRollIndices.add(i);
          continue;
        }
        if (!bc && warehouseId) {
          const itemId = String(r.itemId ?? r.fabricItemId ?? '').trim();
          const colorId = typeof r.colorId === 'string' && r.colorId.trim() ? r.colorId.trim() : null;
          const lengthVal = Number(r.lengthM ?? r.length_m ?? 0);
          const weightVal = Number(r.weightKg ?? r.actual_weight_kg ?? r.weight ?? 0);
          if (itemId && (lengthVal > 0 || weightVal > 0)) {
            const fp = await pool.query<{ id: string }>(
              `SELECT id FROM fabric_rolls
                WHERE company_id = $1
                  AND warehouse_id = $2
                  AND item_id = $3
                  AND ($4::uuid IS NULL OR color_id = $4::uuid)
                  AND (
                    ($5::numeric > 0 AND ABS(COALESCE(length_m, 0) - $5::numeric) < 0.001)
                    OR ($6::numeric > 0 AND ABS(COALESCE(actual_weight_kg, 0) - $6::numeric) < 0.001)
                  )
                  AND created_at::date >= $7::date
                LIMIT 1`,
              [company.id, warehouseId, itemId, colorId, lengthVal, weightVal, draftDate],
            );
            if (fp.rows.length > 0) {
              matchedRollIndices.add(i);
              fingerprintMatchedCount += 1;
            }
          }
        }
      }

      if (rawRolls.length > 0 && matchedRollIndices.size === rawRolls.length) {
        if (!dryRun) {
          await pool.query(`UPDATE entry_drafts SET status='COMPLETED', open_window=NULL, updated_at=now() WHERE id=$1 AND company_id=$2 AND status='OPEN'`, [d.id, company.id]);
        }
        const reason = fingerprintMatchedCount > 0
          ? `All ${rawRolls.length} roll(s) matched existing stock (${existingBarcodes.size} by barcode, ${fingerprintMatchedCount} by fingerprint)`
          : `All ${barcodes.length} barcode(s) already exist in fabric_rolls`;
        report.drafts.push({ id: d.id, companyCode: company.code, kind: d.kind, title: d.title, rollCount: rawRolls.length, outcome: 'SKIPPED_ALREADY_IN_STOCK', detail: reason });
        report.summary.draftsAlreadyInStock += 1;
        continue;
      }

      // For ROLL_INTAKE drafts with complete fields and no duplicate barcodes/fingerprints, create 1 IN... op and finalize once.
      const supplierId = String(d.payload?.legacySupplierId ?? d.payload?.supplierId ?? '').trim();
      const missingReasons: string[] = [];
      if (d.kind !== 'ROLL_INTAKE') missingReasons.push(`kind=${d.kind} requires manual review`);
      if (!warehouseId) missingReasons.push('missing warehouseId');
      if (!supplierId) missingReasons.push('missing supplierId');
      const newRolls = rawRolls.filter((_, idx) => !matchedRollIndices.has(idx));
      const invalidRoll = newRolls.find((r) => {
        const itemId = String(r.itemId ?? r.fabricItemId ?? '').trim();
        const qty = Number(r.lengthM ?? r.length_m ?? r.weightKg ?? r.actual_weight_kg ?? 0);
        return !itemId || !(qty > 0);
      });
      if (invalidRoll) missingReasons.push('one or more rolls missing itemId or positive quantity');

      if (missingReasons.length > 0) {
        report.drafts.push({ id: d.id, companyCode: company.code, kind: d.kind, title: d.title, rollCount: rawRolls.length, outcome: 'NEEDS_MANUAL_INFO', detail: missingReasons.join('; ') });
        report.summary.draftsNeedsManualInfo += 1;
        continue;
      }

      if (dryRun) {
        report.drafts.push({ id: d.id, companyCode: company.code, kind: d.kind, title: d.title, rollCount: newRolls.length, outcome: 'FINALIZED_ONCE', detail: `Would create IN... op and finalize ${newRolls.length} roll(s)` });
        report.summary.draftsFinalizedOnce += 1;
        continue;
      }

      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        // Validate warehouse & supplier belong to company
        const whOk = await client.query(`SELECT 1 FROM warehouses WHERE id=$1 AND company_id=$2`, [warehouseId, company.id]);
        const supOk = await client.query(`SELECT 1 FROM suppliers WHERE id=$1 AND company_id=$2`, [supplierId, company.id]);
        if (!whOk.rows.length || !supOk.rows.length) {
          await client.query('ROLLBACK');
          report.drafts.push({ id: d.id, companyCode: company.code, kind: d.kind, title: d.title, rollCount: rawRolls.length, outcome: 'NEEDS_MANUAL_INFO', detail: 'warehouseId or supplierId not found in company' });
          report.summary.draftsNeedsManualInfo += 1;
          continue;
        }

        const movementDate = typeof d.payload?.movementDate === 'string' && d.payload.movementDate.trim() ? d.payload.movementDate.trim() : null;
        const op = await createIntakeOperation(client, company.id, d.user_id, {
          supplierId,
          warehouseId,
          actionType: 'STOCK',
          movementDate,
        });

        for (const r of newRolls) {
          const itemId = String(r.itemId ?? r.fabricItemId).trim();
          const colorId = typeof r.colorId === 'string' && r.colorId.trim() ? r.colorId.trim() : null;
          const bc = String(r.barcode ?? '').trim() || `DRF-${op.order_no}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
          const lengthM = Number(r.lengthM ?? r.length_m ?? r.weightKg ?? 0);
          const weightKg = r.weightKg != null && Number(r.weightKg) > 0 ? Number(r.weightKg) : null;
          const basis = String(r.entryBasis ?? r.entry_basis ?? 'LENGTH').toUpperCase() === 'WEIGHT' ? 'WEIGHT' : 'LENGTH';
          await client.query(
            `INSERT INTO fabric_rolls (company_id, warehouse_id, item_id, color_id, barcode, length_m, actual_weight_kg, entry_basis, status, intake_operation_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'AVAILABLE', $9)`,
            [company.id, warehouseId, itemId, colorId, bc, lengthM, weightKg, basis, op.id],
          );
        }

        await finalizeIntakeOperation(client, company.id, d.user_id, op.id);
        await client.query(`UPDATE entry_drafts SET status='COMPLETED', open_window=NULL, updated_at=now() WHERE id=$1 AND company_id=$2`, [d.id, company.id]);
        await client.query('COMMIT');
        report.drafts.push({ id: d.id, companyCode: company.code, kind: d.kind, title: d.title, rollCount: newRolls.length, outcome: 'FINALIZED_ONCE', detail: `Finalized once as ${op.order_no}` });
        report.summary.draftsFinalizedOnce += 1;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => undefined);
        report.drafts.push({ id: d.id, companyCode: company.code, kind: d.kind, title: d.title, rollCount: rawRolls.length, outcome: 'ERROR', detail: (e as Error).message });
        report.summary.draftsErrors += 1;
      } finally {
        client.release();
      }
    }
  }

  return report;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const dryRun = process.argv.includes('--dry-run');
  const companiesArg = process.argv.find((a) => a.startsWith('--companies='))?.split('=')[1];
  const companyCodes = companiesArg ? companiesArg.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
  const pool = getPool();
  finalizePendingIntakesAndDrafts(pool, { dryRun, companyCodes })
    .then(async (report) => {
      console.log(JSON.stringify(report, null, 2));
      await pool.end();
    })
    .catch(async (err) => {
      console.error(err);
      await pool.end();
      process.exit(1);
    });
}
