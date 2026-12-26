import type { Pool } from 'pg';
import { todayYmd } from '../utils/businessDate.js';

export interface CartelaSpecsCandidate {
  cartelaId: string;
  serialNo: string;
  artCode: string;
  designNo: string;
  widthCm: number | null;
  gsm: number | null;
  linked: boolean;
}

export interface CartelaSpecsMatchResult {
  status: 'NONE' | 'UNIQUE' | 'MULTIPLE';
  match: CartelaSpecsCandidate | null;
  candidates: CartelaSpecsCandidate[];
}

function parsePositiveNum(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  const cleaned = String(raw).trim().replace(/[^\d.]+/g, '');
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
}

/**
 * مطابقة الوزن (GSM) والعرض (cm) من الكارتيلات الفعّالة ضمن الفرع نفسه فقط (للقراءة فقط).
 * - UNIQUE: كارتيلة وحيدة مؤكدة أو عدة كارتيلات تتفق تماماً على نفس (widthCm, gsm).
 * - MULTIPLE: أكثر من كارتيلة بمواصفات مختلفة ← لا تعبئة تلقائية، بل اقتراح للاختيار فقط.
 */
export async function getCartelaSpecsMatch(
  pool: Pool,
  companyId: string,
  input: { artCode?: string | null; designNo?: string | null; itemId?: string | null },
): Promise<CartelaSpecsMatchResult> {
  const art = String(input.artCode ?? '').trim();
  const design = String(input.designNo ?? '').trim();
  const itemId = String(input.itemId ?? '').trim();
  const hasValidUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(itemId);

  if (!hasValidUuid && !art) {
    return { status: 'NONE', match: null, candidates: [] };
  }

  const params: unknown[] = [companyId];
  const matchConds: string[] = [];
  if (hasValidUuid) {
    params.push(itemId);
    matchConds.push(`cl.fabric_item_id = $${params.length}::uuid`);
  }
  if (art) {
    params.push(art, design);
    const pArt = `$${params.length - 1}`;
    const pDesign = `$${params.length}`;
    matchConds.push(
      `(lower(btrim(cl.art_code)) = lower(btrim(${pArt})) AND (${pDesign} = '' OR lower(btrim(cl.design_no)) = lower(btrim(${pDesign}))))`,
    );
  }

  const res = await pool.query<{
    id: string;
    serial_no: string;
    art_code: string;
    design_no: string;
    width_value: string;
    width_unit: string;
    weight_value: string;
    fabric_item_id: string | null;
  }>(
    `SELECT cl.id, cl.serial_no, cl.art_code, cl.design_no,
            cl.width_value, cl.width_unit, cl.weight_value, cl.fabric_item_id
       FROM cartela_labels cl
      WHERE cl.company_id = $1
        AND COALESCE(cl.lifecycle, 'active') = 'active'
        AND (${matchConds.join(' OR ')})
      ORDER BY (cl.fabric_item_id IS NOT NULL) DESC, cl.updated_at DESC
      LIMIT 25`,
    params,
  );

  // إن وُجدت مطابقة صريحة لنفس كود الدسان غير الفارغ، فضّلها على الكارتيلات الفارغة الدسان
  const exactDesignRows = design
    ? res.rows.filter((r) => r.design_no.trim().toLowerCase() === design.toLowerCase())
    : res.rows;
  const targetRows = exactDesignRows.length > 0 ? exactDesignRows : res.rows;

  const candidates: CartelaSpecsCandidate[] = [];
  for (const r of targetRows) {
    const rawW = parsePositiveNum(r.width_value);
    const unitW = String(r.width_unit ?? 'cm').trim().toLowerCase();
    const widthCm = rawW !== null ? (unitW.startsWith('in') ? Math.round(rawW * 2.54 * 100) / 100 : rawW) : null;
    const gsm = parsePositiveNum(r.weight_value);
    if (widthCm === null && gsm === null) continue;
    candidates.push({
      cartelaId: r.id,
      serialNo: r.serial_no,
      artCode: r.art_code,
      designNo: r.design_no,
      widthCm,
      gsm,
      linked: r.fabric_item_id !== null,
    });
  }

  if (candidates.length === 0) {
    return { status: 'NONE', match: null, candidates: [] };
  }

  const distinctKeys = new Set(candidates.map((c) => `${c.widthCm ?? ''}::${c.gsm ?? ''}`));
  if (distinctKeys.size === 1) {
    return { status: 'UNIQUE', match: candidates[0], candidates };
  }
  return { status: 'MULTIPLE', match: null, candidates };
}

export interface QuickInquiryWarehouseLot {
  warehouseId: string;
  warehouseName: string;
  lotNo: string;
  availableRolls: number;
  reservedRolls: number;
  availableMeters: number;
  reservedMeters: number;
  availableKg: number;
  reservedKg: number;
}

export interface QuickInquiryColorRow {
  key: string;
  cartelaColorId: string | null;
  fabricColorId: string | null;
  colorCode: string;
  colorName: string;
  barcodeCode: string | null;
  inCartela: boolean;
  availableRolls: number;
  reservedRolls: number;
  availableMeters: number;
  reservedMeters: number;
  availableKg: number;
  reservedKg: number;
  exhausted: boolean;
  warehousesLots: QuickInquiryWarehouseLot[];
}

export interface CartelaQuickInquiryResult {
  cartela: {
    id: string;
    serialNo: string;
    artCode: string;
    designNo: string;
    widthValue: string;
    widthUnit: string;
    weightValue: string;
    weightUnit: string;
    lifecycle: string;
    lifecycleReason: string | null;
    externalKind: string | null;
    fabricItemId: string | null;
    fabricItemName: string | null;
    linked: boolean;
  };
  linked: boolean;
  summary: {
    availableRolls: number;
    reservedRolls: number;
    availableMeters: number;
    reservedMeters: number;
    availableKg: number;
    reservedKg: number;
    totalColors: number;
    inStockColors: number;
  } | null;
  custody: {
    tracked: boolean;
    available: number | null;
    held: number;
    late: number;
  };
  colors: QuickInquiryColorRow[];
}

function normKey(code: string | null | undefined, name: string | null | undefined): string {
  const c = String(code ?? '').trim().toUpperCase();
  const n = String(name ?? '').trim().toLowerCase();
  return c ? `CODE:${c}` : n ? `NAME:${n}` : 'UNSPECIFIED';
}

/**
 * استعلام فوري شامل لكارتيلة واحدة (للقراءة فقط):
 * - يفصل تماماً بين الأمتار (م) والكيلوغرامات (كغ).
 * - يعرض جميع الألوان حتى النافدة (0)، وتفصيل المستودعات واللوطات عند الضغط على الكمية.
 * - للكارتيلة الخارجية غير المرتبطة يعيد linked: false لعرض «غير مرتبطة - لا بيانات مخزون».
 */
export async function getCartelaQuickInquiry(
  pool: Pool,
  companyId: string,
  cartelaId: string,
  warehouseIds: string[] = [],
): Promise<CartelaQuickInquiryResult | null> {
  const today = todayYmd();
  const clRes = await pool.query<{
    id: string;
    serial_no: string;
    art_code: string;
    design_no: string;
    width_value: string;
    width_unit: string;
    weight_value: string;
    weight_unit: string;
    lifecycle: string;
    lifecycle_reason: string | null;
    external_kind: string | null;
    fabric_item_id: string | null;
    item_name: string | null;
  }>(
    `SELECT cl.id, cl.serial_no, cl.art_code, cl.design_no,
            cl.width_value, cl.width_unit, cl.weight_value, cl.weight_unit,
            COALESCE(cl.lifecycle, 'active') AS lifecycle, cl.lifecycle_reason,
            cl.external_kind, cl.fabric_item_id, fi.name AS item_name
       FROM cartela_labels cl
       LEFT JOIN fabric_items fi ON fi.id = cl.fabric_item_id AND fi.company_id = cl.company_id
      WHERE cl.id = $1 AND cl.company_id = $2`,
    [cartelaId, companyId],
  );
  if (!clRes.rows.length) return null;
  const cl = clRes.rows[0];
  const linked = cl.fabric_item_id !== null;

  // ملخص النسخ المادية (KC) لهذه الكارتيلة
  const custRes = await pool.query<{
    tracked_qty: number | null;
    held_cnt: number;
    late_cnt: number;
  }>(
    `SELECT
       (SELECT SUM(lvl.quantity)::int FROM cartela_stock_levels lvl WHERE lvl.company_id = $1 AND lvl.cartela_label_id = $2) AS tracked_qty,
       (SELECT COUNT(*)::int
          FROM cartela_custody_lines l
          JOIN cartela_copies cp ON cp.id = l.copy_id AND cp.company_id = l.company_id
         WHERE l.company_id = $1 AND cp.cartela_label_id = $2 AND l.returned_on IS NULL) AS held_cnt,
       (SELECT COUNT(*)::int
          FROM cartela_custody_lines l
          JOIN cartela_copies cp ON cp.id = l.copy_id AND cp.company_id = l.company_id
         WHERE l.company_id = $1 AND cp.cartela_label_id = $2 AND l.returned_on IS NULL
           AND l.due_date IS NOT NULL AND l.due_date < $3::date) AS late_cnt`,
    [companyId, cartelaId, today],
  );
  const trackedQty = custRes.rows[0]?.tracked_qty ?? null;
  const heldCnt = Number(custRes.rows[0]?.held_cnt ?? 0);
  const lateCnt = Number(custRes.rows[0]?.late_cnt ?? 0);
  const custody = {
    tracked: trackedQty !== null,
    available: trackedQty !== null ? Math.max(Number(trackedQty) - heldCnt, 0) : null,
    held: heldCnt,
    late: lateCnt,
  };

  // ألوان الكارتيلة المسجلة دائماً (حتى للخارجية)
  const swatchesRes = await pool.query<{
    id: string;
    fabric_color_id: string | null;
    color_code: string;
    name_ar: string;
    name_tr: string;
    barcode_code: string;
  }>(
    `SELECT id, fabric_color_id, color_code, name_ar, name_tr, barcode_code
       FROM cartela_label_colors
      WHERE company_id = $1 AND cartela_label_id = $2
      ORDER BY color_no ASC, sort_order ASC`,
    [companyId, cartelaId],
  );

  if (!linked || !cl.fabric_item_id) {
    const extColors: QuickInquiryColorRow[] = swatchesRes.rows.map((sw) => ({
      key: `SW:${sw.id}`,
      cartelaColorId: sw.id,
      fabricColorId: sw.fabric_color_id,
      colorCode: sw.color_code || '—',
      colorName: (sw.name_ar || sw.name_tr || '').trim() || '—',
      barcodeCode: sw.barcode_code || null,
      inCartela: true,
      availableRolls: 0,
      reservedRolls: 0,
      availableMeters: 0,
      reservedMeters: 0,
      availableKg: 0,
      reservedKg: 0,
      exhausted: false,
      warehousesLots: [],
    }));
    return {
      cartela: {
        id: cl.id,
        serialNo: cl.serial_no,
        artCode: cl.art_code,
        designNo: cl.design_no,
        widthValue: cl.width_value,
        widthUnit: cl.width_unit,
        weightValue: cl.weight_value,
        weightUnit: cl.weight_unit,
        lifecycle: cl.lifecycle,
        lifecycleReason: cl.lifecycle_reason,
        externalKind: cl.external_kind,
        fabricItemId: null,
        fabricItemName: null,
        linked: false,
      },
      linked: false,
      summary: null,
      custody,
      colors: extColors,
    };
  }

  // الصنف مرتبط: اجلب كل ألوان الصنف (شاملة الألوان النافدة من الفاريانتس/الأتواب التاريخية) + الأتواب الفعلية
  const itemColorsRes = await pool.query<{
    color_id: string;
    color_code: string | null;
    color_name: string | null;
  }>(
    `SELECT DISTINCT fc.id AS color_id,
            btrim(COALESCE(fc.color_code, '')) AS color_code,
            btrim(COALESCE(NULLIF(fc.name_ar, ''), fc.name_tr, '')) AS color_name
       FROM fabric_colors fc
      WHERE fc.company_id = $1
        AND (
          EXISTS (SELECT 1 FROM fabric_item_variants fv WHERE fv.company_id = $1 AND fv.item_id = $2 AND fv.color_id = fc.id AND fv.is_active = true)
          OR EXISTS (SELECT 1 FROM fabric_rolls fr WHERE fr.company_id = $1 AND fr.item_id = $2 AND fr.color_id = fc.id AND fr.status <> 'INACTIVE')
        )`,
    [companyId, cl.fabric_item_id],
  );

  const rollParams: unknown[] = [companyId, cl.fabric_item_id];
  let whClause = '';
  if (warehouseIds.length > 0) {
    rollParams.push(warehouseIds);
    whClause = ` AND fr.warehouse_id = ANY($${rollParams.length}::uuid[])`;
  }

  const rollsRes = await pool.query<{
    color_id: string | null;
    color_code: string | null;
    color_name: string | null;
    warehouse_id: string;
    warehouse_name: string;
    lot_no: string;
    is_reserved: boolean;
    entry_basis: string | null;
    rolls_cnt: number;
    meters_sum: string;
    kg_sum: string;
  }>(
    `SELECT fr.color_id,
            btrim(COALESCE(fc.color_code, '')) AS color_code,
            btrim(COALESCE(NULLIF(fc.name_ar, ''), fc.name_tr, '')) AS color_name,
            fr.warehouse_id,
            COALESCE(w.name, '—') AS warehouse_name,
            COALESCE(NULLIF(btrim(fr.lot_no), ''), 'بدون لوط') AS lot_no,
            (
              fr.status = 'RESERVED'
              OR EXISTS (
                SELECT 1 FROM inventory_roll_reservations irr
                 WHERE irr.company_id = fr.company_id AND irr.roll_id = fr.id AND irr.released_at IS NULL
              )
            ) AS is_reserved,
            fr.entry_basis,
            COUNT(*)::int AS rolls_cnt,
            COALESCE(SUM(CASE WHEN fr.entry_basis = 'WEIGHT' THEN 0 ELSE fr.length_m END), 0)::text AS meters_sum,
            COALESCE(SUM(CASE WHEN fr.entry_basis = 'WEIGHT' THEN COALESCE(fr.actual_weight_kg, fr.length_m, 0) ELSE COALESCE(fr.actual_weight_kg, fr.calculated_weight_kg, 0) END), 0)::text AS kg_sum
       FROM fabric_rolls fr
       LEFT JOIN fabric_colors fc ON fc.id = fr.color_id AND fc.company_id = fr.company_id
       LEFT JOIN warehouses w ON w.id = fr.warehouse_id AND w.company_id = fr.company_id
      WHERE fr.company_id = $1
        AND fr.item_id = $2
        AND fr.status IN ('AVAILABLE', 'RESERVED')
        AND fr.length_m > 0
        AND fr.inspection_hold_ref IS NULL
        AND COALESCE(fr.inspection_disposition, '') NOT IN ('SCRAP_PENDING', 'SCRAPPED', 'DEFECTIVE', 'REWORK', 'PENDING_DECISION')
        ${whClause}
      GROUP BY 1, 2, 3, 4, 5, 6, 7, 8`,
    rollParams,
  );

  const colorMap = new Map<string, QuickInquiryColorRow>();
  const colorIdToKey = new Map<string, string>();

  for (const sw of swatchesRes.rows) {
    const k = normKey(sw.color_code, sw.name_ar || sw.name_tr);
    const row: QuickInquiryColorRow = {
      key: k,
      cartelaColorId: sw.id,
      fabricColorId: sw.fabric_color_id,
      colorCode: sw.color_code || '—',
      colorName: (sw.name_ar || sw.name_tr || '').trim() || '—',
      barcodeCode: sw.barcode_code || null,
      inCartela: true,
      availableRolls: 0,
      reservedRolls: 0,
      availableMeters: 0,
      reservedMeters: 0,
      availableKg: 0,
      reservedKg: 0,
      exhausted: true,
      warehousesLots: [],
    };
    colorMap.set(k, row);
    if (sw.fabric_color_id) colorIdToKey.set(sw.fabric_color_id, k);
  }

  for (const ic of itemColorsRes.rows) {
    const existingKey = colorIdToKey.get(ic.color_id) ?? normKey(ic.color_code, ic.color_name);
    if (!colorMap.has(existingKey)) {
      colorMap.set(existingKey, {
        key: existingKey,
        cartelaColorId: null,
        fabricColorId: ic.color_id,
        colorCode: ic.color_code || '—',
        colorName: ic.color_name || 'بدون اسم لون',
        barcodeCode: null,
        inCartela: false,
        availableRolls: 0,
        reservedRolls: 0,
        availableMeters: 0,
        reservedMeters: 0,
        availableKg: 0,
        reservedKg: 0,
        exhausted: true,
        warehousesLots: [],
      });
    } else {
      const cur = colorMap.get(existingKey)!;
      if (!cur.fabricColorId) cur.fabricColorId = ic.color_id;
    }
    colorIdToKey.set(ic.color_id, existingKey);
  }

  let totAvailRolls = 0;
  let totResRolls = 0;
  let totAvailMeters = 0;
  let totResMeters = 0;
  let totAvailKg = 0;
  let totResKg = 0;

  for (const gr of rollsRes.rows) {
    const k = (gr.color_id && colorIdToKey.get(gr.color_id)) || normKey(gr.color_code, gr.color_name);
    if (!colorMap.has(k)) {
      colorMap.set(k, {
        key: k,
        cartelaColorId: null,
        fabricColorId: gr.color_id,
        colorCode: gr.color_code || '—',
        colorName: gr.color_name || 'بدون لون مسجّل',
        barcodeCode: null,
        inCartela: false,
        availableRolls: 0,
        reservedRolls: 0,
        availableMeters: 0,
        reservedMeters: 0,
        availableKg: 0,
        reservedKg: 0,
        exhausted: true,
        warehousesLots: [],
      });
    }
    const target = colorMap.get(k)!;
    const cnt = Number(gr.rolls_cnt || 0);
    const m = Number(gr.meters_sum || 0);
    // لأتواب المتر نعرض الكيلو المستقل فقط إن كان التوب وزنياً في الملخص المستقل، أو نحتفظ بالوزن الفعلي/المحسوب للتوضيح
    const kgIndependent = gr.entry_basis === 'WEIGHT' ? Number(gr.kg_sum || 0) : 0;

    if (gr.is_reserved) {
      target.reservedRolls += cnt;
      target.reservedMeters = Math.round((target.reservedMeters + m) * 100) / 100;
      target.reservedKg = Math.round((target.reservedKg + kgIndependent) * 100) / 100;
      totResRolls += cnt;
      totResMeters += m;
      totResKg += kgIndependent;
    } else {
      target.availableRolls += cnt;
      target.availableMeters = Math.round((target.availableMeters + m) * 100) / 100;
      target.availableKg = Math.round((target.availableKg + kgIndependent) * 100) / 100;
      totAvailRolls += cnt;
      totAvailMeters += m;
      totAvailKg += kgIndependent;
    }

    let wl = target.warehousesLots.find((x) => x.warehouseId === gr.warehouse_id && x.lotNo === gr.lot_no);
    if (!wl) {
      wl = {
        warehouseId: gr.warehouse_id,
        warehouseName: gr.warehouse_name,
        lotNo: gr.lot_no,
        availableRolls: 0,
        reservedRolls: 0,
        availableMeters: 0,
        reservedMeters: 0,
        availableKg: 0,
        reservedKg: 0,
      };
      target.warehousesLots.push(wl);
    }
    if (gr.is_reserved) {
      wl.reservedRolls += cnt;
      wl.reservedMeters = Math.round((wl.reservedMeters + m) * 100) / 100;
      wl.reservedKg = Math.round((wl.reservedKg + kgIndependent) * 100) / 100;
    } else {
      wl.availableRolls += cnt;
      wl.availableMeters = Math.round((wl.availableMeters + m) * 100) / 100;
      wl.availableKg = Math.round((wl.availableKg + kgIndependent) * 100) / 100;
    }
  }

  const colors = [...colorMap.values()].map((c) => ({
    ...c,
    exhausted: c.availableRolls === 0 && c.reservedRolls === 0,
    warehousesLots: c.warehousesLots.sort(
      (a, b) => b.availableRolls - a.availableRolls || a.warehouseName.localeCompare(b.warehouseName, 'ar'),
    ),
  })).sort((a, b) => {
    if (a.exhausted !== b.exhausted) return a.exhausted ? 1 : -1;
    return a.colorCode.localeCompare(b.colorCode, 'ar', { numeric: true, sensitivity: 'base' });
  });

  const inStockColors = colors.filter((c) => c.availableRolls > 0).length;

  return {
    cartela: {
      id: cl.id,
      serialNo: cl.serial_no,
      artCode: cl.art_code,
      designNo: cl.design_no,
      widthValue: cl.width_value,
      widthUnit: cl.width_unit,
      weightValue: cl.weight_value,
      weightUnit: cl.weight_unit,
      lifecycle: cl.lifecycle,
      lifecycleReason: cl.lifecycle_reason,
      externalKind: cl.external_kind,
      fabricItemId: cl.fabric_item_id,
      fabricItemName: cl.item_name,
      linked: true,
    },
    linked: true,
    summary: {
      availableRolls: totAvailRolls,
      reservedRolls: totResRolls,
      availableMeters: Math.round(totAvailMeters * 100) / 100,
      reservedMeters: Math.round(totResMeters * 100) / 100,
      availableKg: Math.round(totAvailKg * 100) / 100,
      reservedKg: Math.round(totResKg * 100) / 100,
      totalColors: colors.length,
      inStockColors,
    },
    custody,
    colors,
  };
}

export interface CartelaPerformanceRow {
  cartelaId: string;
  serialNo: string;
  artCode: string;
  designNo: string;
  linked: boolean;
  deliveriesTotal: number;
  activeHeld: number;
  lateHeld: number;
  uniqueCustomers: number;
  linkedActiveReservations: number;
  linkedConfirmedSalesLines: number;
}

export async function getCartelaPerformanceSummary(pool: Pool, companyId: string): Promise<{
  indicatorSourceAr: string;
  custodyKpis: {
    availableCopies: number;
    heldCopies: number;
    lateCopies: number;
    noDueCopies: number;
  };
  rows: CartelaPerformanceRow[];
}> {
  const today = todayYmd();
  const kpiRes = await pool.query<{
    available_copies: number;
    held_copies: number;
    late_copies: number;
    no_due_copies: number;
  }>(
    `WITH level_avail AS (
       SELECT COALESCE(SUM(GREATEST(lvl.quantity - COALESCE(h.cnt, 0), 0)), 0)::int AS avail
         FROM cartela_stock_levels lvl
         LEFT JOIN LATERAL (
           SELECT COUNT(*)::int AS cnt
             FROM cartela_custody_lines l
             JOIN cartela_copies cp ON cp.id = l.copy_id AND cp.company_id = l.company_id
            WHERE l.company_id = lvl.company_id
              AND l.returned_on IS NULL
              AND cp.cartela_label_id = lvl.cartela_label_id
              AND (lvl.color_id IS NULL OR cp.color_id = lvl.color_id)
         ) h ON true
        WHERE lvl.company_id = $1
     ),
     open_lines AS (
       SELECT COUNT(*)::int AS held,
              COUNT(*) FILTER (WHERE l.due_date IS NOT NULL AND l.due_date < $2::date)::int AS late,
              COUNT(*) FILTER (WHERE l.due_date IS NULL)::int AS no_due
         FROM cartela_custody_lines l
        WHERE l.company_id = $1 AND l.returned_on IS NULL
     )
     SELECT (SELECT avail FROM level_avail) AS available_copies,
            (SELECT held FROM open_lines) AS held_copies,
            (SELECT late FROM open_lines) AS late_copies,
            (SELECT no_due FROM open_lines) AS no_due_copies`,
    [companyId, today],
  );

  const rowsRes = await pool.query<{
    cartela_id: string;
    serial_no: string;
    art_code: string;
    design_no: string;
    linked: boolean;
    deliveries_total: number;
    active_held: number;
    late_held: number;
    unique_customers: number;
    linked_reservations: number;
    linked_sales_lines: number;
  }>(
    `SELECT cl.id AS cartela_id,
            cl.serial_no,
            cl.art_code,
            cl.design_no,
            (cl.fabric_item_id IS NOT NULL) AS linked,
            COALESCE(cs.deliveries_total, 0)::int AS deliveries_total,
            COALESCE(cs.active_held, 0)::int AS active_held,
            COALESCE(cs.late_held, 0)::int AS late_held,
            COALESCE(cs.unique_customers, 0)::int AS unique_customers,
            CASE WHEN cl.fabric_item_id IS NULL THEN 0 ELSE (
              SELECT COUNT(DISTINCT irr.id)::int
                FROM inventory_roll_reservations irr
                JOIN fabric_rolls fr ON fr.id = irr.roll_id AND fr.company_id = irr.company_id
               WHERE irr.company_id = cl.company_id AND fr.item_id = cl.fabric_item_id AND irr.released_at IS NULL
            ) END AS linked_reservations,
            CASE WHEN cl.fabric_item_id IS NULL THEN 0 ELSE (
              SELECT COUNT(*)::int
                FROM sales_invoice_lines sil
                JOIN sales_invoices si ON si.id = sil.invoice_id AND si.company_id = sil.company_id
               WHERE sil.company_id = cl.company_id AND sil.fabric_item_id = cl.fabric_item_id AND si.document_status = 'CONFIRMED'
            ) END AS linked_sales_lines
       FROM cartela_labels cl
       LEFT JOIN LATERAL (
         SELECT COUNT(*)::int AS deliveries_total,
                COUNT(*) FILTER (WHERE l.returned_on IS NULL)::int AS active_held,
                COUNT(*) FILTER (WHERE l.returned_on IS NULL AND l.due_date IS NOT NULL AND l.due_date < $2::date)::int AS late_held,
                COUNT(DISTINCT l.customer_id)::int AS unique_customers
           FROM cartela_custody_lines l
           JOIN cartela_copies cp ON cp.id = l.copy_id AND cp.company_id = l.company_id
          WHERE l.company_id = cl.company_id AND cp.cartela_label_id = cl.id
       ) cs ON true
      WHERE cl.company_id = $1 AND COALESCE(cl.lifecycle, 'active') = 'active'
      ORDER BY COALESCE(cs.deliveries_total, 0) DESC, cl.serial_no ASC
      LIMIT 300`,
    [companyId, today],
  );

  const k = kpiRes.rows[0] ?? { available_copies: 0, held_copies: 0, late_copies: 0, no_due_copies: 0 };
  return {
    indicatorSourceAr:
      'مصدر المؤشر: حركة النسخ المادية (KC) مقروءة مباشرةً من سندات وعهد الكارتيلات (cartela_custody_lines)، أما الحجوزات وأسطر البيع فهي مؤشر استرشادي على مستوى الخامة المرتبطة (fabric_item_id) لأن البيع والحجز قد يتمّان مباشرةً دون اشتراط مسح الكارتيلة.',
    custodyKpis: {
      availableCopies: Number(k.available_copies ?? 0),
      heldCopies: Number(k.held_copies ?? 0),
      lateCopies: Number(k.late_copies ?? 0),
      noDueCopies: Number(k.no_due_copies ?? 0),
    },
    rows: rowsRes.rows.map((r) => ({
      cartelaId: r.cartela_id,
      serialNo: r.serial_no,
      artCode: r.art_code,
      designNo: r.design_no,
      linked: Boolean(r.linked),
      deliveriesTotal: Number(r.deliveries_total ?? 0),
      activeHeld: Number(r.active_held ?? 0),
      lateHeld: Number(r.late_held ?? 0),
      uniqueCustomers: Number(r.unique_customers ?? 0),
      linkedActiveReservations: Number(r.linked_reservations ?? 0),
      linkedConfirmedSalesLines: Number(r.linked_sales_lines ?? 0),
    })),
  };
}
