import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

type Db = Pick<Pool | PoolClient, 'query'>;
export interface PrintRequest {
  rolls: Array<{ rollId: string; copies?: number }>;
  source?: string; contextType?: string | null; contextId?: string | null; contextNo?: string | null;
  templateId?: string | null; printerName?: string | null; jobId?: string | null;
}

/**
 * يسجّل طلب طباعة (صف لكل توب) مع لقطة من بيانات التوب لحظة الطلب، ويحدّد «طباعة أولى/إعادة» من السجل السابق.
 * الباركود يُقرأ من التوب نفسه (لا من العميل)، فلا يمكن تسجيل باركود لا يطابق التوب.
 */
export async function logPrintRequest(db: Db, companyId: string, userId: string | null, req: PrintRequest): Promise<{ batchId: string; logged: number }> {
  const batchId = randomUUID();
  const merged = new Map<string, number>();
  for (const r of req.rolls) merged.set(r.rollId, Math.min(99, (merged.get(r.rollId) ?? 0) + Math.max(1, Math.round(r.copies ?? 1))));
  let logged = 0;
  for (const [rollId, copies] of merged) {
    const rr = await db.query<Record<string, unknown>>(
      `SELECT r.barcode, r.status, r.length_m::float AS length_m, r.actual_weight_kg::float AS weight_kg, r.width_cm::float AS width_cm, r.gsm::float AS gsm, r.lot_no,
              r.entry_basis, i.name AS item_name, i.internal_code, i.fabric_stage, c.name_ar AS color_name, c.color_code AS color_code, w.name AS warehouse_name
         FROM fabric_rolls r LEFT JOIN fabric_items i ON i.id=r.item_id LEFT JOIN fabric_colors c ON c.id=r.color_id LEFT JOIN warehouses w ON w.id=r.warehouse_id
        WHERE r.id=$1 AND r.company_id=$2`, [rollId, companyId]);
    const row = rr.rows[0]; if (!row) continue;
    const prev = await db.query('SELECT 1 FROM sticker_print_events WHERE company_id=$1 AND roll_id=$2 AND status<>\'FAILED\' LIMIT 1', [companyId, rollId]);
    const prevLegacy = prev.rows.length ? prev : await db.query('SELECT 1 FROM printed_labels WHERE company_id=$1 AND roll_id=$2 LIMIT 1', [companyId, rollId]);
    const { barcode, ...snap } = row;
    await db.query(
      `INSERT INTO sticker_print_events (company_id,batch_id,roll_id,barcode,printed_by_user_id,copies,is_reprint,source,context_type,context_id,context_no,template_id,printer_name,job_id,snapshot)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb)`,
      [companyId, batchId, rollId, barcode, userId, copies, prevLegacy.rows.length > 0, (req.source ?? 'GENERIC').slice(0, 40), req.contextType ?? null, req.contextId ?? null, req.contextNo ?? null, req.templateId ?? null, req.printerName ?? null, req.jobId ?? null, JSON.stringify(snap)]);
    logged++;
  }
  return { batchId, logged };
}

export async function setPrintResult(db: Db, companyId: string, batchId: string, status: 'SENT' | 'FAILED' | 'CONFIRMED', error?: string | null): Promise<number> {
  const r = await db.query(`UPDATE sticker_print_events SET status=$3, result_at=now(), error=$4 WHERE company_id=$1 AND batch_id=$2 AND status IN ('REQUESTED','SENT')`, [companyId, batchId, status, error ?? null]);
  return r.rowCount ?? 0;
}
