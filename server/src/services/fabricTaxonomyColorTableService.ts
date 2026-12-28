/**
 * جدول تصحيح ألوان الخامة (على مستوى الخامة كاملة، لا مجموعة تعارض معزولة).
 * - يعرض كل لون/كود حالي مع الأصل المسجَّل في مصدر الاستيراد.
 * - التصحيح دفعة واحدة في معاملة واحدة؛ التحقق على الحالة النهائية (فيصح التبديل V2↔V6 دون تعارض مؤقت).
 * - إعادة ربط فقط (color_id/variant_id): لا يمس الباركود/الكميات/التكلفة/الحجوزات/الحركات. لا تعطيل ولا حذف للألوان القديمة.
 * - قابل للتراجع (taxonomy_operation_rolls) ومفتاح الطلب idempotent. لا شيء يُطبَّق دون اعتماد صريح.
 */
import { createHash, randomUUID } from 'node:crypto';
import { ensureVariant, logChange, logOperation, norm } from './fabricTaxonomyService.js';
import { buildColorBarcodeCode, normalizeColorCode } from './cartelaColorService.js';
import { commercialItemCodeSql } from '../utils/commercialItemCode.js';
import { snapshotHistoricalInvoiceLinesForRolls, withScopedBulkGuard } from './taxonomyHistorySnapshot.js';
import { compareColorCodes, compareColorNames } from '../utils/colorCodeSort.js';
import { resolveIsolatedColorForItem } from '../utils/isolatedColorResolver.js';

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> };
const err = (message: string, code = 'VALIDATION') => Object.assign(new Error(message), { code });

export interface ColorTableRow {
  /** كل أتواب هذا اللون الحالي داخل الخامة (إن لم تُحدَّد rollIds) */
  colorId?: string | null;
  /** تحديد أتواب بعينها (تقسيم لون على عدة أكواد) */
  rollIds?: string[];
  /** تحديد الاسم/الكود الحالي عند عدم وجود أتواب (تبديل شجرة/كارتيلة فقط) */
  fromName?: string | null;
  fromCode?: string | null;
  name: string;
  code: string;
}

export interface ColorTableTargets {
  stock?: boolean;
  tree?: boolean;
  /** تحديد الكارتيلات المرتبطة التي تُحدَّث ذرياً (عند تمرير [] لا تُحدَّث أي كارتيلة) */
  cartelaIds?: string[];
  /** افتراضياً true: الباركود المطبوع معرّف ثابت لا يتغيّر */
  preserveBarcodes?: boolean;
  regenerateBarcodes?: boolean;
}

const qty = (r: { length_m: unknown; entry_basis: string | null }) => ({
  m: r.entry_basis === 'WEIGHT' ? 0 : Number(r.length_m) || 0,
  kg: r.entry_basis === 'WEIGHT' ? Number(r.length_m) || 0 : 0,
});

const colorLabelSql = `COALESCE(NULLIF(c.name_ar,''), c.name_tr, '') AS cname, COALESCE(NULLIF(c.color_code,''), c.supplier_color_code, '') AS ccode`;

/**
 * أتواب الخامة الفعّالة مع لونها الحالي ومصدرها الأصلي الموثوق (قراءة فقط):
 * - يقرأ جميع مصادر الاستيراد القديمة الموثوقة كما في «تدقيق الاستيراد»:
 *   1) purchase_import_rows المرتبطة بـ created_roll_id (أو تطابق الباركود الدقيق داخل نفس import_batch_id).
 *   2) حقول raw_data (استيراد المخزون: colorName / colorNameTr / colorCode) وnormalized_data (استيراد فواتير المشتريات: colorName / colorNameTr / colorCode / supplierColorCode).
 *   3) لقطة purchase_invoice_lines.metadata الأصلية فقط (قبل أي تعديل تصنيف — بلا taxonomySnapshotAt).
 * - ممنوع قطعياً التخمين أو المطابقة بالأمتار أو الأوزان أو الكميات؛ عند غياب المرجع الموثوق يُعاد NULL ويُعرض «غير متوفر».
 */
export async function itemRolls(db: Db, companyId: string, itemId: string) {
  const r = await db.query(
    `SELECT r.id, r.barcode, r.roll_no, r.lot_no, r.status, r.length_m, r.actual_weight_kg, r.entry_basis, r.color_id, r.variant_id, r.warehouse_id, w.name AS warehouse_name, ${colorLabelSql},
            c.name_tr AS cname_tr, c.is_active AS color_active, c.company_id AS color_company_id,
            COALESCE(
              NULLIF(btrim(pr.raw_data->>'colorName'), ''),
              NULLIF(btrim(pr.raw_data->>'colorNameTr'), ''),
              NULLIF(btrim(pr.normalized_data->>'colorName'), ''),
              NULLIF(btrim(pr.normalized_data->>'colorNameTr'), ''),
              CASE WHEN pil.metadata ? 'purchaseColorName' THEN NULLIF(btrim(pil.metadata->>'purchaseColorName'), '') WHEN pil.id IS NOT NULL THEN COALESCE(NULLIF(btrim(pil.metadata->>'colorName'), ''), NULLIF(btrim(pil.metadata->>'colorNameTr'), '')) ELSE NULL END
            ) AS orig_name,
            COALESCE(
              NULLIF(btrim(pr.raw_data->>'colorCode'), ''),
              NULLIF(btrim(pr.normalized_data->>'colorCode'), ''),
              NULLIF(btrim(pr.normalized_data->>'supplierColorCode'), ''),
              CASE WHEN pil.metadata ? 'purchaseColorName' THEN NULLIF(btrim(pil.metadata->>'purchaseColorCode'), '') WHEN pil.id IS NOT NULL THEN COALESCE(NULLIF(btrim(pil.metadata->>'colorCode'), ''), NULLIF(btrim(pil.metadata->>'supplierColorCode'), '')) ELSE NULL END
            ) AS orig_code,
            COALESCE(
              NULLIF(btrim(pr.raw_data->>'itemName'), ''),
              NULLIF(btrim(pr.raw_data->>'materialName'), ''),
              NULLIF(btrim(pr.normalized_data->>'itemName'), ''),
              NULLIF(btrim(pr.normalized_data->>'materialName'), ''),
              CASE WHEN pil.id IS NOT NULL THEN COALESCE(NULLIF(btrim(pil.metadata->>'itemName'), ''), NULLIF(btrim(pil.metadata->>'materialName'), '')) ELSE NULL END
            ) AS orig_item_name,
            COALESCE(
              NULLIF(btrim(pr.raw_data->>'itemCode'), ''),
              NULLIF(btrim(pr.raw_data->>'materialCode'), ''),
              NULLIF(btrim(pr.raw_data->>'supplierMaterialCode'), ''),
              NULLIF(btrim(pr.normalized_data->>'supplierMaterialCode'), ''),
              NULLIF(btrim(pr.normalized_data->>'itemCode'), ''),
              CASE WHEN pil.id IS NOT NULL THEN COALESCE(NULLIF(btrim(pil.metadata->>'supplierMaterialCode'), ''), NULLIF(btrim(pil.metadata->>'itemCode'), '')) ELSE NULL END
            ) AS orig_item_code,
            COALESCE(pr.src_variants, 0) > 1 AS has_conflicting_sources,
            COALESCE(b.file_name, CASE WHEN pil.id IS NOT NULL THEN 'فاتورة استيراد' ELSE NULL END) AS source_file
       FROM fabric_rolls r
       LEFT JOIN fabric_colors c ON c.id=r.color_id
       LEFT JOIN warehouses w ON w.id=r.warehouse_id
       LEFT JOIN LATERAL (
         SELECT x.raw_data, x.normalized_data, x.batch_id,
                (SELECT count(DISTINCT (
                    lower(btrim(COALESCE(NULLIF(y.raw_data->>'itemName',''), NULLIF(y.raw_data->>'materialName',''), NULLIF(y.normalized_data->>'itemName',''), NULLIF(y.normalized_data->>'materialName',''), '')))
                    || '|' ||
                    upper(btrim(COALESCE(NULLIF(y.raw_data->>'itemCode',''), NULLIF(y.raw_data->>'supplierMaterialCode',''), NULLIF(y.normalized_data->>'supplierMaterialCode',''), NULLIF(y.normalized_data->>'itemCode',''), '')))
                    || '|' ||
                    lower(btrim(COALESCE(NULLIF(y.raw_data->>'colorName',''), NULLIF(y.raw_data->>'colorNameTr',''), NULLIF(y.normalized_data->>'colorName',''), NULLIF(y.normalized_data->>'colorNameTr',''), '')))
                    || '|' ||
                    upper(btrim(COALESCE(NULLIF(y.raw_data->>'colorCode',''), NULLIF(y.normalized_data->>'colorCode',''), NULLIF(y.normalized_data->>'supplierColorCode',''), '')))
                  ))::int
                   FROM purchase_import_rows y
                  WHERE y.company_id=$1
                    AND (
                      y.created_roll_id=r.id
                      OR (
                        r.import_batch_id IS NOT NULL
                        AND y.batch_id=r.import_batch_id
                        AND y.created_roll_id IS NULL
                        AND r.barcode IS NOT NULL AND btrim(r.barcode)<>''
                        AND (
                          lower(btrim(COALESCE(y.raw_data->>'barcode','')))=lower(btrim(r.barcode))
                          OR lower(btrim(COALESCE(y.normalized_data->>'barcode','')))=lower(btrim(r.barcode))
                        )
                      )
                    )
                ) AS src_variants
           FROM purchase_import_rows x
          WHERE x.company_id=$1
            AND (
              x.created_roll_id=r.id
              OR (
                r.import_batch_id IS NOT NULL
                AND x.batch_id=r.import_batch_id
                AND x.created_roll_id IS NULL
                AND r.barcode IS NOT NULL AND btrim(r.barcode)<>''
                AND (
                  lower(btrim(COALESCE(x.raw_data->>'barcode','')))=lower(btrim(r.barcode))
                  OR lower(btrim(COALESCE(x.normalized_data->>'barcode','')))=lower(btrim(r.barcode))
                )
              )
            )
          ORDER BY COALESCE(x.created_roll_id=r.id, false) DESC, x.row_no
          LIMIT 1
       ) pr ON true
       LEFT JOIN purchase_import_batches b ON b.id=pr.batch_id AND b.company_id=$1
       LEFT JOIN LATERAL (
         SELECT l.id, l.metadata
           FROM purchase_invoice_lines l
          WHERE l.company_id=$1
            AND l.fabric_roll_id=r.id
            AND NOT (COALESCE(l.metadata, '{}'::jsonb) ? 'taxonomySnapshotAt')
            AND (
              NULLIF(btrim(COALESCE(l.metadata->>'colorName','')), '') IS NOT NULL
              OR NULLIF(btrim(COALESCE(l.metadata->>'colorNameTr','')), '') IS NOT NULL
              OR NULLIF(btrim(COALESCE(l.metadata->>'colorCode','')), '') IS NOT NULL
              OR NULLIF(btrim(COALESCE(l.metadata->>'supplierColorCode','')), '') IS NOT NULL
            )
          ORDER BY l.created_at
          LIMIT 1
       ) pil ON pr.batch_id IS NULL
      WHERE r.company_id=$1 AND r.item_id=$2 AND r.status<>'INACTIVE'
      ORDER BY r.barcode`, [companyId, itemId]);
  return r.rows;
}

export async function loadColorTable(db: Db, companyId: string, itemId: string) {
  const item = (await db.query(`SELECT id, name, supplier_code, internal_code, fabric_stage FROM fabric_items WHERE id=$1 AND company_id=$2`, [itemId, companyId])).rows[0];
  if (!item) throw err('الخامة غير موجودة ضمن هذه الشركة', 'NOT_FOUND');
  const rolls = await itemRolls(db, companyId, itemId);
  const byColor = new Map<string, any>();
  for (const x of rolls) {
    const k = String(x.color_id);
    const row = byColor.get(k) ?? { colorId: x.color_id, name: x.cname, code: x.ccode, rolls: 0, meters: 0, kg: 0, reserved: 0, originals: new Map<string, any>() };
    const q = qty(x);
    row.rolls += 1; row.meters += q.m; row.kg += q.kg; if (x.status === 'RESERVED') row.reserved += 1;
    if (x.orig_name || x.orig_code) {
      const ok = `${norm(x.orig_name)}|${norm(x.orig_code)}`;
      const o = row.originals.get(ok) ?? { name: x.orig_name ?? '', code: x.orig_code ?? '', rolls: 0, files: new Set<string>() };
      o.rolls += 1; if (x.source_file) o.files.add(x.source_file);
      row.originals.set(ok, o);
    }
    byColor.set(k, row);
  }
  const rows = [...byColor.values()].map((r) => ({
    ...r, originals: [...r.originals.values()].map((o: any) => ({ ...o, files: [...o.files] })),
    noSource: r.rolls - [...r.originals.values()].reduce((s: number, o: any) => s + o.rolls, 0),
  })).sort((a, b) => compareColorCodes(a.code, b.code, 'asc') || compareColorNames(a.name, b.name));
  return {
    item: { id: item.id, name: item.name, code: item.supplier_code || '', stage: item.fabric_stage },
    rows, totalRolls: rolls.length,
  };
}

/** اقتراح (قراءة فقط): لكل لون حالي، تجميع أتوابه حسب الاسم/الكود الأصلي في مصدر الاستيراد. لا يُطبَّق شيء. */
export async function suggestOriginals(db: Db, companyId: string, itemId: string): Promise<{ rows: Array<ColorTableRow & { rolls: number; fromColorId: string; changed: boolean; sources: string[] }>; unchangedRolls: number; noSourceRolls: number }> {
  const rolls = await itemRolls(db, companyId, itemId);
  const groups = new Map<string, any>();
  let noSource = 0, unchanged = 0;
  for (const x of rolls) {
    const hasSrc = !!(String(x.orig_name ?? '').trim() && String(x.orig_code ?? '').trim());
    if (!hasSrc) { noSource += 1; continue; }
    const same = norm(x.orig_name) === norm(x.cname) && norm(x.orig_code) === norm(x.ccode);
    if (same) { unchanged += 1; }
    const k = `${x.color_id}|${norm(x.orig_name)}|${norm(x.orig_code)}`;
    const g = groups.get(k) ?? { fromColorId: x.color_id, name: String(x.orig_name).trim(), code: String(x.orig_code).trim(), rollIds: [] as string[], changed: !same, sources: new Set<string>() };
    g.rollIds.push(x.id); if (x.source_file) g.sources.add(x.source_file);
    groups.set(k, g);
  }
  return {
    rows: [...groups.values()].map((g) => ({ fromColorId: g.fromColorId, rollIds: g.rollIds, name: g.name, code: g.code, rolls: g.rollIds.length, changed: g.changed, sources: [...g.sources] })),
    unchangedRolls: unchanged, noSourceRolls: noSource,
  };
}

interface Plan {
  assign: Map<string, { name: string; code: string }>;  // rollId → هدف
  rolls: any[];
  targets: Array<{ name: string; code: string; colorId: string | null; willCreate: boolean; rolls: number; meters: number; kg: number; fromLabels: string[] }>;
  conflicts: string[];
  remainingConflicts: string[];
  changedRolls: number;
}

export function conflictsOf(keys: Array<{ name: string; code: string; label: string }>, mustInvolve: Set<string> | null) {
  const out: string[] = [], inv: string[] = [];
  const uniq = new Map(keys.map((k) => [`${norm(k.name)}|${norm(k.code)}`, k]));
  const list = [...uniq.entries()];
  for (let i = 0; i < list.length; i += 1) for (let j = i + 1; j < list.length; j += 1) {
    const [ka, a] = list[i], [kb, b] = list[j];
    const bad = norm(a.name) && norm(b.name) && norm(a.code) && norm(b.code) && ((norm(a.name) === norm(b.name) && norm(a.code) !== norm(b.code)) || (norm(a.code) === norm(b.code) && norm(a.name) !== norm(b.name)));
    if (!bad) continue;
    const msg = `«${a.label}» ↔ «${b.label}»`;
    (mustInvolve && !mustInvolve.has(ka) && !mustInvolve.has(kb) ? inv : out).push(msg);
  }
  return { blocking: out, other: inv };
}

async function buildPlan(db: Db, companyId: string, itemId: string, rows: ColorTableRow[]): Promise<Plan> {
  if (!rows?.length) throw err('لا توجد تعديلات');
  const rolls = await itemRolls(db, companyId, itemId);
  const byId = new Map(rolls.map((r) => [r.id, r]));
  const assign = new Map<string, { name: string; code: string }>();
  // الصفوف المحدَّدة بأتواب بعينها أولاً، ثم صفوف اللون الكامل تأخذ المتبقي من أتواب لونها (تقسيم/اقتراحات جزئية)
  const ordered = [...rows.filter((x) => x.rollIds?.length), ...rows.filter((x) => !x.rollIds?.length)];
  for (const row of ordered) {
    const name = String(row.name ?? '').trim(), code = String(row.code ?? '').trim();
    if (!name || !code) throw err('اسم اللون وكوده مطلوبان لكل صف');
    let ids: string[];
    if (row.rollIds?.length) {
      ids = row.rollIds;
      for (const id of ids) {
        if (!byId.has(id)) throw err('أحد الأتواب ليس ضمن هذه الخامة أو غير فعّال', 'NOT_FOUND');
        if (assign.has(id)) throw err('توب مذكور في أكثر من صف');
      }
    } else if (row.colorId) ids = rolls.filter((r) => r.color_id === row.colorId && !assign.has(r.id)).map((r) => r.id);
    else throw err('كل صف يحتاج لوناً حالياً أو أتواباً محددة');
    for (const id of ids) assign.set(id, { name, code });
  }
  // الحالة النهائية: الأتواب المعدَّلة بهدفها، والباقي كما هو
  const finalKeys: Array<{ name: string; code: string; label: string }> = [];
  const touched = new Set<string>();
  let changed = 0;
  const tg = new Map<string, Plan['targets'][number]>();
  for (const r of rolls) {
    const a = assign.get(r.id);
    const name = a ? a.name : r.cname, code = a ? a.code : r.ccode;
    finalKeys.push({ name, code, label: `${name} / ${code}` });
    if (!a) continue;
    const key = `${norm(name)}|${norm(code)}`;
    touched.add(key);
    const same = norm(a.name) === norm(r.cname) && norm(a.code) === norm(r.ccode);
    if (!same) changed += 1;
    const t = tg.get(key) ?? { name: a.name, code: a.code, colorId: null, willCreate: false, rolls: 0, meters: 0, kg: 0, fromLabels: [] };
    const q = qty(r); t.rolls += 1; t.meters += q.m; t.kg += q.kg;
    const lbl = `${r.cname} / ${r.ccode}`; if (!t.fromLabels.includes(lbl)) t.fromLabels.push(lbl);
    tg.set(key, t);
  }
  for (const t of tg.values()) {
    const isolated = await resolveIsolatedColorForItem(db, {
      companyId,
      itemId,
      nameAr: t.name,
      colorCode: t.code,
      allowCreate: false,
      throwOnInactive: true,
      matchCodeAsCommercial: false,
    });
    t.colorId = isolated.id; t.willCreate = !t.colorId;
  }
  const c = conflictsOf(finalKeys, touched);
  return { assign, rolls, targets: [...tg.values()], conflicts: c.blocking, remainingConflicts: c.other, changedRolls: changed };
}


interface ExtraTargetsPlan {
  item: { id: string; name: string; code: string; stage: string | null; branchName: string };
  treeChanges: Array<{ l3Id: string; l4Id: string; oldName: string; oldCode: string; newName: string; newCode: string }>;
  cartelaChanges: Array<{ cartelaColorId: string; cartelaId: string; serialNo: string; title: string; oldName: string; oldCode: string; oldBarcode: string; newName: string; newCode: string; newBarcode: string; willUpdate: boolean; willConflict: boolean }>;
  breakdown: { available: number; reserved: number; sold: number; externalMfg: number };
  barcodes: string[];
  previewToken: string;
}

async function computeExtraPlan(db: Db, companyId: string, itemId: string, rows: ColorTableRow[], assignRolls: any[], targets?: ColorTableTargets): Promise<ExtraTargetsPlan> {
  const itemRow = (await db.query(
    `SELECT fi.id, fi.name, ${commercialItemCodeSql('fi')} AS code, fi.fabric_stage AS stage, COALESCE(co.name,'') AS branch_name
       FROM fabric_items fi LEFT JOIN companies co ON co.id=fi.company_id WHERE fi.id=$1 AND fi.company_id=$2`, [itemId, companyId])).rows[0];
  if (!itemRow) throw err('الخامة غير موجودة ضمن هذه الشركة', 'NOT_FOUND');

  // خريطة (الاسم/الكود الحالي) → (الاسم/الكود الجديد) من الأتواب المخصصة أو من fromName/fromCode
  const transitions = new Map<string, { oldName: string; oldCode: string; newName: string; newCode: string }>();
  for (const r of assignRolls) {
    if (r._target && (norm(r._target.name) !== norm(r.cname) || norm(r._target.code) !== norm(r.ccode))) {
      const k = `${norm(r.cname)}|${norm(r.ccode)}`;
      transitions.set(k, { oldName: String(r.cname ?? '').trim(), oldCode: String(r.ccode ?? '').trim(), newName: r._target.name, newCode: r._target.code });
    }
  }
  for (const row of rows) {
    if (row.fromName && row.fromCode && (norm(row.fromName) !== norm(row.name) || norm(row.fromCode) !== norm(row.code))) {
      const k = `${norm(row.fromName)}|${norm(row.fromCode)}`;
      transitions.set(k, { oldName: row.fromName.trim(), oldCode: row.fromCode.trim(), newName: row.name.trim(), newCode: row.code.trim() });
    }
  }

  // تفصيل حالات الأتواب المتأثرة (المتاح/المحجوز/المباع/المصنعية الخارجية)
  const breakdown = { available: 0, reserved: 0, sold: 0, externalMfg: 0 };
  const barcodes: string[] = [];
  for (const r of assignRolls) {
    barcodes.push(String(r.barcode ?? ''));
    if (r.status === 'AVAILABLE') breakdown.available += 1;
    else if (r.status === 'RESERVED') breakdown.reserved += 1;
    else if (r.status === 'SOLD') breakdown.sold += 1;
    else if (r.status === 'AT_EXTERNAL_JOB') breakdown.externalMfg += 1;
  }

  // عقد الشجرة المقابلة (نفس الاسم + الدسان + المرحلة)
  const treeChanges: ExtraTargetsPlan['treeChanges'] = [];
  if (targets?.tree && transitions.size && itemRow.code) {
    const stageSql = itemRow.stage === 'RAW' ? `COALESCE(c2.fabric_stage,c1.fabric_stage)='RAW'` : `COALESCE(c2.fabric_stage,c1.fabric_stage) IS DISTINCT FROM 'RAW'`;
    const nodes = (await db.query(
      `SELECT c3.id AS l3, c3.name AS cname, c4.id AS l4, c4.code AS ccode
         FROM fabric_categories c1
         JOIN fabric_categories c2 ON c2.parent_id=c1.id AND c2.company_id=c1.company_id AND c2.is_active AND lower(btrim(c2.code))=lower(btrim($3))
         JOIN fabric_categories c3 ON c3.parent_id=c2.id AND c3.company_id=c2.company_id AND c3.is_active
         JOIN fabric_categories c4 ON c4.parent_id=c3.id AND c4.company_id=c3.company_id AND c4.is_active
        WHERE c1.company_id=$1 AND c1.parent_id IS NULL AND c1.is_active AND lower(btrim(c1.name))=lower(btrim($2)) AND ${stageSql}`,
      [companyId, itemRow.name, itemRow.code])).rows;
    for (const n of nodes) {
      const k = `${norm(n.cname)}|${norm(n.ccode)}`;
      const tr = transitions.get(k);
      if (tr) treeChanges.push({ l3Id: n.l3, l4Id: n.l4, oldName: n.cname, oldCode: n.ccode, newName: tr.newName, newCode: tr.newCode });
    }
  }

  // الكارتيلات المرتبطة بهذا المعرّف الفعلي للخامة حصراً (لا تُمس كارتيلات خامات أخرى أو مستقلة)
  const cartelaChanges: ExtraTargetsPlan['cartelaChanges'] = [];
  const selectedSet = Array.isArray(targets?.cartelaIds) ? new Set(targets!.cartelaIds!) : null;
  const preserveBarcodes = targets?.regenerateBarcodes ? false : targets?.preserveBarcodes !== false;
  if (transitions.size) {
    const cRows = (await db.query(
      `SELECT c.id, c.cartela_label_id, cl.serial_no, cl.title, c.name_ar, c.color_code, c.barcode_code
         FROM cartela_label_colors c
         JOIN cartela_labels cl ON cl.id=c.cartela_label_id AND cl.company_id=c.company_id
        WHERE c.company_id=$1 AND cl.fabric_item_id=$2
        ORDER BY cl.serial_no, c.color_no`, [companyId, itemId])).rows;
    for (const cr of cRows) {
      const k = `${norm(cr.name_ar)}|${norm(cr.color_code)}`;
      const tr = transitions.get(k);
      if (!tr) continue;
      const willUpdate = selectedSet !== null ? selectedSet.has(cr.cartela_label_id) : false;
      const nextCode = normalizeColorCode(tr.newCode);
      const nextBarcode = preserveBarcodes ? String(cr.barcode_code) : buildColorBarcodeCode(String(cr.serial_no || '').trim(), nextCode);
      cartelaChanges.push({
        cartelaColorId: cr.id, cartelaId: cr.cartela_label_id, serialNo: String(cr.serial_no || ''), title: String(cr.title || ''),
        oldName: String(cr.name_ar || ''), oldCode: String(cr.color_code || ''), oldBarcode: String(cr.barcode_code || ''),
        newName: tr.newName, newCode: nextCode, newBarcode: nextBarcode,
        willUpdate, willConflict: !willUpdate,
      });
    }
  }

  const fingerprintPayload = JSON.stringify({
    itemId,
    rolls: assignRolls.map((r) => [r.id, r.color_id, r.status, r.length_m]).sort(),
    tree: treeChanges.map((t) => [t.l4Id, t.oldName, t.oldCode]).sort(),
    cartelas: cartelaChanges.map((c) => [c.cartelaColorId, c.oldName, c.oldCode, c.oldBarcode]).sort(),
  });
  const previewToken = createHash('sha256').update(fingerprintPayload).digest('hex').slice(0, 24);
  return {
    item: { id: itemRow.id, name: itemRow.name, code: itemRow.code, stage: itemRow.stage, branchName: itemRow.branch_name },
    treeChanges, cartelaChanges, breakdown, barcodes, previewToken,
  };
}

export async function previewColorTable(db: Db, input: { companyId: string; itemId: string; rows: ColorTableRow[]; targets?: ColorTableTargets }) {
  const p = await buildPlan(db, input.companyId, input.itemId, input.rows);
  const assignedRolls = p.rolls.filter((r) => p.assign.has(r.id)).map((r) => ({ ...r, _target: p.assign.get(r.id) }));
  const extra = await computeExtraPlan(db, input.companyId, input.itemId, input.rows, assignedRolls, input.targets);
  const sum = (f: (r: any) => number) => assignedRolls.reduce((s, r) => s + f(r), 0);
  const hasAnyChange = p.changedRolls > 0 || extra.treeChanges.length > 0 || extra.cartelaChanges.some((c) => c.willUpdate);
  return {
    changedRolls: p.changedRolls,
    selectedRolls: p.assign.size,
    meters: sum((r) => qty(r).m), kg: sum((r) => qty(r).kg),
    targets: p.targets, conflicts: p.conflicts, remainingConflicts: p.remainingConflicts,
    ok: p.conflicts.length === 0 && hasAnyChange,
    item: extra.item,
    barcodes: extra.barcodes,
    totalBarcodes: extra.barcodes.length,
    breakdown: extra.breakdown,
    treeNodesAffected: extra.treeChanges,
    affectedCartelas: extra.cartelaChanges,
    previewToken: extra.previewToken,
  };
}

export async function applyColorTable(client: Db, input: { companyId: string; userId: string | null; itemId: string; rows: ColorTableRow[]; reason: string; requestKey: string; targets?: ColorTableTargets; previewToken?: string | null; opType?: string }) {
  if (!input.reason?.trim()) throw err('سبب العملية مطلوب');
  if (!input.requestKey?.trim()) throw err('مفتاح الطلب مطلوب');
  const dup = await client.query(`SELECT id, summary FROM taxonomy_operations WHERE company_id=$1 AND request_key=$2`, [input.companyId, input.requestKey]);
  if (dup.rows.length) return { operationId: dup.rows[0].id as string, duplicate: true, summary: dup.rows[0].summary };
  const updateStock = input.targets?.stock !== false;
  const updateTree = input.targets?.tree === true;
  const preserveBarcodes = input.targets?.regenerateBarcodes ? false : input.targets?.preserveBarcodes !== false;

  const p = await buildPlan(client, input.companyId, input.itemId, input.rows);
  const assignedRolls = p.rolls.filter((r) => p.assign.has(r.id)).map((r) => ({ ...r, _target: p.assign.get(r.id) }));
  const extra = await computeExtraPlan(client, input.companyId, input.itemId, input.rows, assignedRolls, input.targets);
  if (input.previewToken && input.previewToken !== extra.previewToken) {
    throw err('تغيّرت البيانات بعد فتح المعاينة — أعد تحميل المعاينة قبل التنفيذ', 'STALE_PREVIEW');
  }
  if (p.conflicts.length) throw err(`لا يمكن الاعتماد: تعارض في الحالة النهائية — ${p.conflicts.join('، ')}`, 'CONFLICT');
  const selectedCartelas = extra.cartelaChanges.filter((c) => c.willUpdate);
  if ((!updateStock || !p.changedRolls) && !extra.treeChanges.length && !selectedCartelas.length) {
    throw err('لا يوجد تغيير فعلي (كل الأتواب/العقد/الكارتيلات على هذه الأسماء والأكواد مسبقاً)');
  }
  const colorOf = new Map<string, string>();
  for (const t of p.targets) {
    let id = t.colorId;
    if (!id) {
      const isolated = await resolveIsolatedColorForItem(client, {
        companyId: input.companyId,
        itemId: input.itemId,
        nameAr: t.name,
        colorCode: t.code,
        allowCreate: true,
        throwOnInactive: true,
        matchCodeAsCommercial: false,
      });
      id = isolated.id!;
    }
    colorOf.set(`${norm(t.name)}|${norm(t.code)}`, id!);
  }
  const opId = await logOperation(client, input.companyId, input.opType || 'COLOR_TABLE', input.requestKey, input.reason, input.userId);
  let moved = 0;
  let treeUpdated = 0;
  let cartelaUpdated = 0;
  let preservedBarcodesCount = 0;
  const cartelaChangesLog: Array<{ id: string; before: Record<string, unknown>; after: Record<string, unknown> }> = [];

  await withScopedBulkGuard(client, async () => {
    if (updateStock && p.changedRolls > 0) {
      const ids = [...p.assign.keys()];
      await snapshotHistoricalInvoiceLinesForRolls(client, input.companyId, ids);
      const locked = await client.query(
        `SELECT id, barcode, item_id, color_id, variant_id FROM fabric_rolls WHERE company_id=$1 AND id = ANY($2::uuid[]) FOR UPDATE`, [input.companyId, ids]);
      const vCache = new Map<string, string>();
      for (const x of locked.rows) {
        const a = p.assign.get(x.id)!;
        const colorId = colorOf.get(`${norm(a.name)}|${norm(a.code)}`)!;
        if (colorId === x.color_id) continue;
        if (!vCache.has(colorId)) vCache.set(colorId, await ensureVariant(client, input.companyId, input.itemId, colorId));
        const variantId = vCache.get(colorId)!;
        await client.query(
          `INSERT INTO taxonomy_operation_rolls(operation_id,roll_id,barcode,before_item_id,before_color_id,before_variant_id,after_item_id,after_color_id,after_variant_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [opId, x.id, x.barcode, x.item_id, x.color_id, x.variant_id, input.itemId, colorId, variantId]);
        await client.query(`UPDATE fabric_rolls SET color_id=$1, variant_id=$2 WHERE id=$3 AND company_id=$4`, [colorId, variantId, x.id, input.companyId]);
        moved += 1;
      }
    }

    // تحديث عقد الشجرة ذرياً بمرحلتين لتفادي تعارض الأكواد المؤقت أثناء التبديل (V2↔V3)
    if (updateTree && extra.treeChanges.length) {
      const l4Ids = extra.treeChanges.map((t) => t.l4Id);
      await client.query(`SELECT id FROM fabric_categories WHERE company_id=$1 AND id = ANY($2::uuid[]) FOR UPDATE`, [input.companyId, l4Ids]);
      for (const tc of extra.treeChanges) {
        await client.query(`UPDATE fabric_categories SET code=$3, updated_at=now() WHERE id=$1 AND company_id=$2`, [tc.l4Id, input.companyId, `__SW_${randomUUID().slice(0, 12)}__`]);
      }
      for (const tc of extra.treeChanges) {
        await client.query(`UPDATE fabric_categories SET code=$3, updated_at=now() WHERE id=$1 AND company_id=$2`, [tc.l4Id, input.companyId, tc.newCode]);
        await logChange(client, opId, 'category', tc.l4Id, { code: tc.oldCode }, { code: tc.newCode });
        treeUpdated += 1;
        if (norm(tc.oldName) !== norm(tc.newName)) {
          await client.query(`UPDATE fabric_categories SET name=$3, updated_at=now() WHERE id=$1 AND company_id=$2`, [tc.l3Id, input.companyId, tc.newName]);
          await logChange(client, opId, 'category', tc.l3Id, { name: tc.oldName }, { name: tc.newName });
        }
      }
      const leftoverTree = await client.query(`SELECT 1 FROM fabric_categories WHERE company_id=$1 AND code LIKE '__SW_%' LIMIT 1`, [input.companyId]);
      if (leftoverTree.rows.length) throw err('خطأ داخلي: بقي كود مؤقت بالشجرة — أُلغيت العملية بالكامل', 'CONFLICT');
    }

    // تحديث الكارتيلات المحددة ذرياً بمرحلتين مع الحفاظ على الباركود المطبوع افتراضياً
    if (selectedCartelas.length) {
      if (input.userId) {
        await client.query("SELECT set_config('app.cartela_actor', $1, true)", [input.userId]);
      }
      const ccIds = selectedCartelas.map((c) => c.cartelaColorId);
      await client.query(`SELECT id FROM cartela_label_colors WHERE company_id=$1 AND id = ANY($2::uuid[]) FOR UPDATE`, [input.companyId, ccIds]);
      for (const cc of selectedCartelas) {
        await client.query(`UPDATE cartela_label_colors SET color_code=$3, updated_at=now() WHERE id=$1 AND company_id=$2`, [cc.cartelaColorId, input.companyId, `__SW_${randomUUID().slice(0, 12)}__`]);
        if (!preserveBarcodes && cc.newBarcode !== cc.oldBarcode) {
          await client.query(`UPDATE cartela_label_colors SET barcode_code=$3 WHERE id=$1 AND company_id=$2`, [cc.cartelaColorId, input.companyId, `__UBC_${randomUUID().slice(0, 12)}__`]);
        }
      }
      for (const cc of selectedCartelas) {
        const nextColorId = colorOf.get(`${norm(cc.newName)}|${norm(cc.newCode)}`) ?? null;
        const beforeData = await client.query(`SELECT name_ar, color_code, barcode_code, fabric_color_id FROM cartela_label_colors WHERE id=$1 AND company_id=$2`, [cc.cartelaColorId, input.companyId]);
        const curFc = beforeData.rows[0]?.fabric_color_id ?? null;
        try {
          await client.query(
            `UPDATE cartela_label_colors
                SET name_ar=$3, color_code=$4, barcode_code=$5,
                    fabric_color_id=COALESCE($6::uuid, fabric_color_id), updated_at=now()
              WHERE id=$1 AND company_id=$2`,
            [cc.cartelaColorId, input.companyId, cc.newName, cc.newCode, cc.newBarcode, nextColorId],
          );
        } catch (e: unknown) {
          if ((e as { code?: string }).code === '23505') {
            throw err(`تعارض عند تحديث الكارتيلة «${cc.serialNo}»: الكود أو الباركود مستخدم مسبقاً — أُلغيت العملية بالكامل`, 'CONFLICT');
          }
          throw e;
        }
        cartelaChangesLog.push({
          id: cc.cartelaColorId,
          before: { name_ar: cc.oldName, color_code: cc.oldCode, barcode_code: cc.oldBarcode, fabric_color_id: curFc },
          after: { name_ar: cc.newName, color_code: cc.newCode, barcode_code: cc.newBarcode, fabric_color_id: nextColorId ?? curFc },
        });
        cartelaUpdated += 1;
        if (preserveBarcodes) preservedBarcodesCount += 1;
      }
      const leftoverCc = await client.query(`SELECT 1 FROM cartela_label_colors WHERE company_id=$1 AND (color_code LIKE '__SW_%' OR barcode_code LIKE '__UBC_%') LIMIT 1`, [input.companyId]);
      if (leftoverCc.rows.length) throw err('خطأ داخلي: بقي كود مؤقت بالكارتيلة — أُلغيت العملية بالكامل', 'CONFLICT');
    }
  });

  const summary = {
    itemId: input.itemId,
    rolls: moved,
    treeNodesUpdated: treeUpdated,
    cartelaColorsUpdated: cartelaUpdated,
    preservedBarcodes: preservedBarcodesCount,
    excludedCartelas: extra.cartelaChanges.filter((c) => !c.willUpdate).map((c) => c.serialNo),
    cartelaChanges: cartelaChangesLog,
    targets: p.targets.map((t) => ({ name: t.name, code: t.code, rolls: t.rolls, from: t.fromLabels })),
  };
  await client.query(`UPDATE taxonomy_operations SET summary=$2::jsonb WHERE id=$1`, [opId, JSON.stringify(summary)]);
  return { operationId: opId, duplicate: false, summary };
}

// ───────── بطاقات المعلومات ─────────
async function stats(db: Db, companyId: string, where: string, params: unknown[]) {
  const r = (await db.query(
    `SELECT count(*) FILTER (WHERE r.status<>'INACTIVE')::int AS rolls,
            COALESCE(sum(CASE WHEN r.status<>'INACTIVE' AND r.entry_basis<>'WEIGHT' THEN r.length_m ELSE 0 END),0)::float AS meters,
            COALESCE(sum(CASE WHEN r.status<>'INACTIVE' AND r.entry_basis='WEIGHT' THEN r.length_m ELSE 0 END),0)::float AS kg,
            count(*) FILTER (WHERE r.status='RESERVED')::int AS reserved,
            COALESCE(array_agg(DISTINCT w.name) FILTER (WHERE w.name IS NOT NULL AND r.status<>'INACTIVE'), '{}') AS warehouses
       FROM fabric_rolls r LEFT JOIN warehouses w ON w.id=r.warehouse_id
      WHERE r.company_id=$1 AND ${where}`, params)).rows[0];
  return r;
}

async function lifecycle(db: Db, companyId: string, entity: 'ITEM' | 'COLOR', id: string, active: boolean | null, rolls: number) {
  const merged = (await db.query(
    `SELECT summary->>'targetId' AS target_id FROM taxonomy_operations
      WHERE company_id=$1 AND status='APPLIED' AND op_type=$2 AND summary->>'sourceId'=$3 ORDER BY created_at DESC LIMIT 1`,
    [companyId, `MERGE_${entity}`, id])).rows[0];
  if (merged && rolls === 0) return { state: 'MERGED', mergedInto: merged.target_id as string };
  if (active === false) return { state: 'ARCHIVED', mergedInto: null };
  if (rolls === 0) return { state: 'EMPTY', mergedInto: null };
  return { state: 'ACTIVE', mergedInto: null };
}

export async function itemInfo(db: Db, companyId: string, itemId: string) {
  const i = (await db.query(
    `SELECT i.id, i.name, i.supplier_code, i.internal_code, i.fabric_stage, i.season, i.is_active, p.name AS pattern, cat.name AS category
       FROM fabric_items i LEFT JOIN fabric_patterns p ON p.id=i.pattern_id LEFT JOIN fabric_categories cat ON cat.id=i.category_id
      WHERE i.id=$1 AND i.company_id=$2`, [itemId, companyId])).rows[0];
  if (!i) throw err('الخامة غير موجودة', 'NOT_FOUND');
  const s = await stats(db, companyId, 'r.item_id=$2', [companyId, itemId]);
  const lc = await lifecycle(db, companyId, 'ITEM', itemId, i.is_active, s.rolls);
  return { kind: 'item', id: i.id, name: i.name, itemCode: i.supplier_code || '', stage: i.fabric_stage, season: i.season, pattern: i.pattern, category: i.category,
    warehouses: s.warehouses, rolls: s.rolls, meters: s.meters, kg: s.kg, reservedRolls: s.reserved, state: lc.state, mergedInto: lc.mergedInto };
}

export async function colorInfo(db: Db, companyId: string, itemId: string, colorId: string) {
  const item = await itemInfo(db, companyId, itemId);
  const c = (await db.query(`SELECT c.id, ${colorLabelSql}, c.is_active FROM fabric_colors c WHERE c.id=$1 AND (c.company_id=$2 OR c.company_id IS NULL)`, [colorId, companyId])).rows[0];
  if (!c) throw err('اللون غير موجود', 'NOT_FOUND');
  const s = await stats(db, companyId, 'r.item_id=$2 AND r.color_id=$3', [companyId, itemId, colorId]);
  const lc = await lifecycle(db, companyId, 'COLOR', colorId, s.rolls === 0 ? c.is_active : true, s.rolls);
  return { kind: 'color', itemId, itemName: item.name, itemCode: item.itemCode, stage: item.stage, season: item.season, pattern: item.pattern,
    id: c.id, colorName: c.cname, colorCode: c.ccode, warehouses: s.warehouses, rolls: s.rolls, meters: s.meters, kg: s.kg, reservedRolls: s.reserved, state: lc.state, mergedInto: lc.mergedInto };
}

/** أتواب خامة/لون مع الباركود ومصدر الاستيراد (تصفّح فقط). */
export async function infoRolls(db: Db, companyId: string, itemId: string, colorId: string | null, limit = 300) {
  const r = await db.query(
    `SELECT r.id, r.barcode, r.status, r.length_m, r.entry_basis, w.name AS warehouse,
            pr.raw_data->>'colorName' AS orig_name, pr.raw_data->>'colorCode' AS orig_code, b.file_name AS source_file
       FROM fabric_rolls r LEFT JOIN warehouses w ON w.id=r.warehouse_id
       LEFT JOIN LATERAL (SELECT x.raw_data, x.batch_id FROM purchase_import_rows x WHERE x.created_roll_id=r.id AND x.company_id=$1 ORDER BY x.row_no LIMIT 1) pr ON true
       LEFT JOIN purchase_import_batches b ON b.id=pr.batch_id
      WHERE r.company_id=$1 AND r.item_id=$2 AND ($3::uuid IS NULL OR r.color_id=$3) AND r.status<>'INACTIVE'
      ORDER BY r.barcode LIMIT $4`, [companyId, itemId, colorId, limit]);
  return r.rows.map((x) => ({ id: x.id, barcode: x.barcode, status: x.status, quantity: Number(x.length_m) || 0, unit: x.entry_basis === 'WEIGHT' ? 'kg' : 'm',
    warehouse: x.warehouse, originalName: x.orig_name, originalCode: x.orig_code, sourceFile: x.source_file }));
}

/** سجل التعارضات المحسومة (عمليات قرار/جدول تصحيح). */
export async function resolvedLog(db: Db, companyId: string, limit = 100) {
  const r = await db.query(
    `SELECT o.id, o.op_type, o.status, o.reason, o.created_at, o.summary, i.id AS item_id, i.name AS item_name
       FROM taxonomy_operations o
       LEFT JOIN fabric_items i ON i.id = COALESCE(NULLIF(o.summary->>'itemId','')::uuid, NULLIF(o.summary->>'targetItemId','')::uuid)
      WHERE o.company_id=$1 AND o.op_type IN ('DECISION_COLOR','COLOR_TABLE') ORDER BY o.created_at DESC LIMIT $2`, [companyId, limit]);
  return r.rows;
}
