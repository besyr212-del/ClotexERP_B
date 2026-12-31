import type { Pool, PoolClient } from 'pg';
import { availableMetersOnLine } from './returnInvoiceQtyHelpers.js';
import { loadSalesInvoiceCutsMap, saleLineSourceRollSql } from './rollCutLinkHelper.js';
import { warehouseAllowed, type WarehouseScope } from './warehouseAccess.js';

export type EligibleSalesInvoiceRow = {
  id: string;
  invoice_no: string;
  invoice_date: string;
  customer_id: string;
  customer_name: string | null;
  currency_code: string;
  total_amount: string;
  paid_amount: string;
  remaining_amount: string;
  document_status: string;
  return_fulfillment_status: string;
  eligible: boolean;
};

export type CutPieceScanHint = {
  original_barcode: string;
  cut_barcodes: string[];
  invoice_nos: string[];
};

export type EligiblePurchaseInvoiceRow = {
  id: string;
  invoice_no: string;
  invoice_date: string;
  supplier_id: string;
  supplier_name: string | null;
  currency_code: string;
  total_amount: string;
  paid_amount: string;
  remaining_amount: string;
  document_status: string;
  return_fulfillment_status: string;
  eligible: boolean;
};

export type SourceInvoiceLineRow = {
  id: string;
  line_no: number;
  description: string;
  quantity: string;
  unit: string;
  quantity_meters: number;
  unit_price: string;
  line_total: string;
  fabric_roll_id: string | null;
  fabric_item_id: string | null;
  barcode: string | null;
  roll_weight_kg?: string | null;
  item_name: string | null;
  internal_code: string | null;
  supplier_code: string | null;
  color_name_ar: string | null;
  returned_meters: number;
  available_meters: number;
  /** مرتجع شراء: حالة التوب التي تمنع إرجاعه للمورّد الآن (محجوز، بمصنعية، مباع)؛ فارغ = يمكن إرجاعه. */
  blocked_status?: string | null;
  /** سطر ناتج عن قص توب: الإرجاع يتم على القطعة المقصوصة، والباركود الأصلي للعرض المعلوماتي فقط. */
  is_roll_cut?: boolean;
  cut_id?: string | null;
  original_roll_id?: string | null;
  original_barcode?: string | null;
};

export async function listEligibleSalesInvoices(
  db: Pool | PoolClient,
  input: {
    companyId: string;
    search?: string;
    customerId?: string | null;
    dateFrom?: string | null;
    dateTo?: string | null;
    warehouseIds?: WarehouseScope | null;
    page: number;
    pageSize: number;
  },
): Promise<{ rows: EligibleSalesInvoiceRow[]; total: number; cutPieceHint?: CutPieceScanHint | null }> {
  const conditions: string[] = ['si.company_id = $1', "si.document_status = 'CONFIRMED'"];
  const params: unknown[] = [input.companyId];
  let p = 2;
  if (input.customerId) {
    conditions.push(`si.customer_id = $${p++}`);
    params.push(input.customerId);
  }
  if (input.dateFrom) {
    conditions.push(`si.invoice_date >= $${p++}::date`);
    params.push(input.dateFrom);
  }
  if (input.dateTo) {
    conditions.push(`si.invoice_date <= $${p++}::date`);
    params.push(input.dateTo);
  }

  const trimmedSearch = input.search?.trim() || '';
  let matchedRollIds: string[] = [];
  if (trimmedSearch) {
    // 1) بحث مفهرس سريع عن التوب المطابق للباركود (uq_fabric_rolls_barcode_normalized) دون مسح كل أسطر الفواتير
    const rollQ = await db.query<{ id: string }>(
      `SELECT id FROM fabric_rolls WHERE company_id = $1 AND upper(btrim(barcode)) = upper(btrim($2))`,
      [input.companyId, trimmedSearch],
    );
    matchedRollIds = rollQ.rows.map((r) => r.id);
    const rollIdsParam = matchedRollIds.length > 0 ? matchedRollIds : null;

    // 2) فواتير القص المطابقة لباركود القطعة المقصوصة (تقييد المستودع محصور بأسطر القص فقط)
    const cutParams: unknown[] = [input.companyId, trimmedSearch, rollIdsParam];
    let cutWhClause = '';
    if (input.warehouseIds) {
      cutWhClause = ` AND cp.warehouse_id = ANY($4::uuid[])`;
      cutParams.push(input.warehouseIds);
    }
    const cutInvQ = await db.query<{ sales_invoice_id: string }>(
      `SELECT DISTINCT rc.sales_invoice_id
         FROM fabric_roll_cuts rc
         JOIN fabric_rolls cp ON cp.id = rc.cut_piece_roll_id AND cp.company_id = rc.company_id
        WHERE rc.company_id = $1
          AND rc.sales_invoice_id IS NOT NULL
          AND (upper(btrim(rc.cut_barcode)) = upper(btrim($2)) OR ($3::uuid[] IS NOT NULL AND rc.cut_piece_roll_id = ANY($3::uuid[])))${cutWhClause}`,
      cutParams,
    );

    // 3) فواتير البيع العادية المطابقة لباركود التوب (مع استبعاد أسطر القص الأصلية؛ دون مسح عند عدم وجود توب)
    let regInvIds: string[] = [];
    if (matchedRollIds.length > 0) {
      const regInvQ = await db.query<{ invoice_id: string }>(
        `SELECT DISTINCT ln.invoice_id
           FROM sales_invoice_lines ln
          WHERE ln.company_id = $1
            AND ln.fabric_roll_id = ANY($2::uuid[])
            AND NOT (COALESCE(ln.metadata, '{}'::jsonb) ? 'rollCutPrededucted')
            AND NOT EXISTS (
              SELECT 1 FROM fabric_roll_cuts rc
               WHERE rc.company_id = ln.company_id
                 AND rc.sales_invoice_id = ln.invoice_id
                 AND rc.original_roll_id = ln.fabric_roll_id
            )`,
        [input.companyId, matchedRollIds],
      );
      regInvIds = regInvQ.rows.map((r) => r.invoice_id);
    }

    let barcodeInvoiceIds = [...new Set([...cutInvQ.rows.map((r) => r.sales_invoice_id), ...regInvIds])];

    // 4) فقط عند مطابقة الباركود لأكثر من فاتورة (مثل قطعة مقصوصة أُرجعت ثم أُعيد بيعها): نحسب المتبقي لتلك الفواتير القليلة فقط
    if (barcodeInvoiceIds.length > 1) {
      const disConds = ['si.company_id = $1', "si.document_status = 'CONFIRMED'", 'si.id = ANY($2::uuid[])'];
      const disParams: unknown[] = [input.companyId, barcodeInvoiceIds, rollIdsParam, trimmedSearch];
      let dp = 5;
      if (input.customerId) {
        disConds.push(`si.customer_id = $${dp++}`);
        disParams.push(input.customerId);
      }
      if (input.dateFrom) {
        disConds.push(`si.invoice_date >= $${dp++}::date`);
        disParams.push(input.dateFrom);
      }
      if (input.dateTo) {
        disConds.push(`si.invoice_date <= $${dp++}::date`);
        disParams.push(input.dateTo);
      }
      const openQ = await db.query<{ id: string; has_open: boolean }>(
        `SELECT si.id,
                EXISTS (
                  SELECT 1
                    FROM sales_invoice_lines ln
                    LEFT JOIN fabric_roll_cuts rc_pre
                      ON rc_pre.company_id = ln.company_id
                     AND rc_pre.id = CASE
                       WHEN (ln.metadata->'rollCutPrededucted'->>'cutId') ~* '^[0-9a-f-]{36}$'
                       THEN (ln.metadata->'rollCutPrededucted'->>'cutId')::uuid
                       ELSE NULL END
                    LEFT JOIN fabric_roll_cuts rc_imm
                      ON rc_imm.company_id = ln.company_id
                     AND rc_imm.sales_invoice_id = ln.invoice_id
                     AND rc_imm.original_roll_id = ln.fabric_roll_id
                     AND NOT (COALESCE(ln.metadata, '{}'::jsonb) ? 'rollCutPrededucted')
                    LEFT JOIN fabric_rolls cp
                      ON cp.id = COALESCE(rc_pre.cut_piece_roll_id, rc_imm.cut_piece_roll_id)
                     AND cp.company_id = ln.company_id
                   WHERE ln.company_id = $1
                     AND ln.invoice_id = si.id
                     AND (
                       (rc_pre.id IS NULL AND rc_imm.id IS NULL AND $3::uuid[] IS NOT NULL AND ln.fabric_roll_id = ANY($3::uuid[]))
                       OR (COALESCE(rc_pre.id, rc_imm.id) IS NOT NULL
                           AND (upper(btrim(COALESCE(rc_pre.cut_barcode, rc_imm.cut_barcode))) = upper(btrim($4))
                                OR ($3::uuid[] IS NOT NULL AND cp.id = ANY($3::uuid[]))))
                     )
                     AND (
                       (CASE WHEN ln.unit = 'yard' THEN ln.quantity * 0.9144 ELSE ln.quantity END)
                       - COALESCE((
                           SELECT SUM(CASE WHEN ril.unit = 'yard' THEN ril.quantity * 0.9144 ELSE ril.quantity END)
                             FROM return_invoice_lines ril
                             JOIN return_invoices ri ON ri.id = ril.return_invoice_id AND ri.company_id = ril.company_id
                            WHERE ril.company_id = $1 AND ri.status = 'CONFIRMED' AND ril.original_sales_invoice_line_id = ln.id
                         ), 0)
                     ) > 0.0001
                ) AS has_open
           FROM sales_invoices si
          WHERE ${disConds.join(' AND ')}`,
        disParams,
      );
      const openOnly = openQ.rows.filter((r) => r.has_open).map((r) => r.id);
      if (openOnly.length > 0) barcodeInvoiceIds = openOnly;
    }

    if (barcodeInvoiceIds.length > 0) {
      const likeIdx = p++;
      const idsIdx = p++;
      conditions.push(`(si.invoice_no ILIKE $${likeIdx} OR si.id = ANY($${idsIdx}::uuid[]))`);
      params.push(`%${trimmedSearch}%`, barcodeInvoiceIds);
    } else {
      conditions.push(`si.invoice_no ILIKE $${p++}`);
      params.push(`%${trimmedSearch}%`);
    }
  }

  const where = conditions.join(' AND ');
  const offset = (input.page - 1) * input.pageSize;
  const countQ = await db.query<{ c: string }>(`SELECT COUNT(*)::int AS c FROM sales_invoices si WHERE ${where}`, params);
  const total = Number(countQ.rows[0]?.c ?? 0);
  const rows = await db.query<EligibleSalesInvoiceRow>(
    `SELECT si.id, si.invoice_no, si.invoice_date::text AS invoice_date, si.customer_id,
            c.name AS customer_name, si.currency_code,
            si.total_amount::text, si.paid_amount::text, si.remaining_amount::text,
            si.document_status, si.return_fulfillment_status,
            true AS eligible
     FROM sales_invoices si
     LEFT JOIN customers c ON c.id = si.customer_id AND c.company_id = si.company_id
     WHERE ${where}
     ORDER BY si.invoice_date DESC, si.created_at DESC, si.id
     LIMIT $${p++} OFFSET $${p++}`,
    [...params, input.pageSize, offset],
  );

  let cutPieceHint: CutPieceScanHint | null = null;
  if (trimmedSearch && total === 0) {
    const rollIdsParam = matchedRollIds.length > 0 ? matchedRollIds : null;
    const hintConds = [
      'rc.company_id = $1',
      "si.document_status = 'CONFIRMED'",
      '(upper(btrim(rc.original_barcode)) = upper(btrim($2)) OR ($3::uuid[] IS NOT NULL AND rc.original_roll_id = ANY($3::uuid[])))',
    ];
    const hintParams: unknown[] = [input.companyId, trimmedSearch, rollIdsParam];
    let hp = 4;
    if (input.customerId) {
      hintConds.push(`si.customer_id = $${hp++}`);
      hintParams.push(input.customerId);
    }
    if (input.warehouseIds) {
      hintConds.push(`cp.warehouse_id = ANY($${hp++}::uuid[])`);
      hintParams.push(input.warehouseIds);
    }
    const hintQ = await db.query<{ original_barcode: string; cut_barcode: string; invoice_no: string }>(
      `SELECT rc.original_barcode, rc.cut_barcode, si.invoice_no
         FROM fabric_roll_cuts rc
         JOIN sales_invoices si ON si.id = rc.sales_invoice_id AND si.company_id = rc.company_id
         JOIN fabric_rolls cp ON cp.id = rc.cut_piece_roll_id AND cp.company_id = rc.company_id
        WHERE ${hintConds.join(' AND ')}
        ORDER BY rc.created_at DESC
        LIMIT 10`,
      hintParams,
    );
    if (hintQ.rows.length > 0) {
      cutPieceHint = {
        original_barcode: hintQ.rows[0].original_barcode,
        cut_barcodes: [...new Set(hintQ.rows.map((r) => r.cut_barcode))],
        invoice_nos: [...new Set(hintQ.rows.map((r) => r.invoice_no))],
      };
    }
  }
  return { rows: rows.rows, total, ...(cutPieceHint ? { cutPieceHint } : {}) };
}

export async function listEligiblePurchaseInvoices(
  db: Pool | PoolClient,
  input: {
    companyId: string;
    search?: string;
    supplierId?: string | null;
    dateFrom?: string | null;
    dateTo?: string | null;
    page: number;
    pageSize: number;
  },
): Promise<{ rows: EligiblePurchaseInvoiceRow[]; total: number }> {
  const conditions: string[] = ['pi.company_id = $1', "pi.document_status = 'CONFIRMED'"];
  const params: unknown[] = [input.companyId];
  let p = 2;
  if (input.supplierId) {
    conditions.push(`pi.supplier_id = $${p++}`);
    params.push(input.supplierId);
  }
  if (input.search?.trim()) {
    // رقم الفاتورة، أو باركود توب من أسطرها (مسح التوب المرتجع قبل اختيار فاتورته)
    conditions.push(`(pi.invoice_no ILIKE $${p++} OR pi.id IN (
      SELECT ln.invoice_id FROM purchase_invoice_lines ln
      JOIN fabric_rolls fr ON fr.id = ln.fabric_roll_id AND fr.company_id = ln.company_id
      WHERE ln.company_id = $1 AND LOWER(fr.barcode) = LOWER($${p++})))`);
    params.push(`%${input.search.trim()}%`, input.search.trim());
  }
  if (input.dateFrom) {
    conditions.push(`pi.invoice_date >= $${p++}::date`);
    params.push(input.dateFrom);
  }
  if (input.dateTo) {
    conditions.push(`pi.invoice_date <= $${p++}::date`);
    params.push(input.dateTo);
  }
  const where = conditions.join(' AND ');
  const offset = (input.page - 1) * input.pageSize;
  const countQ = await db.query<{ c: string }>(`SELECT COUNT(*)::int AS c FROM purchase_invoices pi WHERE ${where}`, params);
  const total = Number(countQ.rows[0]?.c ?? 0);
  const rows = await db.query<EligiblePurchaseInvoiceRow>(
    `SELECT pi.id, pi.invoice_no, pi.invoice_date::text AS invoice_date, pi.supplier_id,
            s.name AS supplier_name, pi.currency_code,
            pi.total_amount::text, pi.paid_amount::text, pi.remaining_amount::text,
            pi.document_status, pi.return_fulfillment_status,
            true AS eligible
     FROM purchase_invoices pi
     LEFT JOIN suppliers s ON s.id = pi.supplier_id AND s.company_id = pi.company_id
     WHERE ${where}
     ORDER BY pi.invoice_date DESC, pi.created_at DESC, pi.id
     LIMIT $${p++} OFFSET $${p++}`,
    [...params, input.pageSize, offset],
  );
  return { rows: rows.rows, total };
}

/**
 * الوزن المباع في السطر كما حُفظ عند تأكيد البيع، أو محسوباً من وزن التوب وطوله قبله. وزن التوب الآن لا يصلح: بعد البيع هو
 * الباقي، أو صفر. null = غير معروف. للعرض فقط: ما يعود للمخزون يحسبه تأكيد المرتجع.
 */
export function soldWeightKg(metadata: unknown): string | null {
  const meta = (typeof metadata === 'string' ? JSON.parse(metadata || '{}') : metadata ?? {}) as Record<string, unknown>;
  const inv = (meta.inventory ?? {}) as Record<string, unknown>;
  const saved = [inv.sold_weight_kg, meta.weight_kg, meta.weight].map(Number).find((n) => n > 0);
  if (saved) return String(saved);
  const before = [inv.prev_actual_weight_kg, inv.prev_calculated_weight_kg].map(Number).find((n) => n > 0);
  return fullWeight(before, inv.prev_length_m, inv.qty_sold_m);
}

/** وزن كمية كاملة من وزن طول معروف. طول صفر = الوزن محفوظ للكمية كلها (قطعة مقصوصة مباعة). */
export function fullWeight(weight: unknown, length: unknown, wanted: unknown): string | null {
  const w = Number(weight), len = Number(length), want = Number(wanted);
  if (!(w > 0)) return null;
  if (!(len > 0)) return Number.isFinite(len) && len === 0 && length != null ? String(w) : null;
  return want > 0 ? String(Math.round((w / len) * want * 1000) / 1000) : null;
}

export async function getSourceSalesInvoiceForReturn(
  client: PoolClient,
  companyId: string,
  invoiceId: string,
  excludeReturnId: string | null,
  warehouseIds?: WarehouseScope | null,
): Promise<{
  header: Record<string, unknown>;
  lines: SourceInvoiceLineRow[];
} | null> {
  const head = await client.query(
    `SELECT si.*, c.name AS customer_name
     FROM sales_invoices si
     LEFT JOIN customers c ON c.id = si.customer_id AND c.company_id = si.company_id
     WHERE si.id=$1 AND si.company_id=$2 AND si.document_status='CONFIRMED'`,
    [invoiceId, companyId],
  );
  if (!head.rows.length) return null;
  const headerRow = head.rows[0] as Record<string, unknown>;

  const lines = await client.query<{
    id: string;
    line_no: number;
    description: string;
    quantity: string;
    unit: string;
    unit_price: string;
    line_total: string;
    fabric_roll_id: string | null;
    fabric_item_id: string | null;
    metadata: unknown;
    barcode: string | null;
    roll_warehouse_id: string | null;
    item_name: string | null;
    internal_code: string | null;
    supplier_code: string | null;
    color_name_ar: string | null;
  }>(
    `SELECT sil.id, sil.line_no, sil.description, sil.quantity::text, sil.unit,
            sil.unit_price::text, sil.line_total::text,
            sil.fabric_roll_id, COALESCE(sil.fabric_item_id, fr.item_id) AS fabric_item_id, sil.metadata,
            fr.barcode,
            COALESCE(sil.warehouse_id, fr.warehouse_id)::text AS roll_warehouse_id,
            COALESCE(NULLIF(btrim(sil.metadata->>'materialName'), ''), fi.name) AS item_name, fi.internal_code, fi.supplier_code,
            COALESCE(NULLIF(btrim(sil.metadata->>'colorName'), ''), fc.name_ar) AS color_name_ar
     FROM sales_invoice_lines sil
     LEFT JOIN fabric_rolls fr ON fr.id = sil.fabric_roll_id AND fr.company_id = sil.company_id
     LEFT JOIN fabric_items fi ON fi.id = COALESCE(sil.fabric_item_id, fr.item_id) AND fi.company_id = sil.company_id
     LEFT JOIN fabric_rolls src ON src.id = ${saleLineSourceRollSql('sil')} AND src.company_id = sil.company_id
     LEFT JOIN fabric_colors fc ON fc.id = src.color_id
     WHERE sil.company_id=$1 AND sil.invoice_id=$2
     ORDER BY sil.line_no ASC`,
    [companyId, invoiceId],
  );

  const cutsMap = await loadSalesInvoiceCutsMap(
    client,
    companyId,
    invoiceId,
    lines.rows.map((l) => ({ id: l.id, fabric_roll_id: l.fabric_roll_id, metadata: l.metadata })),
  );

  const cutPieceIds = [...new Set([...cutsMap.values()].map((c) => c.cutPieceRollId))];
  const cutPieceMap = new Map<
    string,
    {
      barcode: string;
      item_id: string | null;
      warehouse_id: string | null;
      length_m: string | null;
      roll_weight_kg: string | null;
      item_name: string | null;
      internal_code: string | null;
      supplier_code: string | null;
      color_name_ar: string | null;
    }
  >();
  if (cutPieceIds.length > 0) {
    const cpRows = await client.query<{
      id: string;
      barcode: string;
      item_id: string | null;
      warehouse_id: string | null;
      length_m: string | null;
      roll_weight_kg: string | null;
      item_name: string | null;
      internal_code: string | null;
      supplier_code: string | null;
      color_name_ar: string | null;
    }>(
      `SELECT fr.id, fr.barcode, fr.item_id, fr.warehouse_id::text AS warehouse_id, fr.length_m::text AS length_m,
              COALESCE(fr.actual_weight_kg, fr.calculated_weight_kg)::text AS roll_weight_kg,
              fi.name AS item_name, fi.internal_code, fi.supplier_code, fc.name_ar AS color_name_ar
         FROM fabric_rolls fr
         LEFT JOIN fabric_items fi ON fi.id = fr.item_id AND fi.company_id = fr.company_id
         LEFT JOIN fabric_colors fc ON fc.id = fr.color_id
        WHERE fr.company_id = $1 AND fr.id = ANY($2::uuid[])`,
      [companyId, cutPieceIds],
    );
    for (const r of cpRows.rows) cutPieceMap.set(r.id, r);
  }

  // تقييد المستودع محصور بأسطر القص فقط؛ فواتير البيع العادية تبقى كما في الأساس 46140d8f
  if (warehouseIds && cutsMap.size > 0) {
    for (const ln of lines.rows) {
      const cut = cutsMap.get(ln.id);
      if (!cut) continue;
      const cp = cutPieceMap.get(cut.cutPieceRollId);
      const wh = cp?.warehouse_id ?? ln.roll_warehouse_id;
      if (wh && !warehouseAllowed(warehouseIds, wh)) {
        throw Object.assign(
          new Error(`القطعة المقصوصة ${cp?.barcode || cut.cutBarcode} خارج المستودعات المسموح لك بها`),
          { code: 'FORBIDDEN' },
        );
      }
    }
  }

  const outLines: SourceInvoiceLineRow[] = [];
  for (const ln of lines.rows) {
    const u = ln.unit === 'yard' ? 'yard' : ln.unit === 'kg' ? 'kg' : 'meter';
    const qtyM = u === 'yard' ? Number(ln.quantity) * 0.9144 : Number(ln.quantity);
    const ret = await client.query<{ s: string }>(
      `SELECT COALESCE(SUM(
           CASE WHEN ril.unit = 'yard' THEN ril.quantity * 0.9144 ELSE ril.quantity END
         ), 0)::numeric AS s
       FROM return_invoice_lines ril
       INNER JOIN return_invoices ri ON ri.id = ril.return_invoice_id AND ri.company_id = ril.company_id
       WHERE ril.company_id = $1 AND ri.status = 'CONFIRMED' AND ril.original_sales_invoice_line_id = $2
         AND ($3::uuid IS NULL OR ri.id <> $3::uuid)`,
      [companyId, ln.id, excludeReturnId],
    );
    const returnedMeters = Number(ret.rows[0]?.s ?? 0);
    const available = availableMetersOnLine(Number(ln.quantity), u, returnedMeters);
    const cut = cutsMap.get(ln.id) ?? null;
    const cp = cut ? cutPieceMap.get(cut.cutPieceRollId) : undefined;
    outLines.push({
      id: ln.id,
      line_no: ln.line_no,
      description: ln.description,
      quantity: ln.quantity,
      unit: ln.unit,
      quantity_meters: Math.round(qtyM * 1000) / 1000,
      unit_price: ln.unit_price,
      line_total: ln.line_total,
      fabric_roll_id: cut ? cut.cutPieceRollId : ln.fabric_roll_id,
      fabric_item_id: ln.fabric_item_id ?? cp?.item_id ?? null,
      barcode: cut ? (cp?.barcode || cut.cutBarcode) : ln.barcode,
      roll_weight_kg: soldWeightKg(ln.metadata) ?? (cut ? fullWeight(cp?.roll_weight_kg, cp?.length_m, cut.cutLengthM) : null),
      item_name: ln.item_name ?? cp?.item_name ?? null,
      internal_code: ln.internal_code ?? cp?.internal_code ?? null,
      supplier_code: ln.supplier_code ?? cp?.supplier_code ?? null,
      color_name_ar: ln.color_name_ar ?? cp?.color_name_ar ?? null,
      returned_meters: Math.round(returnedMeters * 1000) / 1000,
      available_meters: available,
      ...(cut
        ? {
            is_roll_cut: true,
            cut_id: cut.cutId,
            original_roll_id: cut.originalRollId,
            original_barcode: cut.originalBarcode,
          }
        : {}),
    });
  }

  return { header: headerRow, lines: outLines };
}

/** سبب عدم إرجاع التوب للمورّد: المحجوز يترك حجزه معلقاً، والذي بمصنعية ليس عندنا. */
export const purchaseReturnBlock = (barcode: string | null, status: string, reservationNo?: string | null) => {
  const why = status === 'RESERVED' ? `محجوز${reservationNo ? ` (${reservationNo})` : ''}. حرّر الحجز أولاً`
    : status === 'AT_EXTERNAL_JOB' ? 'موجود بمصنعية خارجية. استلمه أولاً'
    : status === 'SOLD' ? 'مباع' : 'لم يعد في المخزون';
  return Object.assign(new Error(`لا يمكن إرجاع التوب ${barcode ?? ''} للمورّد: ${why}`), { code: 'INVALID_STOCK' });
};

export async function getSourcePurchaseInvoiceForReturn(
  client: PoolClient,
  companyId: string,
  invoiceId: string,
  excludeReturnId: string | null,
): Promise<{
  header: Record<string, unknown>;
  lines: SourceInvoiceLineRow[];
} | null> {
  const head = await client.query(
    `SELECT pi.*, s.name AS supplier_name
     FROM purchase_invoices pi
     LEFT JOIN suppliers s ON s.id = pi.supplier_id AND s.company_id = pi.company_id
     WHERE pi.id=$1 AND pi.company_id=$2 AND pi.document_status='CONFIRMED'`,
    [invoiceId, companyId],
  );
  if (!head.rows.length) return null;

  const lines = await client.query<{
    id: string;
    line_no: number;
    description: string;
    quantity: string;
    unit: string;
    unit_price: string;
    line_total: string;
    fabric_roll_id: string | null;
    fabric_item_id: string | null;
    barcode: string | null;
    roll_weight_kg: string | null;
    roll_status: string | null;
    roll_length_m: string | null;
    item_name: string | null;
    internal_code: string | null;
    supplier_code: string | null;
    color_name_ar: string | null;
  }>(
    `SELECT pil.id, pil.line_no, pil.description, pil.quantity::text, pil.unit,
            pil.unit_cost::text AS unit_price, pil.line_total::text,
            pil.fabric_roll_id, COALESCE(pil.fabric_item_id, fr.item_id) AS fabric_item_id,
            fr.barcode, fr.status AS roll_status, fr.length_m::text AS roll_length_m, COALESCE(fr.actual_weight_kg, fr.calculated_weight_kg)::text AS roll_weight_kg,
            fi.name AS item_name, fi.internal_code, fi.supplier_code,
            fc.name_ar AS color_name_ar
     FROM purchase_invoice_lines pil
     LEFT JOIN fabric_rolls fr ON fr.id = pil.fabric_roll_id AND fr.company_id = pil.company_id
     LEFT JOIN fabric_items fi ON fi.id = COALESCE(pil.fabric_item_id, fr.item_id) AND fi.company_id = pil.company_id
     LEFT JOIN fabric_colors fc ON fc.id = fr.color_id
     WHERE pil.company_id=$1 AND pil.invoice_id=$2
     ORDER BY pil.line_no ASC`,
    [companyId, invoiceId],
  );

  const outLines: SourceInvoiceLineRow[] = [];
  for (const ln of lines.rows) {
    const u = ln.unit === 'yard' ? 'yard' : ln.unit === 'kg' ? 'kg' : 'meter';
    const qtyM = u === 'yard' ? Number(ln.quantity) * 0.9144 : Number(ln.quantity);
    const ret = await client.query<{ s: string }>(
      `SELECT COALESCE(SUM(
           CASE WHEN ril.unit = 'yard' THEN ril.quantity * 0.9144 ELSE ril.quantity END
         ), 0)::numeric AS s
       FROM return_invoice_lines ril
       INNER JOIN return_invoices ri ON ri.id = ril.return_invoice_id AND ri.company_id = ril.company_id
       WHERE ril.company_id = $1 AND ri.status = 'CONFIRMED' AND ril.original_purchase_invoice_line_id = $2
         AND ($3::uuid IS NULL OR ri.id <> $3::uuid)`,
      [companyId, ln.id, excludeReturnId],
    );
    const returnedMeters = Number(ret.rows[0]?.s ?? 0);
    const left = availableMetersOnLine(Number(ln.quantity), u, returnedMeters);
    const blocked = left > 0 && ln.roll_status && ln.roll_status !== 'AVAILABLE' ? ln.roll_status : null;
    outLines.push({
      id: ln.id,
      line_no: ln.line_no,
      description: ln.description,
      quantity: ln.quantity,
      unit: ln.unit,
      quantity_meters: Math.round(qtyM * 1000) / 1000,
      unit_price: ln.unit_price,
      line_total: ln.line_total,
      fabric_roll_id: ln.fabric_roll_id,
      fabric_item_id: ln.fabric_item_id,
      barcode: ln.barcode,
      // وزن الموجود منسوباً إلى الكمية المشتراة: قد يكون بيع من التوب جزء بعد الشراء
      roll_weight_kg: Number(ln.roll_length_m) > 0 ? fullWeight(ln.roll_weight_kg, ln.roll_length_m, qtyM) : null,
      item_name: ln.item_name,
      internal_code: ln.internal_code,
      supplier_code: ln.supplier_code,
      color_name_ar: ln.color_name_ar,
      returned_meters: Math.round(returnedMeters * 1000) / 1000,
      available_meters: blocked ? 0 : left,
      blocked_status: blocked,
    });
  }

  return { header: head.rows[0] as Record<string, unknown>, lines: outLines };
}
