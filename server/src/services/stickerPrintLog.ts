import type { Pool, PoolClient } from 'pg';

type Db = Pick<Pool | PoolClient, 'query'>;
export interface PrintItem { rollId?: string | null; barcode?: string | null; draftId?: string | null; copies?: number; snapshot?: Record<string, unknown> }
export interface PrintRequest {
  /** يولّده العميل: إعادة إرسال الطلب نفسه (مزامنة بعد انقطاع) لا تنشئ سجلاً ثانياً. */
  batchId: string;
  items: PrintItem[];
  source?: string; contextType?: string | null; contextId?: string | null; contextNo?: string | null;
  templateId?: string | null; printerName?: string | null; jobId?: string | null;
}
const SNAP_KEYS = ['item_name', 'internal_code', 'color_name', 'color_code', 'length_m', 'weight_kg', 'width_cm', 'gsm', 'lot_no', 'warehouse_name', 'fabric_stage', 'status', 'entry_basis', 'design_no'];

/**
 * يسجّل طلب طباعة (صف لكل باركود). التوب الموجود: لقطة من قاعدة البيانات لحظة الطلب (الباركود يُقرأ منه لا من العميل).
 * قبل الحفظ النهائي: يُقبل الباركود فقط إن كان محجوزاً لهذا المستخدم (حجز الباركود)، ويُسجَّل بلا roll_id مع draft_id ولقطة العميل المنقّاة،
 * ثم يُربط بالتوب تلقائياً (مشغّل قاعدة البيانات) عند إنشائه. الطباعة الأولى/الإعادة تُحسب من السجل السابق.
 */
export async function logPrintRequest(db: Db, companyId: string, userId: string | null, req: PrintRequest): Promise<{ batchId: string; logged: number; skipped: number }> {
  const merged = new Map<string, PrintItem & { copies: number }>();
  for (const it of req.items) {
    const key = it.rollId ? 'r:' + it.rollId : 'b:' + String(it.barcode ?? '').trim().toUpperCase();
    if (key === 'b:') continue;
    const cur = merged.get(key);
    merged.set(key, { ...(cur ?? it), copies: Math.min(99, (cur?.copies ?? 0) + Math.max(1, Math.round(it.copies ?? 1))) });
  }
  let logged = 0, skipped = 0;
  for (const it of merged.values()) {
    let rollId: string | null = null; let barcode: string | null = null; let snap: Record<string, unknown> = {}; let draftId: string | null = null; let warehouseId: string | null = null;
    const q = `SELECT r.id, r.barcode, r.warehouse_id, r.status, r.length_m::float AS length_m, COALESCE(r.actual_weight_kg, r.calculated_weight_kg)::float AS weight_kg, r.width_cm::float AS width_cm, r.gsm::float AS gsm, r.lot_no,
              r.entry_basis, i.name AS item_name, i.internal_code, i.fabric_stage, c.name_ar AS color_name, c.color_code AS color_code, w.name AS warehouse_name
         FROM fabric_rolls r LEFT JOIN fabric_items i ON i.id=r.item_id LEFT JOIN fabric_colors c ON c.id=r.color_id LEFT JOIN warehouses w ON w.id=r.warehouse_id WHERE r.company_id=$1 AND `;
    const row = it.rollId
      ? (await db.query<Record<string, unknown>>(q + 'r.id=$2', [companyId, it.rollId])).rows[0]
      : (await db.query<Record<string, unknown>>(q + 'upper(btrim(r.barcode))=upper(btrim($2))', [companyId, it.barcode])).rows[0];
    if (row) { rollId = String(row.id); barcode = String(row.barcode); warehouseId = (row.warehouse_id as string | null) ?? null; const { id: _i, barcode: _b, warehouse_id: _w, ...rest } = row; snap = rest; }
    else if (it.barcode) {
      // توب غير محفوظ بعد: يلزم أن يكون الباركود محجوزاً لهذا المستخدم
      const rs = await db.query('SELECT draft_id FROM roll_barcode_reservations WHERE company_id=$1 AND barcode=$2 AND reserved_by IS NOT DISTINCT FROM $3', [companyId, it.barcode.trim(), userId]);
      if (!rs.rows.length) { skipped++; continue; }
      barcode = it.barcode.trim(); draftId = (rs.rows[0].draft_id as string | null) ?? it.draftId ?? null;
      for (const k of SNAP_KEYS) if (it.snapshot && it.snapshot[k] !== undefined) snap[k] = it.snapshot[k];
      snap.unsaved = true;
      const wid = it.snapshot?.warehouse_id; if (typeof wid === 'string' && /^[0-9a-f-]{36}$/i.test(wid)) { const w = await db.query('SELECT 1 FROM warehouses WHERE id=$1 AND company_id=$2', [wid, companyId]); if (w.rows.length) warehouseId = wid; }
    } else { skipped++; continue; }
    const prev = await db.query("SELECT 1 FROM sticker_print_events WHERE company_id=$1 AND barcode=$2 AND status<>'FAILED' LIMIT 1", [companyId, barcode]);
    const prevLegacy = prev.rows.length || !rollId ? prev : await db.query('SELECT 1 FROM printed_labels WHERE company_id=$1 AND roll_id=$2 LIMIT 1', [companyId, rollId]);
    const r = await db.query(
      `INSERT INTO sticker_print_events (company_id,batch_id,roll_id,warehouse_id,barcode,draft_id,printed_by_user_id,copies,is_reprint,source,context_type,context_id,context_no,template_id,printer_name,job_id,snapshot)
       VALUES ($1,$2,$3,$17,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::jsonb) ON CONFLICT (batch_id, barcode) DO NOTHING`,
      [companyId, req.batchId, rollId, barcode, draftId, userId, it.copies, prevLegacy.rows.length > 0, (req.source ?? 'GENERIC').slice(0, 40), req.contextType ?? null, req.contextId ?? null, req.contextNo ?? null, req.templateId ?? null, req.printerName ?? null, req.jobId ?? null, JSON.stringify(snap), warehouseId]);
    if (r.rowCount) logged++;
  }
  return { batchId: req.batchId, logged, skipped };
}

export async function setPrintResult(db: Db, companyId: string, batchId: string, status: 'SENT' | 'FAILED' | 'CONFIRMED', error?: string | null): Promise<number> {
  const r = await db.query(`UPDATE sticker_print_events SET status=$3, result_at=now(), error=$4 WHERE company_id=$1 AND batch_id=$2 AND status IN ('REQUESTED','SENT')`, [companyId, batchId, status, error ?? null]);
  return r.rowCount ?? 0;
}
