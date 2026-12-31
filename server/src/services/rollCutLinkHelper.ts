import type { PoolClient } from 'pg';
import { getRollReservation } from './rollReservationService.js';

const EPS = 1e-4;

export type SalesLineCutLink = {
  cutId: string;
  originalRollId: string;
  cutPieceRollId: string;
  originalBarcode: string;
  cutBarcode: string;
  cutLengthM: number;
  pricingStatus: string;
  dispatchId: string | null;
  isPrededucted: boolean;
};

type RawCutRow = {
  id: string;
  original_roll_id: string;
  cut_piece_roll_id: string;
  original_barcode: string;
  cut_barcode: string;
  cut_length_m: string;
  pricing_status: string;
  dispatch_id: string | null;
};

function parseMeta(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
}

export function extractPredeductedCutId(metadata: unknown): string | null {
  const meta = parseMeta(metadata);
  const pre = meta.rollCutPrededucted as { cutId?: unknown } | undefined;
  return typeof pre?.cutId === 'string' && pre.cutId.trim() ? pre.cutId.trim() : null;
}

/**
 * توب سطر البيع للقراءة: سطر القص المسعّر لاحقاً لا يحمل `fabric_roll_id` كي لا يُخصم ثانيةً، فيُقرأ توبه الأصلي
 * من بيانات القص. للعرض وحده (اللون واللوط)، ولا يُربط به السطر.
 */
export const saleLineSourceRollSql = (line: string) =>
  `COALESCE(${line}.fabric_roll_id, CASE WHEN (${line}.metadata->'rollCutPrededucted'->>'originalRollId') ~* '^[0-9a-f-]{36}$' THEN (${line}.metadata->'rollCutPrededucted'->>'originalRollId')::uuid END)`;

/**
 * ربط حتمي بين أسطر فاتورة البيع وسجل القص (`fabric_roll_cuts`) دون أي تخمين بالاسم أو الطول:
 * 1) أسطر القص المؤجّل/الإرسالية عبر `metadata.rollCutPrededucted.cutId`.
 * 2) أسطر القص الفوري عبر `(sales_invoice_id, original_roll_id = fabric_roll_id)`.
 */
export async function loadSalesInvoiceCutsMap(
  client: PoolClient,
  companyId: string,
  invoiceId: string,
  providedLines?: Array<{ id: string; fabric_roll_id: string | null; metadata: unknown }>,
  opts: { forUpdate?: boolean } = {},
): Promise<Map<string, SalesLineCutLink>> {
  const lines =
    providedLines ??
    (
      await client.query<{ id: string; fabric_roll_id: string | null; metadata: unknown }>(
        `SELECT id, fabric_roll_id, metadata
           FROM sales_invoice_lines
          WHERE company_id=$1 AND invoice_id=$2
          ORDER BY line_no ASC, id ASC`,
        [companyId, invoiceId],
      )
    ).rows;

  const preCutIds = [...new Set(lines.map((l) => extractPredeductedCutId(l.metadata)).filter((x): x is string => Boolean(x)))];
  const lockSql = opts.forUpdate ? ' FOR UPDATE' : '';
  const cutsRes = await client.query<RawCutRow>(
    `SELECT id, original_roll_id, cut_piece_roll_id, original_barcode, cut_barcode,
            cut_length_m::text AS cut_length_m, pricing_status, dispatch_id
       FROM fabric_roll_cuts
      WHERE company_id=$1
        AND (sales_invoice_id=$2 OR ($3::uuid[] IS NOT NULL AND id = ANY($3::uuid[])))
      ORDER BY created_at ASC, id ASC${lockSql}`,
    [companyId, invoiceId, preCutIds.length ? preCutIds : null],
  );
  const cuts = cutsRes.rows;
  const result = new Map<string, SalesLineCutLink>();
  if (!cuts.length) return result;

  const byId = new Map(cuts.map((c) => [c.id, c]));
  const claimedCutIds = new Set<string>();

  // (1) القص المؤجّل / الإرسالية: ربط مباشر بـ cutId
  for (const ln of lines) {
    const cutId = extractPredeductedCutId(ln.metadata);
    if (!cutId) continue;
    const rc = byId.get(cutId);
    if (!rc) continue;
    claimedCutIds.add(rc.id);
    result.set(ln.id, {
      cutId: rc.id,
      originalRollId: rc.original_roll_id,
      cutPieceRollId: rc.cut_piece_roll_id,
      originalBarcode: rc.original_barcode,
      cutBarcode: rc.cut_barcode,
      cutLengthM: Number(rc.cut_length_m),
      pricingStatus: rc.pricing_status,
      dispatchId: rc.dispatch_id,
      isPrededucted: true,
    });
  }

  // (2) القص المسعّر فوراً: ربط عبر original_roll_id للأسطر غير المؤجّلة
  for (const ln of lines) {
    if (result.has(ln.id) || !ln.fabric_roll_id) continue;
    const rc = cuts.find((c) => !claimedCutIds.has(c.id) && c.original_roll_id === ln.fabric_roll_id);
    if (!rc) continue;
    claimedCutIds.add(rc.id);
    result.set(ln.id, {
      cutId: rc.id,
      originalRollId: rc.original_roll_id,
      cutPieceRollId: rc.cut_piece_roll_id,
      originalBarcode: rc.original_barcode,
      cutBarcode: rc.cut_barcode,
      cutLengthM: Number(rc.cut_length_m),
      pricingStatus: rc.pricing_status,
      dispatchId: rc.dispatch_id,
      isPrededucted: false,
    });
  }

  return result;
}

export async function resolveCutForSalesLine(
  client: PoolClient,
  companyId: string,
  salesLineId: string,
): Promise<SalesLineCutLink | null> {
  const lnRes = await client.query<{ invoice_id: string }>(
    `SELECT invoice_id FROM sales_invoice_lines WHERE id=$1 AND company_id=$2`,
    [salesLineId, companyId],
  );
  if (!lnRes.rows.length) return null;
  const map = await loadSalesInvoiceCutsMap(client, companyId, lnRes.rows[0].invoice_id);
  return map.get(salesLineId) ?? null;
}

export type LockedCutPieceRow = {
  id: string;
  barcode: string;
  length_m: string;
  status: string;
  entry_basis: string | null;
  actual_weight_kg: string | null;
  calculated_weight_kg: string | null;
  warehouse_id: string;
};

/**
 * فحص أمان القطعة المقصوصة قبل إلغاء فاتورة القص الفورية:
 * يُقفل سجل القطعة (`FOR UPDATE`) ويُرفض الإلغاء إن طرأت أي حركة لاحقة عليها
 * (بيع ثانٍ، قص ثانٍ، نقل، حجز، تعديل، أو تغيّر حالتها عن SOLD/0).
 * يُسمح فقط بحركات المرتجعات الملغاة التي أعادت القطعة لحالتها السابقة.
 */
export async function checkCutPieceSafeToRestoreOnVoid(
  client: PoolClient,
  companyId: string,
  cut: Pick<SalesLineCutLink, 'cutPieceRollId' | 'cutBarcode'>,
  /** مستند حركة القص الأولى: الفاتورة للقص الفوري، وسجل القص للقص بلا سعر. */
  invoiceId: string,
  originType: 'SALES_INVOICE' | 'ROLL_CUT' = 'SALES_INVOICE',
): Promise<{ ok: true; piece: LockedCutPieceRow } | { ok: false; barcode: string; reason: string }> {
  const pr = await client.query<LockedCutPieceRow>(
    `SELECT id, barcode, length_m::text AS length_m, status, entry_basis,
            actual_weight_kg::text AS actual_weight_kg,
            calculated_weight_kg::text AS calculated_weight_kg,
            warehouse_id
       FROM fabric_rolls
      WHERE id=$1 AND company_id=$2
      FOR UPDATE`,
    [cut.cutPieceRollId, companyId],
  );
  if (!pr.rows.length) {
    return { ok: false, barcode: cut.cutBarcode, reason: 'القطعة المقصوصة غير موجودة في المخزون' };
  }
  const piece = pr.rows[0];
  const barcode = piece.barcode || cut.cutBarcode;

  if (String(piece.status).toUpperCase() !== 'SOLD' || Number(piece.length_m) > EPS) {
    return {
      ok: false,
      barcode,
      reason: `تغيّرت حالة القطعة المقصوصة بعد القص (الحالة: ${piece.status}، الكمية: ${Number(piece.length_m)})`,
    };
  }

  const resv = await getRollReservation(client, companyId, piece.id);
  if (resv) {
    return { ok: false, barcode, reason: `القطعة المقصوصة محجوزة (${resv.reference_no ?? ''})` };
  }

  const recut = await client.query<{ id: string }>(
    `SELECT id FROM fabric_roll_cuts WHERE company_id=$1 AND original_roll_id=$2 LIMIT 1`,
    [companyId, piece.id],
  );
  if (recut.rows.length) {
    return { ok: false, barcode, reason: 'تم قص القطعة المقصوصة مرة أخرى' };
  }

  const resold = await client.query<{ invoice_no: string }>(
    `SELECT si.invoice_no
       FROM sales_invoice_lines sil
       JOIN sales_invoices si ON si.id = sil.invoice_id AND si.company_id = sil.company_id
      WHERE sil.company_id=$1 AND sil.fabric_roll_id=$2
        AND si.id <> $3 AND si.document_status <> 'VOIDED'
      LIMIT 1`,
    [companyId, piece.id, invoiceId],
  );
  if (resold.rows.length) {
    return { ok: false, barcode, reason: `القطعة المقصوصة مرتبطة بفاتورة أخرى (${resold.rows[0].invoice_no})` };
  }

  // أي حركة مخزون لاحقة على القطعة باستثناء حركة القص الابتدائية أو أزواج مرتجعات مُلغاة
  const extraMove = await client.query<{ movement_type: string; reference_no: string | null }>(
    `SELECT im.movement_type, im.reference_no
       FROM inventory_movements im
      WHERE im.company_id=$1
        AND im.roll_id=$2
        AND NOT (
          im.movement_type = 'CUT'
          AND im.reference_type = $4
          AND im.reference_id = $3
        )
        AND NOT (
          im.reference_type IN ('RETURN_INVOICE', 'RETURN_INVOICE_REVERSAL')
          AND EXISTS (
            SELECT 1 FROM return_invoices ri
             WHERE ri.id = im.reference_id
               AND ri.company_id = im.company_id
               AND ri.status = 'CANCELLED'
          )
        )
      ORDER BY im.created_at DESC
      LIMIT 1`,
    [companyId, piece.id, invoiceId, originType],
  );
  if (extraMove.rows.length) {
    return {
      ok: false,
      barcode,
      reason: `حدثت حركة لاحقة على القطعة المقصوصة (${extraMove.rows[0].movement_type})`,
    };
  }

  return { ok: true, piece };
}
