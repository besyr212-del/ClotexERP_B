/**
 * N-0235: خدمة «تصحيح من تدقيق الاستيراد» الموحّدة — تعيد استخدام محرك N-0231 (cartelaBulkColorService) بالكامل.
 * - فحص مجمّع سريع (بلا N+1) لجميع الخامات بما فيها منتهية الرصيد، دون كارتيلات، وبمرحلتَي الخام والجاهز.
 * - كشف جميع أنواع التعارضات (هوية الخامة، ألوان الاستيراد، تبديل الأكواد/التعارض الداخلي، اختلاف المخزون/الشجرة/الكارتيلة،
 *   الألوان المشتركة/المكررة، التعريفات الفارغة، الناقصة في الشجرة/الكارتيلة، ومصادر الاستيراد المتعارضة).
 * - منع تكرار التعارضات بعد اعتماد التصحيح (بصمة الحالة المعتمدة) وإعادة الفتح فقط عند حدوث اختلاف جديد فعلي.
 * - تصحيح جماعي آمن لعدة خامات مؤكدة بعد المعاينة عبر applyItemBulkColorCorrection (ذري بالكامل + عزل إلزامي).
 */
import type { Pool, PoolClient } from 'pg';
import { normCode, normText } from './fabricImportAuditCore.js';
import { compareColorCodes } from '../utils/colorCodeSort.js';
import {
  applyItemBulkColorCorrection,
  BulkColorError,
  loadItemBulkColorTable,
  previewItemBulkColorCorrection,
  type BulkEditRowInput,
  type BulkItemPatchInput,
} from './cartelaBulkColorService.js';
import {
  computeItemAuditFingerprint,
  getLatestApprovedDecisionsByItem,
  type ApprovedDecisionRecord,
} from './taxonomyApprovedDecisions.js';
import { insertAuditLog } from './auditLogService.js';

type Db = Pool | PoolClient;

export type ImportAuditConflictType =
  | 'ITEM_IDENTITY_MISMATCH'
  | 'COLOR_NAME_OR_CODE_MISMATCH'
  | 'CODE_SWAP_OR_INTERNAL_CONFLICT'
  | 'STOCK_TREE_CARTELA_DIFF'
  | 'SHARED_OR_DUPLICATE_COLOR'
  | 'EMPTY_DEF'
  | 'MISSING_IN_TREE_OR_CARTELA'
  | 'CONFLICTING_IMPORT_SOURCES';

export type ImportAuditStatus = 'OPEN' | 'MANUAL_REVIEW' | 'APPROVED_RESOLVED' | 'REOPENED' | 'CLEAN';

export interface ImportAuditItemSummary {
  itemId: string;
  itemName: string;
  itemCode: string;
  stage: 'RAW' | 'FINISHED' | null;
  colorCount: number;
  rollCount: number;
  meters: number;
  kg: number;
  reservedRolls: number;
  sharedColorCount: number;
  emptyDefCount: number;
  linkedCartelas: Array<{ id: string; serialNo: string; title: string; approved: boolean }>;
  hasImportSource: boolean;
  conflictTypes: ImportAuditConflictType[];
  conflictCount: number;
  conflictLabels: string[];
  auditStatus: ImportAuditStatus;
  auditStatusLabel: string;
  canBatchCorrect: boolean;
  batchPlanSummary: string | null;
  approvedDecision: ApprovedDecisionRecord | null;
}

export interface ImportAuditScanTotals {
  totalScanned: number;
  conflicted: number;
  manualReview: number;
  approvedResolved: number;
  reopened: number;
  remaining: number;
  clean: number;
}

export const CONFLICT_LABELS: Record<ImportAuditConflictType, string> = {
  ITEM_IDENTITY_MISMATCH: 'اختلاف اسم/كود الخامة',
  COLOR_NAME_OR_CODE_MISMATCH: 'اختلاف لون/كود عن الاستيراد',
  CODE_SWAP_OR_INTERNAL_CONFLICT: 'تبديل أكواد / تعارض داخلي',
  STOCK_TREE_CARTELA_DIFF: 'اختلاف مخزون / شجرة / كارتيلة',
  SHARED_OR_DUPLICATE_COLOR: 'لون مشترك / مكرر',
  EMPTY_DEF: 'تعريف فارغ (0 توب)',
  MISSING_IN_TREE_OR_CARTELA: 'ناقص بالشجرة أو الكارتيلة',
  CONFLICTING_IMPORT_SOURCES: 'مصادر استيراد متعارضة (يدوي)',
};

const STATUS_LABELS: Record<ImportAuditStatus, string> = {
  OPEN: 'متعارضة — بحاجة مراجعة',
  MANUAL_REVIEW: 'مراجعة يدوية (مصادر متعارضة)',
  APPROVED_RESOLVED: 'تم التصحيح والاعتماد',
  REOPENED: 'تعارض جديد بعد الاعتماد',
  CLEAN: 'سليمة ومتطابقة',
};

const r3 = (n: number) => Math.round(n * 1000) / 1000;
const keyOf = (name: string, code: string) => `${normText(name)}|${normCode(code)}`;

export interface ScanFilters {
  q?: string;
  stage?: 'ALL' | 'RAW' | 'FINISHED';
  conflictType?: ImportAuditConflictType | '';
  status?: 'ALL' | ImportAuditStatus;
  sort?: 'conflicts' | 'rolls' | 'meters' | 'name';
}

export async function scanImportAuditItems(
  db: Db,
  companyId: string,
  filters: ScanFilters = {},
): Promise<{ items: ImportAuditItemSummary[]; totals: ImportAuditScanTotals; conflictTypeCounts: Record<string, number> }> {
  const [itemsRes, rollsRes, varsRes, catsRes, cartRes, ccRes, approvedByItem] = await Promise.all([
    db.query(
      `SELECT id, name, internal_code, supplier_code, fabric_stage
         FROM fabric_items
        WHERE company_id = $1 AND is_active = true
        ORDER BY name, supplier_code, internal_code`,
      [companyId],
    ),
    db.query(
      `SELECT r.id, r.item_id, r.color_id, r.variant_id, r.status, r.length_m, r.entry_basis,
              w.fabric_stage AS wh_stage,
              COALESCE(NULLIF(fc.name_ar,''), fc.name_tr, '') AS cname,
              COALESCE(NULLIF(fc.color_code,''), fc.supplier_color_code, '') AS ccode,
              fc.company_id AS color_company_id,
              COALESCE(
                NULLIF(btrim(pr.raw_data->>'colorName'), ''),
                NULLIF(btrim(pr.raw_data->>'colorNameTr'), ''),
                NULLIF(btrim(pr.normalized_data->>'colorName'), ''),
                NULLIF(btrim(pr.normalized_data->>'colorNameTr'), ''),
                CASE WHEN pil.id IS NOT NULL THEN COALESCE(NULLIF(btrim(pil.metadata->>'colorName'), ''), NULLIF(btrim(pil.metadata->>'colorNameTr'), '')) ELSE NULL END
              ) AS orig_name,
              COALESCE(
                NULLIF(btrim(pr.raw_data->>'colorCode'), ''),
                NULLIF(btrim(pr.normalized_data->>'colorCode'), ''),
                NULLIF(btrim(pr.normalized_data->>'supplierColorCode'), ''),
                CASE WHEN pil.id IS NOT NULL THEN COALESCE(NULLIF(btrim(pil.metadata->>'colorCode'), ''), NULLIF(btrim(pil.metadata->>'supplierColorCode'), '')) ELSE NULL END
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
              COALESCE(pr.src_variants, 0) > 1 AS has_conflicting_sources
         FROM fabric_rolls r
         LEFT JOIN fabric_colors fc ON fc.id = r.color_id
         LEFT JOIN warehouses w ON w.id = r.warehouse_id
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
                    WHERE y.company_id = $1
                      AND (
                        y.created_roll_id = r.id
                        OR (
                          r.import_batch_id IS NOT NULL
                          AND y.batch_id = r.import_batch_id
                          AND y.created_roll_id IS NULL
                          AND r.barcode IS NOT NULL AND btrim(r.barcode) <> ''
                          AND (
                            lower(btrim(COALESCE(y.raw_data->>'barcode',''))) = lower(btrim(r.barcode))
                            OR lower(btrim(COALESCE(y.normalized_data->>'barcode',''))) = lower(btrim(r.barcode))
                          )
                        )
                      )
                  ) AS src_variants
             FROM purchase_import_rows x
            WHERE x.company_id = $1
              AND (
                x.created_roll_id = r.id
                OR (
                  r.import_batch_id IS NOT NULL
                  AND x.batch_id = r.import_batch_id
                  AND x.created_roll_id IS NULL
                  AND r.barcode IS NOT NULL AND btrim(r.barcode) <> ''
                  AND (
                    lower(btrim(COALESCE(x.raw_data->>'barcode',''))) = lower(btrim(r.barcode))
                    OR lower(btrim(COALESCE(x.normalized_data->>'barcode',''))) = lower(btrim(r.barcode))
                  )
                )
              )
            ORDER BY COALESCE(x.created_roll_id = r.id, false) DESC, x.row_no
            LIMIT 1
         ) pr ON true
         LEFT JOIN LATERAL (
           SELECT l.id, l.metadata
             FROM purchase_invoice_lines l
            WHERE l.company_id = $1
              AND l.fabric_roll_id = r.id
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
        WHERE r.company_id = $1 AND r.status <> 'INACTIVE'`,
      [companyId],
    ),
    db.query(
      `SELECT v.id, v.item_id, v.color_id, v.is_active,
              COALESCE(NULLIF(fc.name_ar,''), fc.name_tr, '') AS cname,
              COALESCE(NULLIF(fc.color_code,''), fc.supplier_color_code, '') AS ccode,
              fc.company_id AS color_company_id
         FROM fabric_item_variants v
         JOIN fabric_colors fc ON fc.id = v.color_id
        WHERE v.company_id = $1`,
      [companyId],
    ),
    db.query(
      `SELECT id, parent_id, name, code, is_active, fabric_stage
         FROM fabric_categories
        WHERE company_id = $1 AND is_active = true`,
      [companyId],
    ),
    db.query(
      `SELECT cl.id, cl.fabric_item_id, cl.serial_no, cl.title, r.approved
         FROM cartela_labels cl
         LEFT JOIN cartela_stock_reviews r ON r.company_id = cl.company_id AND r.cartela_id = cl.id
        WHERE cl.company_id = $1 AND cl.fabric_item_id IS NOT NULL
        ORDER BY cl.serial_no`,
      [companyId],
    ),
    db.query(
      `SELECT c.id, c.cartela_label_id, cl.fabric_item_id,
              COALESCE(c.name_ar,'') AS name_ar, COALESCE(c.color_code,'') AS color_code,
              c.fabric_color_id
         FROM cartela_label_colors c
         JOIN cartela_labels cl ON cl.id = c.cartela_label_id AND cl.company_id = c.company_id
        WHERE c.company_id = $1 AND cl.fabric_item_id IS NOT NULL`,
      [companyId],
    ),
    getLatestApprovedDecisionsByItem(db, companyId),
  ]);

  // خريطة المشاركة العالمية دفعة واحدة (بلا N+1) — تشمل أي استخدام في خامات أخرى/شركات أخرى/كارتيلات غير مرتبطة/ألوان عامة
  const colorOwners = new Map<string, Set<string>>();
  const markOwner = (colorId: string | null, ownerKey: string) => {
    if (!colorId) return;
    const s = colorOwners.get(colorId) ?? new Set<string>();
    s.add(ownerKey);
    colorOwners.set(colorId, s);
  };
  const globalOrOtherCompanyColors = new Set<string>();

  for (const r of rollsRes.rows) {
    if (r.color_id) {
      markOwner(String(r.color_id), `i:${r.item_id}`);
      if (r.color_company_id === null || r.color_company_id !== companyId) globalOrOtherCompanyColors.add(String(r.color_id));
    }
  }
  for (const v of varsRes.rows) {
    markOwner(String(v.color_id), `i:${v.item_id}`);
    if (v.color_company_id === null || v.color_company_id !== companyId) globalOrOtherCompanyColors.add(String(v.color_id));
  }
  for (const cc of ccRes.rows) {
    if (cc.fabric_color_id) markOwner(String(cc.fabric_color_id), `i:${cc.fabric_item_id}`);
  }

  // استعلام سريع واحد للألوان المستخدمة خارج هذه الشركة أو في كارتيلات غير مرتبطة أو في خيوط
  const allColorIds = [...colorOwners.keys()];
  if (allColorIds.length > 0) {
    const extShare = await db.query(
      `SELECT DISTINCT color_id::text AS cid FROM (
         SELECT color_id FROM fabric_rolls WHERE color_id = ANY($1::uuid[]) AND company_id <> $2
         UNION ALL
         SELECT color_id FROM fabric_item_variants WHERE color_id = ANY($1::uuid[]) AND company_id <> $2
         UNION ALL
         SELECT c.fabric_color_id AS color_id
           FROM cartela_label_colors c LEFT JOIN cartela_labels cl ON cl.id = c.cartela_label_id
          WHERE c.fabric_color_id = ANY($1::uuid[]) AND (c.company_id <> $2 OR cl.fabric_item_id IS NULL)
         UNION ALL
         SELECT color_id FROM yarn_lots WHERE color_id = ANY($1::uuid[])
       ) t WHERE color_id IS NOT NULL`,
      [allColorIds, companyId],
    );
    for (const x of extShare.rows) globalOrOtherCompanyColors.add(String(x.cid));
  }
  const isColorShared = (cid: string | null) =>
    Boolean(cid && (globalOrOtherCompanyColors.has(cid) || (colorOwners.get(cid)?.size ?? 0) > 1));

  // فهرسة الشجرة في الذاكرة (L1 -> L2 -> L3 -> L4)
  const catsByParent = new Map<string, any[]>();
  const rootCats: any[] = [];
  for (const c of catsRes.rows) {
    if (!c.parent_id) rootCats.push(c);
    else (catsByParent.get(String(c.parent_id)) ?? catsByParent.set(String(c.parent_id), []).get(String(c.parent_id))!).push(c);
  }
  const findTreeNodesForItem = (itemName: string, itemCode: string, stage: 'RAW' | 'FINISHED' | null) => {
    const nName = normText(itemName);
    const nCode = normCode(itemCode);
    const stageOk = (c: any) => !stage || !c.fabric_stage || c.fabric_stage === stage;
    const l1 = rootCats.find((c) => stageOk(c) && normText(c.name) === nName);
    if (!l1) return { matched: false, nodes: [] as Array<{ l3Id: string; l4Id: string; name: string; code: string; isActive: boolean }> };
    const l2List = (catsByParent.get(String(l1.id)) ?? []).filter(stageOk);
    const l2 = nCode
      ? l2List.find((c) => normCode(c.code) === nCode || normCode(c.name) === nCode)
      : l2List.find((c) => !normCode(c.code) || normCode(c.code) === 'PLAIN' || l2List.length === 1);
    if (!l2) return { matched: false, nodes: [] as Array<{ l3Id: string; l4Id: string; name: string; code: string; isActive: boolean }> };
    const nodes: Array<{ l3Id: string; l4Id: string; name: string; code: string; isActive: boolean }> = [];
    for (const l3 of (catsByParent.get(String(l2.id)) ?? []).filter(stageOk)) {
      for (const l4 of (catsByParent.get(String(l3.id)) ?? []).filter(stageOk)) {
        const cn = String(l3.name ?? '').trim();
        const cc = String(l4.code ?? '').trim();
        if (cn && cc) nodes.push({ l3Id: String(l3.id), l4Id: String(l4.id), name: cn, code: cc, isActive: Boolean(l4.is_active) });
      }
    }
    return { matched: true, nodes };
  };

  // تجميع حسب item_id
  const rollsByItem = new Map<string, any[]>();
  for (const r of rollsRes.rows) {
    (rollsByItem.get(String(r.item_id)) ?? rollsByItem.set(String(r.item_id), []).get(String(r.item_id))!).push(r);
  }
  const varsByItem = new Map<string, any[]>();
  for (const v of varsRes.rows) {
    (varsByItem.get(String(v.item_id)) ?? varsByItem.set(String(v.item_id), []).get(String(v.item_id))!).push(v);
  }
  const cartsByItem = new Map<string, any[]>();
  for (const cl of cartRes.rows) {
    (cartsByItem.get(String(cl.fabric_item_id)) ?? cartsByItem.set(String(cl.fabric_item_id), []).get(String(cl.fabric_item_id))!).push(cl);
  }
  const ccsByItem = new Map<string, any[]>();
  for (const cc of ccRes.rows) {
    (ccsByItem.get(String(cc.fabric_item_id)) ?? ccsByItem.set(String(cc.fabric_item_id), []).get(String(cc.fabric_item_id))!).push(cc);
  }

  const allSummaries: ImportAuditItemSummary[] = [];
  const totals: ImportAuditScanTotals = {
    totalScanned: 0, conflicted: 0, manualReview: 0, approvedResolved: 0, reopened: 0, remaining: 0, clean: 0,
  };
  const conflictTypeCounts: Record<string, number> = {};

  for (const it of itemsRes.rows) {
    const itemId = String(it.id);
    const itemName = String(it.name ?? '').trim();
    const rawSup = String(it.supplier_code ?? '').trim();
    const rawInt = String(it.internal_code ?? '').trim();
    const itemCode = rawSup || (/^(IMP|AUTO)-/i.test(rawInt) ? '' : rawInt);
    const rolls = rollsByItem.get(itemId) ?? [];
    const vars = varsByItem.get(itemId) ?? [];
    const carts = cartsByItem.get(itemId) ?? [];
    const ccs = ccsByItem.get(itemId) ?? [];

    let stage: 'RAW' | 'FINISHED' | null = it.fabric_stage === 'RAW' ? 'RAW' : it.fabric_stage === 'FINISHED' ? 'FINISHED' : null;
    if (!stage) {
      const ws = new Set(rolls.map((r) => r.wh_stage).filter((x) => x === 'RAW' || x === 'FINISHED'));
      if (ws.size === 1) stage = [...ws][0] as 'RAW' | 'FINISHED';
    }

    const { matched: treeMatched, nodes: treeNodes } = findTreeNodesForItem(itemName, itemCode, stage);

    const rollColorSet = new Set<string>();
    const activeColorIds = new Set<string>();
    const colorOrigMap = new Map<string, Set<string>>();
    const origItemSet = new Set<string>();
    let hasImportSource = false;
    let hasConflictingSources = false;
    let hasItemIdentityMismatch = false;
    let hasColorOrigMismatch = false;
    let meters = 0;
    let kg = 0;
    let reservedRolls = 0;

    for (const r of rolls) {
      const q = Number(r.length_m) || 0;
      if (r.entry_basis === 'WEIGHT') kg += q; else meters += q;
      if (r.status === 'RESERVED') reservedRolls += 1;
      if (r.color_id) {
        const cid = String(r.color_id);
        rollColorSet.add(cid);
        activeColorIds.add(cid);
      }
      if (r.has_conflicting_sources) hasConflictingSources = true;
      const oin = String(r.orig_item_name ?? '').trim();
      const oic = String(r.orig_item_code ?? '').trim();
      const on = String(r.orig_name ?? '').trim();
      const oc = String(r.orig_code ?? '').trim();
      if (oin || oic || on || oc) hasImportSource = true;
      if (oin || oic) {
        origItemSet.add(`${normText(oin)}|${normCode(oic)}`);
        if ((oin && normText(oin) !== normText(itemName)) || (oic && normCode(oic) !== normCode(itemCode))) {
          hasItemIdentityMismatch = true;
        }
      }
      if (r.color_id && (on || oc)) {
        const cid = String(r.color_id);
        const s = colorOrigMap.get(cid) ?? new Set<string>();
        s.add(`${normText(on)}|${normCode(oc)}`);
        colorOrigMap.set(cid, s);
        if ((on && normText(on) !== normText(r.cname)) || (oc && normCode(oc) !== normCode(r.ccode))) {
          hasColorOrigMismatch = true;
        }
      }
    }
    if (origItemSet.size > 1) hasConflictingSources = true;
    for (const s of colorOrigMap.values()) {
      if (s.size > 1) hasConflictingSources = true;
    }

    // الألوان النشطة والمتغيرات الفارغة والمشتركة
    const activeEntries: Array<{ key: string; name: string; code: string; colorId: string | null }> = [];
    const seenStockColorIds = new Set<string>();
    let emptyDefCount = 0;
    let sharedColorCount = 0;
    const sharedColorIds = new Set<string>();

    for (const r of rolls) {
      if (!r.color_id) continue;
      const cid = String(r.color_id);
      if (seenStockColorIds.has(cid)) continue;
      seenStockColorIds.add(cid);
      const name = String(r.cname ?? '').trim();
      const code = String(r.ccode ?? '').trim();
      activeEntries.push({ key: keyOf(name, code), name, code, colorId: cid });
      if (isColorShared(cid)) { sharedColorIds.add(cid); sharedColorCount += 1; }
    }
    for (const v of vars) {
      const cid = String(v.color_id);
      activeColorIds.add(cid);
      if (isColorShared(cid) && !sharedColorIds.has(cid)) { sharedColorIds.add(cid); sharedColorCount += 1; }
      if (!seenStockColorIds.has(cid) && v.is_active) {
        emptyDefCount += 1;
        activeEntries.push({
          key: keyOf(String(v.cname ?? ''), String(v.ccode ?? '')),
          name: String(v.cname ?? '').trim(),
          code: String(v.ccode ?? '').trim(),
          colorId: cid,
        });
      }
    }

    const stockKeys = new Set(activeEntries.filter((e) => e.colorId && rollColorSet.has(e.colorId)).map((e) => e.key));
    const treeKeys = new Set(treeNodes.map((t) => keyOf(t.name, t.code)));
    const cartKeys = new Set(ccs.map((c) => keyOf(String(c.name_ar ?? ''), String(c.color_code ?? ''))));

    for (const tn of treeNodes) {
      const tk = keyOf(tn.name, tn.code);
      if (!stockKeys.has(tk)) emptyDefCount += 1;
    }

    // كشف التعارضات الداخلية وتبديل الأكواد
    const byName = new Map<string, Set<string>>();
    const byCode = new Map<string, Set<string>>();
    const allKeyRows = [
      ...activeEntries.map((e) => ({ name: e.name, code: e.code })),
      ...treeNodes.map((t) => ({ name: t.name, code: t.code })),
      ...ccs.map((c) => ({ name: String(c.name_ar ?? '').trim(), code: String(c.color_code ?? '').trim() })),
    ];
    for (const x of allKeyRows) {
      const nn = normText(x.name), nc = normCode(x.code);
      if (nn && nc) {
        (byName.get(nn) ?? byName.set(nn, new Set()).get(nn)!).add(nc);
        (byCode.get(nc) ?? byCode.set(nc, new Set()).get(nc)!).add(nn);
      }
    }
    let hasInternalConflict = false;
    for (const s of byName.values()) if (s.size > 1) hasInternalConflict = true;
    for (const s of byCode.values()) if (s.size > 1) hasInternalConflict = true;

    // كشف اختلاف المخزون/الشجرة/الكارتيلة والألوان الناقصة
    let hasStockTreeCartDiff = false;
    let hasMissingInTreeOrCart = false;
    if (rolls.length > 0 && !treeMatched) hasMissingInTreeOrCart = true;
    for (const sk of stockKeys) {
      if (!treeKeys.has(sk)) { hasMissingInTreeOrCart = true; hasStockTreeCartDiff = true; }
      if (carts.length > 0 && !cartKeys.has(sk)) { hasMissingInTreeOrCart = true; hasStockTreeCartDiff = true; }
    }
    for (const tk of treeKeys) {
      if (stockKeys.size > 0 && !stockKeys.has(tk)) hasStockTreeCartDiff = true;
      if (carts.length > 0 && !cartKeys.has(tk)) hasMissingInTreeOrCart = true;
    }
    for (const ck of cartKeys) {
      if (stockKeys.size > 0 && !stockKeys.has(ck)) hasStockTreeCartDiff = true;
      if (!treeKeys.has(ck)) hasMissingInTreeOrCart = true;
    }

    const colorKeysAll = new Set([...stockKeys, ...treeKeys, ...cartKeys, ...activeEntries.map((e) => e.key)]);
    const colorCount = colorKeysAll.size || activeColorIds.size;

    const rawConflicts: ImportAuditConflictType[] = [];
    if (hasItemIdentityMismatch) rawConflicts.push('ITEM_IDENTITY_MISMATCH');
    if (hasColorOrigMismatch) rawConflicts.push('COLOR_NAME_OR_CODE_MISMATCH');
    if (hasInternalConflict) rawConflicts.push('CODE_SWAP_OR_INTERNAL_CONFLICT');
    if (hasStockTreeCartDiff) rawConflicts.push('STOCK_TREE_CARTELA_DIFF');
    if (sharedColorCount > 0) rawConflicts.push('SHARED_OR_DUPLICATE_COLOR');
    if (emptyDefCount > 0) rawConflicts.push('EMPTY_DEF');
    if (hasMissingInTreeOrCart) rawConflicts.push('MISSING_IN_TREE_OR_CARTELA');
    if (hasConflictingSources) rawConflicts.push('CONFLICTING_IMPORT_SOURCES');

    const auditFingerprint = computeItemAuditFingerprint({
      itemId,
      itemName,
      itemCode,
      itemStage: stage,
      rolls,
      variants: vars,
      treeNodes,
      cartelaColors: ccs,
    });
    const decision = approvedByItem.get(itemId) ?? null;
    const isFingerprintMatched = Boolean(decision && decision.approvedFingerprint && decision.approvedFingerprint === auditFingerprint);

    // إذا كان هناك قرار معتمد متطابق البصمة ولا يوجد تعارض داخلي/عزل/نقص فعلي → معتمد ومحسوم (لا يعاد إظهاره كمفتوح!)
    const nonImportConflicts = rawConflicts.filter((c) => c !== 'COLOR_NAME_OR_CODE_MISMATCH' && c !== 'ITEM_IDENTITY_MISMATCH');
    let auditStatus: ImportAuditStatus;
    let visibleConflicts: ImportAuditConflictType[];
    if (isFingerprintMatched && nonImportConflicts.length === 0) {
      auditStatus = 'APPROVED_RESOLVED';
      visibleConflicts = [];
    } else if (decision && rawConflicts.length > 0 && !isFingerprintMatched) {
      auditStatus = 'REOPENED';
      visibleConflicts = rawConflicts;
    } else if (hasConflictingSources) {
      auditStatus = 'MANUAL_REVIEW';
      visibleConflicts = rawConflicts;
    } else if (rawConflicts.length > 0) {
      auditStatus = 'OPEN';
      visibleConflicts = rawConflicts;
    } else {
      auditStatus = 'CLEAN';
      visibleConflicts = [];
    }

    // أهلية التصحيح الجماعي المؤكد: فقط للحالات بلا مصادر متعارضة وبها خطة موثوقة واحدة أو عزل مشترك
    let canBatchCorrect = false;
    let batchPlanSummary: string | null = null;
    if ((auditStatus === 'OPEN' || auditStatus === 'REOPENED') && !hasConflictingSources) {
      if (hasColorOrigMismatch && !hasItemIdentityMismatch && !hasInternalConflict) {
        const allRollsHaveSingleOrig = [...seenStockColorIds].every((cid) => {
          const s = colorOrigMap.get(cid);
          return !s || s.size === 1;
        });
        if (allRollsHaveSingleOrig) {
          canBatchCorrect = true;
          batchPlanSummary = 'تطبيق ألوان الاستيراد الموثّقة مع عزل تلقائي للألوان المشتركة';
        }
      } else if (sharedColorCount > 0 && !hasItemIdentityMismatch && !hasColorOrigMismatch && !hasInternalConflict) {
        canBatchCorrect = true;
        batchPlanSummary = `عزل ${sharedColorCount} لون مشترك تلقائياً دون تغيير الأسماء أو الأكواد`;
      }
    }

    totals.totalScanned += 1;
    if (auditStatus === 'APPROVED_RESOLVED') totals.approvedResolved += 1;
    else if (auditStatus === 'CLEAN') totals.clean += 1;
    else if (auditStatus === 'MANUAL_REVIEW') { totals.manualReview += 1; totals.conflicted += 1; totals.remaining += 1; }
    else if (auditStatus === 'REOPENED') { totals.reopened += 1; totals.conflicted += 1; totals.remaining += 1; }
    else { totals.conflicted += 1; totals.remaining += 1; }

    for (const ct of visibleConflicts) {
      conflictTypeCounts[ct] = (conflictTypeCounts[ct] ?? 0) + 1;
    }

    allSummaries.push({
      itemId,
      itemName,
      itemCode,
      stage,
      colorCount,
      rollCount: rolls.length,
      meters: r3(meters),
      kg: r3(kg),
      reservedRolls,
      sharedColorCount,
      emptyDefCount,
      linkedCartelas: carts.map((cl) => ({
        id: String(cl.id),
        serialNo: String(cl.serial_no ?? ''),
        title: String(cl.title ?? ''),
        approved: Boolean(cl.approved),
      })),
      hasImportSource,
      conflictTypes: visibleConflicts,
      conflictCount: visibleConflicts.length,
      conflictLabels: visibleConflicts.map((ct) => CONFLICT_LABELS[ct]),
      auditStatus,
      auditStatusLabel: STATUS_LABELS[auditStatus],
      canBatchCorrect,
      batchPlanSummary,
      approvedDecision: decision,
    });
  }

  // التصفية والفرز
  const q = normText(filters.q ?? '');
  const filtered = allSummaries.filter((s) => {
    if (filters.stage && filters.stage !== 'ALL' && s.stage !== filters.stage) return false;
    if (filters.status && filters.status !== 'ALL' && s.auditStatus !== filters.status) return false;
    if (filters.conflictType && !s.conflictTypes.includes(filters.conflictType)) return false;
    if (q) {
      const hay = [
        s.itemName, s.itemCode,
        ...s.linkedCartelas.map((c) => c.serialNo),
        ...s.conflictLabels,
      ].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const sortMode = filters.sort ?? 'conflicts';
  filtered.sort((a, b) => {
    if (sortMode === 'rolls') return b.rollCount - a.rollCount || b.conflictCount - a.conflictCount;
    if (sortMode === 'meters') return b.meters - a.meters || b.kg - a.kg;
    if (sortMode === 'name') return a.itemName.localeCompare(b.itemName, 'ar') || compareColorCodes(a.itemCode, b.itemCode, 'asc');
    return b.conflictCount - a.conflictCount || b.sharedColorCount - a.sharedColorCount || b.rollCount - a.rollCount;
  });

  return { items: filtered, totals, conflictTypeCounts };
}

/** بناء خطة تلقائية مؤكدة لخامة واحدة (للتصحيح الجماعي لعدة خامات) دون تخمين. */
async function buildConfirmedPlanForItem(
  db: Db,
  companyId: string,
  itemId: string,
): Promise<{ rows: BulkEditRowInput[]; itemPatch: BulkItemPatchInput | null; skipReason: string | null }> {
  const table = await loadItemBulkColorTable(db, companyId, itemId);
  if (table.itemOriginals?.hasConflictingSources) {
    return { rows: [], itemPatch: null, skipReason: 'مصادر استيراد متعارضة — تتطلب مراجعة يدوية' };
  }
  const rows: BulkEditRowInput[] = [];
  for (const r of table.rows) {
    if (r.originalImport.hasConflictingSources) {
      return { rows: [], itemPatch: null, skipReason: `تعارض في مصادر استيراد اللون «${r.defaultTargetName}»` };
    }
    if (r.originalImport.hasSource && r.originalImport.entries.length === 1) {
      const oe = r.originalImport.entries[0];
      const nextName = oe.name || r.defaultTargetName;
      const nextCode = oe.code || r.defaultTargetCode;
      const differs = normText(nextName) !== normText(r.defaultTargetName) || normCode(nextCode) !== normCode(r.defaultTargetCode);
      if (differs || r.isShared) {
        rows.push({
          rowKey: r.rowKey,
          targetName: nextName,
          targetCode: nextCode,
          isolateShared: r.isShared || undefined,
          addToCartela: r.canAddToCartela || undefined,
        });
        continue;
      }
    }
    if (r.isShared && !r.isEmpty) {
      rows.push({
        rowKey: r.rowKey,
        targetName: r.defaultTargetName,
        targetCode: r.defaultTargetCode,
        isolateShared: true,
      });
    }
  }
  if (!rows.length) {
    return { rows: [], itemPatch: null, skipReason: 'لا توجد خطة مؤكدة آلياً — راجع الخامة يدوياً' };
  }
  return { rows, itemPatch: null, skipReason: null };
}

export interface BatchPreviewItem {
  itemId: string;
  itemName: string;
  itemCode: string;
  eligible: boolean;
  skipReason: string | null;
  previewToken: string | null;
  changedRolls: number;
  meters: number;
  kg: number;
  sharedIsolations: number;
  treeChanges: number;
  cartelaChanges: number;
  conflicts: string[];
  blockers: string[];
}

export async function previewBatchImportAuditCorrection(
  db: Db,
  companyId: string,
  itemIds: string[],
): Promise<{ ok: boolean; items: BatchPreviewItem[]; eligibleCount: number; excludedCount: number; totalRolls: number; totalSharedIsolations: number }> {
  const uniq = [...new Set(itemIds.filter(Boolean))];
  const out: BatchPreviewItem[] = [];
  for (const itemId of uniq) {
    const t = await loadItemBulkColorTable(db, companyId, itemId);
    const plan = await buildConfirmedPlanForItem(db, companyId, itemId);
    if (plan.skipReason) {
      out.push({
        itemId, itemName: t.item.name, itemCode: t.item.dsan,
        eligible: false, skipReason: plan.skipReason, previewToken: null,
        changedRolls: 0, meters: 0, kg: 0, sharedIsolations: 0, treeChanges: 0, cartelaChanges: 0,
        conflicts: [], blockers: [],
      });
      continue;
    }
    const pv = await previewItemBulkColorCorrection(db, companyId, itemId, {
      rows: plan.rows,
      itemPatch: plan.itemPatch,
      targets: { stock: true, tree: true, autoIsolateShared: true, preserveBarcodes: true },
    });
    out.push({
      itemId, itemName: t.item.name, itemCode: t.item.dsan,
      eligible: pv.ok,
      skipReason: pv.ok ? null : [...pv.blockers, ...pv.conflicts].join(' · ') || 'لا يوجد تغيير فعلي',
      previewToken: pv.previewToken,
      changedRolls: pv.totals.changedRolls,
      meters: pv.totals.meters,
      kg: pv.totals.kg,
      sharedIsolations: pv.sharedIsolations.length,
      treeChanges: pv.treeMoves.length + pv.treeCreates.length + pv.treeDeactivations.length,
      cartelaChanges: pv.cartelaUpdates.length + pv.cartelaAdditions.length,
      conflicts: pv.conflicts,
      blockers: pv.blockers,
    });
  }
  const eligible = out.filter((x) => x.eligible);
  return {
    ok: eligible.length > 0 && out.every((x) => x.eligible),
    items: out,
    eligibleCount: eligible.length,
    excludedCount: out.length - eligible.length,
    totalRolls: eligible.reduce((s, x) => s + x.changedRolls, 0),
    totalSharedIsolations: eligible.reduce((s, x) => s + x.sharedIsolations, 0),
  };
}

export async function applyBatchImportAuditCorrection(
  client: PoolClient,
  ctxMeta: { companyId: string; userId: string | null },
  input: {
    items: Array<{ itemId: string; previewToken?: string | null }>;
    reason: string;
    requestKey: string;
  },
) {
  if (!input.reason?.trim() || input.reason.trim().length < 3) {
    throw new BulkColorError('سبب التصحيح الجماعي مطلوب (3 أحرف على الأقل)', 'VALIDATION');
  }
  if (!input.items.length) {
    throw new BulkColorError('اختر خامة واحدة على الأقل', 'VALIDATION');
  }
  const ordered = [...new Map(input.items.map((x) => [x.itemId, x])).values()]
    .sort((a, b) => a.itemId.localeCompare(b.itemId));

  const applied: Array<{ itemId: string; operationId: string; rolls: number; isolated: number; duplicate: boolean }> = [];
  for (const entry of ordered) {
    const plan = await buildConfirmedPlanForItem(client, ctxMeta.companyId, entry.itemId);
    if (plan.skipReason) {
      throw new BulkColorError(`تعذّر التصحيح الجماعي للخامة ${entry.itemId.slice(0, 8)}: ${plan.skipReason}`, 'CONFLICT');
    }
    const res = await applyItemBulkColorCorrection(
      client,
      { companyId: ctxMeta.companyId, userId: ctxMeta.userId, itemId: entry.itemId, source: 'IMPORT_AUDIT' },
      {
        rows: plan.rows,
        itemPatch: plan.itemPatch,
        targets: { stock: true, tree: true, autoIsolateShared: true, preserveBarcodes: true },
        previewToken: entry.previewToken ?? null,
        reason: input.reason.trim(),
        requestKey: `${input.requestKey}:${entry.itemId}`,
      },
    );
    const sum = res.summary as Record<string, any>;
    applied.push({
      itemId: entry.itemId,
      operationId: res.operationId,
      rolls: Number(sum?.rolls ?? 0),
      isolated: Number(sum?.isolatedColorsCount ?? 0),
      duplicate: res.duplicate,
    });
  }

  await insertAuditLog(client as never, {
    companyId: ctxMeta.companyId,
    userId: ctxMeta.userId,
    action: 'IMPORT_AUDIT_BATCH_CORRECTION',
    entityType: 'fabric_item',
    entityId: ordered[0].itemId,
    details: { count: applied.length, requestKey: input.requestKey, reason: input.reason.trim(), applied },
  });

  return { applied, totalItems: applied.length, totalRolls: applied.reduce((s, x) => s + x.rolls, 0) };
}
