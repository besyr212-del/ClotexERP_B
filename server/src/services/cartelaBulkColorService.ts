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
import {
  computeItemAuditFingerprint,
  getLatestApprovedDecisionsByItem,
  snapshotNonTargetState,
  type ApprovedDecisionRecord,
} from './taxonomyApprovedDecisions.js';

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

export interface BulkItemOriginals {
  hasSource: boolean;
  hasConflictingSources: boolean;
  names: string[];
  codes: string[];
  entries: BulkOriginalEntry[];
}

export interface BulkItemPatchInput {
  name?: string | null;
  code?: string | null;
  designNo?: string | null;
}

export const MANUAL_TAXONOMY_OP_TYPES = [
  'EDIT_COLOR',
  'EDIT_ITEM',
  'MERGE_COLOR',
  'MERGE_ITEM',
  'MOVE_ROLLS',
  'DECISION_COLOR',
  'COLOR_TABLE',
  'MANUAL_EDIT',
  'TREE_EDIT_DETACH',
  'IMPORT_AUDIT_BULK_CORRECTION',
  'BULK_COLOR_CORRECTION',
] as const;

export const BULK_MANUAL_CORRECTION_OP_TYPES = new Set<string>([
  'IMPORT_AUDIT_BULK_CORRECTION',
  'BULK_COLOR_CORRECTION',
]);

export interface ManualCorrectionInfo {
  opId: string;
  opType: string;
  at: string;
  userName: string;
  reason: string;
  beforeKeys?: string[];
  afterColorId?: string | null;
  displayOnly?: boolean;
}

const NON_MANUAL_IF_TREE_MATCHES_ORIGIN = new Set<string>(['TREE_EDIT_DETACH', 'EDIT_COLOR']);

type RawColorOpRow = {
  color_id: string;
  op_id: string;
  op_type: string;
  created_at: string;
  reason: string;
  user_name: string;
  before_name: string | null;
  before_code: string | null;
  after_name: string | null;
  after_code: string | null;
};

/**
 * تحميل عمليات تصنيف الألوان APPLIED مع تتبع سلسلة before_data لعمليات EDIT_COLOR
 * (مثل: بيج V1 -> بيج V1ü -> رصاصي فاتح V1) حتى تُعرَف القيمة الأصلية قبل الحادثة بدقة.
 */
export async function loadManualColorOpsMap(
  db: Db,
  companyId: string,
  colorIds?: string[] | null,
  afterTimestamp?: string | null,
): Promise<Map<string, ManualCorrectionInfo[]>> {
  const map = new Map<string, ManualCorrectionInfo[]>();
  if (colorIds && colorIds.length === 0) return map;
  const manualTypes = [...MANUAL_TAXONOMY_OP_TYPES];
  const params: unknown[] = [companyId, manualTypes];
  let cond = '';
  if (colorIds) {
    params.push(colorIds);
    cond += ` AND ch.entity_id = ANY($${params.length}::uuid[])`;
  }
  const res = await db.query<RawColorOpRow>(
    `SELECT ch.entity_id::text AS color_id,
            o.id::text AS op_id,
            o.op_type,
            o.created_at::text AS created_at,
            COALESCE(o.reason, '') AS reason,
            COALESCE(NULLIF(btrim(u.full_name), ''), u.username, '') AS user_name,
            ch.before_data->>'name_ar' AS before_name,
            ch.before_data->>'color_code' AS before_code,
            ch.after_data->>'name_ar' AS after_name,
            ch.after_data->>'color_code' AS after_code
       FROM taxonomy_operation_changes ch
       JOIN taxonomy_operations o ON o.id = ch.operation_id
       LEFT JOIN users u ON u.id = o.user_id
      WHERE o.company_id = $1
        AND o.status = 'APPLIED'
        AND o.op_type = ANY($2::text[])
        AND COALESCE((o.summary->>'isAutomatedBatch')::boolean, false) = false
        AND ch.entity_type = 'color'${cond}
      ORDER BY ch.entity_id, o.created_at ASC`,
    params,
  );

  // لكل (color_id، op_type) نحتفظ بأحدث عملية، مع بناء سلسلة beforeKeys لعمليات EDIT_COLOR
  const byColor = new Map<string, RawColorOpRow[]>();
  for (const row of res.rows) {
    const arr = byColor.get(row.color_id) ?? [];
    arr.push(row);
    byColor.set(row.color_id, arr);
  }

  for (const [colorId, rows] of byColor.entries()) {
    // تتبّع سلسلة EDIT_COLOR: إذا سبقت عملية بعدُها = قبلُ عملية أحدث، نُضمّن قبلَها في السلسلة
    const editRows = rows.filter((r) => r.op_type === 'EDIT_COLOR');
    const beforeKeysByOp = new Map<string, string[]>();
    let lastKnownCode = '';
    const prevChainByAfter = new Map<string, Set<string>>();
    for (const r of editRows) {
      const bName = String(r.before_name ?? '').trim();
      const bCode = String(r.before_code ?? '').trim() || lastKnownCode;
      const aName = String(r.after_name ?? '').trim();
      const aCode = String(r.after_code ?? '').trim() || bCode;
      const set = new Set<string>();
      const bKey = bName && bCode ? keyOf(bName, bCode) : '';
      if (bKey) {
        set.add(bKey);
        const prior = prevChainByAfter.get(bKey);
        if (prior) for (const pk of prior) set.add(pk);
      }
      // أيضاً نحفظ أي سلسلة مطابقة بالاسم وحده إن لم يتوفر كود في before_data
      if (bName && !bCode) {
        set.add(`${normText(bName)}|`);
      }
      beforeKeysByOp.set(r.op_id, [...set]);
      const aKey = aName && aCode ? keyOf(aName, aCode) : '';
      if (aKey) prevChainByAfter.set(aKey, new Set(set));
      if (aCode) lastKnownCode = aCode;
    }

    const latestByType = new Map<string, ManualCorrectionInfo>();
    const afterMs = afterTimestamp ? Date.parse(afterTimestamp) : NaN;
    for (const r of rows) {
      if (Number.isFinite(afterMs) && Date.parse(r.created_at) <= afterMs) continue;
      latestByType.set(r.op_type, {
        opId: r.op_id,
        opType: r.op_type,
        at: r.created_at,
        userName: r.user_name,
        reason: r.reason,
        beforeKeys: beforeKeysByOp.get(r.op_id),
      });
    }
    const list = [...latestByType.values()];
    if (list.length) map.set(colorId, list);
  }
  return map;
}

/**
 * تحميل عمليات تصنيف الأتواب APPLIED (بما فيها القرارات اليدوية المؤكدة بـ 0 توب منقول)
 * مع استبعاد قرارات الدفعة الآلية (`isAutomatedBatch = true`).
 */
export async function loadManualRollOpsMap(
  db: Db,
  companyId: string,
  rollIds?: string[] | null,
  afterTimestamp?: string | null,
): Promise<Map<string, ManualCorrectionInfo[]>> {
  const map = new Map<string, ManualCorrectionInfo[]>();
  if (rollIds && rollIds.length === 0) return map;
  const manualTypes = [...MANUAL_TAXONOMY_OP_TYPES];
  const params: unknown[] = [companyId, manualTypes];
  let rollCond1 = '';
  let rollCond2 = '';
  if (rollIds) {
    params.push(rollIds);
    const pIdx = params.length;
    rollCond1 = ` AND tor.roll_id = ANY($${pIdx}::uuid[])`;
    rollCond2 = ` AND r.id = ANY($${pIdx}::uuid[])`;
  }
  let afterCond = '';
  if (afterTimestamp) {
    params.push(afterTimestamp);
    afterCond = ` AND o.created_at > $${params.length}::timestamptz`;
  }
  const res = await db.query<{
    roll_id: string;
    op_id: string;
    op_type: string;
    created_at: string;
    reason: string;
    user_name: string;
    after_color_id: string | null;
  }>(
    `SELECT DISTINCT ON (t.roll_id, t.op_type)
            t.roll_id,
            t.op_id,
            t.op_type,
            t.created_at,
            t.reason,
            t.user_name,
            t.after_color_id
       FROM (
         SELECT tor.roll_id::text AS roll_id,
                o.id::text AS op_id,
                o.op_type,
                o.created_at::text AS created_at,
                o.created_at AS created_at_ts,
                COALESCE(o.reason, '') AS reason,
                COALESCE(NULLIF(btrim(u.full_name), ''), u.username, '') AS user_name,
                tor.after_color_id::text AS after_color_id
           FROM taxonomy_operation_rolls tor
           JOIN taxonomy_operations o ON o.id = tor.operation_id
           JOIN fabric_rolls r ON r.id = tor.roll_id AND r.company_id = o.company_id
           LEFT JOIN users u ON u.id = o.user_id
          WHERE o.company_id = $1
            AND o.status = 'APPLIED'
            AND o.op_type = ANY($2::text[])
            AND COALESCE((o.summary->>'isAutomatedBatch')::boolean, false) = false
            AND o.created_at >= r.created_at
            AND (
              o.op_type NOT IN ('IMPORT_AUDIT_BULK_CORRECTION', 'BULK_COLOR_CORRECTION')
              OR tor.after_color_id = r.color_id
            )${rollCond1}${afterCond}
         UNION ALL
         SELECT r.id::text AS roll_id,
                o.id::text AS op_id,
                o.op_type,
                o.created_at::text AS created_at,
                o.created_at AS created_at_ts,
                COALESCE(o.reason, '') AS reason,
                COALESCE(NULLIF(btrim(u.full_name), ''), u.username, '') AS user_name,
                COALESCE(NULLIF(o.summary->'approvedDecision'->'confirmedRollColors'->>r.id::text, ''), r.color_id::text) AS after_color_id
           FROM taxonomy_operations o
           CROSS JOIN LATERAL jsonb_array_elements_text(
             CASE
               WHEN jsonb_typeof(o.summary->'approvedDecision'->'approvedRollIds') = 'array'
               THEN o.summary->'approvedDecision'->'approvedRollIds'
               ELSE '[]'::jsonb
             END
           ) AS ar(roll_id_txt)
           JOIN fabric_rolls r
             ON ar.roll_id_txt ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            AND r.id = ar.roll_id_txt::uuid
            AND r.company_id = o.company_id
           LEFT JOIN users u ON u.id = o.user_id
          WHERE o.company_id = $1
            AND o.status = 'APPLIED'
            AND o.op_type IN ('IMPORT_AUDIT_BULK_CORRECTION', 'BULK_COLOR_CORRECTION')
            AND COALESCE((o.summary->>'isAutomatedBatch')::boolean, false) = false
            AND COALESCE((o.summary->>'rolls')::int, 0) = 0
            AND jsonb_typeof(o.summary) = 'object'
            AND o.summary ? 'approvedDecision'
            AND COALESCE((o.summary->'approvedDecision'->>'differsFromImportOriginal')::boolean, false) = true
            AND o.created_at >= r.created_at
            AND (
              NOT (jsonb_typeof(o.summary->'approvedDecision'->'confirmedRollColors') = 'object')
              OR (o.summary->'approvedDecision'->'confirmedRollColors'->>r.id::text) = r.color_id::text
            )${rollCond2}${afterCond}
       ) t
      ORDER BY t.roll_id, t.op_type, t.created_at_ts DESC`,
    params,
  );
  const afterMs = afterTimestamp ? Date.parse(afterTimestamp) : NaN;
  for (const mr of res.rows) {
    if (Number.isFinite(afterMs) && Date.parse(mr.created_at) <= afterMs) continue;
    const list = map.get(mr.roll_id) ?? [];
    list.push({
      opId: mr.op_id,
      opType: mr.op_type,
      at: mr.created_at,
      userName: mr.user_name,
      reason: mr.reason,
      afterColorId: mr.after_color_id,
    });
    map.set(mr.roll_id, list);
  }
  return map;
}

/**
 * دالة موحّدة مشتركة بين الجدول والمعاينة والتنفيذ والأداة لتحديد ما إذا كانت عملية التصنيف
 * تُعدّ تصحيحاً يدوياً محمياً للصف.
 * - TREE_EDIT_DETACH و EDIT_COLOR لا تحميان الصف إذا كانت الشجرة لا تحوي اللون الحالي،
 *   وتحوي إما الأصل (اسم + كود) أو قيمة السجل قبل تلك العملية (before_data / سلسلته).
 * - تبقى الحماية كاملة إذا كانت الشجرة تحوي اللون الحالي.
 * - باقي العمليات (MOVE_ROLLS، MERGE_*، COLOR_TABLE، DECISION_COLOR، MANUAL_EDIT، EDIT_ITEM)
 *   تبقى محمية دائماً طالما القيمة الحالية تخالف الأصل.
 */
export function pickHigherManualCorrection(
  current: ManualCorrectionInfo | null,
  candidate: ManualCorrectionInfo | null,
): ManualCorrectionInfo | null {
  if (!candidate) return current;
  if (!current) return candidate;
  const curBlocking = !current.displayOnly;
  const candBlocking = !candidate.displayOnly;
  if (candBlocking !== curBlocking) return candBlocking ? candidate : current;
  return candidate.at > current.at ? candidate : current;
}

export function resolveEffectiveManualCorrection(input: {
  candidates: ManualCorrectionInfo[];
  origName: string;
  origCode: string;
  curName: string;
  curCode: string;
  curColorId?: string | null;
  hasImportOrigin?: boolean;
  treeKeys: Set<string>;
}): ManualCorrectionInfo | null {
  const on = String(input.origName ?? '').trim();
  const oc = String(input.origCode ?? '').trim();
  const cn = String(input.curName ?? '').trim();
  const cc = String(input.curCode ?? '').trim();
  const curColorId = input.curColorId ? String(input.curColorId) : '';
  const hasOrigin = input.hasImportOrigin !== undefined ? input.hasImportOrigin : Boolean(on || oc);
  const differs = (on && normText(on) !== normText(cn)) || (oc && normCode(oc) !== normCode(cc));

  // Display-only badge for rolls WITHOUT an import reference that had an APPLIED bulk correction matching current color
  const bulkDisplayOnly: ManualCorrectionInfo[] = !hasOrigin && curColorId
    ? input.candidates
        .filter((x) => BULK_MANUAL_CORRECTION_OP_TYPES.has(x.opType) && x.afterColorId && String(x.afterColorId) === curColorId)
        .map((x) => ({ ...x, displayOnly: true }))
        .sort((a, b) => b.at.localeCompare(a.at))
    : [];

  if (!differs) return bulkDisplayOnly[0] ?? null;

  const curKey = cn && cc ? keyOf(cn, cc) : '';
  const treeHasCur = Boolean(curKey && input.treeKeys.has(curKey));
  const origKey = on && oc ? keyOf(on, oc) : '';
  const treeHasOrigNotCur = Boolean(origKey && input.treeKeys.has(origKey) && !treeHasCur);

  const matchesTreeBeforeKeys = (keys: string[] | undefined): boolean => {
    if (!keys?.length) return false;
    for (const bk of keys) {
      if (input.treeKeys.has(bk)) return true;
      if (bk.endsWith('|') && cc && input.treeKeys.has(`${bk}${normCode(cc)}`)) return true;
    }
    return false;
  };

  const toEpoch = (v: string): number => {
    const ms = Date.parse(v);
    return Number.isFinite(ms) ? ms : NaN;
  };

  const isBeforeOrEqual = (a: string, b: string): boolean => {
    const ma = toEpoch(a);
    const mb = toEpoch(b);
    if (Number.isFinite(ma) && Number.isFinite(mb)) return ma <= mb;
    return a <= b;
  };

  const matchingEditOps = !treeHasCur
    ? input.candidates.filter((c) => c.opType === 'EDIT_COLOR' && matchesTreeBeforeKeys(c.beforeKeys))
    : [];

  const isExemptOp = (x: ManualCorrectionInfo): boolean => {
    if (BULK_MANUAL_CORRECTION_OP_TYPES.has(x.opType)) {
      if (!curColorId || !x.afterColorId || String(x.afterColorId) !== curColorId) return true;
      if (!hasOrigin) return true;
      // Bulk correction stays protected when current color differs from imported origin (already checked by `if (!differs)`)
      return false;
    }
    if (!NON_MANUAL_IF_TREE_MATCHES_ORIGIN.has(x.opType)) return false;
    if (treeHasCur) return false;
    if (treeHasOrigNotCur) return true;
    if (matchesTreeBeforeKeys(x.beforeKeys)) return true;
    if (x.opType === 'TREE_EDIT_DETACH' && matchingEditOps.some((ec) => isBeforeOrEqual(x.at, ec.at))) return true;
    return false;
  };

  const blocking = input.candidates
    .filter((x) => !isExemptOp(x))
    .sort((a, b) => b.at.localeCompare(a.at))[0] ?? null;

  return blocking ?? bulkDisplayOnly[0] ?? null;
}

export interface BulkColorRow {
  rowKey: string;
  sourceKind: BulkRowSourceKind;
  colorId: string | null;
  variantIds: string[];
  variantActive: boolean | null;
  originalImport: {
    hasSource: boolean;
    hasConflictingSources?: boolean;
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
    cartelaId?: string;
    colorNo: number;
    name: string;
    code: string;
    barcodeCode: string;
    fabricColorId: string | null;
    serialNo?: string;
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
  manualCorrection?: ManualCorrectionInfo | null;
}

export interface BulkColorTableResult {
  cartela: { id: string; serialNo: string; title: string };
  item: { id: string | null; name: string; dsan: string; designNo?: string; stage: 'RAW' | 'FINISHED' | null; branchName: string };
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
  itemOriginals?: BulkItemOriginals;
  approvedDecision?: ApprovedDecisionRecord | null;
  auditFingerprint?: string;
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
  autoIsolateShared?: boolean;
  isolateAllShared?: boolean;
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
  origItemName?: string | null;
  origItemCode?: string | null;
  hasConflictingSources?: boolean;
  sourceFile: string | null;
}

export interface InternalBulkContext {
  table: BulkColorTableResult;
  rolls: any[];
  variants: Array<{ id: string; color_id: string; width_cm: string | null; gsm: string | null; is_active: boolean; name_ar: string | null; name_tr: string | null; color_code: string | null; color_active: boolean | null }>;
  treeNodes: Array<{ l3Id: string; l4Id: string; name: string; code: string; isActive: boolean; l3Active: boolean }>;
  cartelaColors: Array<{ id: string; cartela_label_id: string; serial_no: string; title: string; color_no: number; name_ar: string; color_code: string; barcode_code: string; fabric_color_id: string | null }>;
  curCartelaColors: Array<{ id: string; cartela_label_id?: string; color_no: number; name_ar: string; color_code: string; barcode_code: string; fabric_color_id: string | null; serial_no?: string }>;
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

function computeFingerprint(ctx: InternalBulkContext): string {
  const payload = {
    itemId: ctx.table.item.id,
    name: ctx.table.item.name,
    dsan: ctx.table.item.dsan,
    stage: ctx.table.item.stage,
    rolls: ctx.rolls.map((r) => [r.id, r.color_id, r.variant_id, r.status, String(r.length_m ?? '')]).sort(),
    variants: ctx.variants.map((v) => [v.id, v.color_id, v.is_active]).sort(),
    tree: ctx.treeNodes.map((t) => [t.l3Id, t.l4Id, t.name, t.code, t.isActive, t.l3Active]).sort(),
    cartelas: ctx.cartelaColors.map((c) => [c.id, c.cartela_label_id, c.name_ar, c.color_code, c.barcode_code, c.fabric_color_id]).sort(),
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 24);
}

/** مطابقة عقدتَي الشجرة L1 (اسم الخامة) وL2 (كود الدسان) حسب مرحلة الخامة (خام/جاهز/غير محدد). */
export async function findItemTreeMatch(
  db: Db,
  companyId: string,
  itemName: string,
  itemCode: string,
  stage: 'RAW' | 'FINISHED' | null,
): Promise<{ level1Id: string | null; level2Id: string | null }> {
  const nName = normText(itemName);
  const nCode = normCode(itemCode);
  if (!nName) return { level1Id: null, level2Id: null };
  const l1Res = await db.query<{ id: string; name: string }>(
    `SELECT id, name FROM fabric_categories
      WHERE company_id = $1 AND parent_id IS NULL AND is_active = true
        AND ($2::text IS NULL OR fabric_stage IS NULL OR fabric_stage = $2::text)
        AND lower(btrim(name)) = lower(btrim($3))
      ORDER BY (fabric_stage = $2::text) DESC NULLS LAST, created_at
      LIMIT 5`,
    [companyId, stage, itemName.trim()],
  );
  const l1 = l1Res.rows.find((r) => normText(r.name) === nName) ?? l1Res.rows[0] ?? null;
  if (!l1) return { level1Id: null, level2Id: null };
  const l2Res = await db.query<{ id: string; code: string; name: string }>(
    `SELECT id, code, name FROM fabric_categories
      WHERE company_id = $1 AND parent_id = $2 AND is_active = true
        AND ($3::text IS NULL OR fabric_stage IS NULL OR fabric_stage = $3::text)
      ORDER BY (fabric_stage = $3::text) DESC NULLS LAST, created_at`,
    [companyId, l1.id, stage],
  );
  let l2 = null as { id: string; code: string; name: string } | null;
  if (nCode) {
    l2 = l2Res.rows.find((r) => normCode(r.code) === nCode || normCode(r.name) === nCode) ?? null;
  } else {
    l2 = l2Res.rows.find((r) => !normCode(r.code) || normCode(r.code) === 'PLAIN' || l2Res.rows.length === 1) ?? null;
  }
  return { level1Id: l1.id, level2Id: l2?.id ?? null };
}

export async function loadItemInternalContext(
  db: Db,
  companyId: string,
  ref: { cartelaId?: string | null; itemId?: string | null; chosenItemId?: string | null },
): Promise<InternalBulkContext> {
  const isCartelaMode = Boolean(ref.cartelaId);
  let itemId: string | null = null;
  let itemName = '';
  let itemDsan = '';
  let itemDesignNo = '';
  let itemStage: 'RAW' | 'FINISHED' | null = null;
  let branchName = '';
  let treeMatched = false;
  let level1Id: string | null = null;
  let level2Id: string | null = null;
  let ambiguousItems: BulkColorTableResult['ambiguousItems'] = [];
  let linkedCartelas: LinkedCartelaInfo[] = [];
  let cartelaInfo: BulkColorTableResult['cartela'] = { id: '', serialNo: '', title: '' };

  if (isCartelaMode) {
    const cartelaId = ref.cartelaId!;
    const rec = await computeReconcile(db, companyId, cartelaId, null, ref.chosenItemId ?? null);
    const cartRow = (await db.query<{ id: string; serial_no: string; title: string; lifecycle: string }>(
      `SELECT id, serial_no, title, lifecycle FROM cartela_labels WHERE id=$1 AND company_id=$2`,
      [cartelaId, companyId],
    )).rows[0];
    if (!cartRow) throw new BulkColorError('الكارتيلة غير موجودة', 'NOT_FOUND');
    cartelaInfo = { id: cartRow.id, serialNo: String(cartRow.serial_no ?? ''), title: String(cartRow.title ?? '') };
    itemId = rec.fabricItemId;
    itemName = rec.material;
    itemDsan = rec.dsan;
    itemStage = 'FINISHED';
    branchName = rec.branchName;
    treeMatched = rec.treeMatched;
    level1Id = rec.level1Id;
    level2Id = rec.level2Id;
    ambiguousItems = rec.ambiguousItems;
    linkedCartelas = rec.linkedCartelas;
    if (itemId) {
      const dRes = (await db.query<{ design_no: string | null }>(
        `SELECT design_no FROM fabric_items WHERE id=$1 AND company_id=$2`,
        [itemId, companyId],
      )).rows[0];
      itemDesignNo = String(dRes?.design_no ?? '').trim();
    }
  } else {
    const targetId = ref.itemId ?? ref.chosenItemId ?? null;
    if (!targetId) throw new BulkColorError('معرّف الخامة مطلوب', 'VALIDATION');
    const itRes = (await db.query<{
      id: string; name: string; supplier_code: string | null; internal_code: string; design_no: string | null; fabric_stage: string | null;
      company_name: string;
    }>(
      `SELECT fi.id, fi.name, fi.supplier_code, fi.internal_code, fi.design_no, fi.fabric_stage, c.name AS company_name
         FROM fabric_items fi
         JOIN companies c ON c.id = fi.company_id
        WHERE fi.id = $1 AND fi.company_id = $2`,
      [targetId, companyId],
    )).rows[0];
    if (!itRes) throw new BulkColorError('الخامة غير موجودة ضمن هذه الشركة', 'NOT_FOUND');
    itemId = itRes.id;
    itemName = String(itRes.name ?? '').trim();
    const rawSup = String(itRes.supplier_code ?? '').trim();
    const rawInt = String(itRes.internal_code ?? '').trim();
    itemDsan = rawSup || (/^(IMP|AUTO)-/i.test(rawInt) ? '' : rawInt);
    itemDesignNo = String(itRes.design_no ?? '').trim();
    itemStage = itRes.fabric_stage === 'RAW' ? 'RAW' : itRes.fabric_stage === 'FINISHED' ? 'FINISHED' : null;
    branchName = String(itRes.company_name ?? '');

    const lcRes = await db.query<{ id: string; serial_no: string; title: string; approved: boolean | null }>(
      `SELECT cl.id, cl.serial_no, cl.title, r.approved
         FROM cartela_labels cl
         LEFT JOIN cartela_stock_reviews r ON r.company_id = cl.company_id AND r.cartela_id = cl.id
        WHERE cl.company_id = $1 AND cl.fabric_item_id = $2 AND cl.lifecycle = 'active'
        ORDER BY cl.serial_no`,
      [companyId, itemId],
    );
    linkedCartelas = lcRes.rows.map((r) => ({
      id: r.id,
      serialNo: String(r.serial_no ?? ''),
      title: String(r.title ?? ''),
      approved: Boolean(r.approved),
      colorCount: 0,
    }));
    const tm = await findItemTreeMatch(db, companyId, itemName, itemDsan, itemStage);
    level1Id = tm.level1Id;
    level2Id = tm.level2Id;
    treeMatched = Boolean(level2Id);
  }

  const baseTable: BulkColorTableResult = {
    cartela: cartelaInfo,
    item: { id: itemId, name: itemName, dsan: itemDsan, designNo: itemDesignNo, stage: itemStage, branchName },
    treeMatched,
    level1Id,
    level2Id,
    ambiguousItems,
    linkedCartelas,
    rows: [],
    totals: { rows: 0, emptyRows: 0, sharedRows: 0, rolls: 0, meters: 0, kg: 0, reserved: 0, conflicts: 0 },
    previewToken: '',
  };

  if (ambiguousItems.length > 0 || !itemId) {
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

  const treeNodes: InternalBulkContext['treeNodes'] = [];
  if (treeMatched && level2Id) {
    const tRes = await db.query<{ l3: string; cname: string; l3_active: boolean; l4: string; ccode: string; l4_active: boolean }>(
      `SELECT c3.id AS l3, c3.name AS cname, c3.is_active AS l3_active,
              c4.id AS l4, c4.code AS ccode, c4.is_active AS l4_active
         FROM fabric_categories c3
         JOIN fabric_categories c4 ON c4.parent_id = c3.id AND c4.company_id = c3.company_id
        WHERE c3.company_id = $1 AND c3.parent_id = $2
          AND c3.is_active = true AND c4.is_active = true
          AND ($3::text IS NULL OR c3.fabric_stage IS NULL OR c3.fabric_stage = $3::text)
          AND ($3::text IS NULL OR c4.fabric_stage IS NULL OR c4.fabric_stage = $3::text)`,
      [companyId, level2Id, itemStage],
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
        AND (cl.lifecycle = 'active' OR cl.id::text = $3)
      ORDER BY (cl.id::text = $3) DESC, cl.serial_no, c.sort_order, c.color_no`,
    [companyId, itemId, ref.cartelaId ?? ''],
  )).rows;

  const curCartelaColors = isCartelaMode
    ? cartelaColors
        .filter((c) => c.cartela_label_id === ref.cartelaId)
        .map(({ id, cartela_label_id, color_no, name_ar, color_code, barcode_code, fabric_color_id, serial_no }) => ({
          id, cartela_label_id, color_no, name_ar, color_code, barcode_code, fabric_color_id, serial_no,
        }))
    : cartelaColors.map(({ id, cartela_label_id, color_no, name_ar, color_code, barcode_code, fabric_color_id, serial_no }) => ({
        id, cartela_label_id, color_no, name_ar, color_code, barcode_code, fabric_color_id, serial_no,
      }));

  // تحميل آخر عملية تصنيف يدوية APPLIED بعد الاستيراد لكل (توب/لون، نوع عملية) كي لا تحجب عملية EDIT_COLOR عملية MOVE_ROLLS أقدم
  let manualOpsByRoll = new Map<string, ManualCorrectionInfo[]>();
  let manualOpsByColor = new Map<string, ManualCorrectionInfo[]>();
  const rollIdsForManual = rolls.map((r) => String(r.id)).filter(Boolean);
  const colorIdsForManual = [...new Set([
    ...rolls.map((r) => r.color_id).filter(Boolean).map(String),
    ...variants.map((v) => v.color_id).filter(Boolean).map(String),
  ])];
  if (rollIdsForManual.length > 0 || colorIdsForManual.length > 0) {
    const [mRollsMap, mColorsMap] = await Promise.all([
      rollIdsForManual.length > 0
        ? loadManualRollOpsMap(db, companyId, rollIdsForManual)
        : Promise.resolve(new Map<string, ManualCorrectionInfo[]>()),
      loadManualColorOpsMap(db, companyId, colorIdsForManual),
    ]);
    manualOpsByRoll = mRollsMap;
    manualOpsByColor = mColorsMap;
  }

  // تحديث عدد الألوان في linkedCartelas بوضع الخامة
  if (!isCartelaMode && linkedCartelas.length > 0) {
    const cntByCart = new Map<string, number>();
    for (const cc of cartelaColors) cntByCart.set(cc.cartela_label_id, (cntByCart.get(cc.cartela_label_id) ?? 0) + 1);
    linkedCartelas = linkedCartelas.map((lc) => ({ ...lc, colorCount: cntByCart.get(lc.id) ?? 0 }));
    baseTable.linkedCartelas = linkedCartelas;
  }

  // تجميع بيانات الخامة الأصلية عند الاستيراد (بدون أي تخمين بالأمتار/الأوزان)
  const itemOrigMap = new Map<string, { name: string; code: string; rolls: number; files: Set<string> }>();
  const itemOrigNames = new Set<string>();
  const itemOrigCodes = new Set<string>();
  let itemHasConflictingSources = false;
  for (const r of rolls) {
    if (r.has_conflicting_sources) itemHasConflictingSources = true;
    const oin = String(r.orig_item_name ?? '').trim();
    const oic = String(r.orig_item_code ?? '').trim();
    if (oin || oic) {
      if (oin) itemOrigNames.add(oin);
      if (oic) itemOrigCodes.add(oic);
      const ok = `${normText(oin)}|${normCode(oic)}`;
      const entry = itemOrigMap.get(ok) ?? { name: oin, code: oic, rolls: 0, files: new Set<string>() };
      entry.rolls += 1;
      if (r.source_file) entry.files.add(String(r.source_file));
      itemOrigMap.set(ok, entry);
    }
  }
  baseTable.itemOriginals = {
    hasSource: itemOrigMap.size > 0,
    hasConflictingSources: itemHasConflictingSources || itemOrigMap.size > 1,
    names: [...itemOrigNames],
    codes: [...itemOrigCodes],
    entries: [...itemOrigMap.values()].map((o) => ({ name: o.name, code: o.code, rolls: o.rolls, files: [...o.files] })),
  };

  const approvedDecisions = await getLatestApprovedDecisionsByItem(db, companyId);
  baseTable.approvedDecision = approvedDecisions.get(itemId) ?? null;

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
    const rowHasConflictingSources = origEntries.length > 1 || rolls.some((r) => String(r.color_id) === s.colorId && r.has_conflicting_sources);
    const origLabel = hasSource
      ? origEntries.map((o) => `${o.name || '—'} ${o.code || ''}`.trim() + (origEntries.length > 1 ? ` (${o.rolls})` : '')).join('، ')
      : 'غير متوفر';
    const sharing = sharingMap.get(s.colorId) ?? emptySharing();
    const isEmpty = s.rolls === 0;
    const hasLinkedCartelas = linkedCartelas.length > 0;
    let status: BulkRowStatus;
    if (matchedTree && s.rolls > 0 && (matchedCc || !hasLinkedCartelas)) status = 'MATCHED';
    else if (matchedTree && s.rolls > 0 && hasLinkedCartelas && !matchedCc) status = 'MISSING_IN_CARTELA';
    else if (!matchedTree && s.rolls > 0) status = 'STOCK_NOT_IN_TREE';
    else status = 'EMPTY_DEF';

    const treeKeysSet = new Set(treeNodes.map((tn) => keyOf(tn.name, tn.code)));
    const colorManualList = manualOpsByColor.get(s.colorId) ?? [];
    let manualCorrection: ManualCorrectionInfo | null = null;
    for (const r of rolls) {
      if (String(r.color_id) !== s.colorId) continue;
      const cand = resolveEffectiveManualCorrection({
        candidates: [...(manualOpsByRoll.get(String(r.id)) ?? []), ...colorManualList],
        origName: String(r.orig_name ?? ''),
        origCode: String(r.orig_code ?? ''),
        curName: s.name,
        curCode: s.code,
        curColorId: s.colorId,
        treeKeys: treeKeysSet,
      });
      manualCorrection = pickHigherManualCorrection(manualCorrection, cand);
    }

    rows.push({
      rowKey: `c:${s.colorId}`,
      sourceKind: s.rolls > 0 ? 'STOCK' : 'EMPTY_VARIANT',
      colorId: s.colorId,
      variantIds: s.variantIds,
      variantActive: s.variantActive,
      originalImport: { hasSource, hasConflictingSources: rowHasConflictingSources, label: origLabel, entries: origEntries, noSourceRolls: Math.max(0, s.rolls - srcRollSum) },
      tree: matchedTree ? { l3Id: matchedTree.l3Id, l4Id: matchedTree.l4Id, name: matchedTree.name, code: matchedTree.code, isActive: matchedTree.isActive } : null,
      stock: {
        colorId: s.colorId, name: s.name, code: s.code,
        rolls: s.rolls, meters: r3(s.meters), kg: r3(s.kg),
        reserved: s.reserved, available: s.available, sold: s.sold, externalMfg: s.externalMfg,
        colorActive: s.colorActive,
      },
      cartela: matchedCc ? {
        id: matchedCc.id, cartelaId: matchedCc.cartela_label_id, colorNo: matchedCc.color_no, name: matchedCc.name_ar,
        code: matchedCc.color_code, barcodeCode: matchedCc.barcode_code, fabricColorId: matchedCc.fabric_color_id,
        serialNo: matchedCc.serial_no,
      } : null,
      isEmpty,
      isShared: sharing.isShared,
      sharing,
      status,
      statusLabel: STATUS_AR[status],
      conflicts: [],
      defaultTargetName: s.name || matchedTree?.name || matchedCc?.name_ar || '',
      defaultTargetCode: s.code || matchedTree?.code || matchedCc?.color_code || '',
      canAddToCartela: hasLinkedCartelas && !matchedCc && (s.rolls > 0 || Boolean(matchedTree)),
      canDeactivateEmpty: isEmpty && (Boolean(s.variantActive) || Boolean(matchedTree) || Boolean(matchedCc)),
      manualCorrection,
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
      originalImport: { hasSource: false, hasConflictingSources: false, label: 'غير متوفر', entries: [], noSourceRolls: 0 },
      tree: { l3Id: t.l3Id, l4Id: t.l4Id, name: t.name, code: t.code, isActive: t.isActive },
      stock: null,
      cartela: matchedCc ? {
        id: matchedCc.id, cartelaId: matchedCc.cartela_label_id, colorNo: matchedCc.color_no, name: matchedCc.name_ar,
        code: matchedCc.color_code, barcodeCode: matchedCc.barcode_code, fabricColorId: matchedCc.fabric_color_id,
        serialNo: matchedCc.serial_no,
      } : null,
      isEmpty: true,
      isShared: sharing.isShared,
      sharing,
      status: 'EMPTY_DEF',
      statusLabel: matchedCc ? 'بالشجرة والكارتيلة بلا رصيد' : 'بالشجرة بلا رصيد',
      conflicts: [],
      defaultTargetName: t.name,
      defaultTargetCode: t.code,
      canAddToCartela: linkedCartelas.length > 0 && !matchedCc,
      canDeactivateEmpty: true,
      manualCorrection: null,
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
      originalImport: { hasSource: false, hasConflictingSources: false, label: 'غير متوفر', entries: [], noSourceRolls: 0 },
      tree: null,
      stock: null,
      cartela: {
        id: c.id, cartelaId: c.cartela_label_id, colorNo: c.color_no, name: c.name_ar,
        code: c.color_code, barcodeCode: c.barcode_code, fabricColorId: c.fabric_color_id,
        serialNo: c.serial_no,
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
      canDeactivateEmpty: true,
      manualCorrection: null,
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

  const ctx: InternalBulkContext = { table: baseTable, rolls, variants, treeNodes, cartelaColors, curCartelaColors };
  baseTable.previewToken = computeFingerprint(ctx);
  if (itemId) {
    baseTable.auditFingerprint = computeItemAuditFingerprint({
      itemId,
      itemName: baseTable.item.name,
      itemCode: baseTable.item.dsan,
      itemStage: baseTable.item.stage,
      rolls,
      variants,
      treeNodes,
      cartelaColors,
    });
  }
  return ctx;
}

export async function loadItemBulkColorTable(
  db: Db,
  companyId: string,
  itemId: string,
): Promise<BulkColorTableResult> {
  return (await loadItemInternalContext(db, companyId, { itemId })).table;
}

export async function loadBulkColorTable(
  db: Db,
  companyId: string,
  cartelaId: string,
  chosenItemId?: string | null,
): Promise<BulkColorTableResult> {
  return (await loadItemInternalContext(db, companyId, { cartelaId, chosenItemId })).table;
}

export async function loadItemBulkRowRolls(
  db: Db,
  companyId: string,
  itemId: string,
  rowKey: string,
): Promise<BulkRollDetail[]> {
  const ctx = await loadItemInternalContext(db, companyId, { itemId });
  return mapRowRolls(ctx, rowKey);
}

export async function loadBulkRowRolls(
  db: Db,
  companyId: string,
  cartelaId: string,
  rowKey: string,
  chosenItemId?: string | null,
): Promise<BulkRollDetail[]> {
  const ctx = await loadItemInternalContext(db, companyId, { cartelaId, chosenItemId });
  return mapRowRolls(ctx, rowKey);
}

function mapRowRolls(ctx: InternalBulkContext, rowKey: string): BulkRollDetail[] {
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
      origItemName: r.orig_item_name ? String(r.orig_item_name) : null,
      origItemCode: r.orig_item_code ? String(r.orig_item_code) : null,
      hasConflictingSources: Boolean(r.has_conflicting_sources),
      sourceFile: r.source_file ? String(r.source_file) : null,
    }));
}

interface BulkPlan {
  ctx: InternalBulkContext;
  itemId: string;
  cartelaId: string | null;
  updateStock: boolean;
  updateTree: boolean;
  preserveBarcodes: boolean;
  autoIsolateShared: boolean;
  needsTreeChainCreate: boolean;
  itemPatch: {
    oldName: string; oldCode: string; oldDesignNo: string;
    newName: string; newCode: string; newDesignNo: string;
    designNoChanged: boolean;
    changed: boolean;
  } | null;
  cartelaHeaderUpdates: Array<{
    cartelaId: string;
    serialNo: string;
    oldTitle: string;
    oldArtCode: string;
    oldDesignNo: string;
    newTitle: string;
    newArtCode: string;
    newDesignNo: string;
  }>;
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
  cartelaDeletions: Array<{
    cartelaColorId: string; cartelaId: string; serialNo: string; title: string;
    nameAr: string; colorCode: string; barcodeCode: string;
  }>;
  cartelaRelinks: Array<{
    cartelaColorId: string; cartelaId: string; serialNo: string; title: string;
    nameAr: string; colorCode: string; barcodeCode: string; oldFabricColorId: string | null;
  }>;
  excludedCartelas: Array<{ id: string; serialNo: string; title: string; approved: boolean }>;
  sharedIsolations: Array<{ rowKey: string; label: string; targetName: string; targetCode: string; otherItems: string[]; isGlobal: boolean; unlinkedCartelas: number; oldColorId: string | null }>;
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
  ref: { cartelaId?: string | null; itemId?: string | null },
  input: {
    chosenItemId?: string | null;
    rows: BulkEditRowInput[];
    targets?: BulkTargetsInput;
    itemPatch?: BulkItemPatchInput | null;
  },
): Promise<BulkPlan> {
  const ctx = await loadItemInternalContext(db, companyId, {
    cartelaId: ref.cartelaId ?? null,
    itemId: ref.itemId ?? null,
    chosenItemId: input.chosenItemId ?? null,
  });
  if (ctx.table.ambiguousItems.length > 0) {
    throw new BulkColorError('يوجد أكثر من خامة تحمل الاسم والدسان نفسيهما — اختر الخامة الصحيحة قبل المتابعة', 'CONFLICT');
  }
  const itemId = ctx.table.item.id;
  if (!itemId) {
    throw new BulkColorError('الكارتيلة غير مرتبطة بخامة فعلية بالمخزون بعد — اربطها أولاً', 'VALIDATION');
  }

  if (ref.cartelaId) {
    const st = (await db.query<{ lifecycle: string }>(`SELECT lifecycle FROM cartela_labels WHERE company_id=$1 AND id=$2`, [companyId, ref.cartelaId])).rows[0]?.lifecycle;
    if (st && st !== 'active') throw new BulkColorError('لا يمكن تعديل ألوان كارتيلة غير فعالة', 'CONFLICT');
  }
  const updateStock = input.targets?.stock !== false;
  const updateTree = input.targets?.tree !== false;
  if (input.targets?.regenerateBarcodes || input.targets?.preserveBarcodes === false)
    throw new BulkColorError('باركودات الكارتيلات دائمة', 'CONFLICT');
  const preserveBarcodes = true;
  const autoIsolateShared = input.targets?.autoIsolateShared !== false;
  const isolateAllShared = Boolean(input.targets?.isolateAllShared);
  const linkedIds = new Set(ctx.table.linkedCartelas.map((c) => c.id));
  const defaultSelected = ref.cartelaId ? [ref.cartelaId] : ctx.table.linkedCartelas.map((c) => c.id);
  const rawSelected = Array.isArray(input.targets?.cartelaIds) ? input.targets!.cartelaIds! : defaultSelected;
  const selectedCartelaIds = [...new Set(rawSelected.filter((id) => linkedIds.has(id)))];
  const selectedSet = new Set(selectedCartelaIds);

  // تعديل هوية الخامة (الاسم / كود الدسان / رقم الدسان) اختياري في وضع تدقيق الاستيراد، ويُزامَن مع ترويسة الكارتيلات المرتبطة
  let itemPatch: BulkPlan['itemPatch'] = null;
  const cartelaHeaderUpdates: BulkPlan['cartelaHeaderUpdates'] = [];
  if (input.itemPatch && (input.itemPatch.name != null || input.itemPatch.code != null || input.itemPatch.designNo != null)) {
    const oldName = ctx.table.item.name.trim();
    const oldCode = ctx.table.item.dsan.trim();
    const oldDesignNo = (ctx.table.item.designNo ?? '').trim();
    const newName = (input.itemPatch.name ?? oldName).trim();
    const newCode = (input.itemPatch.code ?? oldCode).trim();
    const hasExplicitDesignNo = input.itemPatch.designNo !== undefined;
    const newDesignNo = hasExplicitDesignNo ? String(input.itemPatch.designNo ?? '').trim() : oldDesignNo;
    if (!newName) throw new BulkColorError('اسم الخامة مطلوب');
    const nameChanged = normText(newName) !== normText(oldName);
    const codeChanged = normCode(newCode) !== normCode(oldCode);
    const designNoChanged = hasExplicitDesignNo && normCode(newDesignNo) !== normCode(oldDesignNo);
    const changed = nameChanged || codeChanged || designNoChanged;
    if (changed) {
      itemPatch = { oldName, oldCode, oldDesignNo, newName, newCode, newDesignNo, designNoChanged, changed: true };
      if (selectedCartelaIds.length > 0) {
        const hdrRes = await db.query<{ id: string; serial_no: string; title: string | null; art_code: string | null; design_no: string | null }>(
          `SELECT id, serial_no, title, art_code, design_no
             FROM cartela_labels
            WHERE company_id=$1 AND id = ANY($2::uuid[]) AND lifecycle = 'active'
            ORDER BY serial_no`,
          [companyId, selectedCartelaIds],
        );
        for (const h of hdrRes.rows) {
          const oldTitle = String(h.title ?? '');
          const oldArtCode = String(h.art_code ?? '');
          const oldHDesignNo = String(h.design_no ?? '');
          let newTitle = oldTitle;
          let newArtCode = oldArtCode;
          let newHDesignNo = oldHDesignNo;

          if (nameChanged) {
            if (!oldTitle.trim() || normText(oldTitle) === normText(oldName)) newTitle = newName;
            if (oldArtCode.trim() && normText(oldArtCode) === normText(oldName)) newArtCode = newName;
          }
          if (codeChanged) {
            if (oldArtCode.trim() && oldCode && normCode(oldArtCode) === normCode(oldCode)) newArtCode = newCode;
            if (!designNoChanged && oldCode && normCode(oldHDesignNo) === normCode(oldCode)) newHDesignNo = newCode;
            else if (!designNoChanged && !oldHDesignNo.trim() && newCode && !oldDesignNo) newHDesignNo = newCode;
          }
          if (designNoChanged) {
            newHDesignNo = newDesignNo;
          }

          if (newTitle !== oldTitle || newArtCode !== oldArtCode || newHDesignNo !== oldHDesignNo) {
            cartelaHeaderUpdates.push({
              cartelaId: h.id,
              serialNo: String(h.serial_no ?? ''),
              oldTitle,
              oldArtCode,
              oldDesignNo: oldHDesignNo,
              newTitle,
              newArtCode,
              newDesignNo: newHDesignNo,
            });
          }
        }
      }
    }
  }

  const rowMap = new Map(ctx.table.rows.map((r) => [r.rowKey, r]));
  const editByKey = new Map<string, BulkEditRowInput[]>();
  for (const er of input.rows) {
    if (!rowMap.has(er.rowKey)) throw new BulkColorError('صف غير موجود ضمن ألوان هذه الخامة', 'NOT_FOUND');
    (editByKey.get(er.rowKey) ?? editByKey.set(er.rowKey, []).get(er.rowKey)!).push(er);
  }
  if (isolateAllShared) {
    for (const r of ctx.table.rows) {
      if (r.isShared && !editByKey.has(r.rowKey) && !r.isEmpty) {
        editByKey.set(r.rowKey, [{
          rowKey: r.rowKey,
          targetName: r.defaultTargetName,
          targetCode: r.defaultTargetCode,
          isolateShared: true,
        }]);
      }
    }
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
        blockers.push(`لا يمكن تعطيل وحذف «${row.defaultTargetName} ${row.defaultTargetCode}»: يوجد ${row.stock?.rolls ?? 0} توباً مرتبطاً`);
      } else if (row.cartela?.cartelaId && !selectedSet.has(row.cartela.cartelaId)) {
        blockers.push(`لا يمكن حذف «${row.defaultTargetName} ${row.defaultTargetCode}» لارتباطه بكارتيلة غير محددة (${row.cartela.serialNo ?? ''})`);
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
      addTarget(name, code, row.isShared && (changed || autoIsolateShared || Boolean(se.isolateShared)));
      if (row.isShared && (changed || autoIsolateShared || se.isolateShared)) {
        sharedIsolations.push({
          rowKey: row.rowKey, label: `${row.defaultTargetName} ${row.defaultTargetCode}`,
          targetName: name, targetCode: code,
          otherItems: row.sharing.otherItems.map((o) => `${o.name}${o.code ? ` (${o.code})` : ''}`),
          isGlobal: row.sharing.isGlobal,
          unlinkedCartelas: row.sharing.unlinkedCartelas,
          oldColorId: row.colorId,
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
      const forceIso = row.isShared && (changed || autoIsolateShared || Boolean(wholeEdit.isolateShared));
      rowTarget.set(row.rowKey, { name, code, addToCartela: Boolean(wholeEdit.addToCartela), isolateShared: Boolean(wholeEdit.isolateShared || forceIso), changed });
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
          oldColorId: row.colorId,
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
  } else if (updateTree && !ctx.table.treeMatched) {
    const queuedCreates = new Set<string>();
    for (const row of ctx.table.rows) {
      if (deactivatedRowKeys.has(row.rowKey)) continue;
      const rt = rowTarget.get(row.rowKey);
      if (!rt) continue;
      if ((rt.changed || rt.addToCartela || (row.stock?.rolls ?? 0) > 0) && row.sourceKind !== 'CARTELA_ONLY') {
        const name = rt.name.trim();
        const code = normalizeColorCode(rt.code);
        if (!name || !code) continue;
        const fk = keyOf(name, code);
        if (!queuedCreates.has(fk)) {
          queuedCreates.add(fk);
          treeCreates.push({ name, code });
        }
      }
    }
  }
  const needsTreeChainCreate = updateTree && !ctx.table.treeMatched && (treeCreates.length > 0 || Boolean(itemPatch?.changed));

  // خطة الكارتيلات المرتبطة (المحدّدة فقط تُحدَّث؛ المستبعدة تتحول إلى NEW_DIFFERENCES)
  const cartelaUpdates: BulkPlan['cartelaUpdates'] = [];
  const cartelaAdditions: BulkPlan['cartelaAdditions'] = [];
  const cartelaDeletions: BulkPlan['cartelaDeletions'] = [];
  const cartelaRelinks: BulkPlan['cartelaRelinks'] = [];
  const deletedCartelaColorIds = new Set<string>();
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

  // جمع ألوان الكارتيلة المطلوب حذفها مع صفوف "تعطيل وحذف" والتحقق من الموانع الخمسة
  for (const row of ctx.table.rows) {
    if (!deactivatedRowKeys.has(row.rowKey) || !row.cartela) continue;
    const cc = ctx.cartelaColors.find((x) => x.id === row.cartela!.id);
    if (!cc || !selectedSet.has(cc.cartela_label_id)) continue;
    const label = `«${cc.name_ar} / ${cc.color_code}» بالكارتيلة ${cc.serial_no}`;
    const cChecks = (await db.query<{
      lifecycle: string;
      copies: number;
      stock_levels: number;
      recovered: number;
      replacements: number;
      any_rolls: number;
    }>(
      `SELECT
         cl.lifecycle,
         (SELECT count(*)::int FROM cartela_copies cp WHERE cp.color_id = c.id) AS copies,
         (SELECT count(*)::int FROM cartela_stock_levels sl WHERE sl.color_id = c.id) AS stock_levels,
         (SELECT count(*)::int FROM cartela_recovered_tokens rt WHERE rt.company_id = c.company_id AND rt.color_id = c.id) AS recovered,
         (SELECT count(*)::int FROM cartela_label_colors rc WHERE rc.company_id = c.company_id AND rc.replacement_color_id = c.id) AS replacements,
         CASE WHEN $3::uuid IS NOT NULL THEN (SELECT count(*)::int FROM fabric_rolls r WHERE r.company_id = c.company_id AND r.item_id = $4::uuid AND r.color_id = $3::uuid) ELSE 0 END AS any_rolls
       FROM cartela_label_colors c
       JOIN cartela_labels cl ON cl.id = c.cartela_label_id AND cl.company_id = c.company_id
      WHERE c.company_id = $1 AND c.id = $2`,
      [companyId, cc.id, row.colorId ?? null, itemId],
    )).rows[0];
    if (!cChecks) continue;
    if (cChecks.lifecycle !== 'active') {
      blockers.push(`لا يمكن حذف ${label}: الكارتيلة غير فعالة (${cChecks.lifecycle})`);
      continue;
    }
    if (cChecks.any_rolls > 0) {
      blockers.push(`لا يمكن حذف ${label}: يوجد ${cChecks.any_rolls} سجل توب (بما فيها غير الفعال)`);
      continue;
    }
    if (cChecks.copies > 0) {
      blockers.push(`لا يمكن حذف ${label}: توجد ${cChecks.copies} نسخة كارتيلة مرتبطة به`);
      continue;
    }
    if (cChecks.stock_levels > 0) {
      blockers.push(`لا يمكن حذف ${label}: يوجد رصيد كارتيلة (${cChecks.stock_levels}) مرتبط به`);
      continue;
    }
    if (cChecks.recovered > 0) {
      blockers.push(`لا يمكن حذف ${label}: يوجد رمز مسترجع (${cChecks.recovered}) مرتبط به`);
      continue;
    }
    if (cChecks.replacements > 0) {
      blockers.push(`لا يمكن حذف ${label}: يوجد لون بديل (${cChecks.replacements}) يشير إليه`);
      continue;
    }
    deletedCartelaColorIds.add(cc.id);
    cartelaDeletions.push({
      cartelaColorId: cc.id,
      cartelaId: cc.cartela_label_id,
      serialNo: cc.serial_no,
      title: cc.title,
      nameAr: cc.name_ar,
      colorCode: cc.color_code,
      barcodeCode: cc.barcode_code,
    });
  }

  // تحديد ألوان المخزون التي ستُفرغ بسبب نقل الأتواب لمعاينة إعادة ربط الكارتيلات الخاطئة
  const movedFromPreviewIds = new Set<string>();
  for (const r of ctx.rolls) {
    if (!r.color_id || !rollAssign.has(r.id)) continue;
    const a = rollAssign.get(r.id)!;
    const isDiff = normText(a.name) !== normText(r.cname) || normCode(a.code) !== normCode(r.ccode) || a.sourceRow.isShared;
    if (isDiff) movedFromPreviewIds.add(String(r.color_id));
  }
  const deactivatedColorPreviewIds = new Set(deactivatedVariants.map((d) => d.colorId));

  for (const cc of ctx.cartelaColors) {
    if (deletedCartelaColorIds.has(cc.id)) continue;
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
    } else if (isSelected && cc.fabric_color_id) {
      const pointsToMoved = movedFromPreviewIds.has(cc.fabric_color_id);
      const pointsToDeact = deactivatedColorPreviewIds.has(cc.fabric_color_id);
      if (pointsToMoved && targetKeyMap.has(keyOf(cc.name_ar, cc.color_code))) {
        cartelaRelinks.push({
          cartelaColorId: cc.id,
          cartelaId: cc.cartela_label_id,
          serialNo: cc.serial_no,
          title: cc.title,
          nameAr: cc.name_ar,
          colorCode: cc.color_code,
          barcodeCode: cc.barcode_code,
          oldFabricColorId: cc.fabric_color_id,
        });
      } else if (pointsToDeact) {
        const oldVar = ctx.variants.find((v) => v.color_id === cc.fabric_color_id);
        const oldName = String(oldVar?.name_ar || oldVar?.name_tr || '').trim();
        const oldCode = String(oldVar?.color_code ?? '').trim();
        if (keyOf(oldName, oldCode) !== keyOf(cc.name_ar, cc.color_code)) {
          cartelaRelinks.push({
            cartelaColorId: cc.id,
            cartelaId: cc.cartela_label_id,
            serialNo: cc.serial_no,
            title: cc.title,
            nameAr: cc.name_ar,
            colorCode: cc.color_code,
            barcodeCode: cc.barcode_code,
            oldFabricColorId: cc.fabric_color_id,
          });
        }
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
    Boolean(itemPatch?.changed)
    || (updateStock && changedRollIds.length > 0)
    || deactivatedVariants.length > 0
    || (updateTree && (treeMoves.length > 0 || treeDeactivations.length > 0 || treeCreates.length > 0))
    || cartelaUpdates.length > 0
    || cartelaAdditions.length > 0
    || cartelaDeletions.length > 0
    || cartelaRelinks.length > 0
    || cartelaHeaderUpdates.length > 0;

  return {
    ctx,
    itemId,
    cartelaId: ref.cartelaId ?? null,
    updateStock,
    updateTree,
    preserveBarcodes,
    autoIsolateShared,
    needsTreeChainCreate,
    itemPatch,
    cartelaHeaderUpdates,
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
    cartelaDeletions,
    cartelaRelinks,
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
    itemPatch: plan.itemPatch,
    cartelaHeaderUpdates: plan.cartelaHeaderUpdates,
    needsTreeChainCreate: plan.needsTreeChainCreate,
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
    cartelaDeletions: plan.cartelaDeletions,
    cartelaRelinks: plan.cartelaRelinks,
    excludedCartelas: plan.excludedCartelas,
    conflicts: plan.conflicts,
    remainingConflicts: plan.remainingConflicts,
    blockers: plan.blockers,
    warnings: plan.warnings,
    hasAnyChange: plan.hasAnyChange,
  };
}

export async function previewItemBulkColorCorrection(
  db: Db,
  companyId: string,
  itemId: string,
  input: { rows: BulkEditRowInput[]; targets?: BulkTargetsInput; itemPatch?: BulkItemPatchInput | null },
) {
  const plan = await buildBulkPlan(db, companyId, { itemId }, {
    ...input,
    targets: { autoIsolateShared: true, ...input.targets },
  });
  return serializePreview(plan);
}

export async function previewBulkColorCorrection(
  db: Db,
  companyId: string,
  cartelaId: string,
  input: { chosenItemId?: string | null; rows: BulkEditRowInput[]; targets?: BulkTargetsInput },
) {
  const plan = await buildBulkPlan(db, companyId, { cartelaId }, input);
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
  return applyItemBulkColorCorrection(client, {
    companyId: ctxMeta.companyId,
    userId: ctxMeta.userId,
    cartelaId: ctxMeta.cartelaId,
    source: 'CARTELA',
  }, input);
}

export async function applyItemBulkColorCorrection(
  client: PoolClient,
  ctxMeta: { companyId: string; userId: string | null; itemId?: string | null; cartelaId?: string | null; source?: 'CARTELA' | 'IMPORT_AUDIT'; isAutomatedBatch?: boolean },
  input: {
    chosenItemId?: string | null;
    rows: BulkEditRowInput[];
    targets?: BulkTargetsInput;
    itemPatch?: BulkItemPatchInput | null;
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

  const plan = await buildBulkPlan(
    client,
    ctxMeta.companyId,
    { cartelaId: ctxMeta.cartelaId ?? null, itemId: ctxMeta.itemId ?? null },
    {
      ...input,
      targets: {
        autoIsolateShared: true,
        ...input.targets,
      },
    },
  );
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

  // لقطة تحقق قبل التنفيذ لضمان عدم المساس بأي خامة أو كارتيلة غير مستهدفة أو لون مشترك
  const watchedSharedColorIds = [...new Set(
    plan.sharedIsolations.map((si) => si.oldColorId).filter((x): x is string => Boolean(x)),
  )];
  const beforeNonTarget = await snapshotNonTargetState(client, ctxMeta.companyId, plan.itemId, watchedSharedColorIds);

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
    const resolvedId = resolved.id!;
    // تحقق برمجي صارم: إذا كانت العملية تعزل لوناً مشتركاً، يُمنع أن يظل الهدف نفسه لوناً مشتركاً مع خامة/شركة أخرى
    if (t.isolateForce && watchedSharedColorIds.includes(resolvedId)) {
      throw new BulkColorError('تعذّر ضمان عزل اللون المشترك للخامة المستهدفة — أُلغيت العملية بالكامل', 'CONFLICT');
    }
    if (t.isolateForce) {
      const shareCheck = await getColorSharingSummaryMap(client, ctxMeta.companyId, plan.itemId, [resolvedId]);
      if (shareCheck.get(resolvedId)?.isShared) {
        throw new BulkColorError('تعذّر ضمان عزل اللون المشترك (السجل الهدف مشترك مع خامة أخرى) — أُلغيت العملية بالكامل', 'CONFLICT');
      }
    }
    colorOf.set(keyOf(t.name, t.code), resolvedId);
    if (resolved.created) isolatedColorIds.push(resolvedId);
  }

  const isImportAudit = ctxMeta.source === 'IMPORT_AUDIT' || !ctxMeta.cartelaId;
  const opType = isImportAudit ? 'IMPORT_AUDIT_BULK_CORRECTION' : 'BULK_COLOR_CORRECTION';
  const opReason = ctxMeta.cartelaId && plan.ctx.table.cartela.serialNo
    ? `${input.reason.trim()} (كارتيلة ${plan.ctx.table.cartela.serialNo})`
    : `${input.reason.trim()} (${plan.ctx.table.item.name}${plan.ctx.table.item.dsan ? ` / ${plan.ctx.table.item.dsan}` : ''})`;

  const opId = await logOperation(
    client as never,
    ctxMeta.companyId,
    opType,
    input.requestKey,
    opReason,
    ctxMeta.userId,
  );

  let movedRolls = 0;
  let treeUpdated = 0;
  let cartelaUpdated = 0;
  let cartelaAdded = 0;
  let cartelaDeleted = 0;
  let cartelaRelinked = 0;
  let cartelaHeadersUpdated = 0;
  let variantsDeactivated = 0;
  const cartelaChangesLog: Array<{ id: string; before: Record<string, unknown>; after: Record<string, unknown> }> = [];
  const cartelaHeaderChangesLog: Array<{ id: string; serialNo: string; before: Record<string, unknown>; after: Record<string, unknown> }> = [];
  const addedCartelaColorIds: Array<{ id: string; cartelaId: string; colorCode: string; nameAr: string; barcodeCode: string; fabricColorId: string | null }> = [];
  const deletedCartelaColors: Array<Record<string, unknown>> = [];
  const updatedCartelaColorIds = new Set<string>();
  const variantChangesLog: Array<{ id: string; before: { is_active: boolean }; after: { is_active: boolean } }> = [];
  const defTracker = { createdVariantIds: [] as string[], reactivatedVariantIds: [] as string[], createdColorIds: [...isolatedColorIds] };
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
    // 0) تحديث اسم/كود/دسان الخامة (عند تعديله في تدقيق الاستيراد) مع تسجيله للتراجع الكامل
    if (plan.itemPatch?.changed) {
      const prevItem = (await client.query<{ name: string; supplier_code: string | null; design_no: string | null; internal_code: string }>(
        `SELECT name, supplier_code, design_no, internal_code FROM fabric_items WHERE id=$1 AND company_id=$2 FOR UPDATE`,
        [plan.itemId, ctxMeta.companyId],
      )).rows[0];
      if (!prevItem) throw new BulkColorError('الخامة غير موجودة', 'NOT_FOUND');
      const nextSupCode = plan.itemPatch.newCode || null;
      const nextDesignNo = plan.itemPatch.designNoChanged ? (plan.itemPatch.newDesignNo || null) : prevItem.design_no;
      await client.query(
        `UPDATE fabric_items SET name=$3, supplier_code=$4, design_no=$5, updated_at=now() WHERE id=$1 AND company_id=$2`,
        [plan.itemId, ctxMeta.companyId, plan.itemPatch.newName, nextSupCode, nextDesignNo],
      );
      await logChange(
        client as never,
        opId,
        'item',
        plan.itemId,
        { name: prevItem.name, supplier_code: prevItem.supplier_code, ...(plan.itemPatch.designNoChanged ? { design_no: prevItem.design_no } : {}) },
        { name: plan.itemPatch.newName, supplier_code: nextSupCode, ...(plan.itemPatch.designNoChanged ? { design_no: nextDesignNo } : {}) },
      );
    }

    // 0b) مزامنة ترويسة جميع الكارتيلات المرتبطة المستهدفة (title/art_code/design_no) دون المساس بالباركود أو الرقم التسلسلي
    if (plan.cartelaHeaderUpdates.length > 0) {
      const hdrIds = plan.cartelaHeaderUpdates.map((h) => h.cartelaId);
      const lockedHdrs = await client.query<{ id: string; title: string | null; art_code: string | null; design_no: string | null }>(
        `SELECT id, title, art_code, design_no FROM cartela_labels WHERE company_id=$1 AND id = ANY($2::uuid[]) AND lifecycle = 'active' FOR UPDATE`,
        [ctxMeta.companyId, hdrIds],
      );
      const hdrById = new Map(lockedHdrs.rows.map((r) => [r.id, r]));
      for (const hu of plan.cartelaHeaderUpdates) {
        const cur = hdrById.get(hu.cartelaId);
        if (!cur) continue;
        await client.query(
          `UPDATE cartela_labels SET title=$3, art_code=$4, design_no=$5, updated_at=now() WHERE id=$1 AND company_id=$2`,
          [hu.cartelaId, ctxMeta.companyId, hu.newTitle, hu.newArtCode, hu.newDesignNo],
        );
        cartelaHeaderChangesLog.push({
          id: hu.cartelaId,
          serialNo: hu.serialNo,
          before: { title: cur.title ?? '', art_code: cur.art_code ?? '', design_no: cur.design_no ?? '' },
          after: { title: hu.newTitle, art_code: hu.newArtCode, design_no: hu.newDesignNo },
        });
        cartelaHeadersUpdated += 1;
      }
    }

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
          vCache.set(targetColorId, await ensureVariant(client as never, ctxMeta.companyId, plan.itemId, targetColorId, {
            reactivateInactive: true,
            tracker: defTracker,
          }));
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
      if (movedRolls < plan.changedRollIds.length) {
        throw new BulkColorError(
          `فشل نقل جميع الأتواب المخططة: نُقل ${movedRolls} من أصل ${plan.changedRollIds.length} توب — أُلغيت العملية بالكامل ولم يُسجَّل قرار معتمد`,
          'CONFLICT',
        );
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
        updatedCartelaColorIds.add(cc.cartelaColorId);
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

    // 4) تحديث شجرة التصنيفات (مرحلتان لتفادي تعارض الأكواد أثناء التبديل، وإنشاء L1/L2 للخامات غير المرتبطة بالشجرة بعد، وتعطيل الفارغ المتعارض بأمان)
    const stageForTree = plan.ctx.table.item.stage ?? 'FINISHED';
    let activeL1Id = plan.ctx.table.level1Id;
    let activeL2Id = plan.ctx.table.level2Id;
    if (plan.updateTree && plan.itemPatch?.changed && activeL1Id) {
      const prevL1 = (await client.query<{ name: string; code: string }>(
        `SELECT name, code FROM fabric_categories WHERE id=$1 AND company_id=$2 FOR UPDATE`,
        [activeL1Id, ctxMeta.companyId],
      )).rows[0];
      if (prevL1 && normText(prevL1.name) !== normText(plan.itemPatch.newName)) {
        const otherL1 = (await client.query<{ id: string }>(
          `SELECT id FROM fabric_categories WHERE company_id=$1 AND parent_id IS NULL AND is_active=true AND id<>$2 AND lower(btrim(name))=lower(btrim($3)) AND ($4::text IS NULL OR fabric_stage IS NULL OR fabric_stage=$4::text) LIMIT 1`,
          [ctxMeta.companyId, activeL1Id, plan.itemPatch.newName, plan.ctx.table.item.stage],
        )).rows[0];
        if (!otherL1) {
          await client.query(`UPDATE fabric_categories SET name=$3, updated_at=now() WHERE id=$1 AND company_id=$2`, [activeL1Id, ctxMeta.companyId, plan.itemPatch.newName]);
          mergeCatLog(activeL1Id, { name: prevL1.name }, { name: plan.itemPatch.newName });
        }
      }
      if (activeL2Id && normCode(plan.itemPatch.newCode) !== normCode(plan.itemPatch.oldCode) && plan.itemPatch.newCode) {
        const prevL2 = (await client.query<{ name: string; code: string }>(
          `SELECT name, code FROM fabric_categories WHERE id=$1 AND company_id=$2 FOR UPDATE`,
          [activeL2Id, ctxMeta.companyId],
        )).rows[0];
        if (prevL2) {
          await client.query(`UPDATE fabric_categories SET code=$3, name=$3, updated_at=now() WHERE id=$1 AND company_id=$2`, [activeL2Id, ctxMeta.companyId, plan.itemPatch.newCode]);
          mergeCatLog(activeL2Id, { code: prevL2.code, name: prevL2.name }, { code: plan.itemPatch.newCode, name: plan.itemPatch.newCode });
        }
      }
    }
    if (plan.updateTree && !activeL2Id && plan.needsTreeChainCreate) {
      const targetItemName = plan.itemPatch?.newName ?? plan.ctx.table.item.name;
      const targetItemCode = (plan.itemPatch?.newCode ?? plan.ctx.table.item.dsan) || 'PLAIN';
      if (!activeL1Id) {
        const foundL1 = (await client.query<{ id: string }>(
          `SELECT id FROM fabric_categories WHERE company_id=$1 AND parent_id IS NULL AND is_active=true AND lower(btrim(name))=lower(btrim($2)) AND ($3::text IS NULL OR fabric_stage IS NULL OR fabric_stage=$3::text) LIMIT 1`,
          [ctxMeta.companyId, targetItemName, plan.ctx.table.item.stage],
        )).rows[0];
        if (foundL1) activeL1Id = foundL1.id;
        else {
          const ins1 = await client.query<{ id: string }>(
            `INSERT INTO fabric_categories(company_id, parent_id, code, name, is_active, fabric_stage) VALUES ($1,NULL,$2,$2,true,$3) RETURNING id`,
            [ctxMeta.companyId, targetItemName, stageForTree],
          );
          activeL1Id = ins1.rows[0].id;
          createdCategoryIds.push(activeL1Id);
        }
      }
      const ins2 = await client.query<{ id: string }>(
        `INSERT INTO fabric_categories(company_id, parent_id, code, name, is_active, fabric_stage) VALUES ($1,$2,$3,$3,true,$4) RETURNING id`,
        [ctxMeta.companyId, activeL1Id, targetItemCode, stageForTree],
      );
      activeL2Id = ins2.rows[0].id;
      createdCategoryIds.push(activeL2Id);
    }
    if (plan.updateTree && activeL2Id) {
      const l2Id = activeL2Id;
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
            `INSERT INTO fabric_categories(company_id, parent_id, code, name, is_active, fabric_stage) VALUES ($1,$2,$3,$3,true,$4) RETURNING id`,
            [ctxMeta.companyId, l2Id, colorName, stageForTree],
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
            `INSERT INTO fabric_categories(company_id, parent_id, code, name, is_active, fabric_stage) VALUES ($1,$2,$3,$3,true,$4) RETURNING id`,
            [ctxMeta.companyId, l3.id, colorCode, stageForTree],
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
    }

    for (const [catId, pair] of catLogMap) {
      await logChange(client as never, opId, 'category', catId, pair.before, pair.after);
    }

    // 4.4) حذف ألوان الكارتيلة الفارغة (0 توب) المحددة في «تعطيل وحذف» مع حفظ السجل كاملاً للتراجع بنفس id والباركود
    const deletedCartelaIdsSet = new Set<string>();
    if (plan.cartelaDeletions.length > 0) {
      const delIds = plan.cartelaDeletions.map((d) => d.cartelaColorId);
      for (const del of plan.cartelaDeletions) {
        const label = `«${del.nameAr} / ${del.colorCode}» بالكارتيلة ${del.serialNo}`;
        const rowCtx = plan.ctx.table.rows.find((r) => r.cartela?.id === del.cartelaColorId);
        const cChecks = (await client.query<{
          lifecycle: string; copies: number; stock_levels: number; recovered: number; replacements: number; any_rolls: number;
        }>(
          `SELECT
             cl.lifecycle,
             (SELECT count(*)::int FROM cartela_copies cp WHERE cp.color_id = c.id) AS copies,
             (SELECT count(*)::int FROM cartela_stock_levels sl WHERE sl.color_id = c.id) AS stock_levels,
             (SELECT count(*)::int FROM cartela_recovered_tokens rt WHERE rt.company_id = c.company_id AND rt.color_id = c.id) AS recovered,
             (SELECT count(*)::int FROM cartela_label_colors rc WHERE rc.company_id = c.company_id AND rc.replacement_color_id = c.id) AS replacements,
             CASE WHEN $3::uuid IS NOT NULL THEN (SELECT count(*)::int FROM fabric_rolls r WHERE r.company_id = c.company_id AND r.item_id = $4::uuid AND r.color_id = $3::uuid) ELSE 0 END AS any_rolls
           FROM cartela_label_colors c
           JOIN cartela_labels cl ON cl.id = c.cartela_label_id AND cl.company_id = c.company_id
          WHERE c.company_id = $1 AND c.id = $2 FOR UPDATE OF c`,
          [ctxMeta.companyId, del.cartelaColorId, rowCtx?.colorId ?? null, plan.itemId],
        )).rows[0];
        if (!cChecks) continue;
        if (cChecks.lifecycle !== 'active') throw new BulkColorError(`لا يمكن حذف ${label}: الكارتيلة غير فعالة`, 'CONFLICT');
        if (cChecks.any_rolls > 0) throw new BulkColorError(`لا يمكن حذف ${label}: يوجد ${cChecks.any_rolls} سجل توب (بما فيها غير الفعال)`, 'CONFLICT');
        if (cChecks.copies > 0) throw new BulkColorError(`لا يمكن حذف ${label}: توجد ${cChecks.copies} نسخة كارتيلة مرتبطة به`, 'CONFLICT');
        if (cChecks.stock_levels > 0) throw new BulkColorError(`لا يمكن حذف ${label}: يوجد رصيد كارتيلة مرتبط به`, 'CONFLICT');
        if (cChecks.recovered > 0) throw new BulkColorError(`لا يمكن حذف ${label}: يوجد رمز مسترجع مرتبط به`, 'CONFLICT');
        if (cChecks.replacements > 0) throw new BulkColorError(`لا يمكن حذف ${label}: يوجد لون بديل يشير إليه`, 'CONFLICT');
      }
      const fullRows = await client.query<{ row_data: Record<string, unknown> }>(
        `SELECT to_jsonb(c) AS row_data FROM cartela_label_colors c WHERE c.company_id=$1 AND c.id = ANY($2::uuid[]) FOR UPDATE`,
        [ctxMeta.companyId, delIds],
      );
      await client.query(`SELECT set_config('app.cartela_undo', 'on', true), set_config('app.cartela_actor', $1, true)`, [ctxMeta.userId ?? '']);
      try {
        await client.query(`DELETE FROM cartela_label_colors WHERE company_id=$1 AND id = ANY($2::uuid[])`, [ctxMeta.companyId, delIds]);
      } finally {
        await client.query(`SELECT set_config('app.cartela_undo', 'off', true)`);
      }
      for (const fr of fullRows.rows) {
        deletedCartelaColors.push(fr.row_data);
        deletedCartelaIdsSet.add(String(fr.row_data.id));
      }
      cartelaDeleted += fullRows.rows.length;
    }

    // 4.5) إعادة ربط ألوان الكارتيلات المحددة التي بقي fabric_color_id فيها يشير إلى لون قديم/خاطئ
    // قبل الخطوة 5 و5b — بدون تغيير الباركود أو الاسم أو الكود، ومع التسجيل في cartelaChanges ليعمل التراجع.
    const relinkSourceColorIds = new Set<string>([...movedFromColorIds]);
    const deactivatedColorIds = new Set<string>(plan.deactivatedVariants.map((d) => d.colorId));
    for (const cid of deactivatedColorIds) relinkSourceColorIds.add(cid);

    if (relinkSourceColorIds.size > 0 && plan.selectedCartelaIds.length > 0) {
      const staleCcRes = await client.query<{
        id: string; cartela_label_id: string; serial_no: string;
        name_ar: string; color_code: string; barcode_code: string;
        fabric_color_id: string; fc_name_ar: string | null; fc_name_tr: string | null; fc_code: string | null;
      }>(
        `SELECT c.id, c.cartela_label_id, cl.serial_no,
                COALESCE(c.name_ar, '') AS name_ar, COALESCE(c.color_code, '') AS color_code,
                COALESCE(c.barcode_code, '') AS barcode_code, c.fabric_color_id,
                fc.name_ar AS fc_name_ar, fc.name_tr AS fc_name_tr,
                COALESCE(NULLIF(fc.color_code, ''), fc.supplier_color_code, '') AS fc_code
           FROM cartela_label_colors c
           JOIN cartela_labels cl ON cl.id = c.cartela_label_id AND cl.company_id = c.company_id
           LEFT JOIN fabric_colors fc ON fc.id = c.fabric_color_id
          WHERE c.company_id = $1
            AND cl.fabric_item_id = $2
            AND cl.lifecycle = 'active'
            AND c.cartela_label_id = ANY($3::uuid[])
            AND c.fabric_color_id = ANY($4::uuid[])
          FOR UPDATE OF c`,
        [ctxMeta.companyId, plan.itemId, plan.selectedCartelaIds, [...relinkSourceColorIds]],
      );
      for (const cc of staleCcRes.rows) {
        if (updatedCartelaColorIds.has(cc.id) || deletedCartelaIdsSet.has(cc.id)) continue;
        const ccKey = keyOf(cc.name_ar, cc.color_code);
        const linkedKey = keyOf(String(cc.fc_name_ar || cc.fc_name_tr || ''), String(cc.fc_code || ''));
        const isFromMoved = movedFromColorIds.has(cc.fabric_color_id);
        const isWrongLinkOnDeact = deactivatedColorIds.has(cc.fabric_color_id) && ccKey !== linkedKey;
        if (!isFromMoved && !isWrongLinkOnDeact) continue;
        // نبحث فقط في الأهداف النهائية أو سجل لون معزول مطابق لنفس الاسم والكود
        if (isFromMoved && !colorOf.has(ccKey) && ccKey === linkedKey) continue;
        let nextColorId: string | null = colorOf.get(ccKey) ?? null;
        if (!nextColorId) {
          const found = await resolveIsolatedColorForItem(client, {
            companyId: ctxMeta.companyId,
            itemId: plan.itemId,
            nameAr: cc.name_ar,
            colorCode: cc.color_code,
            allowCreate: false,
            throwOnInactive: true,
            matchCodeAsCommercial: false,
          });
          nextColorId = found?.id ?? null;
        }
        if (!nextColorId || nextColorId === cc.fabric_color_id) {
          throw new BulkColorError(
            `لا يوجد سجل لون مطابق لإعادة ربط اللون «${cc.name_ar} / ${cc.color_code}» في الكارتيلة ${cc.serial_no} — أُلغيت العملية بالكامل`,
            'CONFLICT',
          );
        }
        await client.query(
          `UPDATE cartela_label_colors SET fabric_color_id=$3, updated_at=now() WHERE id=$1 AND company_id=$2`,
          [cc.id, ctxMeta.companyId, nextColorId],
        );
        cartelaChangesLog.push({
          id: cc.id,
          before: { name_ar: cc.name_ar, color_code: cc.color_code, barcode_code: cc.barcode_code, fabric_color_id: cc.fabric_color_id },
          after: { name_ar: cc.name_ar, color_code: cc.color_code, barcode_code: cc.barcode_code, fabric_color_id: nextColorId },
        });
        updatedCartelaColorIds.add(cc.id);
        cartelaRelinked += 1;
        cartelaUpdated += 1;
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

  // 7) تحقق برمجي بعد التنفيذ: يُمنع تغيّر أي توب أو كارتيلة غير مستهدفة أو أي سجل لون مشترك
  const afterNonTarget = await snapshotNonTargetState(client, ctxMeta.companyId, plan.itemId, watchedSharedColorIds);
  if (
    afterNonTarget.otherRollsHash !== beforeNonTarget.otherRollsHash
    || afterNonTarget.otherCartelasHash !== beforeNonTarget.otherCartelasHash
    || afterNonTarget.watchedColorsHash !== beforeNonTarget.watchedColorsHash
  ) {
    throw new BulkColorError('فشل التحقق البرمجي من العزل: تأثرت بيانات خامة غير مستهدفة أو لون مشترك — أُلغيت العملية بالكامل', 'CONFLICT');
  }

  // 8) تسجيل قرار التصحيح المعتمد ببصمة الحالة الجديدة لمنع عودة التعارض المحسوم عند إعادة التدقيق أو المزامنة
  const postCtx = await loadItemInternalContext(client, ctxMeta.companyId, {
    itemId: plan.itemId,
    cartelaId: ctxMeta.cartelaId ?? null,
  });
  const approvedRollIds = [...new Set([...plan.changedRollIds, ...postCtx.rolls.map((r) => String(r.id))])];
  const differsFromImportOriginal = postCtx.rolls.some((r) => {
    const on = normText(r.orig_name);
    const oc = normCode(r.orig_code);
    const oin = normText(r.orig_item_name);
    const oic = normCode(r.orig_item_code);
    return (
      (on && on !== normText(r.cname))
      || (oc && oc !== normCode(r.ccode))
      || (oin && oin !== normText(postCtx.table.item.name))
      || (oic && oic !== normCode(postCtx.table.item.dsan))
    );
  });
  const confirmedRollColors: Record<string, string> = {};
  for (const r of postCtx.rolls) {
    if (r.color_id) confirmedRollColors[String(r.id)] = String(r.color_id);
  }
  const isAutomatedBatch = Boolean(ctxMeta.isAutomatedBatch);
  const approvedDecision = {
    version: 1,
    itemId: plan.itemId,
    decidedAt: new Date().toISOString(),
    decidedByUserId: ctxMeta.userId,
    reason: input.reason.trim(),
    approvedFingerprint: postCtx.table.auditFingerprint ?? '',
    approvedRollIds,
    confirmedRollColors,
    isAutomatedBatch,
    resolvedConflictKinds: [...new Set([
      ...(plan.itemPatch?.changed ? ['ITEM_IDENTITY_MISMATCH'] : []),
      ...(plan.sharedIsolations.length ? ['SHARED_OR_DUPLICATE_COLOR'] : []),
      ...(plan.deactivatedVariants.length || plan.treeDeactivations.length ? ['EMPTY_DEF'] : []),
      ...(plan.treeCreates.length || plan.cartelaAdditions.length ? ['MISSING_IN_TREE_OR_CARTELA'] : []),
      ...(plan.changedRollIds.length || plan.treeMoves.length || plan.cartelaUpdates.length ? ['COLOR_NAME_OR_CODE_MISMATCH', 'STOCK_TREE_CARTELA_DIFF'] : []),
    ])],
    differsFromImportOriginal,
  };

  const remainingConflictDetails = postCtx.table.rows
    .filter((r) => r.conflicts.length > 0)
    .map((r) => ({
      rowKey: r.rowKey,
      label: `${r.defaultTargetName} ${r.defaultTargetCode}`.trim(),
      conflicts: r.conflicts,
    }));

  const summary = {
    itemId: plan.itemId,
    cartelaId: ctxMeta.cartelaId ?? null,
    source: isImportAudit ? 'IMPORT_AUDIT' : 'CARTELA',
    isAutomatedBatch,
    itemPatch: plan.itemPatch,
    rolls: movedRolls,
    meters: plan.totals.meters,
    kg: plan.totals.kg,
    treeNodesUpdated: treeUpdated,
    cartelaColorsUpdated: cartelaUpdated,
    cartelaColorsAdded: cartelaAdded,
    cartelaColorsDeleted: cartelaDeleted,
    cartelaRelinked,
    cartelaHeadersUpdated,
    variantsDeactivated,
    preservedBarcodes: plan.preserveBarcodes ? cartelaUpdated : 0,
    isolatedColorsCount: isolatedColorIds.length,
    isolatedColors: plan.sharedIsolations.map(({ oldColorId: _omit, ...rest }) => rest),
    nonTargetIsolationVerified: true,
    excludedCartelas: plan.excludedCartelas.map((c) => c.serialNo),
    excludedCartelaPrevApproved: plan.excludedCartelas.map((c) => ({ cartelaId: c.id, approved: c.approved })),
    cartelaChanges: cartelaChangesLog,
    cartelaHeaderChanges: cartelaHeaderChangesLog,
    addedCartelaColorIds,
    deletedCartelaColors,
    variantChanges: variantChangesLog,
    createdVariantIds: defTracker.createdVariantIds,
    reactivatedVariantIds: defTracker.reactivatedVariantIds,
    createdColorIds: defTracker.createdColorIds,
    createdCategoryIds,
    remainingConflicts: postCtx.table.totals.conflicts,
    remainingConflictDetails,
    approvedDecision,
  };

  await client.query(`UPDATE taxonomy_operations SET summary=$2::jsonb WHERE id=$1`, [opId, JSON.stringify(summary)]);

  if (ctxMeta.cartelaId) {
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
  }

  await insertAuditLog(client as never, {
    companyId: ctxMeta.companyId,
    userId: ctxMeta.userId,
    action: isImportAudit ? 'IMPORT_AUDIT_BULK_CORRECTION' : 'CARTELA_BULK_COLOR_CORRECTION',
    entityType: isImportAudit ? 'fabric_item' : 'cartela_label',
    entityId: isImportAudit ? plan.itemId : ctxMeta.cartelaId!,
    details: { operationId: opId, itemId: plan.itemId, rolls: movedRolls, treeUpdated, cartelaUpdated, cartelaAdded, cartelaHeadersUpdated, variantsDeactivated, nonTargetIsolationVerified: true },
  });

  return { operationId: opId, duplicate: false, summary };
}
