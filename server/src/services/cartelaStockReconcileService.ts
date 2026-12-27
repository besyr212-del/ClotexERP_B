import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { commercialItemCodeSql } from '../utils/commercialItemCode.js';
import { operationalNodeSql } from '../utils/operationalNodeSql.js';
import { normText, normCode } from './fabricImportAuditCore.js';
import { buildColorBarcodeCode, normalizeColorCode, validateColorCode } from './cartelaColorService.js';
import { computeTreeColorSuggestions, addTreeColorsToCartela, addColorToTreeFromCartela, TreeColorError } from './cartelaTreeColorService.js';
import { resolveFabricClassificationWithClient } from './fabricClassificationService.js';
import { applyRelink, logChange, logOperation, undoOperation } from './fabricTaxonomyService.js';
import { retargetItemColors, syncCategoryUpdateToMasterData } from './syncCategoryToMasterData.js';
import { applyColorTable, previewColorTable } from './fabricTaxonomyColorTableService.js';
import { checkCategoryNode } from './fabricCategoryGuard.js';
import { stageForNewNode } from './fabricCategoryStage.js';
import { findColorConflictForItem } from '../utils/classificationConflict.js';
import { insertAuditLog } from './auditLogService.js';
import { compareColorCodes, compareColorNames } from '../utils/colorCodeSort.js';
import { acquireTaxonomyLock, checkColorSharedAcrossItems, withScopedBulkGuard } from './taxonomyHistorySnapshot.js';

/**
 * «مطابقة مع المخزون»: مقارنة ثلاثية (شجرة التصنيفات ⟷ المخزون الفعلي ⟷ الكارتيلة)
 * مع عزل صارم بالمعرّف الفعلي للخامة (fabric_item_id) والشركة والمرحلة.
 * جميع القرارات صريحة وبمعاينة موحّدة (مع كشف المعاينة القديمة) وقابلة للتراجع الآمن.
 * الباركودات المطبوعة ثابتة افتراضياً ولا يُعاد توليدها إلا بقرار وصلاحية مستقلة.
 */
type Db = Pick<PoolClient, 'query'>;

export type ReconcileStatus = 'MATCHED' | 'TREE_STOCK_NOT_IN_CARTELA' | 'STOCK_NOT_IN_TREE' | 'DIFFERS' | 'TREE_NO_STOCK' | 'CARTELA_NOT_IN_TREE';
export type ReviewState = 'NOT_REVIEWED' | 'NEEDS_RECONCILE' | 'PARTIAL' | 'APPROVED' | 'NEW_DIFFERENCES';
export type ResolveAction =
  | 'ADOPT_TREE'
  | 'ADOPT_STOCK'
  | 'ADOPT_CARTELA'
  | 'MANUAL_EDIT'
  | 'ADD_SHADE'
  | 'CARTELA_ONLY'
  | 'MERGE_INTO'
  | 'SWAP_CODES'
  | 'DEFER';

export type StockQty = { rolls: number; meters: number; kg: number; availableRolls: number; reservedRolls: number; availableMeters: number; reservedMeters: number; availableKg: number; reservedKg: number };
export type RollBreakdown = { available: number; reserved: number; sold: number; externalMfg: number };
export type RelatedCode = { source: 'TREE' | 'STOCK' | 'CARTELA'; name: string; code: string };
export type LinkedCartelaInfo = { id: string; serialNo: string; title: string; colorCount: number; approved: boolean };
export type AffectedCartelaPreview = {
  id: string; serialNo: string; title: string; hasColor: boolean;
  currentName: string | null; currentCode: string | null; barcodeCode: string | null;
  willUpdate: boolean; willConflict: boolean;
};
export type UnifiedPreview = {
  previewToken: string;
  item: { id: string | null; name: string; dsan: string; stage: 'FINISHED'; branchName: string };
  before: { name: string | null; code: string | null };
  after: { name: string | null; code: string | null };
  rolls: { count: number; barcodes: string[]; totalBarcodes: number };
  totals: { meters: number; kg: number };
  breakdown: RollBreakdown;
  affectedCartelas: AffectedCartelaPreview[];
  changes: { create: string[]; update: string[]; deactivate: string[] };
  conflicts: { resolved: string[]; remaining: string[] };
  warnings: string[];
  blockers: string[];
};

export type ReconcileRow = {
  key: string;
  colorName: string;
  treeName: string | null; treeCode: string | null; treeCategoryId: string | null; treeCodeCategoryId: string | null;
  stockName: string | null; stockCode: string | null; stockColorIds: string[];
  cartelaName: string | null; cartelaCode: string | null; cartelaColorId: string | null;
  qty: StockQty;
  status: ReconcileStatus;
  related: RelatedCode[];
  suggestedAction: string;
  deferredNote: string | null;
  blockedReason: string | null;
  suggestedTargetCodeCategoryId: string | null;
  allowedActions: ResolveAction[];
};

export type ReconcileResult = {
  cartelaId: string; serialNo: string; material: string; dsan: string; treeMatched: boolean; level1Id: string | null; level2Id: string | null;
  branchName: string; fabricItemId: string | null; matchedItemIds: string[]; stage: 'FINISHED';
  ambiguousMatches: Awaited<ReturnType<typeof computeTreeColorSuggestions>>['ambiguousMatches'];
  ambiguousItems: Array<{ id: string; name: string; code: string; stage: string | null; rolls: number }>;
  linkedCartelas: LinkedCartelaInfo[];
  previewToken: string;
  rows: ReconcileRow[];
  counts: Record<ReconcileStatus, number>;
  remaining: number;
  review: { state: ReviewState; approved: boolean; reviewedAt: string | null; reviewedBy: string | null; approvedAt: string | null; approvedBy: string | null; newKeys: string[] };
  totals: { rolls: number; meters: number; kg: number };
};

export class ReconcileError extends Error {
  constructor(message: string, public code: 'NOT_FOUND' | 'VALIDATION' | 'CONFLICT' | 'STALE_PREVIEW') { super(message); }
}

const emptyQty = (): StockQty => ({ rolls: 0, meters: 0, kg: 0, availableRolls: 0, reservedRolls: 0, availableMeters: 0, reservedMeters: 0, availableKg: 0, reservedKg: 0 });
const keyOf = (name: string, code: string) => `${normText(name)}|${normCode(code)}`;
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const normShade = (s: string) => String(s ?? '').normalize('NFKC').trim().toLowerCase();

const ACTIONS_TEXT: Record<ReconcileStatus, string> = {
  MATCHED: 'لا إجراء — متطابق',
  TREE_STOCK_NOT_IN_CARTELA: 'إضافة اللون للكارتيلة',
  STOCK_NOT_IN_TREE: 'إضافة درجة جديدة للشجرة (وللكارتيلة) أو تصحيح ارتباط الأتواب بعد مراجعة البضاعة',
  DIFFERS: 'قرار المستخدم بعد مراجعة البضاعة: اعتماد الشجرة، أو المخزون، أو الكارتيلة، أو تبديل الأكواد، أو تعديل يدوي',
  TREE_NO_STOCK: 'لا إجراء — معرّف بالشجرة بلا رصيد (يُضاف للكارتيلة عند الحاجة)',
  CARTELA_NOT_IN_TREE: 'اعتماد الكارتيلة لإنشاء التعريف بالشجرة (دون مخزون وهمي) أو التأجيل',
};

/** الأتواب الفعلية بعزل صارم بمعرّف الخامة (effectiveItemId) عند توفره، ومنع خلط خامتين بنفس الاسم والدسان. */
async function resolveEffectiveItem(db: Db, companyId: string, cartItemId: string | null, chosenItemId: string | null, material: string, dsan: string, standalone: boolean) {
  if (standalone) return { effectiveItemId: null as string | null, ambiguousItems: [] as ReconcileResult['ambiguousItems'] };
  const explicit = cartItemId ?? chosenItemId ?? null;
  if (explicit) return { effectiveItemId: explicit, ambiguousItems: [] as ReconcileResult['ambiguousItems'] };
  if (!material && !dsan) return { effectiveItemId: null as string | null, ambiguousItems: [] as ReconcileResult['ambiguousItems'] };
  const matches = (await db.query<{ id: string; name: string; code: string; stage: string | null; rolls: number }>(
    `SELECT fi.id, fi.name, ${commercialItemCodeSql('fi')} AS code, fi.fabric_stage AS stage,
            (SELECT count(*)::int FROM fabric_rolls r WHERE r.company_id=fi.company_id AND r.item_id=fi.id AND r.status IN ('AVAILABLE','RESERVED') AND r.inspection_hold_ref IS NULL AND COALESCE(r.inspection_disposition,'') NOT IN ('SCRAP_PENDING','SCRAPPED','DEFECTIVE','REWORK','PENDING_DECISION')) AS rolls
       FROM fabric_items fi
      WHERE fi.company_id=$1
        AND ($2 = '' OR lower(btrim(fi.name)) = lower($2))
        AND lower(${commercialItemCodeSql('fi')}) = lower($3)
        AND fi.fabric_stage IS DISTINCT FROM 'RAW' AND fi.is_active
      ORDER BY fi.created_at LIMIT 20`,
    [companyId, material, dsan],
  )).rows;
  if (matches.length > 1) return { effectiveItemId: null as string | null, ambiguousItems: matches.map((m) => ({ ...m, rolls: Number(m.rolls) })) };
  if (matches.length === 1) return { effectiveItemId: matches[0].id, ambiguousItems: [] as ReconcileResult['ambiguousItems'] };
  return { effectiveItemId: null as string | null, ambiguousItems: [] as ReconcileResult['ambiguousItems'] };
}

async function loadStock(db: Db, companyId: string, effectiveItemId: string | null) {
  if (!effectiveItemId) return { rows: [] as Array<{ item_id: string; color_id: string; name: string | null; code: string | null; status: string; entry_basis: string | null; rolls: number; qty: number }> };
  return db.query<{ item_id: string; color_id: string; name: string | null; code: string | null; status: string; entry_basis: string | null; rolls: number; qty: number }>(
    `SELECT fi.id AS item_id, fc.id AS color_id, btrim(coalesce(nullif(fc.name_ar,''), fc.name_tr, '')) AS name, btrim(coalesce(fc.color_code,'')) AS code,
            r.status, r.entry_basis, count(*)::int AS rolls, COALESCE(sum(r.length_m),0)::float AS qty
       FROM fabric_rolls r
       JOIN fabric_items fi ON fi.id = r.item_id AND fi.company_id = r.company_id
       JOIN fabric_colors fc ON fc.id = r.color_id
      WHERE r.company_id = $1 AND r.status IN ('AVAILABLE','RESERVED')
        AND r.inspection_hold_ref IS NULL
        AND COALESCE(r.inspection_disposition, '') NOT IN ('SCRAP_PENDING', 'SCRAPPED', 'DEFECTIVE', 'REWORK', 'PENDING_DECISION')
        AND r.item_id = $2
        AND fi.fabric_stage IS DISTINCT FROM 'RAW'
      GROUP BY 1, 2, 3, 4, 5, 6`, [companyId, effectiveItemId]);
}

async function loadLinkedCartelas(db: Db, companyId: string, effectiveItemId: string | null, currentCartelaId: string): Promise<LinkedCartelaInfo[]> {
  if (!effectiveItemId) {
    const self = (await db.query<{ id: string; serial_no: string; title: string; cnt: number; approved: boolean }>(
      `SELECT cl.id, cl.serial_no, cl.title,
              (SELECT count(*)::int FROM cartela_label_colors c WHERE c.cartela_label_id=cl.id AND c.company_id=cl.company_id) AS cnt,
              COALESCE((SELECT approved FROM cartela_stock_reviews rv WHERE rv.cartela_id=cl.id AND rv.company_id=cl.company_id), false) AS approved
         FROM cartela_labels cl WHERE cl.id=$1 AND cl.company_id=$2`,
      [currentCartelaId, companyId],
    )).rows;
    return self.map((x) => ({ id: x.id, serialNo: x.serial_no, title: x.title, colorCount: x.cnt, approved: x.approved }));
  }
  const rows = (await db.query<{ id: string; serial_no: string; title: string; cnt: number; approved: boolean }>(
    `SELECT cl.id, cl.serial_no, cl.title,
            (SELECT count(*)::int FROM cartela_label_colors c WHERE c.cartela_label_id=cl.id AND c.company_id=cl.company_id) AS cnt,
            COALESCE((SELECT approved FROM cartela_stock_reviews rv WHERE rv.cartela_id=cl.id AND rv.company_id=cl.company_id), false) AS approved
       FROM cartela_labels cl
      WHERE cl.company_id=$1 AND cl.fabric_item_id=$2
        AND (cl.lifecycle = 'active' OR cl.id = $3)
      ORDER BY (cl.id = $3) DESC, cl.serial_no`,
    [companyId, effectiveItemId, currentCartelaId],
  )).rows;
  return rows.map((x) => ({ id: x.id, serialNo: x.serial_no, title: x.title, colorCount: x.cnt, approved: x.approved }));
}

function computeToken(parts: unknown): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24);
}

export async function computeReconcile(
  db: Db,
  companyId: string,
  cartelaId: string,
  chosenLevel2Id?: string | null,
  chosenItemId?: string | null,
): Promise<ReconcileResult> {
  const sug = await computeTreeColorSuggestions(db, companyId, cartelaId, undefined, chosenLevel2Id ?? null, chosenItemId ?? null);
  const cart = (await db.query<{ serial_no: string; fabric_item_id: string | null; branch_name: string }>(
    `SELECT cl.serial_no, cl.fabric_item_id, COALESCE(co.name, '') AS branch_name
       FROM cartela_labels cl LEFT JOIN companies co ON co.id = cl.company_id
      WHERE cl.id=$1 AND cl.company_id=$2`,
    [cartelaId, companyId],
  )).rows[0];
  if (!cart) throw new ReconcileError('الكارتيلة غير موجودة', 'NOT_FOUND');

  // ── الشجرة (الفعّالة تشغيلياً) ──
  type TreeEntry = { name: string; code: string; l3: string; l4: string };
  const tree: TreeEntry[] = []; const treeNoCode = new Set<string>();
  let treeMaterial = sug.material;
  if (sug.treeMatched && sug.level1Id && sug.level2Id) {
    treeMaterial = (await db.query<{ name: string }>('SELECT name FROM fabric_categories WHERE id=$1', [sug.level1Id])).rows[0]?.name ?? sug.material;
    const nodes = await db.query(
      `SELECT c3.id AS l3, c3.name AS colour, c4.id AS l4, c4.code AS code
         FROM fabric_categories c3
         LEFT JOIN fabric_categories c4 ON c4.parent_id = c3.id AND c4.company_id = c3.company_id AND ${operationalNodeSql('c4')}
        WHERE c3.company_id = $1 AND c3.parent_id = $2 AND ${operationalNodeSql('c3')} AND (c3.fabric_stage IS NULL OR c3.fabric_stage = 'FINISHED')`,
      [companyId, sug.level2Id],
    );
    for (const n of nodes.rows) {
      const name = String(n.colour ?? '').trim();
      if (n.l4 && String(n.code ?? '').trim()) tree.push({ name, code: normalizeColorCode(String(n.code)), l3: n.l3 as string, l4: n.l4 as string });
      else treeNoCode.add(normText(name));
    }
  }

  // ── عزل الخامة بالمعرّف الفعلي ──
  const { effectiveItemId, ambiguousItems } = await resolveEffectiveItem(db, companyId, cart.fabric_item_id, chosenItemId ?? null, treeMaterial || sug.material, sug.dsan, sug.standalone);
  const stockRows = await loadStock(db, companyId, effectiveItemId);
  const linkedCartelas = await loadLinkedCartelas(db, companyId, effectiveItemId, cartelaId);

  type StockEntry = { name: string; code: string; colorIds: Set<string>; qty: StockQty };
  const stock = new Map<string, StockEntry>();
  const stockItemIds = new Set<string>();
  for (const s of stockRows.rows) {
    stockItemIds.add(s.item_id);
    const name = String(s.name ?? '').trim(); const code = normalizeColorCode(String(s.code ?? ''));
    if (!name && !code) continue;
    const k = keyOf(name, code);
    const e = stock.get(k) ?? { name, code, colorIds: new Set<string>(), qty: emptyQty() };
    e.colorIds.add(s.color_id);
    const w = s.entry_basis === 'WEIGHT'; const res = s.status === 'RESERVED';
    e.qty.rolls += s.rolls; if (res) e.qty.reservedRolls += s.rolls; else e.qty.availableRolls += s.rolls;
    if (w) { e.qty.kg += s.qty; if (res) e.qty.reservedKg += s.qty; else e.qty.availableKg += s.qty; }
    else { e.qty.meters += s.qty; if (res) e.qty.reservedMeters += s.qty; else e.qty.availableMeters += s.qty; }
    stock.set(k, e);
  }

  // ── الكارتيلة ──
  const cc = await db.query<{ id: string; color_code: string | null; name_ar: string | null; barcode_code: string | null }>(
    `SELECT id, color_code, name_ar, barcode_code FROM cartela_label_colors WHERE cartela_label_id=$1 AND company_id=$2 ORDER BY sort_order, color_no`,
    [cartelaId, companyId],
  );
  const cartela = new Map<string, { id: string; name: string; code: string; barcode: string }>();
  for (const r of cc.rows) {
    const name = String(r.name_ar ?? '').trim();
    const code = normalizeColorCode(String(r.color_code ?? ''));
    cartela.set(keyOf(name, code), { id: r.id, name, code, barcode: String(r.barcode_code ?? '') });
  }

  const treeBy = new Map<string, TreeEntry>(tree.map((t) => [keyOf(t.name, t.code), t]));
  const treeCodesByName = new Map<string, TreeEntry[]>(); const treeByCode = new Map<string, TreeEntry[]>();
  for (const t of tree) {
    (treeCodesByName.get(normText(t.name)) ?? treeCodesByName.set(normText(t.name), []).get(normText(t.name))!).push(t);
    (treeByCode.get(normCode(t.code)) ?? treeByCode.set(normCode(t.code), []).get(normCode(t.code))!).push(t);
  }

  // قرارات «تأجيل» سابقة
  const deferred = new Map<string, string>();
  const dlatest = await db.query<{ color_key: string; note: string | null; status: string }>(
    `SELECT DISTINCT ON (color_key) color_key, note, status FROM cartela_reconcile_actions WHERE cartela_id=$1 AND company_id=$2 AND action='DEFER' ORDER BY color_key, created_at DESC`,
    [cartelaId, companyId],
  );
  for (const d of dlatest.rows) if (d.status === 'DEFERRED') deferred.set(d.color_key, d.note ?? '');

  const candIds = new Set<string>(sug.candidates.map((c) => c.codeCategoryId));
  const keys = new Set<string>([...treeBy.keys(), ...stock.keys(), ...cartela.keys()]);
  const rows: ReconcileRow[] = [];
  for (const k of keys) {
    const T = treeBy.get(k), S = stock.get(k), C = cartela.get(k);
    const name = (T ?? S ?? C)!.name; const code = (T ?? S ?? C)!.code;
    const nn = normText(name); const cn = normCode(code);
    const related: RelatedCode[] = [];
    const addRel = (source: RelatedCode['source'], n: string, c: string) => {
      if (!related.some((x) => x.source === source && normText(x.name) === normText(n) && normCode(x.code) === normCode(c))) related.push({ source, name: n, code: c });
    };
    for (const t of treeCodesByName.get(nn) ?? []) if (normCode(t.code) !== cn) addRel('TREE', t.name, t.code);
    for (const t of treeByCode.get(cn) ?? []) if (normText(t.name) !== nn) addRel('TREE', t.name, t.code);
    for (const s of stock.values()) if ((normText(s.name) === nn && normCode(s.code) !== cn) || (normCode(s.code) === cn && normText(s.name) !== nn)) addRel('STOCK', s.name, s.code);
    for (const c of cartela.values()) if ((normText(c.name) === nn && normCode(c.code) !== cn) || (normCode(c.code) === cn && normText(c.name) !== nn)) addRel('CARTELA', c.name, c.code);

    const treeConflictsHere = (treeCodesByName.get(nn)?.some((t) => normCode(t.code) !== cn) ?? false) || (treeByCode.get(cn)?.some((t) => normText(t.name) !== nn) ?? false) || treeNoCode.has(nn);
    let status: ReconcileStatus;
    if (T && S && C) status = 'MATCHED';
    else if (T && S) status = 'TREE_STOCK_NOT_IN_CARTELA';
    else if (!T && S) status = treeConflictsHere ? 'DIFFERS' : 'STOCK_NOT_IN_TREE';
    else if (T && !S) {
      const stockOther = [...stock.values()].some((s) => normText(s.name) === nn && !treeBy.has(keyOf(s.name, s.code)));
      status = stockOther ? 'DIFFERS' : 'TREE_NO_STOCK';
    } else status = treeConflictsHere ? 'DIFFERS' : 'CARTELA_NOT_IN_TREE';
    if (!T && C && !S && !treeConflictsHere) status = 'CARTELA_NOT_IN_TREE';

    let blockedReason: string | null = null; let suggestedTarget: string | null = null; let takenName = '';
    if (T && !C && !candIds.has(T.l4)) {
      const taken = [...cartela.entries()].find(([ck, cv]) => ck !== k && normalizeColorCode(cv.code) === normalizeColorCode(T.code));
      if (taken) {
        takenName = taken[1].name; suggestedTarget = treeBy.get(taken[0])?.l4 ?? null;
        blockedReason = `الكود ${T.code} مضاف للكارتيلة مسبقاً باسم «${taken[1].name}» — لا يتكرر الكود داخل الكارتيلة، فلا يمكن إضافة «${T.name}» ${T.code}.`;
      } else blockedReason = 'لا يمكن إضافة هذا اللون للكارتيلة بحالة الشجرة الحالية (كود غير صالح أو تعريف غير فعّال أو هوية الكارتيلة لا تطابق التصنيف).';
      if (S && status === 'TREE_STOCK_NOT_IN_CARTELA') status = 'DIFFERS';
    }

    const nameRel = related.some((x) => x.source === 'TREE');
    const allowed: ResolveAction[] = [];
    if (!blockedReason && (status === 'TREE_STOCK_NOT_IN_CARTELA' || (status === 'TREE_NO_STOCK' && !C))) allowed.push('CARTELA_ONLY');
    if (!blockedReason && status === 'DIFFERS' && T && !C) allowed.push('CARTELA_ONLY');
    if (blockedReason && S && T && suggestedTarget) allowed.push('ADOPT_TREE');
    if (blockedReason && T && suggestedTarget) allowed.push('MERGE_INTO');
    if ((status === 'DIFFERS' || status === 'STOCK_NOT_IN_TREE') && S && !T) {
      if (nameRel) allowed.push('ADOPT_TREE', 'ADOPT_STOCK');
      allowed.push('ADD_SHADE');
    }
    if (status === 'DIFFERS' && T && !S) allowed.push('ADOPT_STOCK');
    // P1: اعتماد الكارتيلة (دون إنشاء مخزون وهمي) + التعديل اليدوي + تبديل الأكواد
    if (C && (status === 'CARTELA_NOT_IN_TREE' || status === 'DIFFERS')) allowed.push('ADOPT_CARTELA');
    if (status !== 'MATCHED' && (S || T || C)) allowed.push('MANUAL_EDIT');
    if (keys.size >= 2 && (S || T || C)) allowed.push('SWAP_CODES');
    if (status !== 'MATCHED' && status !== 'TREE_NO_STOCK') allowed.push('DEFER');

    rows.push({
      key: k, colorName: name,
      treeName: T?.name ?? null, treeCode: T?.code ?? null, treeCategoryId: T?.l3 ?? null, treeCodeCategoryId: T?.l4 ?? null,
      stockName: S?.name ?? null, stockCode: S ? S.code : null, stockColorIds: S ? [...S.colorIds] : [],
      cartelaName: C?.name ?? null, cartelaCode: C?.code ?? null, cartelaColorId: C?.id ?? null,
      qty: S ? { ...S.qty, meters: r3(S.qty.meters), kg: r3(S.qty.kg), availableMeters: r3(S.qty.availableMeters), reservedMeters: r3(S.qty.reservedMeters), availableKg: r3(S.qty.availableKg), reservedKg: r3(S.qty.reservedKg) } : emptyQty(),
      status, related,
      suggestedAction: blockedReason ? (S && suggestedTarget ? `اسم مختلف لنفس الكود: انقل أتواب «${name}» إلى اللون الموجود بالكارتيلة «${takenName}» ${code} (الكميات والباركودات لا تتغير)` : blockedReason) : ACTIONS_TEXT[status],
      deferredNote: deferred.get(k) ?? null, blockedReason, suggestedTargetCodeCategoryId: suggestedTarget, allowedActions: [...new Set(allowed)],
    });
  }
  rows.sort((a, b) => compareColorCodes(a.treeCode ?? a.stockCode ?? a.cartelaCode ?? '', b.treeCode ?? b.stockCode ?? b.cartelaCode ?? '', 'asc') || compareColorNames(a.colorName, b.colorName) || a.key.localeCompare(b.key, 'en'));

  const counts: Record<ReconcileStatus, number> = { MATCHED: 0, TREE_STOCK_NOT_IN_CARTELA: 0, STOCK_NOT_IN_TREE: 0, DIFFERS: 0, TREE_NO_STOCK: 0, CARTELA_NOT_IN_TREE: 0 };
  for (const r of rows) counts[r.status] += 1;
  const remaining = rows.filter((r) => r.status !== 'MATCHED' && r.status !== 'TREE_NO_STOCK').length;
  const totals = rows.reduce((a, r) => ({ rolls: a.rolls + r.qty.rolls, meters: r3(a.meters + r.qty.meters), kg: r3(a.kg + r.qty.kg) }), { rolls: 0, meters: 0, kg: 0 });

  const rv = (await db.query<{ approved: boolean; approved_keys: string[]; approved_at: string | null; last_reviewed_at: string | null; ru: string | null; au: string | null }>(
    `SELECT r.approved, r.approved_keys, r.approved_at, r.last_reviewed_at,
            (SELECT coalesce(nullif(full_name,''), username) FROM users WHERE id = r.last_reviewed_by) AS ru,
            (SELECT coalesce(nullif(full_name,''), username) FROM users WHERE id = r.approved_by) AS au
       FROM cartela_stock_reviews r WHERE r.cartela_id=$1 AND r.company_id=$2`,
    [cartelaId, companyId],
  )).rows[0];
  let state: ReviewState; let newKeys: string[] = [];
  if (!rv) state = remaining > 0 ? 'NEEDS_RECONCILE' : 'NOT_REVIEWED';
  else if (!rv.approved) state = 'PARTIAL';
  else {
    const old = new Set<string>(Array.isArray(rv.approved_keys) ? rv.approved_keys : []);
    newKeys = rows.filter((r) => r.stockColorIds.length > 0 && !old.has(r.key)).map((r) => r.key);
    state = remaining > 0 || newKeys.length > 0 ? 'NEW_DIFFERENCES' : 'APPROVED';
  }

  const previewToken = computeToken({
    cartelaId,
    effectiveItemId,
    rows: rows.map((r) => [r.key, r.status, r.treeCodeCategoryId, r.cartelaColorId, r.stockColorIds.slice().sort(), r.qty.rolls, r.qty.meters, r.qty.kg]),
    cartelas: linkedCartelas.map((c) => [c.id, c.colorCount]),
  });

  return {
    cartelaId, serialNo: cart.serial_no, material: treeMaterial || sug.material, dsan: sug.dsan, treeMatched: sug.treeMatched, level1Id: sug.level1Id, level2Id: sug.level2Id,
    branchName: cart.branch_name, fabricItemId: effectiveItemId, matchedItemIds: effectiveItemId ? [effectiveItemId] : [...stockItemIds], stage: 'FINISHED',
    ambiguousMatches: sug.ambiguousMatches, ambiguousItems, linkedCartelas, previewToken, rows, counts, remaining, totals,
    review: { state, approved: !!rv?.approved, reviewedAt: rv?.last_reviewed_at ?? null, reviewedBy: rv?.ru ?? null, approvedAt: rv?.approved_at ?? null, approvedBy: rv?.au ?? null, newKeys },
  };
}

/** أتواب صف المخزون (للتفاصيل والاختيار الجزئي) — معزولة صارماً بمعرّف الخامة. */
export async function rollsOfStockRow(db: Db, companyId: string, cartelaId: string, rowKey: string, chosenItemId?: string | null) {
  const res = await computeReconcile(db, companyId, cartelaId, null, chosenItemId);
  const row = res.rows.find((r) => r.key === rowKey);
  if (!row) throw new ReconcileError('الصف غير موجود', 'NOT_FOUND');
  if (!row.stockColorIds.length || !res.fabricItemId) return { row, rolls: [] as unknown[] };
  const r = await db.query(
    `SELECT r.id, r.barcode, r.length_m::float AS qty, r.entry_basis, r.status, w.name AS warehouse, r.lot_no, r.item_id, r.color_id
       FROM fabric_rolls r
       JOIN fabric_items fi ON fi.id = r.item_id AND fi.company_id = r.company_id
       LEFT JOIN warehouses w ON w.id = r.warehouse_id
      WHERE r.company_id=$1 AND r.status IN ('AVAILABLE','RESERVED')
        AND r.item_id=$2 AND r.color_id = ANY($3::uuid[])
        AND fi.fabric_stage IS DISTINCT FROM 'RAW'
      ORDER BY r.barcode LIMIT 5000`,
    [companyId, res.fabricItemId, row.stockColorIds],
  );
  return { row, rolls: r.rows };
}

/** إحصاء حالات جميع الأتواب المرتبطة بلون/خامة (المتاح/المحجوز/المباع/المصنعية الخارجية). */
async function colorStatusBreakdown(db: Db, companyId: string, itemId: string | null, colorIds: string[]): Promise<RollBreakdown> {
  if (!itemId || !colorIds.length) return { available: 0, reserved: 0, sold: 0, externalMfg: 0 };
  const r = (await db.query<{ status: string; n: number }>(
    `SELECT status, count(*)::int AS n FROM fabric_rolls
      WHERE company_id=$1 AND item_id=$2 AND color_id = ANY($3::uuid[]) GROUP BY status`,
    [companyId, itemId, colorIds],
  )).rows;
  const out: RollBreakdown = { available: 0, reserved: 0, sold: 0, externalMfg: 0 };
  for (const x of r) {
    if (x.status === 'AVAILABLE') out.available += x.n;
    else if (x.status === 'RESERVED') out.reserved += x.n;
    else if (x.status === 'SOLD') out.sold += x.n;
    else if (x.status === 'AT_EXTERNAL_JOB') out.externalMfg += x.n;
  }
  return out;
}

async function affectedCartelasForColor(
  db: Db,
  companyId: string,
  itemId: string | null,
  currentCartelaId: string,
  matchName: string | null,
  matchCode: string | null,
  selectedCartelaIds?: string[] | null,
): Promise<AffectedCartelaPreview[]> {
  const rows = itemId
    ? (await db.query<{ id: string; serial_no: string; title: string; color_name: string | null; color_code: string | null; barcode_code: string | null }>(
        `SELECT cl.id, cl.serial_no, cl.title, c.name_ar AS color_name, c.color_code, c.barcode_code
           FROM cartela_labels cl
           LEFT JOIN cartela_label_colors c ON c.cartela_label_id=cl.id AND c.company_id=cl.company_id
             AND ($3::text IS NULL OR lower(btrim(coalesce(c.name_ar,'')))=lower(btrim($3::text)))
             AND ($4::text IS NULL OR lower(btrim(coalesce(c.color_code,'')))=lower(btrim($4::text)))
          WHERE cl.company_id=$1 AND cl.fabric_item_id=$2
            AND (cl.lifecycle = 'active' OR cl.id = $5)
          ORDER BY (cl.id = $5) DESC, cl.serial_no`,
        [companyId, itemId, matchName, matchCode, currentCartelaId],
      )).rows
    : (await db.query<{ id: string; serial_no: string; title: string; color_name: string | null; color_code: string | null; barcode_code: string | null }>(
        `SELECT cl.id, cl.serial_no, cl.title, c.name_ar AS color_name, c.color_code, c.barcode_code
           FROM cartela_labels cl
           LEFT JOIN cartela_label_colors c ON c.cartela_label_id=cl.id AND c.company_id=cl.company_id
             AND ($3::text IS NULL OR lower(btrim(coalesce(c.name_ar,'')))=lower(btrim($3::text)))
             AND ($4::text IS NULL OR lower(btrim(coalesce(c.color_code,'')))=lower(btrim($4::text)))
          WHERE cl.company_id=$1 AND cl.id=$2`,
        [companyId, currentCartelaId, matchName, matchCode],
      )).rows;
  const sel = Array.isArray(selectedCartelaIds) ? new Set(selectedCartelaIds) : null;
  return rows.map((x) => {
    const hasColor = Boolean(x.color_code || x.color_name);
    const willUpdate = sel !== null ? sel.has(x.id) : x.id === currentCartelaId;
    return {
      id: x.id, serialNo: x.serial_no, title: x.title, hasColor,
      currentName: x.color_name, currentCode: x.color_code, barcodeCode: x.barcode_code,
      willUpdate: hasColor ? willUpdate : false,
      willConflict: hasColor && !willUpdate,
    };
  });
}

// ───────────────────────── المعالجة ─────────────────────────
export type ResolveInput = {
  action: ResolveAction;
  rowKey: string;
  targetCodeCategoryId?: string | null;
  swapWithRowKey?: string | null;
  manualName?: string | null;
  manualCode?: string | null;
  rollIds?: string[];
  updateTree?: boolean;
  updateStock?: boolean;
  selectedCartelaIds?: string[];
  chosenItemId?: string | null;
  regenerateBarcode?: boolean;
  previewToken?: string | null;
  reason: string;
  note?: string | null;
  requestKey: string;
  preview: boolean;
};

async function selectRolls(db: Db, companyId: string, cartelaId: string, row: ReconcileRow, rollIds?: string[], chosenItemId?: string | null) {
  const all = await rollsOfStockRow(db, companyId, cartelaId, row.key, chosenItemId);
  const list = all.rolls as Array<{ id: string; barcode: string; qty: number; entry_basis: string | null; status: string }>;
  if (!rollIds?.length) return list;
  const set = new Set(list.map((x) => x.id));
  for (const id of rollIds) if (!set.has(id)) throw new ReconcileError('بعض الأتواب المحددة لا تتبع هذا اللون بالمخزون', 'VALIDATION');
  const pick = new Set(rollIds);
  return list.filter((x) => pick.has(x.id));
}

const sumQty = (rolls: Array<{ qty: number; entry_basis: string | null; status: string }>) => {
  let meters = 0, kg = 0, reserved = 0;
  for (const r of rolls) { if (r.entry_basis === 'WEIGHT') kg += r.qty; else meters += r.qty; if (r.status === 'RESERVED') reserved += 1; }
  return { rolls: rolls.length, meters: r3(meters), kg: r3(kg), reserved };
};

export type ResolveResult = {
  action: ResolveAction; preview: boolean; applied: boolean;
  summary: Record<string, unknown>; warnings: string[]; unifiedPreview: UnifiedPreview;
  actionId?: string; operationId?: string | null;
};

/** التحقق من أن جميع الكارتيلات المختارة تنتمي إلى الشركة والخامة نفسها (لا مساس بكارتيلة خارجية أو فرع آخر). */
function validateSelectedCartelas(cur: ReconcileResult, selectedCartelaIds?: string[]) {
  if (!Array.isArray(selectedCartelaIds)) return null;
  const allowed = new Set(cur.linkedCartelas.map((c) => c.id));
  for (const cid of selectedCartelaIds) {
    if (!allowed.has(cid)) throw new ReconcileError('إحدى الكارتيلات المحددة لا تتبع هذه الخامة أو هذا الفرع', 'VALIDATION');
  }
  return selectedCartelaIds;
}

/** داخل معاملة يملكها المستدعي. المعاينة لا تكتب شيئاً (تُنفَّذ داخل معاملة تُلغى). */
export async function resolveReconcile(
  client: PoolClient,
  ctx: { companyId: string; userId: string | null; cartelaId: string },
  input: ResolveInput,
): Promise<ResolveResult> {
  const { companyId, userId, cartelaId } = ctx;
  if (!input.reason?.trim() || input.reason.trim().length < 3) throw new ReconcileError('سبب العملية مطلوب', 'VALIDATION');
  const lcRow = (await client.query<{ lifecycle: string }>('SELECT lifecycle FROM cartela_labels WHERE id=$1 AND company_id=$2', [cartelaId, companyId])).rows[0];
  if (!lcRow) throw new ReconcileError('الكارتيلة غير موجودة', 'NOT_FOUND');
  if (lcRow.lifecycle !== 'active') throw new ReconcileError('لا يمكن تعديل كارتيلة غير فعالة', 'CONFLICT');
  const cur = await computeReconcile(client, companyId, cartelaId, null, input.chosenItemId);
  if (cur.ambiguousItems.length) {
    throw new ReconcileError('يوجد أكثر من خامة بنفس الاسم والدسان — اختر الخامة الصحيحة قبل التنفيذ', 'CONFLICT');
  }
  if (!input.preview && input.previewToken && input.previewToken !== cur.previewToken) {
    throw new ReconcileError('تغيّرت البيانات بعد فتح المعاينة — أعد تحميل المعاينة قبل التنفيذ', 'STALE_PREVIEW');
  }
  const row = cur.rows.find((r) => r.key === input.rowKey);
  if (!row) throw new ReconcileError('الصف غير موجود (ربما تغيّر الوضع) — أعد تحميل المطابقة', 'NOT_FOUND');
  if (input.action === 'CARTELA_ONLY' && row.blockedReason) throw new ReconcileError(row.blockedReason, 'CONFLICT');
  if (!row.allowedActions.includes(input.action)) throw new ReconcileError('هذا الإجراء غير متاح لحالة هذا اللون', 'VALIDATION');

  const validatedCartelas = validateSelectedCartelas(cur, input.selectedCartelaIds);
  if (input.regenerateBarcode) throw new ReconcileError('لا يمكن إعادة توليد باركود صادر', 'CONFLICT');
  const preserveBarcodes = true;
  const warnings: string[] = [];
  const itemMeta = { id: cur.fabricItemId, name: cur.material, dsan: cur.dsan, stage: 'FINISHED' as const, branchName: cur.branchName };

  const makeUnified = (p: {
    before: { name: string | null; code: string | null };
    after: { name: string | null; code: string | null };
    barcodes?: string[];
    meters?: number;
    kg?: number;
    breakdown?: RollBreakdown;
    affectedCartelas?: AffectedCartelaPreview[];
    changes?: UnifiedPreview['changes'];
    resolved?: string[];
    remaining?: string[];
    blockers?: string[];
  }): UnifiedPreview => ({
    previewToken: cur.previewToken,
    item: itemMeta,
    before: p.before,
    after: p.after,
    rolls: { count: (p.barcodes ?? []).length, barcodes: p.barcodes ?? [], totalBarcodes: (p.barcodes ?? []).length },
    totals: { meters: r3(p.meters ?? 0), kg: r3(p.kg ?? 0) },
    breakdown: p.breakdown ?? { available: 0, reserved: 0, sold: 0, externalMfg: 0 },
    affectedCartelas: p.affectedCartelas ?? [],
    changes: p.changes ?? { create: [], update: [], deactivate: [] },
    conflicts: {
      resolved: p.resolved ?? [],
      remaining: p.remaining ?? cur.rows.filter((r) => r.status !== 'MATCHED' && r.status !== 'TREE_NO_STOCK' && r.key !== row.key).map((r) => `${r.colorName} ${r.treeCode ?? r.stockCode ?? r.cartelaCode ?? ''}`.trim()),
    },
    warnings,
    blockers: p.blockers ?? [],
  });

  const done = async (
    summary: ResolveResult['summary'],
    unifiedPreview: UnifiedPreview,
    extra: { operationId?: string | null; before?: unknown; after?: unknown; status?: string } = {},
  ): Promise<ResolveResult> => {
    let actionId: string | undefined;
    if (!input.preview) {
      const ins = await client.query<{ id: string }>(
        `INSERT INTO cartela_reconcile_actions(company_id,cartela_id,action,color_key,note,reason,user_id,before_state,after_state,taxonomy_operation_id,status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11) RETURNING id`,
        [companyId, cartelaId, input.action, input.rowKey, input.note ?? null, input.reason.trim(), userId, JSON.stringify(extra.before ?? null), JSON.stringify(extra.after ?? summary), extra.operationId ?? null, extra.status ?? 'APPLIED'],
      );
      actionId = ins.rows[0].id;
      await client.query(
        `INSERT INTO cartela_stock_reviews(cartela_id, company_id, last_reviewed_by, last_reviewed_at) VALUES ($1,$2,$3,now())
         ON CONFLICT (cartela_id) DO UPDATE SET last_reviewed_by = EXCLUDED.last_reviewed_by, last_reviewed_at = now()`,
        [cartelaId, companyId, userId],
      );
      await insertAuditLog(client as never, {
        companyId, userId, action: `CARTELA_RECONCILE_${input.action}`, entityType: 'cartela_label', entityId: cartelaId,
        details: { rowKey: input.rowKey, reason: input.reason.trim(), note: input.note ?? null, summary, operationId: extra.operationId ?? null, itemId: cur.fabricItemId, preserveBarcodes },
      });
    }
    return { action: input.action, preview: input.preview, applied: !input.preview, summary, warnings, unifiedPreview, actionId, operationId: extra.operationId ?? null };
  };

  // ── DEFER ──
  if (input.action === 'DEFER') {
    const up = makeUnified({
      before: { name: row.colorName, code: row.treeCode ?? row.stockCode ?? row.cartelaCode },
      after: { name: row.colorName, code: row.treeCode ?? row.stockCode ?? row.cartelaCode },
      changes: { create: [], update: ['حالة المراجعة: مؤجّل'], deactivate: [] },
    });
    return done({ rowKey: input.rowKey, note: input.note ?? '' }, up, { status: 'DEFERRED' });
  }

  // ── CARTELA_ONLY ──
  if (input.action === 'CARTELA_ONLY') {
    if (input.updateTree === true) throw new ReconcileError('إجراء «إضافة للكارتيلة فقط» لا يعدّل شجرة التصنيفات', 'VALIDATION');
    if (!row.treeCodeCategoryId) throw new ReconcileError('اللون غير معرّف بالشجرة', 'VALIDATION');
    const up = makeUnified({
      before: { name: null, code: null },
      after: { name: row.treeName, code: row.treeCode },
      affectedCartelas: [{ id: cartelaId, serialNo: cur.serialNo, title: cur.material, hasColor: false, currentName: null, currentCode: null, barcodeCode: buildColorBarcodeCode(cur.serialNo, normalizeColorCode(row.treeCode ?? '')), willUpdate: true, willConflict: false }],
      changes: { create: [`لون كارتيلة: ${row.treeName} ${row.treeCode}`], update: [], deactivate: [] },
      resolved: [`${row.treeName} ${row.treeCode}`],
    });
    if (input.preview) return done({ add: { name: row.treeName, code: row.treeCode }, note: 'لا تغيير بالمخزون ولا بالشجرة' }, up);
    const res = await addTreeColorsToCartela(client, companyId, cartelaId, [row.treeCodeCategoryId], cur.level2Id);
    if (!res.created.length) throw new ReconcileError(res.skipped[0]?.message ?? 'تعذّرت الإضافة', 'CONFLICT');
    return done({ created: res.created }, up, { before: { cartelaColors: null }, after: { createdColorIds: res.created.map((c) => c.id) } });
  }

  // ── SWAP_CODES (ذري: مخزون + شجرة + كارتيلات مختارة مع حفظ الباركود) ──
  if (input.action === 'SWAP_CODES') {
    if (!cur.fabricItemId) throw new ReconcileError('يتطلب تبديل الأكواد خامة محددة ومعرّفة', 'VALIDATION');
    if (!input.swapWithRowKey || input.swapWithRowKey === row.key) throw new ReconcileError('اختر لوناً ثانياً مختلفاً للتبديل معه', 'VALIDATION');
    const rowB = cur.rows.find((r) => r.key === input.swapWithRowKey);
    if (!rowB) throw new ReconcileError('اللون الثاني غير موجود', 'NOT_FOUND');
    const nameA = row.stockName ?? row.treeName ?? row.cartelaName ?? row.colorName;
    const codeA = row.stockCode ?? row.treeCode ?? row.cartelaCode ?? '';
    const nameB = rowB.stockName ?? rowB.treeName ?? rowB.cartelaName ?? rowB.colorName;
    const codeB = rowB.stockCode ?? rowB.treeCode ?? rowB.cartelaCode ?? '';
    if (!codeA || !codeB || normCode(codeA) === normCode(codeB)) {
      throw new ReconcileError('يجب أن يحمل اللونان كودين تجاريين مختلفين لإجراء التبديل', 'VALIDATION');
    }
    const updateStock = input.updateStock !== false;
    const updateTree = input.updateTree !== false;
    const cartelaIds = validatedCartelas ?? cur.linkedCartelas.map((c) => c.id);
    const swapRows = [
      { ...(row.stockColorIds[0] ? { colorId: row.stockColorIds[0] } : {}), fromName: nameA, fromCode: codeA, name: nameA, code: codeB },
      { ...(rowB.stockColorIds[0] ? { colorId: rowB.stockColorIds[0] } : {}), fromName: nameB, fromCode: codeB, name: nameB, code: codeA },
    ];
    const targets = { stock: updateStock, tree: updateTree, cartelaIds, preserveBarcodes, regenerateBarcodes: !preserveBarcodes };
    const pv = await previewColorTable(client as never, { companyId, itemId: cur.fabricItemId, rows: swapRows, targets });
    if (pv.conflicts.length) warnings.push(`تعارض: ${pv.conflicts.join('، ')}`);
    const excluded = pv.affectedCartelas.filter((c) => !c.willUpdate);
    const excludedSerials = [...new Set(excluded.map((e) => e.serialNo))];
    if (excludedSerials.length) warnings.push(`ستبقى ${excludedSerials.length} كارتيلة غير محدّثة وتتحول إلى «تحتاج مراجعة»: ${excludedSerials.join('، ')}`);
    if (preserveBarcodes && pv.affectedCartelas.some((c) => c.willUpdate)) {
      warnings.push('ستُحفَظ الباركودات المطبوعة للكارتيلات والأتواب كما هي دون إعادة توليد.');
    }
    const up = makeUnified({
      before: { name: `${nameA} (${codeA}) ↔ ${nameB} (${codeB})`, code: '' },
      after: { name: `${nameA} (${codeB}) ↔ ${nameB} (${codeA})`, code: '' },
      barcodes: pv.barcodes,
      meters: pv.meters,
      kg: pv.kg,
      breakdown: pv.breakdown,
      affectedCartelas: pv.affectedCartelas.map((c) => ({
        id: c.cartelaId, serialNo: c.serialNo, title: c.title, hasColor: true,
        currentName: c.oldName, currentCode: c.oldCode, barcodeCode: c.oldBarcode,
        willUpdate: c.willUpdate, willConflict: c.willConflict,
      })),
      changes: {
        create: [],
        update: [
          ...(updateStock ? [`إعادة ربط ${pv.changedRolls} توب`] : []),
          ...(updateTree ? [`تحديث ${pv.treeNodesAffected.length} عقدة شجرة`] : []),
          ...pv.affectedCartelas.filter((c) => c.willUpdate).map((c) => `كارتيلة ${c.serialNo}: ${c.oldName} ${c.oldCode} ← ${c.newCode}`),
        ],
        deactivate: [],
      },
      resolved: [`${nameA} ${codeA} ← ${codeB}`, `${nameB} ${codeB} ← ${codeA}`],
      blockers: pv.conflicts,
    });
    if (input.preview) {
      return done({ swap: true, before: up.before, after: up.after, rolls: pv.changedRolls, meters: pv.meters, kg: pv.kg, barcodes: pv.barcodes, treeNodes: pv.treeNodesAffected.length, affectedCartelaColors: pv.affectedCartelas.filter((c) => c.willUpdate).length, preserveBarcodes }, up);
    }
    if (pv.conflicts.length) throw new ReconcileError(`لا يمكن التبديل: ${pv.conflicts.join('، ')}`, 'CONFLICT');
    const applied = await applyColorTable(client as never, {
      companyId, userId, itemId: cur.fabricItemId, rows: swapRows,
      reason: `${input.reason.trim()} (تبديل ${nameA} ${codeA} ↔ ${nameB} ${codeB} — كارتيلة ${cur.serialNo})`,
      requestKey: input.requestKey, targets, opType: 'SWAP_CODES',
    });
    return done(applied.summary as Record<string, unknown>, up, { operationId: applied.operationId, before: up.before, after: applied.summary });
  }

  // ── ADOPT_CARTELA (اعتماد الكارتيلة كمصدر صحيح — بلا مخزون وهمي!) ──
  if (input.action === 'ADOPT_CARTELA') {
    if (!row.cartelaColorId || !row.cartelaName || !row.cartelaCode) throw new ReconcileError('الصف لا يحتوي على لون بالكارتيلة', 'VALIDATION');
    if (!cur.treeMatched || !cur.level1Id || !cur.level2Id) throw new ReconcileError('الكارتيلة غير متطابقة مع عقدة خامة/دسان بالشجرة — عرّفها أولاً', 'VALIDATION');
    const updateTree = input.updateTree !== false;
    const updateStock = input.updateStock !== false && row.stockColorIds.length > 0;
    const targetName = row.cartelaName.trim();
    const targetCode = normalizeColorCode(row.cartelaCode);
    const conflictingStock = cur.rows.filter((r) => r.key !== row.key && r.stockColorIds.length > 0 && ((normText(r.stockName ?? '') === normText(targetName) && normCode(r.stockCode ?? '') !== normCode(targetCode)) || (normCode(r.stockCode ?? '') === normCode(targetCode) && normText(r.stockName ?? '') !== normText(targetName))));
    const relRolls = updateStock ? await selectRolls(client, companyId, cartelaId, row, input.rollIds, input.chosenItemId) : [];
    const relQty = sumQty(relRolls);
    const bdown = await colorStatusBreakdown(client, companyId, cur.fabricItemId, row.stockColorIds);
    const otherCarts = await affectedCartelasForColor(client, companyId, cur.fabricItemId, cartelaId, targetName, targetCode, validatedCartelas ?? [cartelaId]);
    if (!relRolls.length && conflictingStock.length) {
      warnings.push(`توجد أتواب بالمخزون باسم/كود متقارب (${conflictingStock.map((x) => `${x.stockName} ${x.stockCode}`).join('، ')}) — لن تُعدَّل تلقائياً، ولن يُنشأ مخزون وهمي.`);
    }
    if (updateTree && !row.treeCodeCategoryId) {
      warnings.push(`سيُنشأ تعريف «${targetName} ${targetCode}» بالشجرة فقط دون إنشاء أي أتواب أو حركات مخزنية.`);
    }
    const up = makeUnified({
      before: { name: row.treeName ?? row.stockName ?? row.cartelaName, code: row.treeCode ?? row.stockCode ?? row.cartelaCode },
      after: { name: targetName, code: targetCode },
      barcodes: relRolls.map((x) => x.barcode),
      meters: relQty.meters,
      kg: relQty.kg,
      breakdown: bdown,
      affectedCartelas: otherCarts,
      changes: {
        create: updateTree && !row.treeCodeCategoryId ? [`عقدة شجرة: ${targetName} / ${targetCode} (بلا مخزون)`] : [],
        update: updateStock && relRolls.length ? [`إعادة ربط ${relRolls.length} توب إلى ${targetName} ${targetCode}`] : [],
        deactivate: [],
      },
      resolved: [`${targetName} ${targetCode}`],
    });
    if (input.preview) return done({ before: up.before, after: up.after, rolls: relQty.rolls, meters: relQty.meters, kg: relQty.kg, barcodes: relRolls.map((x) => x.barcode), noFakeStock: true }, up);

    const createdCategoryIds: string[] = [];
    let l3 = row.treeCategoryId;
    let l4 = row.treeCodeCategoryId;
    let opId: string | null = null;
    if (updateTree && !l4) {
      const added = await addColorToTreeFromCartela(client, companyId, cartelaId, { name: targetName, code: targetCode, level2Id: cur.level2Id, addToCartela: false, allowShade: true });
      l3 = added.categoryId; l4 = added.codeCategoryId;
      if (added.createdCode) createdCategoryIds.push(added.codeCategoryId);
      if (added.createdColour) createdCategoryIds.push(added.categoryId);
    }
    const resolved = l3 && l4
      ? await resolveFabricClassificationWithClient(client, { companyId, level1CategoryId: cur.level1Id, level2CategoryId: cur.level2Id, level3CategoryId: l3, level4CategoryId: l4, widthCm: null, gsm: null, stage: 'FINISHED' })
      : null;
    const prevCartFc = (await client.query<{ fabric_color_id: string | null }>('SELECT fabric_color_id FROM cartela_label_colors WHERE id=$1 AND company_id=$2', [row.cartelaColorId, companyId])).rows[0]?.fabric_color_id ?? null;
    if (resolved?.colorId) {
      await withScopedBulkGuard(client, () =>
        client.query('UPDATE cartela_label_colors SET fabric_color_id=$3, updated_at=now() WHERE id=$1 AND company_id=$2', [row.cartelaColorId, companyId, resolved.colorId]),
      );
    }
    if (updateStock && relRolls.length && resolved) {
      const rl = await applyRelink(client as never, {
        companyId, userId, rollIds: relRolls.map((x) => x.id), targetItemId: resolved.itemId, targetColorId: resolved.colorId,
        reason: `${input.reason.trim()} (اعتماد كارتيلة ${cur.serialNo})`, requestKey: input.requestKey, opType: 'ADOPT_CARTELA',
      });
      opId = rl.operationId;
    }
    return done(
      { before: up.before, after: up.after, createdCategoryIds, linkedColorId: resolved?.colorId ?? null, rolls: relQty.rolls, noFakeStock: true },
      up,
      { operationId: opId, before: { cartelaColorId: row.cartelaColorId, previousFabricColorId: prevCartFc }, after: { createdCategoryIds, linkedColorId: resolved?.colorId ?? null, treeCodeCategoryId: l4 } },
    );
  }

  // ── MANUAL_EDIT (تعديل الاسم والكود يدوياً بأمان: شجرة + مخزون معزول + كارتيلات مختارة مع حفظ الباركود) ──
  if (input.action === 'MANUAL_EDIT') {
    const newName = String(input.manualName ?? '').trim();
    const newCode = normalizeColorCode(String(input.manualCode ?? ''));
    if (!newName || !newCode) throw new ReconcileError('أدخل اسم اللون والكود التجاري الجديدين', 'VALIDATION');
    const codeErr = validateColorCode(newCode);
    if (codeErr) throw new ReconcileError(codeErr, 'VALIDATION');
    const oldName = row.stockName ?? row.treeName ?? row.cartelaName ?? row.colorName;
    const oldCode = row.stockCode ?? row.treeCode ?? row.cartelaCode ?? '';
    const updateTree = input.updateTree !== false && Boolean(row.treeCodeCategoryId || row.treeCategoryId);
    const updateStock = input.updateStock !== false && row.stockColorIds.length > 0 && Boolean(cur.fabricItemId);
    const cartelaIds = validatedCartelas ?? [cartelaId];
    const pickedRolls = updateStock ? await selectRolls(client, companyId, cartelaId, row, input.rollIds, input.chosenItemId) : [];
    const rQty = sumQty(pickedRolls);
    const bdown = await colorStatusBreakdown(client, companyId, cur.fabricItemId, row.stockColorIds);
    const affCarts = await affectedCartelasForColor(client, companyId, cur.fabricItemId, cartelaId, oldName, oldCode, cartelaIds);
    const excluded = affCarts.filter((c) => c.willConflict);
    if (excluded.length) warnings.push(`ستتحوّل الكارتيلات غير المحدّثة إلى «تحتاج مراجعة»: ${excluded.map((c) => c.serialNo).join('، ')}`);
    if (preserveBarcodes && affCarts.some((c) => c.willUpdate)) warnings.push('سيُحافَظ على الباركودات المطبوعة كما هي دون إعادة توليد.');
    const up = makeUnified({
      before: { name: oldName, code: oldCode },
      after: { name: newName, code: newCode },
      barcodes: pickedRolls.map((x) => x.barcode),
      meters: rQty.meters,
      kg: rQty.kg,
      breakdown: bdown,
      affectedCartelas: affCarts,
      changes: {
        create: [],
        update: [
          ...(updateTree ? [`عقدة الشجرة: ${oldName} ${oldCode} ← ${newName} ${newCode}`] : []),
          ...(updateStock ? [`إعادة ربط ${rQty.rolls} توب (خامة واحدة فقط)`] : []),
          ...affCarts.filter((c) => c.willUpdate).map((c) => `كارتيلة ${c.serialNo}: ${oldName} ${oldCode} ← ${newName} ${newCode}`),
        ],
        deactivate: [],
      },
      resolved: [`${oldName} ${oldCode} ← ${newName} ${newCode}`],
    });
    if (input.preview) return done({ before: up.before, after: up.after, rolls: rQty.rolls, meters: rQty.meters, kg: rQty.kg, barcodes: pickedRolls.map((x) => x.barcode), preserveBarcodes }, up);

    const opId = await logOperation(client as never, companyId, 'MANUAL_EDIT', input.requestKey, `${input.reason.trim()} (كارتيلة ${cur.serialNo})`, userId);
    const detachOps: string[] = [];
    const manualCartelaChanges: Array<{ id: string; before: Record<string, unknown>; after: Record<string, unknown> }> = [];
    await withScopedBulkGuard(client, async () => {
      if (updateTree && row.treeCategoryId && normText(oldName) !== normText(newName)) {
        const b3 = (await client.query<{ id: string; name: string }>('SELECT id, name FROM fabric_categories WHERE id=$1 AND company_id=$2 FOR UPDATE', [row.treeCategoryId, companyId])).rows[0];
        if (b3) {
          await client.query('UPDATE fabric_categories SET name=$3, updated_at=now() WHERE id=$1 AND company_id=$2', [b3.id, companyId, newName]);
          await logChange(client as never, opId, 'category', b3.id, { name: b3.name }, { name: newName });
        }
      }
      if (updateTree && row.treeCodeCategoryId && normCode(oldCode) !== normCode(newCode)) {
        const b4 = (await client.query<{ id: string; code: string }>('SELECT id, code FROM fabric_categories WHERE id=$1 AND company_id=$2 FOR UPDATE', [row.treeCodeCategoryId, companyId])).rows[0];
        if (b4) {
          await client.query('UPDATE fabric_categories SET code=$3, updated_at=now() WHERE id=$1 AND company_id=$2', [b4.id, companyId, newCode]);
          await logChange(client as never, opId, 'category', b4.id, { code: b4.code }, { code: newCode });
        }
      }
      if (updateStock && cur.fabricItemId) {
        const rt = await retargetItemColors(
          client, companyId, [cur.fabricItemId], row.stockColorIds, { name: newName, code: newCode },
          `${input.reason.trim()} (تعديل يدوي — كارتيلة ${cur.serialNo})`,
          { preserveBarcodes, targetCartelaIds: [], updateCartelaText: false, userId, requestKey: `${input.requestKey}:rt` },
        );
        detachOps.push(...rt.operationIds);
      }
      for (const ac of affCarts.filter((c) => c.willUpdate)) {
        const cr = (await client.query<{ id: string; name_ar: string; color_code: string; barcode_code: string; serial_no: string }>(
          `SELECT c.id, c.name_ar, c.color_code, c.barcode_code, cl.serial_no FROM cartela_label_colors c JOIN cartela_labels cl ON cl.id=c.cartela_label_id
            WHERE c.company_id=$1 AND c.cartela_label_id=$2 AND lower(btrim(coalesce(c.name_ar,'')))=lower(btrim($3)) AND lower(btrim(coalesce(c.color_code,'')))=lower(btrim($4)) FOR UPDATE OF c`,
          [companyId, ac.id, oldName, oldCode],
        )).rows;
        for (const x of cr) {
          const nextBc = preserveBarcodes ? x.barcode_code : buildColorBarcodeCode(String(x.serial_no).trim(), newCode);
          try {
            await client.query('UPDATE cartela_label_colors SET name_ar=$3, color_code=$4, barcode_code=$5, updated_at=now() WHERE id=$1 AND company_id=$2', [x.id, companyId, newName, newCode, nextBc]);
          } catch (e: unknown) {
            if ((e as { code?: string }).code === '23505') throw new ReconcileError(`الكود أو الباركود مستخدم مسبقاً في الكارتيلة «${x.serial_no}»`, 'CONFLICT');
            throw e;
          }
          manualCartelaChanges.push({ id: x.id, before: { name_ar: x.name_ar, color_code: x.color_code, barcode_code: x.barcode_code }, after: { name_ar: newName, color_code: newCode, barcode_code: nextBc } });
        }
      }
    });
    if (manualCartelaChanges.length) {
      await client.query(`UPDATE taxonomy_operations SET summary=$2::jsonb WHERE id=$1`, [opId, JSON.stringify({ cartelaChanges: manualCartelaChanges })]);
    }
    return done({ before: up.before, after: up.after, rolls: rQty.rolls, detachOps, preserveBarcodes, cartelaChanges: manualCartelaChanges }, up, { operationId: opId, before: { detachOps }, after: up.after });
  }

  // ── MERGE_INTO ──
  if (input.action === 'MERGE_INTO') {
    const t = input.targetCodeCategoryId ? cur.rows.find((r) => r.treeCodeCategoryId === input.targetCodeCategoryId) : undefined;
    if (!t?.treeCodeCategoryId || !t.treeCategoryId) throw new ReconcileError('اختر اللون الصحيح الذي يُدمج فيه هذا اللون', 'VALIDATION');
    if (t.key === row.key || !row.treeCodeCategoryId || !row.treeCategoryId) throw new ReconcileError('لا يوجد تعريف مختلف بالشجرة للدمج', 'VALIDATION');
    if (normalizeColorCode(t.treeCode ?? '') !== normalizeColorCode(row.treeCode ?? '')) throw new ReconcileError('الدمج متاح بين لونين بالكود التجاري نفسه فقط', 'VALIDATION');
    const resolved = await resolveFabricClassificationWithClient(client, { companyId, level1CategoryId: cur.level1Id!, level2CategoryId: cur.level2Id!, level3CategoryId: t.treeCategoryId, level4CategoryId: t.treeCodeCategoryId, widthCm: null, gsm: null, stage: 'FINISHED' });
    type RollLite = { id: string; barcode: string; qty: number; entry_basis: string | null; status: string; item_id: string };
    const allRolls = row.stockColorIds.length ? (await rollsOfStockRow(client, companyId, cartelaId, row.key, input.chosenItemId)).rolls as RollLite[] : [];
    let moved = { rolls: 0, meters: 0, kg: 0, reserved: 0 }; let operationId: string | null = null; let relinkSummary: unknown = null; let partial = false; let barcodes: string[] = [];
    if (allRolls.length) {
      const pickedRolls = await selectRolls(client, companyId, cartelaId, row, input.rollIds, input.chosenItemId) as RollLite[];
      if (!pickedRolls.length) throw new ReconcileError('لا أتواب للمعالجة', 'VALIDATION');
      moved = sumQty(pickedRolls); partial = pickedRolls.length < allRolls.length; barcodes = pickedRolls.map((x) => x.barcode);
      if (moved.reserved) warnings.push(`${moved.reserved} من الأتواب المحددة محجوزة: يبقى الحجز كما هو، ويتغير لونها المصنّف فقط.`);
      const wrongAll = (await client.query<{ id: string }>(`SELECT id FROM fabric_rolls WHERE company_id=$1 AND item_id = ANY($2::uuid[]) AND color_id = ANY($3::uuid[])`, [companyId, [...new Set<string>([resolved.itemId, ...allRolls.map((x) => x.item_id)])], row.stockColorIds])).rows.map((x) => x.id);
      const conflict = await findColorConflictForItem(client as never, companyId, resolved.itemId, t.treeName!, t.treeCode!, wrongAll);
      if (conflict) throw new ReconcileError(conflict, 'CONFLICT');
      const relink = await applyRelink(client as never, {
        companyId, userId, rollIds: pickedRolls.map((x) => x.id), targetItemId: resolved.itemId, targetColorId: resolved.colorId,
        reason: `${input.reason.trim()} (دمج «${row.colorName}» في «${t.colorName}» — كارتيلة ${cur.serialNo})`, requestKey: input.preview ? `preview:${input.requestKey}` : input.requestKey, opType: 'MOVE_ROLLS',
      });
      operationId = relink.operationId; relinkSummary = relink.summary;
      if (partial) warnings.push(`دمج جزئي: يبقى ${allRolls.length - pickedRolls.length} توباً على «${row.colorName}» ولن يُعطَّل تعريفه.`);
    }
    const wc = new Set<string>(row.stockColorIds);
    for (const m of (await client.query<{ id: string }>(`SELECT id FROM fabric_colors WHERE company_id=$1 AND lower(btrim(name_ar))=lower(btrim($2)) AND upper(btrim(coalesce(color_code,'')))=upper(btrim($3))`, [companyId, row.treeName, row.treeCode])).rows) wc.add(m.id);
    if (resolved.colorId) wc.delete(resolved.colorId);
    const wrongColors = [...wc];
    const itemIds = [...new Set<string>([resolved.itemId, ...allRolls.map((x) => x.item_id)])];
    const blockers: string[] = [];
    const remain = (await client.query<{ n: number }>(`SELECT count(*)::int n FROM fabric_rolls WHERE company_id=$1 AND item_id = ANY($2::uuid[]) AND color_id = ANY($3::uuid[])`, [companyId, itemIds, wrongColors])).rows[0].n;
    if (remain) blockers.push(`${remain} توباً (متاحاً أو تاريخياً) ما زال مرتبطاً بهذا اللون`);
    const cc = (await client.query<{ n: number }>(`SELECT count(*)::int n FROM cartela_label_colors k JOIN cartela_labels cl ON cl.id=k.cartela_label_id WHERE cl.company_id=$1 AND cl.fabric_item_id = ANY($2::uuid[]) AND k.fabric_color_id = ANY($3::uuid[])`, [companyId, itemIds, wrongColors])).rows[0].n;
    if (cc) blockers.push(`${cc} لون كارتيلة مرتبط به`);
    const variantIds = (await client.query<{ id: string }>(`SELECT id FROM fabric_item_variants WHERE company_id=$1 AND item_id = ANY($2::uuid[]) AND color_id = ANY($3::uuid[]) AND is_active`, [companyId, itemIds, wrongColors])).rows.map((x) => x.id);
    if (variantIds.length) {
      const fks = (await client.query<{ tbl: string; col: string }>(`SELECT c.conrelid::regclass::text AS tbl, a.attname AS col FROM pg_constraint c JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=c.conkey[1] WHERE c.contype='f' AND c.confrelid='fabric_item_variants'::regclass`)).rows;
      for (const fk of fks) {
        const n = (await client.query<{ n: number }>(`SELECT count(*)::int n FROM ${fk.tbl} WHERE "${fk.col}" = ANY($1::uuid[])`, [variantIds])).rows[0].n;
        if (n) blockers.push(`${n} سجلاً بجدول ${fk.tbl.replace(/^public\./, '')} مرتبطاً بتعريف الخامة-اللون الخاطئ`);
      }
    }
    const l3Others = (await client.query<{ n: number }>(`SELECT count(*)::int n FROM fabric_categories WHERE company_id=$1 AND parent_id=$2 AND id<>$3 AND is_active`, [companyId, row.treeCategoryId, row.treeCodeCategoryId])).rows[0].n;
    const nodesToOff = l3Others ? [row.treeCodeCategoryId] : [row.treeCodeCategoryId, row.treeCategoryId];
    const canDeactivate = blockers.length === 0 && !partial;
    const deactivated = { categories: [] as string[], variants: [] as string[] };
    if (canDeactivate && !input.preview) {
      deactivated.categories = (await client.query<{ id: string }>(`UPDATE fabric_categories SET is_active=false, updated_at=now() WHERE company_id=$1 AND id = ANY($2::uuid[]) AND is_active RETURNING id`, [companyId, nodesToOff])).rows.map((x) => x.id);
      if (variantIds.length) deactivated.variants = (await client.query<{ id: string }>(`UPDATE fabric_item_variants SET is_active=false, updated_at=now() WHERE company_id=$1 AND id = ANY($2::uuid[]) AND is_active RETURNING id`, [companyId, variantIds])).rows.map((x) => x.id);
    }
    if (!canDeactivate && blockers.length) warnings.push(`لم يُعطَّل تعريف «${row.colorName}» لوجود ارتباطات: ${blockers.join('؛ ')}.`);
    const bdown = await colorStatusBreakdown(client, companyId, cur.fabricItemId, row.stockColorIds);
    const before = { color: { name: row.colorName, code: row.treeCode }, rolls: moved.rolls, meters: moved.meters, kg: moved.kg };
    const after = { color: { name: t.colorName, code: t.treeCode }, rolls: moved.rolls, meters: moved.meters, kg: moved.kg, itemId: resolved.itemId, colorId: resolved.colorId, deactivated };
    const up = makeUnified({
      before: { name: row.colorName, code: row.treeCode },
      after: { name: t.colorName, code: t.treeCode },
      barcodes, meters: moved.meters, kg: moved.kg, breakdown: bdown,
      changes: {
        create: [],
        update: moved.rolls ? [`نقل ${moved.rolls} توب إلى ${t.colorName} ${t.treeCode}`] : [],
        deactivate: canDeactivate ? [`${nodesToOff.length} عقدة شجرة`, ...(variantIds.length ? [`${variantIds.length} تعريف خامة-لون`] : [])] : [],
      },
      resolved: [`دمج ${row.colorName} ← ${t.colorName}`],
      blockers: canDeactivate ? [] : blockers,
    });
    return done({ before, after, relink: relinkSummary, barcodes, totalsUnchanged: true, merge: { willDeactivate: canDeactivate, nodes: canDeactivate ? nodesToOff.length : 0, variants: canDeactivate ? variantIds.length : 0, blockers } }, up, { operationId, before, after });
  }

  // الإجراءات التي تمس المخزون/الشجرة تحتاج صف مخزون
  if (!row.stockColorIds.length) throw new ReconcileError('لا أتواب بالمخزون لهذا اللون', 'VALIDATION');
  const picked = await selectRolls(client, companyId, cartelaId, row, input.rollIds, input.chosenItemId);
  if (!picked.length) throw new ReconcileError('لا أتواب للمعالجة', 'VALIDATION');
  const qty = sumQty(picked);
  const bdown = await colorStatusBreakdown(client, companyId, cur.fabricItemId, row.stockColorIds);
  if (qty.reserved) warnings.push(`${qty.reserved} من الأتواب المحددة محجوزة: يبقى الحجز كما هو (الحجز على التوب نفسه)، ويتغير لونها المصنّف فقط.`);
  const rollIds = picked.map((x) => x.id);

  // ── ADOPT_TREE / ADD_SHADE ──
  if (input.action === 'ADOPT_TREE' || input.action === 'ADD_SHADE') {
    if (input.action === 'ADOPT_TREE' && input.updateStock === false) throw new ReconcileError('اعتماد الشجرة يتطلب تحديث المخزون', 'VALIDATION');
    let l4 = input.targetCodeCategoryId ?? null;
    let l3: string | null = null; let name = ''; let code = '';
    let newNodes: { createdColour: boolean; createdCode: boolean } | null = null;
    if (input.action === 'ADOPT_TREE') {
      const t = l4 ? cur.rows.find((r) => r.treeCodeCategoryId === l4) : undefined;
      if (!t || !t.treeCodeCategoryId) throw new ReconcileError('اختر لون الشجرة الهدف', 'VALIDATION');
      l4 = t.treeCodeCategoryId; l3 = t.treeCategoryId; name = t.treeName!; code = t.treeCode!;
      if (t.key === row.key) throw new ReconcileError('لا فرق: اللون معرّف بالشجرة', 'VALIDATION');
    } else {
      name = row.stockName ?? row.colorName; code = row.stockCode ?? '';
      if (!code) throw new ReconcileError('لا كود تجاري للون بالمخزون — لا يمكن تعريفه كدرجة', 'VALIDATION');
    }
    if (input.action === 'ADD_SHADE') {
      const added = await addColorToTreeFromCartela(client, companyId, cartelaId, { name, code, level2Id: cur.level2Id, addToCartela: true, allowShade: true });
      l4 = added.codeCategoryId; l3 = added.categoryId; newNodes = { createdColour: added.createdColour, createdCode: added.createdCode };
    }
    const resolved = await resolveFabricClassificationWithClient(client, { companyId, level1CategoryId: cur.level1Id!, level2CategoryId: cur.level2Id!, level3CategoryId: l3!, level4CategoryId: l4!, widthCm: null, gsm: null, stage: 'FINISHED' });
    if (input.action === 'ADOPT_TREE') {
      const allRowRolls = (await rollsOfStockRow(client, companyId, cartelaId, row.key, input.chosenItemId)).rolls as Array<{ id: string }>;
      const conflict = await findColorConflictForItem(client as never, companyId, resolved.itemId, name, code, allRowRolls.map((x) => x.id));
      if (conflict) throw new ReconcileError(conflict, 'CONFLICT');
      if (allRowRolls.length > rollIds.length) warnings.push(`نقل جزئي: يبقى ${allRowRolls.length - rollIds.length} توباً بالكود ${row.stockCode ?? ''} ويظهر كاختلاف حتى يُعالج.`);
    }
    if (input.action === 'ADD_SHADE') {
      const codes = new Set<string>([normShade(code)]);
      for (const r of cur.rows) if (normText(r.colorName) === normText(name)) { if (r.treeCode) codes.add(normShade(r.treeCode)); if (r.stockCode) codes.add(normShade(r.stockCode)); }
      for (const c of codes) await client.query(
        `INSERT INTO fabric_color_shades(company_id,item_id,name_norm,code_norm,reason,created_by) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
        [companyId, resolved.itemId, normShade(name), c, input.reason.trim(), userId],
      );
    }
    const before = { stockColorIds: row.stockColorIds, color: { name: row.stockName, code: row.stockCode }, rolls: qty.rolls, meters: qty.meters, kg: qty.kg };
    const relink = await applyRelink(client as never, {
      companyId, userId, rollIds, targetItemId: resolved.itemId, targetColorId: resolved.colorId,
      reason: `${input.reason.trim()} (مطابقة كارتيلة ${cur.serialNo})`, requestKey: input.preview ? `preview:${input.requestKey}` : input.requestKey, opType: 'MOVE_ROLLS',
    });
    const after = { color: { name, code }, rolls: qty.rolls, meters: qty.meters, kg: qty.kg, treeCodeCategoryId: l4, newNodes, itemId: resolved.itemId, colorId: resolved.colorId };
    const up = makeUnified({
      before: { name: row.stockName, code: row.stockCode },
      after: { name, code },
      barcodes: picked.map((x) => x.barcode),
      meters: qty.meters, kg: qty.kg, breakdown: bdown,
      changes: {
        create: newNodes?.createdCode ? [`درجة شجرة جديدة: ${name} ${code}`] : [],
        update: [`إعادة ربط ${qty.rolls} توب إلى ${name} ${code}`],
        deactivate: [],
      },
      resolved: [`${row.stockName} ${row.stockCode} ← ${name} ${code}`],
    });
    return done({ before, after, relink: relink.summary, barcodes: picked.map((x) => x.barcode), totalsUnchanged: true, shadeRegistered: input.action === 'ADD_SHADE' }, up, { operationId: relink.operationId, before, after });
  }

  // ── ADOPT_STOCK (مع إصلاح G-04: تضييق affectedCartelaColors وmasterSnap للخامة الحالية فقط + حفظ الباركود + إجماليات م/كغ!) ──
  if (input.action === 'ADOPT_STOCK') {
    const rel = row.related.find((x) => x.source === 'TREE');
    const target = rel ? cur.rows.find((r) => r.treeName && normText(r.treeName) === normText(rel.name) && normCode(r.treeCode ?? '') === normCode(rel.code)) : undefined;
    if (!target?.treeCodeCategoryId || !target.treeCategoryId) throw new ReconcileError('لا يوجد تعريف بالشجرة يُصحَّح', 'VALIDATION');
    const sameName = normText(target.treeName ?? '') === normText(row.stockName ?? '');
    const node = sameName ? target.treeCodeCategoryId : target.treeCategoryId;
    const b = (await client.query<{ id: string; parent_id: string | null; code: string; name: string }>(`SELECT id, parent_id, code, name FROM fabric_categories WHERE id=$1 AND company_id=$2 FOR UPDATE`, [node, companyId])).rows[0];
    if (!b) throw new ReconcileError('عقدة الشجرة غير موجودة', 'NOT_FOUND');
    const after = sameName ? { ...b, code: row.stockCode ?? '' } : { ...b, name: row.stockName ?? '' };
    const conflict = await checkCategoryNode(client as never, companyId, { parentId: b.parent_id, name: sameName ? (after.name || after.code) : after.name, code: sameName ? after.code : b.code, excludeId: b.id });
    if (conflict) throw new ReconcileError(conflict.message, 'CONFLICT');

    // نطاق ضيق للخامة الحالية واسم اللون الحالي فقط (إصلاح الخلل السابق على مستوى الشركة!)
    const cartelaIds = validatedCartelas ?? cur.linkedCartelas.map((c) => c.id);
    const affCarts = await affectedCartelasForColor(client, companyId, cur.fabricItemId, cartelaId, target.treeName, target.treeCode, cartelaIds);
    const scopedMasters = cur.fabricItemId
      ? (await client.query<{ id: string; name_ar: string | null; color_code: string | null }>(
          `SELECT DISTINCT fc.id, fc.name_ar, fc.color_code FROM fabric_colors fc
            WHERE fc.company_id=$1
              AND lower(btrim(coalesce(fc.name_ar,'')))=lower(btrim($2))
              AND ($3::text IS NULL OR lower(btrim(coalesce(fc.color_code,'')))=lower(btrim($3::text)))
              AND (
                EXISTS (SELECT 1 FROM fabric_rolls r WHERE r.company_id=$1 AND r.item_id=$4 AND r.color_id=fc.id)
                OR EXISTS (SELECT 1 FROM cartela_label_colors c JOIN cartela_labels cl ON cl.id=c.cartela_label_id WHERE cl.company_id=$1 AND cl.fabric_item_id=$4 AND c.fabric_color_id=fc.id)
              )`,
          [companyId, target.treeName, sameName ? b.code : null, cur.fabricItemId],
        )).rows
      : [];
    const affWillUpdate = affCarts.filter((c) => c.willUpdate).length;
    const excluded = affCarts.filter((c) => c.willConflict);
    if (excluded.length) warnings.push(`ستتحول الكارتيلات غير المحدّثة إلى «تحتاج مراجعة»: ${excluded.map((c) => c.serialNo).join('، ')}`);
    warnings.push(`يُعدَّل تعريف الشجرة من «${target.treeName} ${target.treeCode}» إلى «${after.name || row.stockName} ${sameName ? after.code : target.treeCode}»؛ ينعكس على ${scopedMasters.length} لون رئيسي ضمن هذه الخامة و${affWillUpdate} كارتيلة (الباركودات المطبوعة ${preserveBarcodes ? 'لا تتغير' : 'سيُعاد توليدها'}).`);

    const sum = {
      before: { node, name: b.name, code: b.code, rolls: qty.rolls, meters: qty.meters, kg: qty.kg },
      after: { node, name: after.name, code: after.code },
      affectedMasterColors: scopedMasters.length,
      affectedCartelaColors: affWillUpdate,
      stockUnchanged: true,
      rolls: qty.rolls,
      meters: qty.meters,
      kg: qty.kg,
      barcodes: picked.map((x) => x.barcode),
    };
    const up = makeUnified({
      before: { name: target.treeName, code: target.treeCode },
      after: { name: sameName ? target.treeName : after.name, code: sameName ? after.code : target.treeCode },
      barcodes: picked.map((x) => x.barcode),
      meters: qty.meters, kg: qty.kg, breakdown: bdown,
      affectedCartelas: affCarts,
      changes: {
        create: [],
        update: [`عقدة الشجرة ← ${sameName ? after.code : after.name}`, ...affCarts.filter((c) => c.willUpdate).map((c) => `كارتيلة ${c.serialNo}`)],
        deactivate: [],
      },
      resolved: [`${target.treeName} ${target.treeCode} ← ${sameName ? after.code : after.name}`],
    });
    if (input.preview) return done(sum, up);

    // لقطة دقيقة لصفوف الكارتيلات المتأثرة ضمن النطاق فقط قبل التحديث (للتراجع الصحيح)
    const keep = affCarts.filter((c) => c.willUpdate && c.hasColor).map((c) => c.id).length
      ? (await client.query<{ id: string; barcode_code: string; color_code: string; name_ar: string }>(
          `SELECT c.id, c.barcode_code, c.color_code, c.name_ar FROM cartela_label_colors c
            WHERE c.company_id=$1 AND c.cartela_label_id = ANY($2::uuid[])
              AND lower(btrim(coalesce(c.name_ar,'')))=lower(btrim($3))
              AND lower(btrim(coalesce(c.color_code,'')))=lower(btrim($4))`,
          [companyId, affCarts.filter((c) => c.willUpdate && c.hasColor).map((c) => c.id), target.treeName, target.treeCode],
        )).rows
      : [];
    await client.query(`UPDATE fabric_categories SET name=$3, code=$4, updated_at=now() WHERE id=$1 AND company_id=$2`, [node, companyId, after.name, after.code]);
    const sync = await syncCategoryUpdateToMasterData(client, companyId, b, { id: b.id, parent_id: b.parent_id, code: after.code, name: after.name }, {
      targetItemIds: cur.fabricItemId ? [cur.fabricItemId] : undefined,
      targetCartelaIds: cartelaIds,
      preserveBarcodes,
      updateStock: true,
      updateCartelas: true,
      userId,
    });
    return done(
      { ...sum, sync, preservedBarcodes: sync.preservedBarcodes ?? keep.length },
      up,
      { before: { node, name: b.name, code: b.code, cartelaColors: keep, masters: scopedMasters, detachOps: sync.detachOperationIds ?? [] }, after: { node, name: after.name, code: after.code } },
    );
  }
  throw new ReconcileError('إجراء غير معروف', 'VALIDATION');
}

/** تراجع عن عمليات الألوان التابعة لإجراء مطابقة؛ التراجع عن عملية ضمن مجموعة يتراجع عن أخواتها فلا تُكرَّر. */
async function undoDetachOps(client: PoolClient, ctx: { companyId: string; userId: string | null }, ids: string[] | undefined) {
  const undone = new Set<string>();
  for (const id of ids ?? []) {
    if (undone.has(id)) continue;
    const res = await undoOperation(client as never, ctx.companyId, id, ctx.userId);
    for (const doneId of res.operationIds) undone.add(doneId);
  }
}

/** تراجع آمن عن إجراء مطابقة (يشمل ADOPT_CARTELA وMANUAL_EDIT وSWAP_CODES). */
export async function undoReconcileAction(client: PoolClient, ctx: { companyId: string; userId: string | null; cartelaId: string }, actionId: string) {
  const a = (await client.query<{ id: string; action: string; status: string; taxonomy_operation_id: string | null; before_state: any; after_state: any }>(
    `SELECT id, action, status, taxonomy_operation_id, before_state, after_state FROM cartela_reconcile_actions WHERE id=$1 AND company_id=$2 AND cartela_id=$3 FOR UPDATE`,
    [actionId, ctx.companyId, ctx.cartelaId],
  )).rows[0];
  if (!a) throw new ReconcileError('الإجراء غير موجود', 'NOT_FOUND');
  if (a.status === 'UNDONE' || a.status === 'CLEARED') throw new ReconcileError('تم التراجع عن هذا الإجراء مسبقاً', 'CONFLICT');
  if (a.action === 'DEFER') {
    await client.query(`UPDATE cartela_reconcile_actions SET status='CLEARED', undone_at=now(), undone_by=$2 WHERE id=$1`, [actionId, ctx.userId]);
    return { undone: 'DEFER' };
  }
  if (a.action === 'MERGE_INTO') {
    const d = (a.after_state as { deactivated?: { categories?: string[]; variants?: string[] } } | null)?.deactivated;
    if (d?.categories?.length) await client.query(`UPDATE fabric_categories SET is_active=true, updated_at=now() WHERE company_id=$1 AND id = ANY($2::uuid[]) AND NOT is_active`, [ctx.companyId, d.categories]);
    if (d?.variants?.length) await client.query(`UPDATE fabric_item_variants SET is_active=true, updated_at=now() WHERE company_id=$1 AND id = ANY($2::uuid[]) AND NOT is_active`, [ctx.companyId, d.variants]);
  }
  if (a.taxonomy_operation_id) await undoOperation(client as never, ctx.companyId, a.taxonomy_operation_id, ctx.userId);
  if (a.action === 'MANUAL_EDIT') {
    const bs = a.before_state as { detachOps?: string[] };
    await undoDetachOps(client, ctx, bs?.detachOps);
  }
  if (a.action === 'ADOPT_CARTELA') {
    const bs = a.before_state as { cartelaColorId?: string; previousFabricColorId?: string | null };
    const af = a.after_state as { createdCategoryIds?: string[] };
    if (bs?.cartelaColorId) {
      await withScopedBulkGuard(client, () =>
        client.query(`UPDATE cartela_label_colors SET fabric_color_id=$3, updated_at=now() WHERE id=$1 AND company_id=$2`, [bs.cartelaColorId, ctx.companyId, bs.previousFabricColorId ?? null]),
      );
    }
    for (const cid of af?.createdCategoryIds ?? []) {
      // احذف العقدة المنشأة فقط إن لم تتفرّع عنها عقد أخرى
      const hasChild = await client.query(`SELECT 1 FROM fabric_categories WHERE company_id=$1 AND parent_id=$2 LIMIT 1`, [ctx.companyId, cid]);
      if (!hasChild.rows.length) {
        await client.query(`DELETE FROM fabric_categories WHERE id=$1 AND company_id=$2`, [cid, ctx.companyId]);
      }
    }
  }
  if (a.action === 'ADOPT_STOCK') {
    const b = a.before_state as { node: string; name: string; code: string; detachOps?: string[]; cartelaColors?: Array<{ id: string; barcode_code: string; color_code: string; name_ar?: string }>; masters?: Array<{ id: string; name_ar: string | null; color_code: string | null }> };
    const af = a.after_state as { node: string; name: string; code: string };
    const cur = (await client.query<{ id: string; parent_id: string | null; code: string; name: string }>(`SELECT id,parent_id,code,name FROM fabric_categories WHERE id=$1 AND company_id=$2 FOR UPDATE`, [b.node, ctx.companyId])).rows[0];
    if (!cur) throw new ReconcileError('عقدة الشجرة لم تعد موجودة', 'CONFLICT');
    if (cur.code !== af.code || cur.name !== af.name) throw new ReconcileError('تغيّر تعريف الشجرة بعد هذه العملية؛ لا يمكن التراجع تلقائياً', 'CONFLICT');
    for (const m of b.masters ?? []) {
      const sh = await checkColorSharedAcrossItems(client, ctx.companyId, m.id);
      if (sh.isShared) {
        throw Object.assign(
          new ReconcileError(
            `لا يمكن التراجع عن اعتماد المخزون: اللون مشترك الآن بين عدة خامات (${sh.names || (sh.unlinkedCc > 0 ? 'كارتيلات غير مرتبطة بخامة' : 'عدة شركات')})`,
            'CONFLICT',
          ),
          { conflictKind: 'SHARED_COLOR', affectedItems: sh.sharing },
        );
      }
    }
    // قبل إعادة العقدة: عمليات اللون تحمل تغيير الشجرة والكارتيلة وتتحقق من بقائهما كما تركتهما
    await undoDetachOps(client, ctx, b.detachOps);
    await client.query(`UPDATE fabric_categories SET name=$3, code=$4, updated_at=now() WHERE id=$1 AND company_id=$2`, [b.node, ctx.companyId, b.name, b.code]);
    for (const m of b.masters ?? []) await client.query(`UPDATE fabric_colors SET name_ar=$3, color_code=$4, updated_at=now() WHERE id=$1 AND company_id=$2`, [m.id, ctx.companyId, m.name_ar, m.color_code]);
    await withScopedBulkGuard(client, async () => {
      for (const c of b.cartelaColors ?? []) {
        await client.query(`UPDATE cartela_label_colors SET color_code=$3, barcode_code=$4, name_ar=COALESCE($5, name_ar), updated_at=now() WHERE id=$1 AND company_id=$2`, [c.id, ctx.companyId, c.color_code, c.barcode_code, c.name_ar ?? null]);
      }
    });
  }
  if (a.action === 'CARTELA_ONLY') {
    const ids = (a.after_state as { createdColorIds?: string[] })?.createdColorIds ?? [];
    for (const id of ids) {
      const used = await client.query(
        `SELECT 1 FROM cartela_copies WHERE color_id=$1
         UNION ALL SELECT 1 FROM cartela_stock_levels WHERE color_id=$1
         UNION ALL SELECT 1 FROM cartela_label_colors WHERE company_id=$2 AND replacement_color_id=$1
         UNION ALL SELECT 1 FROM cartela_recovered_tokens WHERE company_id=$2 AND color_id=$1
         LIMIT 1`,
        [id, ctx.companyId],
      );
      if (used.rows.length) throw new ReconcileError('اللون المضاف استُخدم (عهدة/رصيد/استبدال/استرداد) بعد إضافته؛ لا يمكن التراجع', 'CONFLICT');
    }
    await client.query("SET LOCAL app.cartela_undo = 'on'");
    if (ids.length) await client.query(`DELETE FROM cartela_label_colors WHERE id = ANY($1::uuid[]) AND company_id=$2 AND cartela_label_id=$3`, [ids, ctx.companyId, ctx.cartelaId]);
    await client.query("SET LOCAL app.cartela_undo = 'off'");
  }
  await client.query(`UPDATE cartela_reconcile_actions SET status='UNDONE', undone_at=now(), undone_by=$2 WHERE id=$1`, [actionId, ctx.userId]);
  await insertAuditLog(client as never, { companyId: ctx.companyId, userId: ctx.userId, action: 'CARTELA_RECONCILE_UNDO', entityType: 'cartela_label', entityId: ctx.cartelaId, details: { actionId, action: a.action } });
  return { undone: a.action };
}

/** اعتماد الكارتيلة: لا يُقبل مع بقاء اختلافات، ويحفظ لقطة الألوان المعتمدة لاكتشاف الجديد لاحقاً. */
export async function approveReconcile(client: PoolClient, ctx: { companyId: string; userId: string | null; cartelaId: string; chosenItemId?: string | null }) {
  const cur = await computeReconcile(client, ctx.companyId, ctx.cartelaId, null, ctx.chosenItemId);
  if (cur.ambiguousItems.length) throw new ReconcileError('يوجد أكثر من خامة بنفس الاسم والدسان — اختر الخامة الصحيحة قبل الاعتماد', 'CONFLICT');
  if (cur.remaining > 0) throw new ReconcileError(`لا يمكن الاعتماد: بقي ${cur.remaining} اختلاف/لون غير معالج`, 'CONFLICT');
  const keys = cur.rows.filter((r) => r.stockColorIds.length > 0).map((r) => r.key);
  await client.query(
    `INSERT INTO cartela_stock_reviews(cartela_id,company_id,approved,approved_keys,approved_by,approved_at,last_reviewed_by,last_reviewed_at)
     VALUES ($1,$2,true,$3::jsonb,$4,now(),$4,now())
     ON CONFLICT (cartela_id) DO UPDATE SET approved=true, approved_keys=EXCLUDED.approved_keys, approved_by=EXCLUDED.approved_by, approved_at=now(), last_reviewed_by=EXCLUDED.approved_by, last_reviewed_at=now()`,
    [ctx.cartelaId, ctx.companyId, JSON.stringify(keys), ctx.userId],
  );
  await insertAuditLog(client as never, { companyId: ctx.companyId, userId: ctx.userId, action: 'CARTELA_RECONCILE_APPROVED', entityType: 'cartela_label', entityId: ctx.cartelaId, details: { keys: keys.length, totals: cur.totals, itemId: cur.fabricItemId } });
  return computeReconcile(client, ctx.companyId, ctx.cartelaId, null, ctx.chosenItemId);
}

/** ملخص حالة المراجعة لكل كارتيلة (مكتبة الكارتيلات). */
export async function reconcileLibrarySummary(db: Db, companyId: string) {
  const cs = await db.query<{ id: string; serial_no: string }>(`SELECT id, serial_no FROM cartela_labels WHERE company_id=$1 ORDER BY updated_at DESC LIMIT 1000`, [companyId]);
  const out: Array<{ serialNo: string; cartelaId: string; state: ReviewState; remaining: number; reviewedBy: string | null; reviewedAt: string | null; newKeys: number }> = [];
  for (const c of cs.rows) {
    try {
      const r = await computeReconcile(db, companyId, c.id);
      out.push({ serialNo: c.serial_no, cartelaId: c.id, state: r.review.state, remaining: r.remaining, reviewedBy: r.review.reviewedBy, reviewedAt: r.review.reviewedAt, newKeys: r.review.newKeys.length });
    } catch { /* كارتيلة بلا هوية صالحة: تُهمل */ }
  }
  return out;
}

export { TreeColorError };
