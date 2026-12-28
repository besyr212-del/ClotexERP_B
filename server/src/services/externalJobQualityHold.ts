import type { PoolClient } from 'pg';

type Db = Pick<PoolClient, 'query'>;

/** شرط الحجز للفحص نفسه لصفوف القوائم (الاسم المستعار للتوب fr). */
export const QUALITY_HOLD_SQL = `(fr.inspection_hold_ref IS NOT NULL OR EXISTS (
  SELECT 1 FROM external_job_return_lines qh WHERE qh.company_id=fr.company_id AND qh.result_roll_id=fr.id AND qh.defective AND qh.resolution IS NULL))`;

/** باركودات الأتواب المحجوزة للفحص بين `rollIds`، باستعلام واحد مهما كان عددها. */
export async function qualityHeldBarcodes(db: Db, companyId: string, rollIds: string[]): Promise<string[]> {
  const held = await db.query<{ barcode: string }>(
    `SELECT fr.barcode FROM fabric_rolls fr WHERE fr.company_id=$1 AND fr.id=ANY($2::uuid[]) AND ${QUALITY_HOLD_SQL} ORDER BY fr.barcode`, [companyId, rollIds]);
  return held.rows.map((r) => r.barcode);
}

/**
 * Standalone leaf module — no imports from salesInvoiceService/purchaseInvoiceService/
 * externalManufacturingLifecycle. Those three otherwise form an import cycle
 * (externalManufacturingLifecycle -> purchaseInvoiceService -> salesInvoiceService
 * -> externalManufacturingLifecycle) that crashes at module load with
 * "Cannot access 'invoiceLineSchema' before initialization" the moment
 * salesInvoiceService needs this guard.
 */
export async function assertNoQualityHold(db: Db, companyId: string, rollId: string) {
  if ((await db.query(`SELECT 1 FROM fabric_rolls WHERE id=$1 AND company_id=$2 AND inspection_hold_ref IS NOT NULL`, [rollId, companyId])).rows.length) {
    throw Object.assign(new Error('البضاعة محجوزة للفحص؛ البيع والصرف والنقل ممنوع'), { code: 'INVALID_STOCK' });
  }
  if (
    (
      await db.query(
        `SELECT 1 FROM external_job_return_lines WHERE company_id=$1 AND result_roll_id=$2 AND defective AND resolution IS NULL`,
        [companyId, rollId],
      )
    ).rows.length
  ) {
    throw Object.assign(new Error('البضاعة محجوزة للفحص؛ البيع والصرف والنقل ممنوع'), { code: 'INVALID_STOCK' });
  }
}
