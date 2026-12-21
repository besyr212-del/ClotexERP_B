import type { PoolClient } from 'pg';
import { commercialItemCodeSql } from '../utils/commercialItemCode.js';
import { operationalNodeSql } from '../utils/operationalNodeSql.js';
import { normText, normCode } from './fabricImportAuditCore.js';
import { normalizeColorCode } from './cartelaColorService.js';
import { computeTreeColorSuggestions, addTreeColorsToCartela, addColorToTreeFromCartela, TreeColorError } from './cartelaTreeColorService.js';
import { resolveFabricClassificationWithClient } from './fabricClassificationService.js';
import { applyRelink, undoOperation } from './fabricTaxonomyService.js';
import { syncCategoryUpdateToMasterData } from './syncCategoryToMasterData.js';
import { checkCategoryNode } from './fabricCategoryGuard.js';
import { findColorConflictForItem } from '../utils/classificationConflict.js';
import { insertAuditLog } from './auditLogService.js';

/**
 * «مطابقة مع المخزون»: مقارنة ثلاثية (شجرة التصنيفات ⟷ المخزون الفعلي ⟷ الكارتيلة) لخامة+دسان واحدة.
 * الشجرة هي المرجع. المخزون يُقرأ فقط؛ لا يُصحَّح شيء تلقائياً: كل معالجة قرار صريح من مستخدم مخوّل، بمعاينة قبل/بعد،
 * ومسجّلة وقابلة للتراجع. لا تمس الباركودات ولا الكميات ولا الأطوال ولا الأوزان ولا التكاليف ولا الحجوزات ولا القيود.
 */
type Db = Pick<PoolClient, 'query'>;

export type ReconcileStatus = 'MATCHED' | 'TREE_STOCK_NOT_IN_CARTELA' | 'STOCK_NOT_IN_TREE' | 'DIFFERS' | 'TREE_NO_STOCK' | 'CARTELA_NOT_IN_TREE';
export type ReviewState = 'NOT_REVIEWED' | 'NEEDS_RECONCILE' | 'PARTIAL' | 'APPROVED' | 'NEW_DIFFERENCES';

export type StockQty = { rolls: number; meters: number; kg: number; availableRolls: number; reservedRolls: number; availableMeters: number; reservedMeters: number; availableKg: number; reservedKg: number };
export type RelatedCode = { source: 'TREE' | 'STOCK' | 'CARTELA'; name: string; code: string };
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
  /** سبب فعلي يمنع «إضافة للكارتيلة» (نفس فحص الخادم): لا يُقترح الإجراء ما دام السبب قائماً */
  blockedReason: string | null;
  /** عقدة كود الشجرة للون الموجود بالكارتيلة بالكود نفسه (هدف مقترح لنقل الأتواب) */
  suggestedTargetCodeCategoryId: string | null;
  allowedActions: Array<'ADOPT_TREE' | 'ADOPT_STOCK' | 'ADD_SHADE' | 'CARTELA_ONLY' | 'MERGE_INTO' | 'DEFER'>;
};

export type ReconcileResult = {
  cartelaId: string; serialNo: string; material: string; dsan: string; treeMatched: boolean; level1Id: string | null; level2Id: string | null;
  ambiguousMatches: Awaited<ReturnType<typeof computeTreeColorSuggestions>>['ambiguousMatches'];
  rows: ReconcileRow[];
  counts: Record<ReconcileStatus, number>;
  remaining: number;
  review: { state: ReviewState; approved: boolean; reviewedAt: string | null; reviewedBy: string | null; approvedAt: string | null; approvedBy: string | null; newKeys: string[] };
  totals: { rolls: number; meters: number; kg: number };
};

export class ReconcileError extends Error {
  constructor(message: string, public code: 'NOT_FOUND' | 'VALIDATION' | 'CONFLICT') { super(message); }
}

const naturalCmp = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' });
const emptyQty = (): StockQty => ({ rolls: 0, meters: 0, kg: 0, availableRolls: 0, reservedRolls: 0, availableMeters: 0, reservedMeters: 0, availableKg: 0, reservedKg: 0 });
const keyOf = (name: string, code: string) => `${normText(name)}|${normCode(code)}`;
const r3 = (n: number) => Math.round(n * 1000) / 1000;

const ACTIONS_TEXT: Record<ReconcileStatus, string> = {
  MATCHED: 'لا إجراء — متطابق',
  TREE_STOCK_NOT_IN_CARTELA: 'إضافة اللون للكارتيلة',
  STOCK_NOT_IN_TREE: 'إضافة درجة جديدة للشجرة (وللكارتيلة) أو تصحيح ارتباط الأتواب بعد مراجعة البضاعة',
  DIFFERS: 'قرار المستخدم بعد مراجعة البضاعة: اعتماد الشجرة، أو اعتماد المخزون، أو درجة جديدة',
  TREE_NO_STOCK: 'لا إجراء — معرّف بالشجرة بلا رصيد (يُضاف للكارتيلة عند الحاجة)',
  CARTELA_NOT_IN_TREE: 'ربط الكارتيلة بالشجرة أو تعريف اللون بالشجرة',
};

/** الأتواب الفعلية للهوية (اسم الخامة + كود الدسان التجاري، الجاهز فقط) — الحالتان المتاحة والمحجوزة فقط. */
async function loadStock(db: Db, companyId: string, material: string, dsan: string) {
  return db.query<{ color_id: string; name: string | null; code: string | null; status: string; entry_basis: string | null; rolls: number; qty: number }>(
    `SELECT fc.id AS color_id, btrim(coalesce(nullif(fc.name_ar,''), fc.name_tr, '')) AS name, btrim(coalesce(fc.color_code,'')) AS code,
            r.status, r.entry_basis, count(*)::int AS rolls, COALESCE(sum(r.length_m),0)::float AS qty
       FROM fabric_rolls r
       JOIN fabric_items fi ON fi.id = r.item_id AND fi.company_id = r.company_id
       JOIN fabric_colors fc ON fc.id = r.color_id
      WHERE r.company_id = $1 AND r.status IN ('AVAILABLE','RESERVED')
        AND lower(btrim(fi.name)) = lower($2) AND lower(${commercialItemCodeSql('fi')}) = lower($3)
        AND fi.fabric_stage IS DISTINCT FROM 'RAW'
      GROUP BY 1, 2, 3, 4, 5`, [companyId, material, dsan]);
}

export async function computeReconcile(db: Db, companyId: string, cartelaId: string, chosenLevel2Id?: string | null): Promise<ReconcileResult> {
  const sug = await computeTreeColorSuggestions(db, companyId, cartelaId, undefined, chosenLevel2Id ?? null);
  const cart = (await db.query<{ serial_no: string }>(`SELECT serial_no FROM cartela_labels WHERE id=$1 AND company_id=$2`, [cartelaId, companyId])).rows[0];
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
        WHERE c3.company_id = $1 AND c3.parent_id = $2 AND ${operationalNodeSql('c3')} AND (c3.fabric_stage IS NULL OR c3.fabric_stage = 'FINISHED')`, [companyId, sug.level2Id]);
    for (const n of nodes.rows) {
      const name = String(n.colour ?? '').trim();
      if (n.l4 && String(n.code ?? '').trim()) tree.push({ name, code: normalizeColorCode(String(n.code)), l3: n.l3 as string, l4: n.l4 as string });
      else treeNoCode.add(normText(name));
    }
  }

  // ── المخزون ──
  const stockRows = await loadStock(db, companyId, treeMaterial || sug.material, sug.dsan);
  type StockEntry = { name: string; code: string; colorIds: Set<string>; qty: StockQty };
  const stock = new Map<string, StockEntry>();
  for (const s of stockRows.rows) {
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
  const cc = await db.query<{ id: string; color_code: string | null; name_ar: string | null }>(
    `SELECT id, color_code, name_ar FROM cartela_label_colors WHERE cartela_label_id=$1 AND company_id=$2 ORDER BY sort_order, color_no`, [cartelaId, companyId]);
  const cartela = new Map<string, { id: string; name: string; code: string }>();
  for (const r of cc.rows) { const name = String(r.name_ar ?? '').trim(); const code = normalizeColorCode(String(r.color_code ?? '')); cartela.set(keyOf(name, code), { id: r.id, name, code }); }

  const treeBy = new Map<string, TreeEntry>(tree.map((t) => [keyOf(t.name, t.code), t]));
  const treeCodesByName = new Map<string, TreeEntry[]>(); const treeByCode = new Map<string, TreeEntry[]>();
  for (const t of tree) {
    (treeCodesByName.get(normText(t.name)) ?? treeCodesByName.set(normText(t.name), []).get(normText(t.name))!).push(t);
    (treeByCode.get(normCode(t.code)) ?? treeByCode.set(normCode(t.code), []).get(normCode(t.code))!).push(t);
  }

  // قرارات «تأجيل» سابقة
  const deferred = new Map<string, string>();
  // آخر حالة لكل مفتاح: DEFERRED فقط تُعرض
  const dlatest = await db.query<{ color_key: string; note: string | null; status: string }>(
    `SELECT DISTINCT ON (color_key) color_key, note, status FROM cartela_reconcile_actions WHERE cartela_id=$1 AND company_id=$2 AND action='DEFER' ORDER BY color_key, created_at DESC`, [cartelaId, companyId]);
  for (const d of dlatest.rows) if (d.status === 'DEFERRED') deferred.set(d.color_key, d.note ?? '');

  // نفس مصدر قرار الخادم عند الإضافة: لا يُقترح إلا ما هو مرشَّح فعلاً (computeTreeColorSuggestions.candidates)
  const candIds = new Set<string>(sug.candidates.map((c) => c.codeCategoryId));
  const keys = new Set<string>([...treeBy.keys(), ...stock.keys(), ...cartela.keys()]);
  const rows: ReconcileRow[] = [];
  for (const k of keys) {
    const T = treeBy.get(k), S = stock.get(k), C = cartela.get(k);
    const name = (T ?? S ?? C)!.name; const code = (T ?? S ?? C)!.code;
    const nn = normText(name); const cn = normCode(code);
    const related: RelatedCode[] = [];
    const addRel = (source: RelatedCode['source'], n: string, c: string) => { if (!related.some((x) => x.source === source && normText(x.name) === normText(n) && normCode(x.code) === normCode(c))) related.push({ source, name: n, code: c }); };
    // أسماء/أكواد مقابلة بمصدر آخر ولا تطابق هذا الصف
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
      // لون الشجرة بلا رصيد؛ لكن إن كان للمخزون نفس الاسم بكود لا تعرّفه الشجرة فهو اختلاف يخصّ هذا اللون أيضاً
      const stockOther = [...stock.values()].some((s) => normText(s.name) === nn && !treeBy.has(keyOf(s.name, s.code)));
      status = stockOther ? 'DIFFERS' : 'TREE_NO_STOCK';
    } else status = treeConflictsHere ? 'DIFFERS' : 'CARTELA_NOT_IN_TREE'; // الكارتيلة فقط
    // لون كارتيلة غير معرّف بالشجرة وبلا اسم/كود مقابل: بنفسجي (ويشمل ما له مخزون بلا شجرة معروفة)
    if (!T && C && !S && !treeConflictsHere) status = 'CARTELA_NOT_IN_TREE';

    // سبب منع الإضافة للكارتيلة: الكود مضاف مسبقاً باسم آخر (الكود لا يتكرر داخل الكارتيلة) أو سبب آخر بالتصنيف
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
    const allowed: ReconcileRow['allowedActions'] = [];
    if (!blockedReason && (status === 'TREE_STOCK_NOT_IN_CARTELA' || (status === 'TREE_NO_STOCK' && !C))) allowed.push('CARTELA_ONLY');
    if (!blockedReason && status === 'DIFFERS' && T && !C) allowed.push('CARTELA_ONLY');
    if (blockedReason && S && T && suggestedTarget) allowed.push('ADOPT_TREE');
    if (blockedReason && T && suggestedTarget) allowed.push('MERGE_INTO');
    if ((status === 'DIFFERS' || status === 'STOCK_NOT_IN_TREE') && S && !T) {
      if (nameRel) allowed.push('ADOPT_TREE', 'ADOPT_STOCK');
      allowed.push('ADD_SHADE');
    }
    if (status === 'DIFFERS' && T && !S) allowed.push('ADOPT_STOCK');
    if (status !== 'MATCHED' && status !== 'TREE_NO_STOCK') allowed.push('DEFER');

    rows.push({
      key: k, colorName: name,
      treeName: T?.name ?? null, treeCode: T?.code ?? null, treeCategoryId: T?.l3 ?? null, treeCodeCategoryId: T?.l4 ?? null,
      stockName: S?.name ?? null, stockCode: S ? S.code : null, stockColorIds: S ? [...S.colorIds] : [],
      cartelaName: C?.name ?? null, cartelaCode: C?.code ?? null, cartelaColorId: C?.id ?? null,
      qty: S ? { ...S.qty, meters: r3(S.qty.meters), kg: r3(S.qty.kg), availableMeters: r3(S.qty.availableMeters), reservedMeters: r3(S.qty.reservedMeters), availableKg: r3(S.qty.availableKg), reservedKg: r3(S.qty.reservedKg) } : emptyQty(),
      status, related,
      suggestedAction: blockedReason ? (S && suggestedTarget ? `اسم مختلف لنفس الكود: انقل أتواب «${name}» إلى اللون الموجود بالكارتيلة «${takenName}» ${code} (الكميات والباركودات لا تتغير)` : blockedReason) : ACTIONS_TEXT[status],
      deferredNote: deferred.get(k) ?? null, blockedReason, suggestedTargetCodeCategoryId: suggestedTarget, allowedActions: allowed,
    });
  }
  rows.sort((a, b) => naturalCmp(a.colorName, b.colorName) || naturalCmp(a.treeCode ?? a.stockCode ?? a.cartelaCode ?? '', b.treeCode ?? b.stockCode ?? b.cartelaCode ?? ''));

  const counts: Record<ReconcileStatus, number> = { MATCHED: 0, TREE_STOCK_NOT_IN_CARTELA: 0, STOCK_NOT_IN_TREE: 0, DIFFERS: 0, TREE_NO_STOCK: 0, CARTELA_NOT_IN_TREE: 0 };
  for (const r of rows) counts[r.status] += 1;
  const remaining = rows.filter((r) => r.status !== 'MATCHED' && r.status !== 'TREE_NO_STOCK').length;
  const totals = rows.reduce((a, r) => ({ rolls: a.rolls + r.qty.rolls, meters: r3(a.meters + r.qty.meters), kg: r3(a.kg + r.qty.kg) }), { rolls: 0, meters: 0, kg: 0 });

  // ── حالة المراجعة ──
  const rv = (await db.query<{ approved: boolean; approved_keys: string[]; approved_at: string | null; last_reviewed_at: string | null; ru: string | null; au: string | null }>(
    `SELECT r.approved, r.approved_keys, r.approved_at, r.last_reviewed_at,
            (SELECT coalesce(nullif(full_name,''), username) FROM users WHERE id = r.last_reviewed_by) AS ru,
            (SELECT coalesce(nullif(full_name,''), username) FROM users WHERE id = r.approved_by) AS au
       FROM cartela_stock_reviews r WHERE r.cartela_id=$1 AND r.company_id=$2`, [cartelaId, companyId])).rows[0];
  let state: ReviewState; let newKeys: string[] = [];
  if (!rv) state = remaining > 0 ? 'NEEDS_RECONCILE' : 'NOT_REVIEWED';
  else if (!rv.approved) state = 'PARTIAL';
  else {
    const old = new Set<string>(Array.isArray(rv.approved_keys) ? rv.approved_keys : []);
    newKeys = rows.filter((r) => r.stockColorIds.length > 0 && !old.has(r.key)).map((r) => r.key);
    state = remaining > 0 || newKeys.length > 0 ? 'NEW_DIFFERENCES' : 'APPROVED';
  }
  return {
    cartelaId, serialNo: cart.serial_no, material: treeMaterial || sug.material, dsan: sug.dsan, treeMatched: sug.treeMatched, level1Id: sug.level1Id, level2Id: sug.level2Id,
    ambiguousMatches: sug.ambiguousMatches, rows, counts, remaining, totals,
    review: { state, approved: !!rv?.approved, reviewedAt: rv?.last_reviewed_at ?? null, reviewedBy: rv?.ru ?? null, approvedAt: rv?.approved_at ?? null, approvedBy: rv?.au ?? null, newKeys },
  };
}

/** أتواب صف المخزون (للتفاصيل والاختيار الجزئي). */
export async function rollsOfStockRow(db: Db, companyId: string, cartelaId: string, rowKey: string) {
  const res = await computeReconcile(db, companyId, cartelaId);
  const row = res.rows.find((r) => r.key === rowKey);
  if (!row) throw new ReconcileError('الصف غير موجود', 'NOT_FOUND');
  if (!row.stockColorIds.length) return { row, rolls: [] as unknown[] };
  const r = await db.query(
    `SELECT r.id, r.barcode, r.length_m::float AS qty, r.entry_basis, r.status, w.name AS warehouse, r.lot_no, r.item_id, r.color_id
       FROM fabric_rolls r
       JOIN fabric_items fi ON fi.id = r.item_id AND fi.company_id = r.company_id
       LEFT JOIN warehouses w ON w.id = r.warehouse_id
      WHERE r.company_id=$1 AND r.status IN ('AVAILABLE','RESERVED') AND r.color_id = ANY($2::uuid[])
        AND lower(btrim(fi.name)) = lower($3) AND lower(${commercialItemCodeSql('fi')}) = lower($4) AND fi.fabric_stage IS DISTINCT FROM 'RAW'
      ORDER BY r.barcode LIMIT 5000`, [companyId, row.stockColorIds, res.material, res.dsan]);
  return { row, rolls: r.rows };
}

/** ألوان الكارتيلات التي قد تتأثر بتغيير كود عقدة لون بالشجرة (نفس نطاق المزامنة: الخامة+الدسان) مع باركوداتها المطبوعة. */
async function cartelaColorsInScope(db: Db, companyId: string, l4Id: string, oldCode: string) {
  const p = (await db.query<{ l1name: string; l2code: string }>(
    `SELECT c1.name AS l1name, c2.code AS l2code FROM fabric_categories c4 JOIN fabric_categories c3 ON c3.id=c4.parent_id JOIN fabric_categories c2 ON c2.id=c3.parent_id JOIN fabric_categories c1 ON c1.id=c2.parent_id
      WHERE c4.id=$1 AND c4.company_id=$2`, [l4Id, companyId])).rows[0];
  if (!p) return [] as Array<{ id: string; barcode_code: string; color_code: string }>;
  return (await db.query<{ id: string; barcode_code: string; color_code: string }>(
    `SELECT c.id, c.barcode_code, c.color_code FROM cartela_label_colors c
       JOIN cartela_labels cl ON cl.id=c.cartela_label_id AND cl.company_id=c.company_id
       JOIN fabric_items fi ON fi.id=cl.fabric_item_id AND fi.company_id=cl.company_id
      WHERE c.company_id=$1 AND lower(btrim(c.color_code))=lower(btrim($2))
        AND lower(btrim(fi.internal_code))=lower(btrim($3)) AND lower(btrim(fi.name))=lower(btrim($4))`, [companyId, oldCode, p.l2code, p.l1name])).rows;
}
async function restoreBarcodes(db: Db, companyId: string, rows: Array<{ id: string; barcode_code: string }>) {
  for (const r of rows) await db.query(`UPDATE cartela_label_colors SET barcode_code=$3 WHERE id=$1 AND company_id=$2`, [r.id, companyId, r.barcode_code]);
}

// ───────────────────────── المعالجة ─────────────────────────
export type ResolveAction = 'ADOPT_TREE' | 'ADOPT_STOCK' | 'ADD_SHADE' | 'CARTELA_ONLY' | 'MERGE_INTO' | 'DEFER';
export type ResolveInput = {
  action: ResolveAction; rowKey: string;
  /** اعتماد الشجرة: عقدة كود الشجرة (المستوى 4) المطلوب ربط الأتواب بها */
  targetCodeCategoryId?: string | null;
  /** أتواب محددة (وإلا كل أتواب الصف) */
  rollIds?: string[];
  reason: string; note?: string | null; requestKey: string; preview: boolean;
};

const normShade = (s: string) => String(s ?? '').normalize('NFKC').trim().toLowerCase();

async function selectRolls(db: Db, companyId: string, cartelaId: string, row: ReconcileRow, rollIds?: string[]) {
  const all = await rollsOfStockRow(db, companyId, cartelaId, row.key);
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
  summary: Record<string, unknown>; warnings: string[]; actionId?: string; operationId?: string | null;
};

/** داخل معاملة يملكها المستدعي. المعاينة لا تكتب شيئاً (تُنفَّذ داخل معاملة تُلغى). */
export async function resolveReconcile(client: PoolClient, ctx: { companyId: string; userId: string | null; cartelaId: string }, input: ResolveInput): Promise<ResolveResult> {
  const { companyId, userId, cartelaId } = ctx;
  if (!input.reason?.trim() || input.reason.trim().length < 3) throw new ReconcileError('سبب العملية مطلوب', 'VALIDATION');
  const cur = await computeReconcile(client, companyId, cartelaId);
  const row = cur.rows.find((r) => r.key === input.rowKey);
  if (!row) throw new ReconcileError('الصف غير موجود (ربما تغيّر الوضع) — أعد تحميل المطابقة', 'NOT_FOUND');
  if (input.action === 'CARTELA_ONLY' && row.blockedReason) throw new ReconcileError(row.blockedReason, 'CONFLICT');
  if (!row.allowedActions.includes(input.action)) throw new ReconcileError('هذا الإجراء غير متاح لحالة هذا اللون', 'VALIDATION');
  const warnings: string[] = [];
  const done = async (summary: ResolveResult['summary'], extra: { operationId?: string | null; before?: unknown; after?: unknown; status?: string } = {}): Promise<ResolveResult> => {
    let actionId: string | undefined;
    if (!input.preview) {
      const ins = await client.query<{ id: string }>(
        `INSERT INTO cartela_reconcile_actions(company_id,cartela_id,action,color_key,note,reason,user_id,before_state,after_state,taxonomy_operation_id,status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11) RETURNING id`,
        [companyId, cartelaId, input.action, input.rowKey, input.note ?? null, input.reason.trim(), userId, JSON.stringify(extra.before ?? null), JSON.stringify(extra.after ?? summary), extra.operationId ?? null, extra.status ?? 'APPLIED']);
      actionId = ins.rows[0].id;
      await client.query(
        `INSERT INTO cartela_stock_reviews(cartela_id, company_id, last_reviewed_by, last_reviewed_at) VALUES ($1,$2,$3,now())
         ON CONFLICT (cartela_id) DO UPDATE SET last_reviewed_by = EXCLUDED.last_reviewed_by, last_reviewed_at = now()`, [cartelaId, companyId, userId]);
      await insertAuditLog(client as never, { companyId, userId, action: `CARTELA_RECONCILE_${input.action}`, entityType: 'cartela_label', entityId: cartelaId,
        details: { rowKey: input.rowKey, reason: input.reason.trim(), note: input.note ?? null, summary, operationId: extra.operationId ?? null } });
    }
    return { action: input.action, preview: input.preview, applied: !input.preview, summary, warnings, actionId, operationId: extra.operationId ?? null };
  };

  if (input.action === 'DEFER') {
    return done({ rowKey: input.rowKey, note: input.note ?? '' }, { status: 'DEFERRED' });
  }

  if (input.action === 'CARTELA_ONLY') {
    if (!row.treeCodeCategoryId) throw new ReconcileError('اللون غير معرّف بالشجرة', 'VALIDATION');
    if (input.preview) return done({ add: { name: row.treeName, code: row.treeCode }, note: 'لا تغيير بالمخزون ولا بالشجرة' });
    const res = await addTreeColorsToCartela(client, companyId, cartelaId, [row.treeCodeCategoryId], cur.level2Id);
    if (!res.created.length) throw new ReconcileError(res.skipped[0]?.message ?? 'تعذّرت الإضافة', 'CONFLICT');
    return done({ created: res.created }, { before: { cartelaColors: null }, after: { createdColorIds: res.created.map((c) => c.id) } });
  }

  if (input.action === 'MERGE_INTO') {
    // دمج لونين بالكود التجاري نفسه بقرار صريح: نقل أتواب اللون الخاطئ إلى اللون الصحيح ثم تعطيل التعريف الخاطئ إن خلا من كل الارتباطات
    const t = input.targetCodeCategoryId ? cur.rows.find((r) => r.treeCodeCategoryId === input.targetCodeCategoryId) : undefined;
    if (!t?.treeCodeCategoryId || !t.treeCategoryId) throw new ReconcileError('اختر اللون الصحيح الذي يُدمج فيه هذا اللون', 'VALIDATION');
    if (t.key === row.key || !row.treeCodeCategoryId || !row.treeCategoryId) throw new ReconcileError('لا يوجد تعريف مختلف بالشجرة للدمج', 'VALIDATION');
    if (normalizeColorCode(t.treeCode ?? '') !== normalizeColorCode(row.treeCode ?? '')) throw new ReconcileError('الدمج متاح بين لونين بالكود التجاري نفسه فقط', 'VALIDATION');
    const resolved = await resolveFabricClassificationWithClient(client, { companyId, level1CategoryId: cur.level1Id!, level2CategoryId: cur.level2Id!, level3CategoryId: t.treeCategoryId, level4CategoryId: t.treeCodeCategoryId, widthCm: null, gsm: null, stage: 'FINISHED' });
    type RollLite = { id: string; barcode: string; qty: number; entry_basis: string | null; status: string; item_id: string };
    const allRolls = row.stockColorIds.length ? (await rollsOfStockRow(client, companyId, cartelaId, row.key)).rolls as RollLite[] : [];
    let moved = { rolls: 0, meters: 0, kg: 0, reserved: 0 }; let operationId: string | null = null; let relinkSummary: unknown = null; let partial = false; let barcodes: string[] = [];
    if (allRolls.length) {
      const pickedRolls = await selectRolls(client, companyId, cartelaId, row, input.rollIds) as RollLite[];
      if (!pickedRolls.length) throw new ReconcileError('لا أتواب للمعالجة', 'VALIDATION');
      moved = sumQty(pickedRolls); partial = pickedRolls.length < allRolls.length; barcodes = pickedRolls.slice(0, 50).map((x) => x.barcode);
      if (moved.reserved) warnings.push(`${moved.reserved} من الأتواب المحددة محجوزة: يبقى الحجز كما هو، ويتغير لونها المصنّف فقط.`);
      // أتواب اللون الخاطئ كلها (حتى التاريخية غير المنقولة) مستثناة من فحص تعارض الكود: ستبقى ظاهرة كارتباط يمنع التعطيل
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
    // ── فحص الخلوّ من الارتباطات قبل تعطيل التعريف الخاطئ ──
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
    const before = { color: { name: row.colorName, code: row.treeCode }, rolls: moved.rolls, meters: moved.meters, kg: moved.kg };
    const after = { color: { name: t.colorName, code: t.treeCode }, rolls: moved.rolls, meters: moved.meters, kg: moved.kg, itemId: resolved.itemId, colorId: resolved.colorId, deactivated };
    return done({ before, after, relink: relinkSummary, barcodes, totalsUnchanged: true, merge: { willDeactivate: canDeactivate, nodes: canDeactivate ? nodesToOff.length : 0, variants: canDeactivate ? variantIds.length : 0, blockers } }, { operationId, before, after });
  }

  // الإجراءات التي تمس المخزون/الشجرة تحتاج صف مخزون
  if (!row.stockColorIds.length) throw new ReconcileError('لا أتواب بالمخزون لهذا اللون', 'VALIDATION');
  const picked = await selectRolls(client, companyId, cartelaId, row, input.rollIds);
  if (!picked.length) throw new ReconcileError('لا أتواب للمعالجة', 'VALIDATION');
  const qty = sumQty(picked);
  if (qty.reserved) warnings.push(`${qty.reserved} من الأتواب المحددة محجوزة: يبقى الحجز كما هو (الحجز على التوب نفسه)، ويتغير لونها المصنّف فقط.`);
  const rollIds = picked.map((x) => x.id);

  if (input.action === 'ADOPT_TREE' || input.action === 'ADD_SHADE') {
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
    // الصنف الهدف لمطابقة الشجرة (يُوجد/يُنشأ ضمن المعاملة؛ في المعاينة نكتفي بالأرقام ثم نتراجع)
    if (input.action === 'ADD_SHADE') {
      const added = await addColorToTreeFromCartela(client, companyId, cartelaId, { name, code, level2Id: cur.level2Id, addToCartela: true, allowShade: true });
      l4 = added.codeCategoryId; l3 = added.categoryId; newNodes = { createdColour: added.createdColour, createdCode: added.createdCode };
    }
    const stage = 'FINISHED';
    const resolved = await resolveFabricClassificationWithClient(client, { companyId, level1CategoryId: cur.level1Id!, level2CategoryId: cur.level2Id!, level3CategoryId: l3!, level4CategoryId: l4!, widthCm: null, gsm: null, stage });
    if (input.action === 'ADOPT_TREE') {
      // أتواب اللون الحالي كلها مستثناة من الفحص: النقل الجزئي مقصود (درجتان فعلياً)، وما تبقّى يبقى ظاهراً كاختلاف حتى يُعالج
      const allRowRolls = (await rollsOfStockRow(client, companyId, cartelaId, row.key)).rolls as Array<{ id: string }>;
      const conflict = await findColorConflictForItem(client as never, companyId, resolved.itemId, name, code, allRowRolls.map((x) => x.id));
      if (conflict) throw new ReconcileError(conflict, 'CONFLICT');
      if (allRowRolls.length > rollIds.length) warnings.push(`نقل جزئي: يبقى ${allRowRolls.length - rollIds.length} توباً بالكود ${row.stockCode ?? ''} ويظهر كاختلاف حتى يُعالج.`);
    }
    // تسجيل الدرجات المعتمدة (للحارس): كل أكواد هذا الاسم بالشجرة + كود المخزون
    if (input.action === 'ADD_SHADE') {
      const codes = new Set<string>([normShade(code)]);
      for (const r of cur.rows) if (normText(r.colorName) === normText(name)) { if (r.treeCode) codes.add(normShade(r.treeCode)); if (r.stockCode) codes.add(normShade(r.stockCode)); }
      for (const c of codes) await client.query(
        `INSERT INTO fabric_color_shades(company_id,item_id,name_norm,code_norm,reason,created_by) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
        [companyId, resolved.itemId, normShade(name), c, input.reason.trim(), userId]);
    }
    const before = { stockColorIds: row.stockColorIds, color: { name: row.stockName, code: row.stockCode }, rolls: qty.rolls, meters: qty.meters, kg: qty.kg };
    const relink = await applyRelink(client as never, {
      companyId, userId, rollIds, targetItemId: resolved.itemId, targetColorId: resolved.colorId,
      reason: `${input.reason.trim()} (مطابقة كارتيلة ${cur.serialNo})`, requestKey: input.preview ? `preview:${input.requestKey}` : input.requestKey, opType: 'MOVE_ROLLS',
    });
    const after = { color: { name, code }, rolls: qty.rolls, meters: qty.meters, kg: qty.kg, treeCodeCategoryId: l4, newNodes, itemId: resolved.itemId, colorId: resolved.colorId };
    return done({ before, after, relink: relink.summary, barcodes: picked.slice(0, 50).map((x) => x.barcode), totalsUnchanged: true, shadeRegistered: input.action === 'ADD_SHADE' },
      { operationId: relink.operationId, before, after });
  }

  if (input.action === 'ADOPT_STOCK') {
    // تعريف الشجرة يُصحَّح وفق المخزون: تغيير كود اللون (أو اسمه) بعقدة الشجرة المقابلة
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
    // أثر التعديل على كارتيلات/ألوان رئيسية أخرى
    const aff = await client.query<{ n: number }>(`SELECT count(*)::int n FROM cartela_label_colors WHERE company_id=$1 AND upper(btrim(color_code))=upper($2)`, [companyId, target.treeCode]);
    const masters = await client.query<{ n: number }>(`SELECT count(*)::int n FROM fabric_colors WHERE company_id=$1 AND lower(btrim(name_ar))=lower($2) AND upper(btrim(color_code))=upper($3)`, [companyId, target.treeName, target.treeCode]);
    warnings.push(`يُعدَّل تعريف الشجرة من «${target.treeName} ${target.treeCode}» إلى «${after.name || row.stockName} ${sameName ? after.code : target.treeCode}»؛ ينعكس على ${masters.rows[0].n} لوناً رئيسياً و${aff.rows[0].n} لون كارتيلة (الباركودات المطبوعة لا تتغير).`);
    const sum = { before: { node, name: b.name, code: b.code }, after: { node, name: after.name, code: after.code }, affectedMasterColors: masters.rows[0].n, affectedCartelaColors: aff.rows[0].n, stockUnchanged: true, rolls: qty.rolls };
    if (input.preview) return done(sum);
    const keep = sameName ? await cartelaColorsInScope(client, companyId, b.id, b.code) : [];
    // لقطة الألوان الرئيسية التي قد تعدّلها المزامنة (للتراجع الدقيق دون المساس بألوان المخزون الأخرى)
    const masterSnap = (await client.query<{ id: string; name_ar: string | null; color_code: string | null }>(
      sameName ? `SELECT id, name_ar, color_code FROM fabric_colors WHERE company_id=$1 AND lower(btrim(name_ar))=lower(btrim($2)) AND lower(btrim(color_code))=lower(btrim($3))`
        : `SELECT id, name_ar, color_code FROM fabric_colors WHERE company_id=$1 AND lower(btrim(name_ar))=lower(btrim($2)) AND $3::text IS NOT NULL`,
      [companyId, sameName ? target.treeName : b.name, sameName ? b.code : ''])).rows;
    await client.query(`UPDATE fabric_categories SET name=$3, code=$4, updated_at=now() WHERE id=$1 AND company_id=$2`, [node, companyId, after.name, after.code]);
    const opsBefore = new Set((await client.query<{ id: string }>(`SELECT id FROM taxonomy_operations WHERE company_id=$1 AND op_type='TREE_EDIT_DETACH'`, [companyId])).rows.map((r) => r.id));
    const sync = await syncCategoryUpdateToMasterData(client, companyId, b, { id: b.id, parent_id: b.parent_id, code: after.code, name: after.name });
    const detachOps = (await client.query<{ id: string }>(`SELECT id FROM taxonomy_operations WHERE company_id=$1 AND op_type='TREE_EDIT_DETACH'`, [companyId])).rows.map((r) => r.id).filter((id) => !opsBefore.has(id));
    await restoreBarcodes(client, companyId, keep); // الباركودات المطبوعة تبقى كما هي (المعرّف الدائم للّون بالكارتيلة)
    return done({ ...sum, sync, preservedBarcodes: keep.length }, { before: { ...sum.before, cartelaColors: keep, masters: masterSnap, detachOps }, after: sum.after });
  }
  throw new ReconcileError('إجراء غير معروف', 'VALIDATION');
}

/** تراجع آمن عن إجراء مطابقة. */
export async function undoReconcileAction(client: PoolClient, ctx: { companyId: string; userId: string | null; cartelaId: string }, actionId: string) {
  const a = (await client.query<{ id: string; action: string; status: string; taxonomy_operation_id: string | null; before_state: any; after_state: any }>(
    `SELECT id, action, status, taxonomy_operation_id, before_state, after_state FROM cartela_reconcile_actions WHERE id=$1 AND company_id=$2 AND cartela_id=$3 FOR UPDATE`, [actionId, ctx.companyId, ctx.cartelaId])).rows[0];
  if (!a) throw new ReconcileError('الإجراء غير موجود', 'NOT_FOUND');
  if (a.status === 'UNDONE' || a.status === 'CLEARED') throw new ReconcileError('تم التراجع عن هذا الإجراء مسبقاً', 'CONFLICT');
  if (a.action === 'DEFER') {
    await client.query(`UPDATE cartela_reconcile_actions SET status='CLEARED', undone_at=now(), undone_by=$2 WHERE id=$1`, [actionId, ctx.userId]);
    return { undone: 'DEFER' };
  }
  if (a.action === 'MERGE_INTO') {
    // إعادة تفعيل ما عُطّل بالدمج (فقط ما كان قد عُطّل بهذه العملية) قبل التراجع عن نقل الأتواب
    const d = (a.after_state as { deactivated?: { categories?: string[]; variants?: string[] } } | null)?.deactivated;
    if (d?.categories?.length) await client.query(`UPDATE fabric_categories SET is_active=true, updated_at=now() WHERE company_id=$1 AND id = ANY($2::uuid[]) AND NOT is_active`, [ctx.companyId, d.categories]);
    if (d?.variants?.length) await client.query(`UPDATE fabric_item_variants SET is_active=true, updated_at=now() WHERE company_id=$1 AND id = ANY($2::uuid[]) AND NOT is_active`, [ctx.companyId, d.variants]);
  }
  if (a.taxonomy_operation_id) await undoOperation(client as never, ctx.companyId, a.taxonomy_operation_id, ctx.userId);
  if (a.action === 'ADOPT_STOCK') {
    const b = a.before_state as { node: string; name: string; code: string }; const af = a.after_state as { node: string; name: string; code: string };
    const cur = (await client.query<{ id: string; parent_id: string | null; code: string; name: string }>(`SELECT id,parent_id,code,name FROM fabric_categories WHERE id=$1 AND company_id=$2 FOR UPDATE`, [b.node, ctx.companyId])).rows[0];
    if (!cur) throw new ReconcileError('عقدة الشجرة لم تعد موجودة', 'CONFLICT');
    if (cur.code !== af.code || cur.name !== af.name) throw new ReconcileError('تغيّر تعريف الشجرة بعد هذه العملية؛ لا يمكن التراجع تلقائياً', 'CONFLICT');
    await client.query(`UPDATE fabric_categories SET name=$3, code=$4, updated_at=now() WHERE id=$1 AND company_id=$2`, [b.node, ctx.companyId, b.name, b.code]);
    const bs = a.before_state as { detachOps?: string[]; cartelaColors?: Array<{ id: string; barcode_code: string; color_code: string }>; masters?: Array<{ id: string; name_ar: string | null; color_code: string | null }> };
    for (const id of (bs as { detachOps?: string[] }).detachOps ?? []) await undoOperation(client as never, ctx.companyId, id, ctx.userId);
    // نعيد اللقطات المسجَّلة فقط (لا مزامنة عكسية: كانت ستلمس ألوان المخزون الحاملة للكود الجديد)
    for (const m of bs.masters ?? []) await client.query(`UPDATE fabric_colors SET name_ar=$3, color_code=$4, updated_at=now() WHERE id=$1 AND company_id=$2`, [m.id, ctx.companyId, m.name_ar, m.color_code]);
    for (const c of bs.cartelaColors ?? []) await client.query(`UPDATE cartela_label_colors SET color_code=$3, barcode_code=$4, updated_at=now() WHERE id=$1 AND company_id=$2`, [c.id, ctx.companyId, c.color_code, c.barcode_code]);
  }
  if (a.action === 'CARTELA_ONLY') {
    const ids = (a.after_state as { createdColorIds?: string[] })?.createdColorIds ?? [];
    for (const id of ids) {
      const used = await client.query(`SELECT 1 FROM cartela_copies WHERE color_id=$1 UNION ALL SELECT 1 FROM cartela_stock_levels WHERE color_id=$1 LIMIT 1`, [id]);
      if (used.rows.length) throw new ReconcileError('اللون المضاف استُخدم (عهدة/رصيد) بعد إضافته؛ لا يمكن التراجع', 'CONFLICT');
    }
    if (ids.length) await client.query(`DELETE FROM cartela_label_colors WHERE id = ANY($1::uuid[]) AND company_id=$2 AND cartela_label_id=$3`, [ids, ctx.companyId, ctx.cartelaId]);
  }
  await client.query(`UPDATE cartela_reconcile_actions SET status='UNDONE', undone_at=now(), undone_by=$2 WHERE id=$1`, [actionId, ctx.userId]);
  await insertAuditLog(client as never, { companyId: ctx.companyId, userId: ctx.userId, action: 'CARTELA_RECONCILE_UNDO', entityType: 'cartela_label', entityId: ctx.cartelaId, details: { actionId, action: a.action } });
  return { undone: a.action };
}

/** اعتماد الكارتيلة: لا يُقبل مع بقاء اختلافات، ويحفظ لقطة الألوان المعتمدة لاكتشاف الجديد لاحقاً. */
export async function approveReconcile(client: PoolClient, ctx: { companyId: string; userId: string | null; cartelaId: string }) {
  const cur = await computeReconcile(client, ctx.companyId, ctx.cartelaId);
  if (cur.remaining > 0) throw new ReconcileError(`لا يمكن الاعتماد: بقي ${cur.remaining} اختلاف/لون غير معالج`, 'CONFLICT');
  const keys = cur.rows.filter((r) => r.stockColorIds.length > 0).map((r) => r.key);
  await client.query(
    `INSERT INTO cartela_stock_reviews(cartela_id,company_id,approved,approved_keys,approved_by,approved_at,last_reviewed_by,last_reviewed_at)
     VALUES ($1,$2,true,$3::jsonb,$4,now(),$4,now())
     ON CONFLICT (cartela_id) DO UPDATE SET approved=true, approved_keys=EXCLUDED.approved_keys, approved_by=EXCLUDED.approved_by, approved_at=now(), last_reviewed_by=EXCLUDED.approved_by, last_reviewed_at=now()`,
    [ctx.cartelaId, ctx.companyId, JSON.stringify(keys), ctx.userId]);
  await insertAuditLog(client as never, { companyId: ctx.companyId, userId: ctx.userId, action: 'CARTELA_RECONCILE_APPROVED', entityType: 'cartela_label', entityId: ctx.cartelaId, details: { keys: keys.length, totals: cur.totals } });
  return computeReconcile(client, ctx.companyId, ctx.cartelaId);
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
