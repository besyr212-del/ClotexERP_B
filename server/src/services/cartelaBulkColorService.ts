/**
 * N-0231: التصحيح الجماعي لألوان الكارتيلة والمخزون وشجرة التصنيفات.
 * - يعيد استخدام computeReconcile وitemRolls وconflictsOf وresolveIsolatedColorForItem وensureVariant وlogOperation/logChange وwithScopedBulkGuard وallocateUniqueColorBarcode.
 * - يقرأ بيانات الاستيراد الأصلية عبر purchase_import_rows.created_roll_id حصراً (بلا تخمين بالكميات/الأمتار)، ويعرض «غير متوفر» عند غياب المرجع.
 * - يعرض التعريفات الفارغة (0 توب)، ويسمح بالتعديلات الجماعية والتبديلات الثنائية والدائرية المعقدة (V1→V2→V3→V1) وتقييم التعارضات على الحالة النهائية.
 * - يعزل الألوان المشتركة تلقائياً للخامة المستهدفة فقط ولا يمس أي خامة أو شركة أخرى أو كارتيلة غير مرتبطة.
 * - يحافظ افتراضياً على الباركودات المطبوعة، الأرقام، الأمتار، الأوزان، الحجوزات، التكاليف، القيود، والفواتير التاريخية.
 * - معاينة قبل/بعد مع previewToken (409 STALE_PREVIEW)، تنفيذ ذري بمعاملة واحدة، وتراجع كامل من سجل العمليات.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { computeReconcile, type LinkedCartelaInfo } from './cartelaStockReconcileService.js';
import { conflictsOf, itemRolls } from './fabricTaxonomyColorTableService.js';
import { ensureVariant, logChange, logOperation, norm } from './fabricTaxonomyService.js';
import { allocateNextColorNo, allocateUniqueColorBarcode, buildColorBarcodeCode, normalizeColorCode, validateColorCode } from './cartelaColorService.js';
import { acquireTaxonomyLock, snapshotHistoricalInvoiceLinesForRolls, withScopedBulkGuard } from './taxonomyHistorySnapshot.js';
import { getColorSharingSummaryMap, resolveIsolatedColorForItem, type ColorSharingSummary } from '../utils/isolatedColorResolver.js';
import { compareColorCodes, compareColorNames } from '../utils/colorCodeSort.js';
import { insertAuditLog } from './auditLogService.js';
import { normCode, normText } from './fabricImportAuditCore.js';

type Db = Pick<PoolClient, 'query'>;

export class BulkColorError extends Error {
  constructor(message: string, public code: 'NOT_FOUND' | 'VALIDATION' | 'CONFLICT' | 'STALE_PREVIEW' = 'VALIDATION') {
    super(message);
  }
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;
const keyOf = (name: string, code: string) => `${normText(name)}|${normCode(code)}`;

export type BulkRowSourceKind = 'STOCK' | 'EMPTY_VARIANT' | 'TREE_ONLY' | 'CARTELA_ONLY';
export type BulkRowStatus = 'MATCHED' | 'DIFFERS' | 'MISSING_IN_CARTELA' | 'STOCK_NOT_IN_TREE' | 'EMPTY_DEF' | 'CARTELA_ONLY';

export interface BulkOriginalEntry {
  name: string;
  code: string;
  rolls: number;
  files: string[];
}

export interface BulkColorRow {
  rowKey: string;
  sourceKind: BulkRowSourceKind;
  colorId: string | null;
  variantIds: string[];
  variantActive: boolean | null;
  originalImport: {
    hasSource: boolean;
    label: string;
    entries: BulkOriginalEntry[];
    noSourceRolls: number;
  };
  tree: { l3Id: string; l4Id: string; name: string; code: string; isActive: boolean } | null;
  stock: {
    colorId: string | null;
    name: string;
    code: string;
    rolls: number;
    meters: number;
    kg: number;
    reserved: number;
    available: number;
    sold: number;
    externalMfg: number;
    colorActive: boolean | null;
  } | null;
  cartela: {
    id: string;
    colorNo: number;
    name: string;
    code: string;
    barcodeCode: string;
    fabricColorId: string | null;
  } | null;
  isEmpty: boolean;
  isShared: boolean;
  sharing: ColorSharingSummary;
  status: BulkRowStatus;
  statusLabel: string;
  conflicts: string[];
  defaultTargetName: string;
  defaultTargetCode: string;
  canAddToCartela: boolean;
  canDeactivateEmpty: boolean;
}

export interface BulkColorTableResult {
  cartela: { id: string; serialNo: string; title: string };
  item: { id: string | null; name: string; dsan: string; stage: 'FINISHED'; branchName: string };
  treeMatched: boolean;
  level1Id: string | null;
  level2Id: string | null;
  ambiguousItems: Array<{ id: string; name: string; code: string; stage: string | null; rolls: number }>;
  linkedCartelas: LinkedCartelaInfo[];
  rows: BulkColorRow[];
  totals: {
    rows: number;
    emptyRows: number;
    sharedRows: number;
    rolls: number;
    meters: number;
    kg: number;
    reserved: number;
    conflicts: number;
  };
  previewToken: string;
}

export interface BulkEditRowInput {
  rowKey: string;
  rollIds?: string[];
  targetName: string;
  targetCode: string;
  addToCartela?: boolean;
  deactivateEmpty?: boolean;
  isolateShared?: boolean;
}

export interface BulkTargetsInput {
  stock?: boolean;
  tree?: boolean;
  cartelaIds?: string[];
  preserveBarcodes?: boolean;
  regenerateBarcodes?: boolean;
}

export interface BulkRollDetail {
  id: string;
  barcode: string;
  rollNo: string | null;
  lotNo: string | null;
  quantity: number;
  unit: 'm' | 'kg';
  actualWeightKg: number | null;
  status: string;
  warehouse: string | null;
  origName: string | null;
  origCode: string | null;
  sourceFile: string | null;
}

interface InternalContext {
  table: BulkColorTableResult;
  rolls: any[];
  variants: Array<{ id: string; color_id: string; width_cm: string | null; gsm: string | null; is_active: boolean; name_ar: string | null; name_tr: string | null; color_code: string | null; color_active: boolean | null }>;
  treeNodes: Array<{ l3Id: string; l4Id: string; name: string; code: string; isActive: boolean; l3Active: boolean }>;
  cartelaColors: Array<{ id: string; cartela_label_id: string; serial_no: string; title: string; color_no: number; name_ar: string; color_code: string; barcode_code: string; fabric_color_id: string | null }>;
  curCartelaColors: Array<{ id: string; color_no: number; name_ar: string; color_code: string; barcode_code: string; fabric_color_id: string | null }>;
}

const emptySharing = (): ColorSharingSummary => ({
  isShared: false,
  isGlobal: false,
  unlinkedCartelas: 0,
  otherCompany: false,
  otherItems: [],
});

const STATUS_AR: Record<BulkRowStatus, string> = {
  MATCHED: 'متطابق',
  DIFFERS: 'تعارض / اختلاف',
  MISSING_IN_CARTELA: 'غير مضاف للكارتيلة',
  STOCK_NOT_IN_TREE: 'بالمخزون وليس بالشجرة',
  EMPTY_DEF: 'تعريف فارغ (0 توب)',
  CARTELA_ONLY: 'بالكارتيلة فقط',
};

function computeFingerprint(ctx: InternalContext): string {
  const payload = {
    itemId: ctx.table.item.id,
    rolls: ctx.rolls.map((r) => [r.id, r.color_id, r.variant_id, r.status, String(r.length_m ?? '')]).sort(),
    variants: ctx.variants.map((v) => [v.id, v.color_id, v.is_active]).sort(),
    tree: ctx.treeNodes.map((t) => [t.l3Id, t.l4Id, t.name, t.code, t.isActive, t.l3Active]).sort(),
    cartelas: ctx.cartelaColors.map((c) => [c.id, c.cartela_label_id, c.name_ar, c.color_code, c.barcode_code, c.fabric_color_id]).sort(),
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 24);
}

async function loadInternalContext(
  db: Db,
  companyId: string,
  cartelaId: string,
  chosenItemId?: string | null,
): Promise<InternalContext> {
  const rec = await computeReconcile(db, companyId, cartelaId, null, chosenItemId ?? null);
  const cartRow = (await db.query<{ id: string; serial_no: string; title: string }>(
    `SELECT id, serial_no, title FROM cartela_labels WHERE id=$1 AND company_id=$2`,
    [cartelaId, companyId],
  )).rows[0];
  if (!cartRow) throw new BulkColorError('الكارتيلة غير موجودة', 'NOT_FOUND');

  const itemId = rec.fabricItemId;
  const baseTable: BulkColorTableResult = {
    cartela: { id: cartRow.id, serialNo: String(cartRow.serial_no ?? ''), title: String(cartRow.title ?? '') },
    item: { id: itemId, name: rec.material, dsan: rec.dsan, stage: 'FINISHED', branchName: rec.branchName },
    treeMatched: rec.treeMatched,
    level1Id: rec.level1Id,
    level2Id: rec.level2Id,
    ambiguousItems: rec.ambiguousItems,
    linkedCartelas: rec.linkedCartelas,
    rows: [],
    totals: { rows: 0, emptyRows: 0, sharedRows: 0, rolls: 0, meters: 0, kg: 0, reserved: 0, conflicts: 0 },
    previewToken: '',
  };

  if (rec.ambiguousItems.length > 0 || !itemId) {
    return { table: baseTable, rolls: [], variants: [], treeNodes: [], cartelaColors: [], curCartelaColors: [] };
  }

  const rolls = await itemRolls(db as never, companyId, itemId);

  const variants = (await db.query<{
    id: string; color_id: string; width_cm: string | null; gsm: string | null; is_active: boolean;
    name_ar: string | null; name_tr: string | null; color_code: string | null; color_active: boolean | null;
  }>(
    `SELECT v.id, v.color_id, v.width_cm::text, v.gsm::text, v.is_active,
            fc.name_ar, fc.name_tr, COALESCE(NULLIF(fc.color_code,''), fc.supplier_color_code, '') AS color_code, fc.is_active AS color_active
       FROM fabric_item_variants v
       JOIN fabric_colors fc ON fc.id = v.color_id
      WHERE v.company_id = $1 AND v.item_id = $2
      ORDER BY v.is_active DESC, v.created_at`,
    [companyId, itemId],
  )).rows;

  const treeNodes: InternalContext['treeNodes'] = [];
  if (rec.treeMatched && rec.level2Id) {
    const tRes = await db.query<{ l3: string; cname: string; l3_active: boolean; l4: string; ccode: string; l4_active: boolean }>(
      `SELECT c3.id AS l3, c3.name AS cname, c3.is_active AS l3_active,
              c4.id AS l4, c4.code AS ccode, c4.is_active AS l4_active
         FROM fabric_categories c3
         JOIN fabric_categories c4 ON c4.parent_id = c3.id AND c4.company_id = c3.company_id
        WHERE c3.company_id = $1 AND c3.parent_id = $2
          AND c3.is_active = true AND c4.is_active = true
          AND (c3.fabric_stage IS NULL OR c3.fabric_stage = 'FINISHED')
          AND (c4.fabric_stage IS NULL OR c4.fabric_stage = 'FINISHED')`,
      [companyId, rec.level2Id],
    );
    for (const n of tRes.rows) {
      const name = String(n.cname ?? '').trim();
      const code = String(n.ccode ?? '').trim();
      if (name && code) {
        treeNodes.push({ l3Id: n.l3, l4Id: n.l4, name, code, isActive: Boolean(n.l4_active), l3Active: Boolean(n.l3_active) });
      }
    }
  }

  const cartelaColors = (await db.query<{
    id: string; cartela_label_id: string; serial_no: string; title: string; color_no: number;
    name_ar: string; color_code: string; barcode_code: string; fabric_color_id: string | null;
  }>(
    `SELECT c.id, c.cartela_label_id, cl.serial_no, cl.title, c.color_no,
            COALESCE(c.name_ar, '') AS name_ar, COALESCE(c.color_code, '') AS color_code,
            COALESCE(c.barcode_code, '') AS barcode_code, c.fabric_color_id
       FROM cartela_label_colors c
       JOIN cartela_labels cl ON cl.id = c.cartela_label_id AND cl.company_id = c.company_id
      WHERE c.company_id = $1 AND cl.fabric_item_id = $2
      ORDER BY (cl.id = $3) DESC, cl.serial_no, c.sort_order, c.color_no`,
    [companyId, itemId, cartelaId],
  )).rows;

  const curCartelaColors = cartelaColors
    .filter((c) => c.cartela_label_id === cartelaId)
    .map(({ id, color_no, name_ar, color_code, barcode_code, fabric_color_id }) => ({
      id, color_no, name_ar, color_code, barcode_code, fabric_color_id,
    }));

  const allColorIds = [
    ...rolls.map((r) => r.color_id).filter(Boolean),
    ...variants.map((v) => v.color_id).filter(Boolean),
    ...curCartelaColors.map((c) => c.fabric_color_id).filter(Boolean),
  ] as string[];
  const sharingMap = await getColorSharingSummaryMap(db, companyId, itemId, allColorIds);

  // تجميع الأتواب والمتغيرات حسب color_id (كي تبقى التعريفات المكررة والمشتركة واضحة للمستخدم)
  const stockByColor = new Map<string, {
    colorId: string; name: string; code: string; colorActive: boolean | null;
    rolls: number; meters: number; kg: number; reserved: number; available: number; sold: number; externalMfg: number;
    originals: Map<string, { name: string; code: string; rolls: number; files: Set<string> }>;
    variantIds: string[]; variantActive: boolean | null;
  }>();

  for (const r of rolls) {
    if (!r.color_id) continue;
    const cid = String(r.color_id);
    let e = stockByColor.get(cid);
    if (!e) {
      e = {
        colorId: cid,
        name: String(r.cname ?? '').trim(),
        code: String(r.ccode ?? '').trim(),
        colorActive: r.color_active ?? null,
        rolls: 0, meters: 0, kg: 0, reserved: 0, available: 0, sold: 0, externalMfg: 0,
        originals: new Map(),
        variantIds: [],
        variantActive: null,
      };
      stockByColor.set(cid, e);
    }
    const q = Number(r.length_m) || 0;
    e.rolls += 1;
    if (r.entry_basis === 'WEIGHT') e.kg += q; else e.meters += q;
    if (r.status === 'RESERVED') e.reserved += 1;
    else if (r.status === 'AVAILABLE') e.available += 1;
    else if (r.status === 'SOLD') e.sold += 1;
    else if (r.status === 'AT_EXTERNAL_JOB') e.externalMfg += 1;
    const origName = String(r.orig_name ?? '').trim();
    const origCode = String(r.orig_code ?? '').trim();
    if (origName || origCode) {
      const ok = `${norm(origName)}|${norm(origCode)}`;
      const o = e.originals.get(ok) ?? { name: origName, code: origCode, rolls: 0, files: new Set<string>() };
      o.rolls += 1;
      if (r.source_file) o.files.add(String(r.source_file));
      e.originals.set(ok, o);
    }
  }

  for (const v of variants) {
    const cid = String(v.color_id);
    let e = stockByColor.get(cid);
    if (!e) {
      const name = String(v.name_ar || v.name_tr || '').trim();
      const code = String(v.color_code ?? '').trim();
      e = {
        colorId: cid,
        name,
        code,
        colorActive: v.color_active ?? null,
        rolls: 0, meters: 0, kg: 0, reserved: 0, available: 0, sold: 0, externalMfg: 0,
        originals: new Map(),
        variantIds: [],
        variantActive: Boolean(v.is_active),
      };
      stockByColor.set(cid, e);
    }
    e.variantIds.push(v.id);
    e.variantActive = e.variantActive === true || Boolean(v.is_active);
  }

  const usedTree = new Set<string>();
  const usedCartela = new Set<string>();

  const rows: BulkColorRow[] = [];
  // ترتيب الألوان ذات الأتواب أولاً كي ترتبط بالشجرة/الكارتيلة قبل المتغيرات الفارغة المكررة
  const colorEntries = [...stockByColor.values()].sort((a, b) =>
    (b.rolls > 0 ? 1 : 0) - (a.rolls > 0 ? 1 : 0)
    || ((b.variantActive ? 1 : 0) - (a.variantActive ? 1 : 0))
    || compareColorCodes(a.code, b.code, 'asc')
    || compareColorNames(a.name, b.name),
  );

  for (const s of colorEntries) {
    const sk = keyOf(s.name, s.code);
    const matchedTree = treeNodes.find((t) => !usedTree.has(t.l4Id) && keyOf(t.name, t.code) === sk) ?? null;
    if (matchedTree) usedTree.add(matchedTree.l4Id);
    const matchedCc = curCartelaColors.find((c) => !usedCartela.has(c.id) && keyOf(c.name_ar, c.color_code) === sk) ?? null;
    if (matchedCc) usedCartela.add(matchedCc.id);

    const origEntries = [...s.originals.values()].map((o) => ({ name: o.name, code: o.code, rolls: o.rolls, files: [...o.files] }));
    const srcRollSum = origEntries.reduce((sum, o) => sum + o.rolls, 0);
    const hasSource = origEntries.length > 0;
    const origLabel = hasSource
      ? origEntries.map((o) => `${o.name || '—'} ${o.code || ''}`.trim() + (origEntries.length > 1 ? ` (${o.rolls})` : '')).join('، ')
      : 'غير متوفر';
    const sharing = sharingMap.get(s.colorId) ?? emptySharing();
    const isEmpty = s.rolls === 0;
    let status: BulkRowStatus;
    if (matchedTree && s.rolls > 0 && matchedCc) status = 'MATCHED';
    else if (matchedTree && s.rolls > 0 && !matchedCc) status = 'MISSING_IN_CARTELA';
    else if (!matchedTree && s.rolls > 0) status = 'STOCK_NOT_IN_TREE';
    else status = 'EMPTY_DEF';

    rows.push({
      rowKey: `c:${s.colorId}`,
      sourceKind: s.rolls > 0 ? 'STOCK' : 'EMPTY_VARIANT',
      colorId: s.colorId,
      variantIds: s.variantIds,
      variantActive: s.variantActive,
      originalImport: { hasSource, label: origLabel, entries: origEntries, noSourceRolls: Math.max(0, s.rolls - srcRollSum) },
      tree: matchedTree ? { l3Id: matchedTree.l3Id, l4Id: matchedTree.l4Id, name: matchedTree.name, code: matchedTree.code, isActive: matchedTree.isActive } : null,
      stock: {
        colorId: s.colorId, name: s.name, code: s.code,
        rolls: s.rolls, meters: r3(s.meters), kg: r3(s.kg),
        reserved: s.reserved, available: s.available, sold: s.sold, externalMfg: s.externalMfg,
        colorActive: s.colorActive,
      },
      cartela: matchedCc ? {
        id: matchedCc.id, colorNo: matchedCc.color_no, name: matchedCc.name_ar,
        code: matchedCc.color_code, barcodeCode: matchedCc.barcode_code, fabricColorId: matchedCc.fabric_color_id,
      } : null,
      isEmpty,
      isShared: sharing.isShared,
      sharing,
      status,
      statusLabel: STATUS_AR[status],
      conflicts: [],
      defaultTargetName: s.name || matchedTree?.name || matchedCc?.name_ar || '',
      defaultTargetCode: s.code || matchedTree?.code || matchedCc?.color_code || '',
      canAddToCartela: !matchedCc && (s.rolls > 0 || Boolean(matchedTree)),
      canDeactivateEmpty: isEmpty && (s.variantIds.length > 0 || Boolean(matchedTree)) && !matchedCc,
    });
  }

  for (const t of treeNodes) {
    if (usedTree.has(t.l4Id)) continue;
    const tk = keyOf(t.name, t.code);
    const matchedCc = curCartelaColors.find((c) => !usedCartela.has(c.id) && keyOf(c.name_ar, c.color_code) === tk) ?? null;
    if (matchedCc) usedCartela.add(matchedCc.id);
    const sharing = matchedCc?.fabric_color_id ? (sharingMap.get(matchedCc.fabric_color_id) ?? emptySharing()) : emptySharing();
    rows.push({
      rowKey: `t:${t.l4Id}`,
      sourceKind: 'TREE_ONLY',
      colorId: null,
      variantIds: [],
      variantActive: null,
      originalImport: { hasSource: false, label: 'غير متوفر', entries: [], noSourceRolls: 0 },
      tree: { l3Id: t.l3Id, l4Id: t.l4Id, name: t.name, code: t.code, isActive: t.isActive },
      stock: null,
      cartela: matchedCc ? {
        id: matchedCc.id, colorNo: matchedCc.color_no, name: matchedCc.name_ar,
        code: matchedCc.color_code, barcodeCode: matchedCc.barcode_code, fabricColorId: matchedCc.fabric_color_id,
      } : null,
      isEmpty: true,
      isShared: sharing.isShared,
      sharing,
      status: 'EMPTY_DEF',
      statusLabel: matchedCc ? 'بالشجرة والكارتيلة بلا رصيد' : 'بالشجرة بلا رصيد',
      conflicts: [],
      defaultTargetName: t.name,
      defaultTargetCode: t.code,
      canAddToCartela: !matchedCc,
      canDeactivateEmpty: !matchedCc,
    });
  }

  for (const c of curCartelaColors) {
    if (usedCartela.has(c.id)) continue;
    const sharing = c.fabric_color_id ? (sharingMap.get(c.fabric_color_id) ?? emptySharing()) : emptySharing();
    rows.push({
      rowKey: `k:${c.id}`,
      sourceKind: 'CARTELA_ONLY',
      colorId: null,
      variantIds: [],
      variantActive: null,
      originalImport: { hasSource: false, label: 'غير متوفر', entries: [], noSourceRolls: 0 },
      tree: null,
      stock: null,
      cartela: {
        id: c.id, colorNo: c.color_no, name: c.name_ar,
        code: c.color_code, barcodeCode: c.barcode_code, fabricColorId: c.fabric_color_id,
      },
      isEmpty: true,
      isShared: sharing.isShared,
      sharing,
      status: 'CARTELA_ONLY',
      statusLabel: STATUS_AR.CARTELA_ONLY,
      conflicts: [],
      defaultTargetName: c.name_ar,
      defaultTargetCode: c.color_code,
      canAddToCartela: false,
      canDeactivateEmpty: false,
    });
  }

  // كشف التعارضات الحالية داخل الخامة (نفس الاسم بكودين أو نفس الكود باسمين) مع مراعاة الصفوف الفعالة
  const activeRowsForConflict = rows.filter((r) => !(r.sourceKind === 'EMPTY_VARIANT' && r.variantActive === false));
  const byName = new Map<string, BulkColorRow[]>();
  const byCode = new Map<string, BulkColorRow[]>();
  for (const r of activeRowsForConflict) {
    const n = norm(r.defaultTargetName);
    const c = norm(r.defaultTargetCode);
    if (n) (byName.get(n) ?? byName.set(n, []).get(n)!).push(r);
    if (c) (byCode.get(c) ?? byCode.set(c, []).get(c)!).push(r);
  }
  let conflictRowCount = 0;
  for (const r of activeRowsForConflict) {
    const msgs: string[] = [];
    const n = norm(r.defaultTargetName);
    const c = norm(r.defaultTargetCode);
    if (n && c) {
      const sameNameDiffCode = (byName.get(n) ?? []).filter((o) => norm(o.defaultTargetCode) && norm(o.defaultTargetCode) !== c);
      const sameCodeDiffName = (byCode.get(c) ?? []).filter((o) => norm(o.defaultTargetName) && norm(o.defaultTargetName) !== n);
      for (const o of sameNameDiffCode) msgs.push(`نفس الاسم بكود مختلف (${o.defaultTargetCode})`);
      for (const o of sameCodeDiffName) msgs.push(`نفس الكود باسم مختلف (${o.defaultTargetName})`);
    }
    if (msgs.length) {
      r.conflicts = [...new Set(msgs)];
      conflictRowCount += 1;
      if (r.status !== 'MATCHED' || msgs.length) r.status = 'DIFFERS';
      r.statusLabel = STATUS_AR.DIFFERS;
    }
  }

  rows.sort((a, b) =>
    compareColorCodes(a.defaultTargetCode, b.defaultTargetCode, 'asc')
    || compareColorNames(a.defaultTargetName, b.defaultTargetName)
    || (b.stock?.rolls ?? 0) - (a.stock?.rolls ?? 0),
  );

  baseTable.rows = rows;
  baseTable.totals = {
    rows: rows.length,
    emptyRows: rows.filter((r) => r.isEmpty).length,
    sharedRows: rows.filter((r) => r.isShared).length,
    rolls: rows.reduce((s, r) => s + (r.stock?.rolls ?? 0), 0),
    meters: r3(rows.reduce((s, r) => s + (r.stock?.meters ?? 0), 0)),
    kg: r3(rows.reduce((s, r) => s + (r.stock?.kg ?? 0), 0)),
    reserved: rows.reduce((s, r) => s + (r.stock?.reserved ?? 0), 0),
    conflicts: conflictRowCount,
  };

  const ctx: InternalContext = { table: baseTable, rolls, variants, treeNodes, cartelaColors, curCartelaColors };
  baseTable.previewToken = computeFingerprint(ctx);
  return ctx;
}

export async function loadBulkColorTable(
  db: Db,
  companyId: string,
  cartelaId: string,
  chosenItemId?: string | null,
): Promise<BulkColorTableResult> {
  return (await loadInternalContext(db, companyId, cartelaId, chosenItemId)).table;
}

export async function loadBulkRowRolls(
  db: Db,
  companyId: string,
  cartelaId: string,
  rowKey: string,
  chosenItemId?: string | null,
): Promise<BulkRollDetail[]> {
  const ctx = await loadInternalContext(db, companyId, cartelaId, chosenItemId);
  if (!ctx.table.item.id) return [];
  const row = ctx.table.rows.find((r) => r.rowKey === rowKey);
  if (!row || !row.colorId) return [];
  return ctx.rolls
    .filter((r) => String(r.color_id) === row.colorId)
    .map((r) => ({
      id: String(r.id),
      barcode: String(r.barcode ?? ''),
      rollNo: r.roll_no ? String(r.roll_no) : null,
      lotNo: r.lot_no ? String(r.lot_no) : null,
      quantity: Number(r.length_m) || 0,
      unit: r.entry_basis === 'WEIGHT' ? 'kg' : 'm',
      actualWeightKg: r.actual_weight_kg != null ? Number(r.actual_weight_kg) : null,
      status: String(r.status ?? ''),
      warehouse: r.warehouse_name ? String(r.warehouse_name) : null,
      origName: r.orig_name ? String(r.orig_name) : null,
      origCode: r.orig_code ? String(r.orig_code) : null,
      sourceFile: r.source_file ? String(r.source_file) : null,
    }));
}

interface BulkPlan {
  ctx: InternalContext;
  itemId: string;
  updateStock: boolean;
  updateTree: boolean;
  preserveBarcodes: boolean;
  selectedCartelaIds: string[];
  rollAssign: Map<string, { name: string; code: string; sourceRow: BulkColorRow }>;
  changedRollIds: string[];
  deactivatedVariants: Array<{ id: string; colorId: string; label: string }>;
  reactivatedEmpty: Array<{ id: string }>;
  treeDeactivations: Array<{ l3Id: string; l4Id: string; oldName: string; oldCode: string }>;
  treeMoves: Array<{ l3Id: string; l4Id: string; oldName: string; oldCode: string; newName: string; newCode: string }>;
  treeCreates: Array<{ name: string; code: string }>;
  cartelaUpdates: Array<{
    cartelaColorId: string; cartelaId: string; serialNo: string; title: string;
    oldName: string; oldCode: string; oldBarcode: string; oldFabricColorId: string | null;
    newName: string; newCode: string; newBarcode: string;
  }>;
  cartelaAdditions: Array<{
    cartelaId: string; serialNo: string; title: string;
    nameAr: string; colorCode: string; previewBarcode: string;
  }>;
  excludedCartelas: Array<{ id: string; serialNo: string; title: string; approved: boolean }>;
  sharedIsolations: Array<{ rowKey: string; label: string; targetName: string; targetCode: string; otherItems: string[]; isGlobal: boolean; unlinkedCartelas: number }>;
  targetKeys: Array<{ name: string; code: string; isolateForce: boolean }>;
  conflicts: string[];
  remainingConflicts: string[];
  blockers: string[];
  warnings: string[];
  barcodes: string[];
  breakdown: { available: number; reserved: number; sold: number; externalMfg: number };
  totals: { changedRolls: number; meters: number; kg: number };
  hasAnyChange: boolean;
}

async function buildBulkPlan(
  db: Db,
  companyId: string,
  cartelaId: string,
  input: {
    chosenItemId?: string | null;
    rows: BulkEditRowInput[];
    targets?: BulkTargetsInput;
  },
): Promise<BulkPlan> {
  const ctx = await loadInternalContext(db, companyId, cartelaId, input.chosenItemId);
  if (ctx.table.ambiguousItems.length > 0) {
    throw new BulkColorError('يوجد أكثر من خامة تحمل الاسم والدسان نفسيهما — اختر الخامة الصحيحة قبل المتابعة', 'CONFLICT');
  }
  const itemId = ctx.table.item.id;
  if (!itemId) {
    throw new BulkColorError('الكارتيلة غير مرتبطة بخامة فعلية بالمخزون بعد — اربطها أولاً', 'VALIDATION');
  }

  const updateStock = input.targets?.stock !== false;
  const updateTree = input.targets?.tree !== false;
  const preserveBarcodes = input.targets?.regenerateBarcodes ? false : input.targets?.preserveBarcodes !== false;
  const linkedIds = new Set(ctx.table.linkedCartelas.map((c) => c.id));
  const rawSelected = Array.isArray(input.targets?.cartelaIds) ? input.targets!.cartelaIds! : [cartelaId];
  const selectedCartelaIds = [...new Set(rawSelected.filter((id) => linkedIds.has(id)))];
  const selectedSet = new Set(selectedCartelaIds);

  const rowMap = new Map(ctx.table.rows.map((r) => [r.rowKey, r]));
  const editByKey = new Map<string, BulkEditRowInput[]>();
  for (const er of input.rows) {
    if (!rowMap.has(er.rowKey)) throw new BulkColorError('صف غير موجود ضمن ألوان هذه الخامة', 'NOT_FOUND');
    (editByKey.get(er.rowKey) ?? editByKey.set(er.rowKey, []).get(er.rowKey)!).push(er);
  }

  const blockers: string[] = [];
  const warnings: string[] = [];
  const rollAssign = new Map<string, { name: string; code: string; sourceRow: BulkColorRow }>();
  const targetKeyMap = new Map<string, { name: string; code: string; isolateForce: boolean }>();
  const addTarget = (name: string, code: string, isolateForce = false) => {
    const k = keyOf(name, code);
    const prev = targetKeyMap.get(k);
    targetKeyMap.set(k, { name, code, isolateForce: Boolean(prev?.isolateForce || isolateForce) });
  };

  const deactivatedRowKeys = new Set<string>();
  const rowTarget = new Map<string, { name: string; code: string; addToCartela: boolean; isolateShared: boolean; changed: boolean }>();
  const transitionsByOldKey = new Map<string, { oldName: string; oldCode: string; newName: string; newCode: string; sourceRow: BulkColorRow }>();
  const sharedIsolations: BulkPlan['sharedIsolations'] = [];

  for (const row of ctx.table.rows) {
    const edits = editByKey.get(row.rowKey) ?? [];
    if (!edits.length) {
      rowTarget.set(row.rowKey, { name: row.defaultTargetName, code: row.defaultTargetCode, addToCartela: false, isolateShared: false, changed: false });
      continue;
    }

    const wholeEdit = edits.find((e) => !e.rollIds?.length);
    const splitEdits = edits.filter((e) => e.rollIds?.length);

    if (wholeEdit?.deactivateEmpty) {
      if (splitEdits.length) throw new BulkColorError(`لا يمكن تعطيل «${row.defaultTargetName} ${row.defaultTargetCode}» مع وجود تقسيم أتواب عليه`);
      if (!row.isEmpty) {
        blockers.push(`لا يمكن تعطيل «${row.defaultTargetName} ${row.defaultTargetCode}»: يوجد ${row.stock?.rolls ?? 0} توباً مرتبطاً`);
      } else if (row.cartela && !selectedSet.has(cartelaId)) {
        blockers.push(`لا يمكن تعطيل «${row.defaultTargetName} ${row.defaultTargetCode}» لارتباطه بالكارتيلة الحالية`);
      } else {
        deactivatedRowKeys.add(row.rowKey);
      }
      continue;
    }

    // تقسيم أتواب محددة (split)
    const splitRollIds = new Set<string>();
    for (const se of splitEdits) {
      const name = se.targetName.trim();
      const code = normalizeColorCode(se.targetCode);
      if (!name || !code) throw new BulkColorError('اسم اللون والكود مطلوبان لكل صف');
      const codeErr = validateColorCode(code);
      if (codeErr && (updateTree || selectedCartelaIds.length || se.addToCartela)) blockers.push(`كود غير صالح «${se.targetCode}»: ${codeErr}`);
      for (const rid of se.rollIds!) {
        const r = ctx.rolls.find((x) => x.id === rid && String(x.color_id) === row.colorId);
        if (!r) throw new BulkColorError('أحد الأتواب المحددة لا ينتمي لهذا اللون ضمن الخامة', 'NOT_FOUND');
        if (splitRollIds.has(rid)) throw new BulkColorError('توب مذكور في أكثر من صف');
        splitRollIds.add(rid);
        rollAssign.set(rid, { name, code, sourceRow: row });
      }
      const changed = normText(name) !== normText(row.defaultTargetName) || normCode(code) !== normCode(row.defaultTargetCode);
      addTarget(name, code, row.isShared && (changed || Boolean(se.isolateShared)));
      if (row.isShared && (changed || se.isolateShared)) {
        sharedIsolations.push({
          rowKey: row.rowKey, label: `${row.defaultTargetName} ${row.defaultTargetCode}`,
          targetName: name, targetCode: code,
          otherItems: row.sharing.otherItems.map((o) => `${o.name}${o.code ? ` (${o.code})` : ''}`),
          isGlobal: row.sharing.isGlobal,
          unlinkedCartelas: row.sharing.unlinkedCartelas,
        });
      }
    }

    if (wholeEdit) {
      const name = wholeEdit.targetName.trim();
      const code = normalizeColorCode(wholeEdit.targetCode);
      if (!name || !code) throw new BulkColorError('اسم اللون والكود مطلوبان لكل صف');
      const changed = normText(name) !== normText(row.defaultTargetName) || normCode(code) !== normCode(row.defaultTargetCode);
      const codeErr = validateColorCode(code);
      if (codeErr && (changed || wholeEdit.addToCartela) && (updateTree || selectedCartelaIds.length || wholeEdit.addToCartela)) {
        blockers.push(`كود غير صالح «${wholeEdit.targetCode}»: ${codeErr}`);
      }
      const forceIso = row.isShared && (changed || Boolean(wholeEdit.isolateShared));
      rowTarget.set(row.rowKey, { name, code, addToCartela: Boolean(wholeEdit.addToCartela), isolateShared: Boolean(wholeEdit.isolateShared), changed });
      if (row.colorId && (changed || forceIso)) {
        const remRolls = ctx.rolls.filter((x) => String(x.color_id) === row.colorId && !splitRollIds.has(x.id));
        for (const r of remRolls) rollAssign.set(r.id, { name, code, sourceRow: row });
      }
      if (changed || wholeEdit.addToCartela || forceIso) {
        addTarget(name, code, forceIso);
      }
      if (changed && !splitEdits.length) {
        transitionsByOldKey.set(keyOf(row.defaultTargetName, row.defaultTargetCode), {
          oldName: row.defaultTargetName, oldCode: row.defaultTargetCode, newName: name, newCode: code, sourceRow: row,
        });
      }
      if (forceIso && !sharedIsolations.some((si) => si.rowKey === row.rowKey)) {
        sharedIsolations.push({
          rowKey: row.rowKey, label: `${row.defaultTargetName} ${row.defaultTargetCode}`,
          targetName: name, targetCode: code,
          otherItems: row.sharing.otherItems.map((o) => `${o.name}${o.code ? ` (${o.code})` : ''}`),
          isGlobal: row.sharing.isGlobal,
          unlinkedCartelas: row.sharing.unlinkedCartelas,
        });
      }
    } else {
      rowTarget.set(row.rowKey, { name: row.defaultTargetName, code: row.defaultTargetCode, addToCartela: false, isolateShared: false, changed: false });
    }
  }

  // تقييم التعارضات على الحالة النهائية لجميع الأتواب والصفوف الفعالة معاً (فيصح التبديل الثنائي والدائري V1→V2→V3→V1)
  const finalKeys: Array<{ name: string; code: string; label: string }> = [];
  const touchedFinalKeys = new Set<string>();
  const changedRollIds: string[] = [];
  const breakdown = { available: 0, reserved: 0, sold: 0, externalMfg: 0 };
  const barcodes: string[] = [];
  let meters = 0, kg = 0;

  for (const r of ctx.rolls) {
    const a = rollAssign.get(r.id);
    const curName = String(r.cname ?? '').trim();
    const curCode = normalizeColorCode(String(r.ccode ?? '').trim());
    const name = a ? a.name : curName;
    const finalCode = a ? a.code : curCode;
    if (name && finalCode) finalKeys.push({ name, code: finalCode, label: `${name} / ${finalCode}` });
    if (a) {
      touchedFinalKeys.add(`${norm(name)}|${norm(finalCode)}`);
      const isDiff = normText(a.name) !== normText(r.cname) || normCode(a.code) !== normCode(r.ccode) || a.sourceRow.isShared;
      if (isDiff) {
        changedRollIds.push(r.id);
        barcodes.push(String(r.barcode ?? ''));
        const q = Number(r.length_m) || 0;
        if (r.entry_basis === 'WEIGHT') kg += q; else meters += q;
        if (r.status === 'AVAILABLE') breakdown.available += 1;
        else if (r.status === 'RESERVED') breakdown.reserved += 1;
        else if (r.status === 'SOLD') breakdown.sold += 1;
        else if (r.status === 'AT_EXTERNAL_JOB') breakdown.externalMfg += 1;
      }
    }
  }

  for (const row of ctx.table.rows) {
    if (deactivatedRowKeys.has(row.rowKey)) continue;
    if (row.sourceKind === 'EMPTY_VARIANT' && row.variantActive === false) continue;
    const rt = rowTarget.get(row.rowKey);
    if (!rt) continue;
    if (!row.stock?.rolls) {
      const fName = rt.name.trim();
      const fCode = normalizeColorCode(rt.code);
      if (fName && fCode) {
        finalKeys.push({ name: fName, code: fCode, label: `${fName} / ${fCode}` });
        if (rt.changed || rt.addToCartela) touchedFinalKeys.add(`${norm(fName)}|${norm(fCode)}`);
      }
    }
  }

  const cRes = conflictsOf(finalKeys, touchedFinalKeys);
  const conflicts = [...cRes.blocking];
  const remainingConflicts = [...cRes.other];

  // فحص عدم وجود تعريف لون معطّل غير مشترك مطابق لأي هدف جديد (لا إعادة استخدام تلقائية للمعطّل)
  for (const t of targetKeyMap.values()) {
    await resolveIsolatedColorForItem(db, {
      companyId,
      itemId,
      nameAr: t.name,
      colorCode: t.code,
      allowCreate: false,
      throwOnInactive: true,
      matchCodeAsCommercial: false,
    });
  }

  // خطة تعطيل المتغيرات الفارغة
  const deactivatedVariants: BulkPlan['deactivatedVariants'] = [];
  for (const row of ctx.table.rows) {
    if (!deactivatedRowKeys.has(row.rowKey) || !row.colorId) continue;
    const anyRolls = Number((await db.query(
      `SELECT count(*)::int AS n FROM fabric_rolls WHERE company_id=$1 AND item_id=$2 AND color_id=$3`,
      [companyId, itemId, row.colorId],
    )).rows[0]?.n ?? 0);
    if (anyRolls > 0) {
      blockers.push(`لا يمكن تعطيل «${row.defaultTargetName} ${row.defaultTargetCode}»: يوجد ${anyRolls} سجل توب (بما فيها غير الفعال)`);
      continue;
    }
    for (const vid of row.variantIds) {
      const vObj = ctx.variants.find((x) => x.id === vid);
      if (vObj?.is_active) deactivatedVariants.push({ id: vid, colorId: row.colorId, label: `${row.defaultTargetName} ${row.defaultTargetCode}` });
    }
  }

  // خطة الشجرة
  const treeMoves: BulkPlan['treeMoves'] = [];
  const treeDeactivations: BulkPlan['treeDeactivations'] = [];
  const treeCreates: BulkPlan['treeCreates'] = [];
  const finalTreeKeys = new Set<string>();
  const movedL4Ids = new Set<string>();
  if (updateTree && ctx.table.treeMatched && ctx.table.level2Id) {
    for (const row of ctx.table.rows) {
      if (!row.tree) continue;
      if (deactivatedRowKeys.has(row.rowKey)) {
        treeDeactivations.push({ l3Id: row.tree.l3Id, l4Id: row.tree.l4Id, oldName: row.tree.name, oldCode: row.tree.code });
        movedL4Ids.add(row.tree.l4Id);
        continue;
      }
      const rt = rowTarget.get(row.rowKey);
      if (rt && rt.changed) {
        treeMoves.push({
          l3Id: row.tree.l3Id, l4Id: row.tree.l4Id,
          oldName: row.tree.name, oldCode: row.tree.code,
          newName: rt.name, newCode: rt.code,
        });
        movedL4Ids.add(row.tree.l4Id);
        finalTreeKeys.add(keyOf(rt.name, rt.code));
      } else {
        finalTreeKeys.add(keyOf(row.tree.name, row.tree.code));
      }
    }
    // أي عقدة شجرة لم ترتبط بصف مباشرة لكن انتقال أحد الألوان يشملها
    for (const tn of ctx.treeNodes) {
      if (movedL4Ids.has(tn.l4Id)) continue;
      const tr = transitionsByOldKey.get(keyOf(tn.name, tn.code));
      if (tr) {
        treeMoves.push({ l3Id: tn.l3Id, l4Id: tn.l4Id, oldName: tn.name, oldCode: tn.code, newName: tr.newName, newCode: tr.newCode });
        movedL4Ids.add(tn.l4Id);
        finalTreeKeys.add(keyOf(tr.newName, tr.newCode));
      } else {
        finalTreeKeys.add(keyOf(tn.name, tn.code));
      }
    }
    // إنشاء عقد الشجرة للألوان التي ليست بالشجرة بعد عند التعديل أو إضافة لون للكارتيلة
    const queuedCreates = new Set<string>();
    for (const row of ctx.table.rows) {
      if (deactivatedRowKeys.has(row.rowKey)) continue;
      const rt = rowTarget.get(row.rowKey);
      if (!rt) continue;
      if (!row.tree && (rt.changed || rt.addToCartela) && row.sourceKind !== 'CARTELA_ONLY') {
        const fk = keyOf(rt.name, rt.code);
        if (!finalTreeKeys.has(fk) && !queuedCreates.has(fk)) {
          queuedCreates.add(fk);
          treeCreates.push({ name: rt.name, code: rt.code });
        }
      }
    }
    for (const se of input.rows.filter((x) => x.rollIds?.length)) {
      const code = normalizeColorCode(se.targetCode);
      const fk = keyOf(se.targetName, code);
      if (!finalTreeKeys.has(fk) && !queuedCreates.has(fk)) {
        queuedCreates.add(fk);
        treeCreates.push({ name: se.targetName.trim(), code });
      }
    }
  }

  // خطة الكارتيلات المرتبطة (المحدّدة فقط تُحدَّث؛ المستبعدة تتحول إلى NEW_DIFFERENCES)
  const cartelaUpdates: BulkPlan['cartelaUpdates'] = [];
  const cartelaAdditions: BulkPlan['cartelaAdditions'] = [];
  const excludedMap = new Map<string, { id: string; serialNo: string; title: string; approved: boolean }>();
  const finalCodesByCartela = new Map<string, Map<string, string>>(); // cartelaId -> Map<normCode, normName>
  const existingBarcodes = new Set(
    (await db.query(`SELECT upper(barcode_code) AS bc FROM cartela_label_colors WHERE company_id=$1`, [companyId])).rows.map((r) => String(r.bc)),
  );
  const pickPreviewBarcode = (serialNo: string, code: string): string => {
    const base = buildColorBarcodeCode(serialNo.trim(), code);
    if (!existingBarcodes.has(base.toUpperCase())) { existingBarcodes.add(base.toUpperCase()); return base; }
    for (let n = 2; n <= 999; n++) {
      const suffix = `-${n}`;
      const cand = (base.slice(0, 48 - suffix.length) + suffix).replace(/-+$/, '');
      if (!existingBarcodes.has(cand.toUpperCase())) { existingBarcodes.add(cand.toUpperCase()); return cand; }
    }
    return base;
  };

  for (const cc of ctx.cartelaColors) {
    const oldKey = keyOf(cc.name_ar, cc.color_code);
    const matchedRow = ctx.table.rows.find((r) => r.cartela?.id === cc.id);
    const tr = matchedRow && rowTarget.get(matchedRow.rowKey)?.changed
      ? { oldName: cc.name_ar, oldCode: cc.color_code, newName: rowTarget.get(matchedRow.rowKey)!.name, newCode: normalizeColorCode(rowTarget.get(matchedRow.rowKey)!.code) }
      : transitionsByOldKey.get(oldKey)
        ? { oldName: cc.name_ar, oldCode: cc.color_code, newName: transitionsByOldKey.get(oldKey)!.newName, newCode: normalizeColorCode(transitionsByOldKey.get(oldKey)!.newCode) }
        : null;
    const isSelected = selectedSet.has(cc.cartela_label_id);
    const finalName = tr && isSelected ? tr.newName : cc.name_ar;
    const finalCode = tr && isSelected ? tr.newCode : normalizeColorCode(cc.color_code);
    if (isSelected) {
      const cmap = finalCodesByCartela.get(cc.cartela_label_id) ?? new Map<string, string>();
      const prevName = cmap.get(finalCode);
      if (prevName !== undefined && normText(prevName) !== normText(finalName)) {
        conflicts.push(`تعارض داخل الكارتيلة ${cc.serial_no}: الكود ${finalCode} مكرر للونين «${prevName}» و«${finalName}»`);
      }
      cmap.set(finalCode, finalName);
      finalCodesByCartela.set(cc.cartela_label_id, cmap);
    }

    const rowForceIso = matchedRow ? Boolean(rowTarget.get(matchedRow.rowKey)?.isolateShared && matchedRow.isShared) : false;
    if (tr || rowForceIso) {
      if (isSelected) {
        const nextName = tr ? tr.newName : cc.name_ar;
        const nextCode = tr ? tr.newCode : normalizeColorCode(cc.color_code);
        const nextBarcode = preserveBarcodes
          ? cc.barcode_code
          : buildColorBarcodeCode(cc.serial_no.trim(), nextCode);
        cartelaUpdates.push({
          cartelaColorId: cc.id,
          cartelaId: cc.cartela_label_id,
          serialNo: cc.serial_no,
          title: cc.title,
          oldName: cc.name_ar,
          oldCode: cc.color_code,
          oldBarcode: cc.barcode_code,
          oldFabricColorId: cc.fabric_color_id,
          newName: nextName,
          newCode: nextCode,
          newBarcode: nextBarcode,
        });
      } else if (tr) {
        const info = ctx.table.linkedCartelas.find((l) => l.id === cc.cartela_label_id);
        excludedMap.set(cc.cartela_label_id, {
          id: cc.cartela_label_id, serialNo: cc.serial_no, title: cc.title, approved: Boolean(info?.approved),
        });
      }
    }
  }

  // إضافة الألوان الناقصة للكارتيلات المحددة ضمن نفس المعاملة الذرية
  for (const row of ctx.table.rows) {
    if (deactivatedRowKeys.has(row.rowKey)) continue;
    const rt = rowTarget.get(row.rowKey);
    if (!rt?.addToCartela) continue;
    const targetName = rt.name.trim();
    const targetCode = normalizeColorCode(rt.code);
    for (const cid of selectedCartelaIds) {
      const cInfo = ctx.table.linkedCartelas.find((l) => l.id === cid);
      if (!cInfo || !cInfo.serialNo.trim()) {
        blockers.push('تعذّر إضافة لون لكارتيلة بلا رقم تسلسلي');
        continue;
      }
      const cmap = finalCodesByCartela.get(cid) ?? new Map<string, string>();
      if (cmap.has(targetCode)) continue; // موجود بالفعل بعد التعديلات
      const codeErr = validateColorCode(targetCode);
      if (codeErr) { blockers.push(`لا يمكن إضافة «${targetName} ${targetCode}» للكارتيلة ${cInfo.serialNo}: ${codeErr}`); continue; }
      const previewBarcode = pickPreviewBarcode(cInfo.serialNo, targetCode);
      cmap.set(targetCode, targetName);
      finalCodesByCartela.set(cid, cmap);
      cartelaAdditions.push({
        cartelaId: cid, serialNo: cInfo.serialNo, title: cInfo.title,
        nameAr: targetName, colorCode: targetCode, previewBarcode,
      });
    }
  }

  const excludedCartelas = [...excludedMap.values()];
  if (excludedCartelas.length) {
    warnings.push(`الكارتيلات غير المحددة ستتحوّل إلى «تحتاج مراجعة»: ${excludedCartelas.map((c) => c.serialNo).join('، ')}`);
  }
  if (preserveBarcodes && (cartelaUpdates.length || changedRollIds.length)) {
    warnings.push('سيُحافَظ على جميع الباركودات المطبوعة للأتواب والكارتيلات كما هي دون إعادة توليد.');
  }
  if (sharedIsolations.length) {
    warnings.push(`سيُعزل ${sharedIsolations.length} لون مشترك تلقائياً لهذه الخامة فقط دون المساس بأي خامة أخرى.`);
  }
  if (breakdown.reserved > 0) {
    warnings.push(`${breakdown.reserved} توباً محجوزاً ضمن الأتواب المتأثرة: يبقى الحجز والوزن والأمتار كما هي دون تغيير.`);
  }

  const hasAnyChange =
    (updateStock && changedRollIds.length > 0)
    || deactivatedVariants.length > 0
    || (updateTree && (treeMoves.length > 0 || treeDeactivations.length > 0 || treeCreates.length > 0))
    || cartelaUpdates.length > 0
    || cartelaAdditions.length > 0;

  return {
    ctx,
    itemId,
    updateStock,
    updateTree,
    preserveBarcodes,
    selectedCartelaIds,
    rollAssign,
    changedRollIds,
    deactivatedVariants,
    reactivatedEmpty: [],
    treeDeactivations,
    treeMoves,
    treeCreates,
    cartelaUpdates,
    cartelaAdditions,
    excludedCartelas,
    sharedIsolations,
    targetKeys: [...targetKeyMap.values()],
    conflicts: [...new Set(conflicts)],
    remainingConflicts: [...new Set(remainingConflicts)],
    blockers: [...new Set(blockers)],
    warnings,
    barcodes,
    breakdown,
    totals: { changedRolls: changedRollIds.length, meters: r3(meters), kg: r3(kg) },
    hasAnyChange,
  };
}

function serializePreview(plan: BulkPlan) {
  return {
    ok: plan.conflicts.length === 0 && plan.blockers.length === 0 && plan.hasAnyChange,
    previewToken: plan.ctx.table.previewToken,
    item: plan.ctx.table.item,
    cartela: plan.ctx.table.cartela,
    preserveBarcodes: plan.preserveBarcodes,
    totals: plan.totals,
    breakdown: plan.breakdown,
    barcodes: plan.barcodes,
    totalBarcodes: plan.barcodes.length,
    sharedIsolations: plan.sharedIsolations,
    treeMoves: plan.treeMoves,
    treeDeactivations: plan.treeDeactivations,
    treeCreates: plan.treeCreates,
    variantDeactivations: plan.deactivatedVariants,
    cartelaUpdates: plan.cartelaUpdates,
    cartelaAdditions: plan.cartelaAdditions,
    excludedCartelas: plan.excludedCartelas,
    conflicts: plan.conflicts,
    remainingConflicts: plan.remainingConflicts,
    blockers: plan.blockers,
    warnings: plan.warnings,
    hasAnyChange: plan.hasAnyChange,
  };
}

export async function previewBulkColorCorrection(
  db: Db,
  companyId: string,
  cartelaId: string,
  input: { chosenItemId?: string | null; rows: BulkEditRowInput[]; targets?: BulkTargetsInput },
) {
  const plan = await buildBulkPlan(db, companyId, cartelaId, input);
  return serializePreview(plan);
}

export async function applyBulkColorCorrection(
  client: PoolClient,
  ctxMeta: { companyId: string; userId: string | null; cartelaId: string },
  input: {
    chosenItemId?: string | null;
    rows: BulkEditRowInput[];
    targets?: BulkTargetsInput;
    previewToken?: string | null;
    reason: string;
    requestKey: string;
  },
) {
  if (!input.reason?.trim() || input.reason.trim().length < 3) {
    throw new BulkColorError('سبب التصحيح مطلوب (3 أحرف على الأقل)', 'VALIDATION');
  }
  if (!input.requestKey?.trim()) {
    throw new BulkColorError('مفتاح الطلب مطلوب', 'VALIDATION');
  }

  const dup = await client.query<{ id: string; summary: unknown }>(
    `SELECT id, summary FROM taxonomy_operations WHERE company_id=$1 AND request_key=$2`,
    [ctxMeta.companyId, input.requestKey],
  );
  if (dup.rows.length) {
    return { operationId: dup.rows[0].id, duplicate: true, summary: dup.rows[0].summary };
  }

  const plan = await buildBulkPlan(client, ctxMeta.companyId, ctxMeta.cartelaId, input);
  if (input.previewToken && input.previewToken !== plan.ctx.table.previewToken) {
    throw new BulkColorError('تغيّرت البيانات بعد فتح المعاينة — أعد تحميل المعاينة قبل الاعتماد', 'STALE_PREVIEW');
  }
  if (plan.blockers.length) {
    throw new BulkColorError(`لا يمكن الاعتماد: ${plan.blockers.join('، ')}`, 'CONFLICT');
  }
  if (plan.conflicts.length) {
    throw new BulkColorError(`لا يمكن الاعتماد: تعارض في الحالة النهائية — ${plan.conflicts.join('، ')}`, 'CONFLICT');
  }
  if (!plan.hasAnyChange) {
    throw new BulkColorError('لا يوجد تغيير فعلي للتنفيذ', 'VALIDATION');
  }

  // أقفال استشارية مرتبة لتفادي deadlock عند التزامن
  await acquireTaxonomyLock(client, `bulk-item|${ctxMeta.companyId}|${plan.itemId}`);
  const sortedTargets = [...plan.targetKeys].sort((a, b) => keyOf(a.name, a.code).localeCompare(keyOf(b.name, b.code)));
  const colorOf = new Map<string, string>();
  const isolatedColorIds: string[] = [];
  for (const t of sortedTargets) {
    const resolved = await resolveIsolatedColorForItem(client, {
      companyId: ctxMeta.companyId,
      itemId: plan.itemId,
      nameAr: t.name,
      colorCode: t.code,
      allowCreate: true,
      throwOnInactive: true,
      matchCodeAsCommercial: false,
    });
    colorOf.set(keyOf(t.name, t.code), resolved.id!);
    if (resolved.created) isolatedColorIds.push(resolved.id!);
  }

  const opId = await logOperation(
    client as never,
    ctxMeta.companyId,
    'BULK_COLOR_CORRECTION',
    input.requestKey,
    `${input.reason.trim()} (كارتيلة ${plan.ctx.table.cartela.serialNo})`,
    ctxMeta.userId,
  );

  let movedRolls = 0;
  let treeUpdated = 0;
  let cartelaUpdated = 0;
  let cartelaAdded = 0;
  let variantsDeactivated = 0;
  const cartelaChangesLog: Array<{ id: string; before: Record<string, unknown>; after: Record<string, unknown> }> = [];
  const addedCartelaColorIds: Array<{ id: string; cartelaId: string; colorCode: string; nameAr: string; barcodeCode: string; fabricColorId: string | null }> = [];
  const variantChangesLog: Array<{ id: string; before: { is_active: boolean }; after: { is_active: boolean } }> = [];
  const createdCategoryIds: string[] = [];
  const catLogMap = new Map<string, { before: Record<string, unknown>; after: Record<string, unknown> }>();
  const mergeCatLog = (id: string, beforePatch: Record<string, unknown>, afterPatch: Record<string, unknown>) => {
    const existing = catLogMap.get(id) ?? { before: {}, after: {} };
    for (const [k, v] of Object.entries(beforePatch)) if (!(k in existing.before)) existing.before[k] = v;
    for (const [k, v] of Object.entries(afterPatch)) existing.after[k] = v;
    catLogMap.set(id, existing);
  };

  const movedFromColorIds = new Set<string>();

  await withScopedBulkGuard(client, async () => {
    // 1) إعادة ربط الأتواب مع حفظ لقطة الفواتير التاريخية (بلا أي تغيير على الباركود أو الكميات أو التكلفة أو الحجوزات)
    if (plan.updateStock && plan.changedRollIds.length > 0) {
      await snapshotHistoricalInvoiceLinesForRolls(client, ctxMeta.companyId, plan.changedRollIds);
      const locked = await client.query<{ id: string; barcode: string; item_id: string; color_id: string; variant_id: string | null }>(
        `SELECT id, barcode, item_id, color_id, variant_id FROM fabric_rolls WHERE company_id=$1 AND id = ANY($2::uuid[]) FOR UPDATE`,
        [ctxMeta.companyId, plan.changedRollIds],
      );
      const vCache = new Map<string, string>();
      for (const x of locked.rows) {
        const a = plan.rollAssign.get(x.id);
        if (!a) continue;
        const targetColorId = colorOf.get(keyOf(a.name, a.code));
        if (!targetColorId || targetColorId === x.color_id) continue;
        if (x.color_id) movedFromColorIds.add(String(x.color_id));
        if (!vCache.has(targetColorId)) {
          vCache.set(targetColorId, await ensureVariant(client as never, ctxMeta.companyId, plan.itemId, targetColorId));
        }
        const variantId = vCache.get(targetColorId)!;
        await client.query(
          `INSERT INTO taxonomy_operation_rolls(operation_id,roll_id,barcode,before_item_id,before_color_id,before_variant_id,after_item_id,after_color_id,after_variant_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [opId, x.id, x.barcode, x.item_id, x.color_id, x.variant_id, plan.itemId, targetColorId, variantId],
        );
        await client.query(
          `UPDATE fabric_rolls SET color_id=$1, variant_id=$2, updated_at=now() WHERE id=$3 AND company_id=$4`,
          [targetColorId, variantId, x.id, ctxMeta.companyId],
        );
        movedRolls += 1;
      }
    }

    // 2) تحديث الكارتيلات المحددة بمرحلتين (لتفادي تعارض الكود أثناء التبديل الثنائي/الدائري) مع الحفاظ على الباركود المطبوع افتراضياً
    if (plan.cartelaUpdates.length) {
      const ccIds = plan.cartelaUpdates.map((c) => c.cartelaColorId);
      await client.query(`SELECT id FROM cartela_label_colors WHERE company_id=$1 AND id = ANY($2::uuid[]) FOR UPDATE`, [ctxMeta.companyId, ccIds]);
      for (const cc of plan.cartelaUpdates) {
        await client.query(
          `UPDATE cartela_label_colors SET color_code=$3, updated_at=now() WHERE id=$1 AND company_id=$2`,
          [cc.cartelaColorId, ctxMeta.companyId, `__SW_${randomUUID().slice(0, 12)}__`],
        );
        if (!plan.preserveBarcodes && cc.newBarcode !== cc.oldBarcode) {
          await client.query(
            `UPDATE cartela_label_colors SET barcode_code=$3 WHERE id=$1 AND company_id=$2`,
            [cc.cartelaColorId, ctxMeta.companyId, `__UBC_${randomUUID().slice(0, 12)}__`],
          );
        }
      }
      for (const cc of plan.cartelaUpdates) {
        const nextColorId = colorOf.get(keyOf(cc.newName, cc.newCode)) ?? cc.oldFabricColorId;
        try {
          await client.query(
            `UPDATE cartela_label_colors
                SET name_ar=$3, color_code=$4, barcode_code=$5,
                    fabric_color_id=COALESCE($6::uuid, fabric_color_id), updated_at=now()
              WHERE id=$1 AND company_id=$2`,
            [cc.cartelaColorId, ctxMeta.companyId, cc.newName, cc.newCode, cc.newBarcode, nextColorId],
          );
        } catch (e: unknown) {
          if ((e as { code?: string }).code === '23505') {
            throw new BulkColorError(`تعارض عند تحديث الكارتيلة «${cc.serialNo}»: الكود أو الباركود مستخدم مسبقاً — أُلغيت العملية بالكامل`, 'CONFLICT');
          }
          throw e;
        }
        cartelaChangesLog.push({
          id: cc.cartelaColorId,
          before: { name_ar: cc.oldName, color_code: cc.oldCode, barcode_code: cc.oldBarcode, fabric_color_id: cc.oldFabricColorId },
          after: { name_ar: cc.newName, color_code: cc.newCode, barcode_code: cc.newBarcode, fabric_color_id: nextColorId },
        });
        cartelaUpdated += 1;
      }
      const leftoverCc = await client.query(
        `SELECT 1 FROM cartela_label_colors WHERE company_id=$1 AND (color_code LIKE '__SW_%' OR barcode_code LIKE '__UBC_%') LIMIT 1`,
        [ctxMeta.companyId],
      );
      if (leftoverCc.rows.length) throw new BulkColorError('خطأ داخلي: بقي كود مؤقت بالكارتيلة — أُلغيت العملية بالكامل', 'CONFLICT');
    }

    // 3) إضافة الألوان الناقصة للكارتيلات المحددة بباركود فريد في نفس المعاملة الذرية
    for (const add of plan.cartelaAdditions) {
      const existsCode = await client.query(
        `SELECT 1 FROM cartela_label_colors WHERE company_id=$1 AND cartela_label_id=$2 AND upper(btrim(color_code))=upper(btrim($3)) LIMIT 1`,
        [ctxMeta.companyId, add.cartelaId, add.colorCode],
      );
      if (existsCode.rows.length) continue;
      const colorNo = await allocateNextColorNo(client, add.cartelaId);
      const barcodeCode = await allocateUniqueColorBarcode(client, ctxMeta.companyId, add.serialNo.trim(), add.colorCode);
      const fcId = colorOf.get(keyOf(add.nameAr, add.colorCode)) ?? null;
      const ins = await client.query<{ id: string }>(
        `INSERT INTO cartela_label_colors (company_id, cartela_label_id, color_no, color_code, barcode_code, name_ar, name_tr, notes, image_url, fabric_color_id, sort_order)
         VALUES ($1,$2,$3,$4,$5,$6,'',NULL,NULL,$7,$3) RETURNING id`,
        [ctxMeta.companyId, add.cartelaId, colorNo, add.colorCode, barcodeCode, add.nameAr, fcId],
      );
      addedCartelaColorIds.push({
        id: ins.rows[0].id, cartelaId: add.cartelaId, colorCode: add.colorCode, nameAr: add.nameAr, barcodeCode, fabricColorId: fcId,
      });
      cartelaAdded += 1;
    }

    // 4) تحديث شجرة التصنيفات (مرحلتان لتفادي تعارض الأكواد أثناء التبديل، وتعطيل الفارغ المتعارض بأمان)
    if (plan.updateTree && plan.ctx.table.level2Id) {
      const l2Id = plan.ctx.table.level2Id;
      const affectedL4Ids = [...new Set([...plan.treeMoves.map((t) => t.l4Id), ...plan.treeDeactivations.map((t) => t.l4Id)])];
      if (affectedL4Ids.length) {
        await client.query(`SELECT id FROM fabric_categories WHERE company_id=$1 AND id = ANY($2::uuid[]) FOR UPDATE`, [ctxMeta.companyId, affectedL4Ids]);
      }

      // مرحلة 1: إخلاء أكواد جميع العقد المعدَّلة/المعطَّلة
      for (const td of plan.treeDeactivations) {
        await client.query(`UPDATE fabric_categories SET is_active=false, updated_at=now() WHERE id=$1 AND company_id=$2`, [td.l4Id, ctxMeta.companyId]);
        mergeCatLog(td.l4Id, { is_active: true }, { is_active: false });
        treeUpdated += 1;
      }

      const activeL3Children = new Map<string, string[]>();
      const movedL4Set = new Set(plan.treeMoves.map((m) => m.l4Id));
      const deactivatedL4Set = new Set(plan.treeDeactivations.map((d) => d.l4Id));
      for (const tn of plan.ctx.treeNodes) {
        if (deactivatedL4Set.has(tn.l4Id)) continue;
        (activeL3Children.get(tn.l3Id) ?? activeL3Children.set(tn.l3Id, []).get(tn.l3Id)!).push(tn.l4Id);
      }

      const moveL4Temp = plan.treeMoves.filter((m) => normText(m.oldCode) !== normText(m.newCode));
      for (const m of moveL4Temp) {
        await client.query(`UPDATE fabric_categories SET code=$3, updated_at=now() WHERE id=$1 AND company_id=$2`, [m.l4Id, ctxMeta.companyId, `__SW_${randomUUID().slice(0, 12)}__`]);
      }

      // مرحلة 2: تعيين الأكواد والأسماء النهائية
      const renameL3Map = new Map<string, { oldName: string; newName: string }>();
      const rehomedMoves: BulkPlan['treeMoves'] = [];
      for (const m of plan.treeMoves) {
        const nameChanged = normText(m.oldName) !== normText(m.newName);
        if (!nameChanged) {
          await client.query(`UPDATE fabric_categories SET code=$3, updated_at=now() WHERE id=$1 AND company_id=$2`, [m.l4Id, ctxMeta.companyId, m.newCode]);
          mergeCatLog(m.l4Id, { code: m.oldCode }, { code: m.newCode });
          treeUpdated += 1;
          continue;
        }
        const kids = activeL3Children.get(m.l3Id) ?? [];
        const allKidsSameTargetName = kids.every((kid) => {
          if (!movedL4Set.has(kid)) return false;
          const km = plan.treeMoves.find((x) => x.l4Id === kid);
          return km && normText(km.newName) === normText(m.newName);
        });
        const existingTargetL3 = (await client.query<{ id: string }>(
          `SELECT id FROM fabric_categories WHERE company_id=$1 AND parent_id=$2 AND is_active=true AND id<>$3 AND lower(btrim(name))=lower(btrim($4)) LIMIT 1`,
          [ctxMeta.companyId, l2Id, m.l3Id, m.newName],
        )).rows[0];
        if (allKidsSameTargetName && !existingTargetL3) {
          await client.query(`UPDATE fabric_categories SET code=$3, updated_at=now() WHERE id=$1 AND company_id=$2`, [m.l4Id, ctxMeta.companyId, m.newCode]);
          mergeCatLog(m.l4Id, { code: m.oldCode }, { code: m.newCode });
          renameL3Map.set(m.l3Id, { oldName: m.oldName, newName: m.newName });
          treeUpdated += 1;
        } else {
          // إعادة تسكين عبر تعطيل العقدة القديمة وإنشاء الجديدة تحت عقدة اللون الصحيح (بلا تغيير parent_id غير مسجل بالتراجع)
          await client.query(`UPDATE fabric_categories SET code=$3, is_active=false, updated_at=now() WHERE id=$1 AND company_id=$2`, [m.l4Id, ctxMeta.companyId, m.oldCode]);
          mergeCatLog(m.l4Id, { is_active: true }, { is_active: false });
          rehomedMoves.push(m);
        }
      }

      // تحديث أسماء l3 بمرحلتين لتفادي تصادم الأسماء أثناء تبديل الأسماء بين عقدتين
      if (renameL3Map.size > 1) {
        for (const [l3Id] of renameL3Map) {
          await client.query(`UPDATE fabric_categories SET name=$3, updated_at=now() WHERE id=$1 AND company_id=$2`, [l3Id, ctxMeta.companyId, `__SN_${randomUUID().slice(0, 12)}__`]);
        }
      }
      for (const [l3Id, rn] of renameL3Map) {
        await client.query(`UPDATE fabric_categories SET name=$3, updated_at=now() WHERE id=$1 AND company_id=$2`, [l3Id, ctxMeta.companyId, rn.newName]);
        mergeCatLog(l3Id, { name: rn.oldName }, { name: rn.newName });
      }

      // ضمان/إنشاء العقد الجديدة للـ rehomed و treeCreates
      const ensureTreeNode = async (colorName: string, colorCode: string) => {
        let l3 = (await client.query<{ id: string }>(
          `SELECT id FROM fabric_categories WHERE company_id=$1 AND parent_id=$2 AND is_active=true AND lower(btrim(name))=lower(btrim($3)) LIMIT 1`,
          [ctxMeta.companyId, l2Id, colorName],
        )).rows[0];
        if (!l3) {
          const ins3 = await client.query<{ id: string }>(
            `INSERT INTO fabric_categories(company_id, parent_id, code, name, is_active, fabric_stage) VALUES ($1,$2,$3,$3,true,'FINISHED') RETURNING id`,
            [ctxMeta.companyId, l2Id, colorName],
          );
          l3 = ins3.rows[0];
          createdCategoryIds.push(l3.id);
        }
        const l4 = (await client.query<{ id: string }>(
          `SELECT id FROM fabric_categories WHERE company_id=$1 AND parent_id=$2 AND is_active=true AND lower(btrim(code))=lower(btrim($3)) LIMIT 1`,
          [ctxMeta.companyId, l3.id, colorCode],
        )).rows[0];
        if (!l4) {
          const ins4 = await client.query<{ id: string }>(
            `INSERT INTO fabric_categories(company_id, parent_id, code, name, is_active, fabric_stage) VALUES ($1,$2,$3,$3,true,'FINISHED') RETURNING id`,
            [ctxMeta.companyId, l3.id, colorCode],
          );
          createdCategoryIds.push(ins4.rows[0].id);
          treeUpdated += 1;
        }
      };

      for (const rm of rehomedMoves) await ensureTreeNode(rm.newName, rm.newCode);
      for (const tc of plan.treeCreates) await ensureTreeNode(tc.name, tc.code);

      // تعطيل عقد l3 التي لم يعد تحتها أي l4 فعّال
      const checkL3Ids = [...new Set([...plan.treeDeactivations.map((d) => d.l3Id), ...rehomedMoves.map((m) => m.l3Id)])];
      for (const l3Id of checkL3Ids) {
        const rem = await client.query(`SELECT 1 FROM fabric_categories WHERE company_id=$1 AND parent_id=$2 AND is_active=true LIMIT 1`, [ctxMeta.companyId, l3Id]);
        if (!rem.rows.length) {
          await client.query(`UPDATE fabric_categories SET is_active=false, updated_at=now() WHERE id=$1 AND company_id=$2 AND is_active=true`, [l3Id, ctxMeta.companyId]);
          mergeCatLog(l3Id, { is_active: true }, { is_active: false });
        }
      }

      const leftoverTree = await client.query(
        `SELECT 1 FROM fabric_categories WHERE company_id=$1 AND (code LIKE '__SW_%' OR name LIKE '__SN_%') LIMIT 1`,
        [ctxMeta.companyId],
      );
      if (leftoverTree.rows.length) throw new BulkColorError('خطأ داخلي: بقي كود مؤقت بالشجرة — أُلغيت العملية بالكامل', 'CONFLICT');

      for (const [catId, pair] of catLogMap) {
        await logChange(client as never, opId, 'category', catId, pair.before, pair.after);
      }
    }

    // 5) تعطيل المتغيرات الفارغة المحددة فقط بعد التأكد من عدم بقاء أي توب أو كارتيلة مرتبطة
    const loggedVariantIds = new Set<string>();
    for (const dv of plan.deactivatedVariants) {
      const leftUse = Number((await client.query<{ n: string }>(
        `SELECT (
           (SELECT count(*) FROM fabric_rolls WHERE company_id=$1 AND item_id=$2 AND color_id=$3)
           + (SELECT count(*) FROM cartela_label_colors c JOIN cartela_labels cl ON cl.id=c.cartela_label_id AND cl.company_id=c.company_id
               WHERE c.company_id=$1 AND cl.fabric_item_id=$2 AND c.fabric_color_id=$3)
         )::text AS n`,
        [ctxMeta.companyId, plan.itemId, dv.colorId],
      )).rows[0]?.n ?? '0');
      if (leftUse > 0) {
        throw new BulkColorError(`لا يمكن تعطيل «${dv.label}»: ما زال مرتبطاً بسجلات فعّالة`, 'CONFLICT');
      }
      await client.query(`UPDATE fabric_item_variants SET is_active=false, updated_at=now() WHERE id=$1 AND company_id=$2 AND is_active=true`, [dv.id, ctxMeta.companyId]);
      variantChangesLog.push({ id: dv.id, before: { is_active: true }, after: { is_active: false } });
      loggedVariantIds.add(dv.id);
      variantsDeactivated += 1;
    }

    // 5b) تعطيل تلقائي آمن للمتغيرات التي أُفرغت بسبب عزل/نقل أتوابها في هذه العملية (لتفادي بقاء تعارض وهمي 0 توب بعد العزل!)
    for (const oldColorId of movedFromColorIds) {
      const leftUse = Number((await client.query<{ n: string }>(
        `SELECT (
           (SELECT count(*) FROM fabric_rolls WHERE company_id=$1 AND item_id=$2 AND color_id=$3)
           + (SELECT count(*) FROM cartela_label_colors c JOIN cartela_labels cl ON cl.id=c.cartela_label_id AND cl.company_id=c.company_id
               WHERE c.company_id=$1 AND cl.fabric_item_id=$2 AND c.fabric_color_id=$3)
         )::text AS n`,
        [ctxMeta.companyId, plan.itemId, oldColorId],
      )).rows[0]?.n ?? '0');
      if (leftUse > 0) continue;
      const oldVars = (await client.query<{ id: string }>(
        `SELECT id FROM fabric_item_variants WHERE company_id=$1 AND item_id=$2 AND color_id=$3 AND is_active=true FOR UPDATE`,
        [ctxMeta.companyId, plan.itemId, oldColorId],
      )).rows;
      for (const ov of oldVars) {
        if (loggedVariantIds.has(ov.id)) continue;
        await client.query(`UPDATE fabric_item_variants SET is_active=false, updated_at=now() WHERE id=$1 AND company_id=$2`, [ov.id, ctxMeta.companyId]);
        variantChangesLog.push({ id: ov.id, before: { is_active: true }, after: { is_active: false } });
        loggedVariantIds.add(ov.id);
        variantsDeactivated += 1;
      }
    }

    // 6) الكارتيلات المرتبطة غير المحددة تتحوّل إلى غير معتمدة لتظهر أنها «تحتاج مراجعة»
    for (const ex of plan.excludedCartelas) {
      await client.query(
        `UPDATE cartela_stock_reviews SET approved=false WHERE company_id=$1 AND cartela_id=$2`,
        [ctxMeta.companyId, ex.id],
      );
    }
  });

  const summary = {
    itemId: plan.itemId,
    cartelaId: ctxMeta.cartelaId,
    rolls: movedRolls,
    meters: plan.totals.meters,
    kg: plan.totals.kg,
    treeNodesUpdated: treeUpdated,
    cartelaColorsUpdated: cartelaUpdated,
    cartelaColorsAdded: cartelaAdded,
    variantsDeactivated,
    preservedBarcodes: plan.preserveBarcodes ? cartelaUpdated : 0,
    isolatedColorsCount: isolatedColorIds.length,
    isolatedColors: plan.sharedIsolations,
    excludedCartelas: plan.excludedCartelas.map((c) => c.serialNo),
    excludedCartelaPrevApproved: plan.excludedCartelas.map((c) => ({ cartelaId: c.id, approved: c.approved })),
    cartelaChanges: cartelaChangesLog,
    addedCartelaColorIds,
    variantChanges: variantChangesLog,
    createdCategoryIds,
  };

  await client.query(`UPDATE taxonomy_operations SET summary=$2::jsonb WHERE id=$1`, [opId, JSON.stringify(summary)]);

  await client.query(
    `INSERT INTO cartela_reconcile_actions(company_id,cartela_id,action,color_key,reason,user_id,before_state,after_state,taxonomy_operation_id,status)
     VALUES ($1,$2,'BULK_COLOR_CORRECTION','BULK',$3,$4,$5::jsonb,$6::jsonb,$7,'APPLIED')`,
    [
      ctxMeta.companyId,
      ctxMeta.cartelaId,
      input.reason.trim(),
      ctxMeta.userId,
      JSON.stringify({ previewToken: plan.ctx.table.previewToken, rolls: movedRolls, isolated: plan.sharedIsolations.length }),
      JSON.stringify(summary),
      opId,
    ],
  );

  await insertAuditLog(client as never, {
    companyId: ctxMeta.companyId,
    userId: ctxMeta.userId,
    action: 'CARTELA_BULK_COLOR_CORRECTION',
    entityType: 'cartela_label',
    entityId: ctxMeta.cartelaId,
    details: { operationId: opId, itemId: plan.itemId, rolls: movedRolls, treeUpdated, cartelaUpdated, cartelaAdded, variantsDeactivated },
  });

  return { operationId: opId, duplicate: false, summary };
}
