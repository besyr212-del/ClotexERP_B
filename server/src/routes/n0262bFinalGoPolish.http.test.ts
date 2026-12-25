import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getPool } from '../db/pool.js';
import { listExternalJobs, getExternalJobById } from '../services/externalJobService.js';

describe('N-0262b — Final GO UI Polish (A4 netRolls, KG job & billed fee)', () => {
  const pool = getPool();
  const suffix = crypto.randomBytes(4).toString('hex');
  const companyId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const whId = crypto.randomUUID();
  const itemId = crypto.randomUUID();
  const colorId = crypto.randomUUID();
  const supplierId = crypto.randomUUID();
  const rollId = crypto.randomUUID();
  const jobId = crypto.randomUUID();
  const jobServiceId = crypto.randomUUID();
  const serviceInvoiceId = crypto.randomUUID();

  before(async () => {
    await pool.query(
      `INSERT INTO companies (id, code, name, base_currency_code, default_currency_code, is_active)
       VALUES ($1, $2, $3, 'USD', 'USD', true)`,
      [companyId, `N262B-${suffix}`, `N0262b Co ${suffix}`],
    );
    await pool.query(
      `INSERT INTO users (id, company_id, username, full_name, password_hash, role, is_active)
       VALUES ($1, $2, $3, 'Admin N0262b', 'x', 'admin', true)`,
      [userId, companyId, `admin_n262b_${suffix}`],
    );
    await pool.query(
      `INSERT INTO warehouses (id, company_id, code, name, is_active, fabric_stage)
       VALUES ($1, $2, $3, 'WH N262B', true, 'RAW')`,
      [whId, companyId, `WH262B-${suffix}`],
    );
    await pool.query(
      `INSERT INTO fabric_items (id, company_id, internal_code, name, fabric_stage, unit, is_active)
       VALUES ($1, $2, $3, $4, 'RAW', 'kg', true)`,
      [itemId, companyId, `ITM262B-${suffix}`, `Item N262B ${suffix}`],
    );
    await pool.query(
      `INSERT INTO fabric_colors (id, company_id, name_ar, color_code, is_active)
       VALUES ($1, $2, 'أخضر', $3, true)`,
      [colorId, companyId, `C262B-${suffix}`],
    );
    await pool.query(
      `INSERT INTO suppliers (id, company_id, code, name, is_active)
       VALUES ($1, $2, $3, $4, true)`,
      [supplierId, companyId, `SUP262B-${suffix}`, `Supplier N262B ${suffix}`],
    );
    await pool.query(
      `INSERT INTO fabric_rolls (id, company_id, warehouse_id, item_id, color_id, barcode, length_m, actual_weight_kg, entry_basis, status)
       VALUES ($1, $2, $3, $4, $5, $6, 12.5, 12.5, 'WEIGHT', 'AVAILABLE')`,
      [rollId, companyId, whId, itemId, colorId, `RB262B-${suffix}`],
    );
    await pool.query(
      `INSERT INTO external_jobs (id, company_id, job_no, job_kind, supplier_id, document_status, created_by_user_id)
       VALUES ($1, $2, $3, 'GENERAL', $4, 'CONFIRMED', $5)`,
      [jobId, companyId, `EJ262B-${suffix}`, supplierId, userId],
    );
    await pool.query(
      `INSERT INTO external_job_lines (company_id, job_id, roll_id, sent_color_id, sent_length_m, sent_weight_kg, sent_barcode, line_status)
       VALUES ($1, $2, $3, $4, 12.5, 12.5, $5, 'RECEIVED')`,
      [companyId, jobId, rollId, colorId, `RB262B-${suffix}`],
    );
    await pool.query(
      `INSERT INTO external_job_services (id, company_id, job_id, name, basis, quantity)
       VALUES ($1, $2, $3, 'صباغة', 'KG', 12.5)`,
      [jobServiceId, companyId, jobId],
    );
    await pool.query(
      `INSERT INTO external_service_invoices (id, company_id, invoice_no, supplier_id, supplier_invoice_no, supplier_invoice_date, currency_code, total, status, created_by)
       VALUES ($1, $2, $3, $4, $5, CURRENT_DATE, 'USD', 37.50, 'POSTED', $6)`,
      [serviceInvoiceId, companyId, `XI262B-${suffix}`, supplierId, `SINV-${suffix}`, userId],
    );
    await pool.query(
      `INSERT INTO external_service_billing_lines (company_id, job_id, job_service_id, invoice_id, supplier_id, pricing_unit, currency_code, unit_price, total, status)
       VALUES ($1, $2, $3, $4, $5, 'KG', 'USD', 3.00, 37.50, 'INVOICED')`,
      [companyId, jobId, jobServiceId, serviceInvoiceId, supplierId],
    );
  });

  after(async () => {
    await pool.query(`DELETE FROM external_service_billing_lines WHERE company_id = $1`, [companyId]);
    await pool.query(`DELETE FROM external_service_invoices WHERE company_id = $1`, [companyId]);
    await pool.query(`DELETE FROM external_job_services WHERE company_id = $1`, [companyId]);
    await pool.query(`DELETE FROM external_job_lines WHERE company_id = $1`, [companyId]);
    await pool.query(`DELETE FROM external_jobs WHERE company_id = $1`, [companyId]);
    await pool.query(`DELETE FROM fabric_rolls WHERE company_id = $1`, [companyId]);
    await pool.query(`DELETE FROM companies WHERE id = $1`, [companyId]);
    await pool.end();
  });

  test('renderInvoiceStatementA4 counts a roll as returned only when fully returned (partial 4m of 24m keeps net=1)', () => {
    const filePath = path.resolve(process.cwd(), 'src/lib/printing/renderInvoiceStatementA4.ts');
    const src = fs.readFileSync(filePath, 'utf8');
    assert.match(src, /isFullyReturned\s*=\s*lineQty\s*>\s*RETURN_EPSILON\s*&&\s*lineReturnedQty\s*>=\s*lineQty\s*-\s*RETURN_EPSILON/);
    assert.match(src, /returnedRollCount\s*=\s*rows\.filter\(\(row\)\s*=>\s*row\.isFullyReturned\)\.length/);

    const RETURN_EPSILON = 0.0005;
    const isFullyReturned = (qty: number, returned: number) => qty > RETURN_EPSILON && returned >= qty - RETURN_EPSILON;
    assert.equal(isFullyReturned(24, 4), false, '4m of 24m is partial return, roll remains net=1');
    assert.equal(isFullyReturned(24, 24), true, '24m of 24m is full return, roll becomes net=0');
    assert.equal(isFullyReturned(24, 23.9999), true, 'within epsilon is full return');
  });

  test('listExternalJobs & getExternalJobById return is_kg_job and billed XI invoice fee', async () => {
    const listRes = await listExternalJobs(pool, companyId, {});
    const rows = listRes.rows as Array<Record<string, unknown>>;
    const found = rows.find((j) => j.id === jobId);
    assert.ok(found, 'expected job in listExternalJobs');
    assert.equal(found.is_kg_job, true);
    assert.equal(Number(found.billed_fee_amount), 37.5);
    assert.equal(found.billed_fee_currency_code, 'USD');
    assert.equal(found.billed_invoice_no, `XI262B-${suffix}`);
    assert.ok(found.billed_fee_posted_at, 'expected billed_fee_posted_at');

    const detail = await getExternalJobById(pool, companyId, jobId) as { header: Record<string, unknown>; lines: Array<Record<string, unknown>> };
    assert.equal(detail.header.is_kg_job, true);
    assert.equal(Number(detail.header.billed_fee_amount), 37.5);
    assert.equal(detail.header.billed_invoice_no, `XI262B-${suffix}`);
    assert.equal(detail.lines.length, 1);
    assert.equal(detail.lines[0].entry_basis, 'WEIGHT');
  });
});
