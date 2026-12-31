/**
 * N-0232: بحث موحّد لحالة الخامات عبر المخزون وشجرة التصنيفات وسجل الحركات.
 * - قراءة فقط (لا ينشئ أي تعريفات أو أتواب وهمية ولا يمس أي رصيد أو قيد أو إجمالي مخزون).
 * - يعيد استخدام جداول fabric_items وfabric_categories وfabric_item_variants وfabric_rolls وinventory_movements القائمة.
 * - معزول بالكامل بـ company_id ونطاق مستودعات المستخدم (warehouseIds) ومعرّف الخامة الفعلي والمرحلة (RAW/FINISHED).
 * - يصنّف كل خامة مطابقة بدقة: AVAILABLE | FULLY_RESERVED | UNAVAILABLE_BALANCE | OUT_OF_STOCK | DEFINED_NO_HISTORY.
 * - يوضّح أسباب عدم ظهور الخامة عند وجود رصيد في مستودع آخر مصرح أو إخفاء بسبب الفلاتر الحالية.
 */
import type { Pool, PoolClient } from 'pg';
import { compareColorCodes, compareColorNames } from '../utils/colorCodeSort.js';
import { commercialItemCodeSql } from '../utils/commercialItemCode.js';

type Db = Pick<Pool | PoolClient, 'query'>;

export type RollTaxonomyItemStatus =
  | 'AVAILABLE'
  | 'FULLY_RESERVED'
  | 'UNAVAILABLE_BALANCE'
  | 'OUT_OF_STOCK'
  | 'DEFINED_NO_HISTORY';

export interface RollTaxonomyStatusQuery {
  search: string;
  warehouseId?: string | null;
  stage?: 'RAW' | 'FINISHED' | null;
  scope?: 'available' | 'sold' | 'inactive' | 'all' | null;
  colorId?: string | null;
  lotNo?: string | null;
  season?: string | null;
  patternId?: string | null;
  authorizedWarehouseIds?: string[] | null;
  limit?: number;
}

export interface RollTaxonomyColorDetail {
  colorId: string | null;
  name: string;
  code: string;
  hexColor: string | null;
  isActive: boolean;
  rollCount: number;
  availableRolls: number;
  reservedRolls: number;
  meters: number;
  kg: number;
  source: 'VARIANT' | 'ROLL' | 'TREE';
}

export interface RollTaxonomyOtherWarehouse {
  warehouseId: string;
  warehouseName: string;
  rolls: number;
  availableRolls: number;
  reservedRolls: number;
  externalJobRolls: number;
  otherUnavailableRolls: number;
  meters: number;
  kg: number;
}

export interface RollTaxonomyStatusItem {
  key: string;
  source: 'FABRIC_ITEM' | 'CATEGORY_TREE';
  itemId: string | null;
  categoryNodeId: string | null;
  name: string;
  commercialCode: string;
  internalCode: string;
  designCode: string;
  stage: 'RAW' | 'FINISHED' | null;
  season: string | null;
  status: RollTaxonomyItemStatus;
  statusLabel: string;
  message: string;
  balance: {
    availableRolls: number;
    availableMeters: number;
    availableKg: number;
    reservedRolls: number;
    reservedMeters: number;
    reservedKg: number;
    externalJobRolls: number;
    externalJobMeters: number;
    externalJobKg: number;
    otherUnavailableRolls: number;
    otherUnavailableMeters: number;
    otherUnavailableKg: number;
    soldRolls: number;
    inactiveRolls: number;
    totalPhysicalRolls: number;
  };
  visibleUnderFilters: {
    rolls: number;
    availableRolls: number;
    reservedRolls: number;
  };
  hiddenReasons: string[];
  /** رمز كل سبب بترتيب hiddenReasons: الواجهة تترجمه. */
  hiddenReasonCodes: HiddenReasonCode[];
  otherAuthorizedWarehouses: RollTaxonomyOtherWarehouse[];
  history: {
    hasHistory: boolean;
    movementCount: number;
    lastMovementAt: string | null;
    lastMovementType: string | null;
    lastMovementRefNo: string | null;
    lastRollActivityAt: string | null;
  };
  colors: RollTaxonomyColorDetail[];
}

export type HiddenReasonCode = 'OTHER_WAREHOUSE' | 'STAGE' | 'SEASON' | 'PATTERN' | 'COLOR' | 'LOT' | 'NOT_SELLABLE' | 'SCOPE' | 'STAGE_NOTE';

export interface RollTaxonomyStatusResponse {
  query: string;
  totalMatched: number;
  truncated: boolean;
  emptyMessage: string | null;
  items: RollTaxonomyStatusItem[];
}

export const ROLL_TAXONOMY_MESSAGES = {
  OUT_OF_STOCK: 'هذه الخامة معرّفة مسبقاً في شجرة التصنيفات، وقد نفد مخزونها بالكامل. لا حاجة لإعادة تعريفها',
  DEFINED_NO_HISTORY: 'الخامة معرّفة مسبقاً في شجرة التصنيفات ولم تُسجّل عليها حركات مخزنية بعد',
  FULLY_RESERVED: 'كامل الرصيد الفعلي محجوز حالياً — لا يوجد رصيد متاح للبيع',
  UNAVAILABLE_BALANCE: 'يوجد رصيد فعلي غير متاح للبيع حالياً (قيد المصنعية الخارجية أو تالف/معلّق)',
  UNDEFINED: 'لم يُعثر على خامة مطابقة في شجرة التصنيفات ضمن نطاق البحث',
} as const;

const r3 = (n: number) => Math.round((Number(n) || 0) * 1000) / 1000;
const normKey = (s: unknown) => String(s ?? '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
const escapeLike = (s: string) => s.replace(/[\\%_]/g, '\\$&');
const stageAr = (st: 'RAW' | 'FINISHED' | null) => (st === 'RAW' ? 'خام' : st === 'FINISHED' ? 'جاهز' : 'غير محددة');

function isExactMatch(qLower: string, fields: Array<string | null | undefined>): boolean {
  return fields.some((f) => normKey(f) === qLower && qLower.length > 0);
}

function statusSortRank(st: RollTaxonomyItemStatus): number {
  if (st === 'AVAILABLE') return 0;
  if (st === 'FULLY_RESERVED') return 1;
  if (st === 'UNAVAILABLE_BALANCE') return 2;
  if (st === 'OUT_OF_STOCK') return 3;
  return 4;
}

const DEFECTIVE_UNRESOLVED_SQL = `EXISTS (
  SELECT 1 FROM external_job_return_lines q
   WHERE q.result_roll_id = fr.id
     AND q.company_id = fr.company_id
     AND q.defective
     AND q.resolution IS NULL
)`;

export async function searchRollsTaxonomyStatus(
  db: Db,
  companyId: string,
  input: RollTaxonomyStatusQuery,
): Promise<RollTaxonomyStatusResponse> {
  const rawSearch = String(input.search ?? '').trim();
  if (!rawSearch) {
    return { query: '', totalMatched: 0, truncated: false, emptyMessage: null, items: [] };
  }
  const likeParam = `%${escapeLike(rawSearch)}%`;
  const qLower = normKey(rawSearch);
  const limit = Math.min(100, Math.max(1, Number(input.limit) || 50));
  const whScope = input.authorizedWarehouseIds && input.authorizedWarehouseIds.length
    ? input.authorizedWarehouseIds
    : input.authorizedWarehouseIds && input.authorizedWarehouseIds.length === 0
      ? []
      : null;

  // 1) جلب جميع الخامات المطابقة في fabric_items (مع الحفاظ على العزل بالمعرّف والمرحلة والشركة)
  const itemsRes = await db.query<{
    id: string;
    name: string;
    commercial_code: string;
    internal_code: string;
    supplier_code: string | null;
    design_code: string | null;
    design_no: string | null;
    category_id: string | null;
    fabric_stage: 'RAW' | 'FINISHED' | null;
    season: string | null;
    pattern_id: string | null;
    is_active: boolean;
  }>(
    `SELECT fi.id, fi.name, ${commercialItemCodeSql('fi')} AS commercial_code,
            COALESCE(fi.internal_code, '') AS internal_code,
            fi.supplier_code, fi.design_code, fi.design_no,
            fi.category_id, fi.fabric_stage, fi.season, fi.pattern_id, fi.is_active
       FROM fabric_items fi
      WHERE fi.company_id = $1
        AND fi.is_active = true
        AND (
          fi.name ILIKE $2 ESCAPE '\\'
          OR COALESCE(fi.internal_code, '') ILIKE $2 ESCAPE '\\'
          OR COALESCE(fi.supplier_code, '') ILIKE $2 ESCAPE '\\'
          OR COALESCE(fi.design_code, '') ILIKE $2 ESCAPE '\\'
          OR COALESCE(fi.design_no, '') ILIKE $2 ESCAPE '\\'
        )
      ORDER BY
        (lower(btrim(COALESCE(fi.supplier_code, ''))) = lower(btrim($3))
         OR lower(btrim(COALESCE(fi.design_code, ''))) = lower(btrim($3))
         OR lower(btrim(COALESCE(fi.internal_code, ''))) = lower(btrim($3))
         OR lower(btrim(fi.name)) = lower(btrim($3))) DESC,
        fi.name, fi.supplier_code NULLS LAST, fi.internal_code
      LIMIT 200`,
    [companyId, likeParam, rawSearch],
  );

  // 2) جلب العقد الفعّالة في شجرة التصنيفات (المستوى 1 والمستوى 2) لتغطية الخامات المعرّفة بالشجرة فقط بلا fabric_items أو لربط categoryNodeId
  const catsRes = await db.query<{
    id: string;
    parent_id: string | null;
    code: string | null;
    name: string;
    fabric_stage: 'RAW' | 'FINISHED' | null;
    parent_name: string | null;
    parent_code: string | null;
    has_child_l2: boolean;
  }>(
    `SELECT c.id, c.parent_id, c.code, c.name, c.fabric_stage,
            p.name AS parent_name, p.code AS parent_code,
            EXISTS (SELECT 1 FROM fabric_categories ch WHERE ch.company_id = c.company_id AND ch.parent_id = c.id AND ch.is_active = true) AS has_child_l2
       FROM fabric_categories c
       LEFT JOIN fabric_categories p ON p.id = c.parent_id AND p.company_id = c.company_id
      WHERE c.company_id = $1
        AND c.is_active = true
        AND (p.id IS NULL OR p.parent_id IS NULL)
        AND (
          c.name ILIKE $2 ESCAPE '\\'
          OR COALESCE(c.code, '') ILIKE $2 ESCAPE '\\'
          OR COALESCE(p.name, '') ILIKE $2 ESCAPE '\\'
          OR COALESCE(p.code, '') ILIKE $2 ESCAPE '\\'
        )
      ORDER BY (p.id IS NOT NULL) DESC, c.name, c.code NULLS LAST
      LIMIT 400`,
    [companyId, likeParam],
  );

  const l2Cats = catsRes.rows.filter((c) => c.parent_id !== null);
  const l1Cats = catsRes.rows.filter((c) => c.parent_id === null);
  const l2IdSet = new Set(l2Cats.map((c) => c.id));

  // مطابقة categoryNodeId لكل fabric_item من الشجرة (يفضّل عقدة L2 إن كان category_id يشير إلى L1 أو غائباً)
  const findTreeNodeIdForItem = (it: (typeof itemsRes.rows)[number]): string | null => {
    if (it.category_id && l2IdSet.has(it.category_id)) return it.category_id;
    const itemName = normKey(it.name);
    const itemCodes = new Set([normKey(it.commercial_code), normKey(it.supplier_code), normKey(it.design_code), normKey(it.internal_code)].filter(Boolean));
    const stageOk = (catStage: string | null) => !catStage || !it.fabric_stage || catStage === it.fabric_stage;
    const l2Hit = l2Cats.find(
      (c) => normKey(c.parent_name) === itemName
        && stageOk(c.fabric_stage)
        && (itemCodes.has(normKey(c.code)) || itemCodes.has(normKey(c.name))),
    );
    if (l2Hit) return l2Hit.id;
    if (it.category_id) return it.category_id;
    const l1Hit = l1Cats.find((c) => normKey(c.name) === itemName && stageOk(c.fabric_stage));
    return l1Hit?.id ?? null;
  };

  // العقد التي تغطّيها fabric_items بالفعل (لتفادي تكرار نفس الخامة كبطاقتين)
  const coveredL2Ids = new Set<string>();
  const coveredSignatures = new Set<string>();
  const itemCategoryMap = new Map<string, string | null>();
  for (const it of itemsRes.rows) {
    const cid = findTreeNodeIdForItem(it);
    itemCategoryMap.set(it.id, cid);
    if (cid) coveredL2Ids.add(cid);
    for (const cd of [it.commercial_code, it.supplier_code, it.design_code, it.internal_code]) {
      const nc = normKey(cd);
      if (nc) coveredSignatures.add(`${normKey(it.name)}|${nc}|${it.fabric_stage ?? ''}`);
    }
  }

  // إضافة عقد الشجرة التي لا تقابل أي fabric_item موجود (معرّفة دون رصيد سابق)
  const treeOnlyNodes = [
    ...l2Cats.filter((c) => {
      if (coveredL2Ids.has(c.id)) return false;
      const sigCode = `${normKey(c.parent_name)}|${normKey(c.code)}|${c.fabric_stage ?? ''}`;
      const sigName = `${normKey(c.parent_name)}|${normKey(c.name)}|${c.fabric_stage ?? ''}`;
      const sigNoStageCode = `${normKey(c.parent_name)}|${normKey(c.code)}|`;
      return !coveredSignatures.has(sigCode) && !coveredSignatures.has(sigName) && !coveredSignatures.has(sigNoStageCode);
    }),
    ...l1Cats.filter((c) => {
      if (c.has_child_l2) return false;
      const hasAnyItemSameName = itemsRes.rows.some((it) => normKey(it.name) === normKey(c.name) && (!c.fabric_stage || !it.fabric_stage || c.fabric_stage === it.fabric_stage));
      return !hasAnyItemSameName && !coveredL2Ids.has(c.id);
    }),
  ];

  // تجميع إحصائيات الأتواب والحركات والألوان بدفعات SQL (بلا N+1!)
  const itemIds = itemsRes.rows.map((x) => x.id);
  const rollStatsByItem = new Map<string, {
    avail_r: number; avail_m: number; avail_kg: number;
    res_r: number; res_m: number; res_kg: number;
    ext_r: number; ext_m: number; ext_kg: number;
    other_r: number; other_m: number; other_kg: number;
    sold_r: number; inact_r: number;
    vis_r: number; vis_avail_r: number; vis_res_r: number;
    last_roll_at: string | null;
  }>();
  const otherWhByItem = new Map<string, RollTaxonomyOtherWarehouse[]>();
  const movByItem = new Map<string, { cnt: number; last_at: string | null; last_type: string | null; last_ref: string | null }>();
  const colorsByItem = new Map<string, Map<string, RollTaxonomyColorDetail>>();

  if (itemIds.length > 0) {
    // بناء شرط الصلاحية على المستودعات (لا تسريب أبداً لمستودعات خارج صلاحيات المستخدم)
    const params: unknown[] = [companyId, itemIds];
    let p = 3;
    let authWhCond = '';
    if (whScope !== null) {
      authWhCond = ` AND fr.warehouse_id = ANY($${p}::uuid[])`;
      params.push(whScope);
      p++;
    }

    // شروط الفلاتر الظاهرة حالياً في الواجهة
    const visConds: string[] = [];
    if (input.warehouseId) { visConds.push(`fr.warehouse_id = $${p}::uuid`); params.push(input.warehouseId); p++; }
    if (input.stage === 'RAW' || input.stage === 'FINISHED') { visConds.push(`fi.fabric_stage = $${p}`); params.push(input.stage); p++; }
    if (input.season) { visConds.push(`fi.season = $${p}`); params.push(input.season); p++; }
    if (input.patternId === 'none') visConds.push('fi.pattern_id IS NULL');
    else if (input.patternId) { visConds.push(`fi.pattern_id = $${p}::uuid`); params.push(input.patternId); p++; }
    if (input.colorId) {
      const cIds = input.colorId.split(',').map((s) => s.trim()).filter(Boolean);
      if (cIds.length === 1) { visConds.push(`fr.color_id = $${p}::uuid`); params.push(cIds[0]); p++; }
      else if (cIds.length > 1) { visConds.push(`fr.color_id = ANY($${p}::uuid[])`); params.push(cIds); p++; }
    }
    if (input.lotNo) {
      visConds.push(`COALESCE(fr.lot_no, CASE WHEN fr.import_batch_id IS NULL THEN fr.batch_no END) ILIKE $${p} ESCAPE '\\'`);
      params.push(`%${escapeLike(input.lotNo)}%`);
      p++;
    }
    const scope = input.scope ?? 'available';
    if (scope === 'available') {
      visConds.push(`fr.status IN ('AVAILABLE','RESERVED') AND fr.length_m > 0 AND NOT ${DEFECTIVE_UNRESOLVED_SQL}`);
    } else if (scope === 'sold') {
      visConds.push(`fr.status = 'SOLD'`);
    } else if (scope === 'inactive') {
      visConds.push(`fr.status = 'INACTIVE'`);
    }
    const visExpr = visConds.length ? visConds.join(' AND ') : 'true';

    const statsQ = await db.query(
      `SELECT fr.item_id,
              COUNT(*) FILTER (WHERE fr.status = 'AVAILABLE' AND fr.length_m > 0 AND NOT ${DEFECTIVE_UNRESOLVED_SQL})::int AS avail_r,
              COALESCE(SUM(fr.length_m) FILTER (WHERE fr.status = 'AVAILABLE' AND fr.length_m > 0 AND NOT ${DEFECTIVE_UNRESOLVED_SQL} AND COALESCE(fr.entry_basis,'LENGTH') <> 'WEIGHT'), 0)::float AS avail_m,
              COALESCE(SUM(fr.length_m) FILTER (WHERE fr.status = 'AVAILABLE' AND fr.length_m > 0 AND NOT ${DEFECTIVE_UNRESOLVED_SQL} AND fr.entry_basis = 'WEIGHT'), 0)::float AS avail_kg,
              COUNT(*) FILTER (WHERE fr.status = 'RESERVED' AND fr.length_m > 0 AND NOT ${DEFECTIVE_UNRESOLVED_SQL})::int AS res_r,
              COALESCE(SUM(fr.length_m) FILTER (WHERE fr.status = 'RESERVED' AND fr.length_m > 0 AND NOT ${DEFECTIVE_UNRESOLVED_SQL} AND COALESCE(fr.entry_basis,'LENGTH') <> 'WEIGHT'), 0)::float AS res_m,
              COALESCE(SUM(fr.length_m) FILTER (WHERE fr.status = 'RESERVED' AND fr.length_m > 0 AND NOT ${DEFECTIVE_UNRESOLVED_SQL} AND fr.entry_basis = 'WEIGHT'), 0)::float AS res_kg,
              COUNT(*) FILTER (WHERE fr.status = 'AT_EXTERNAL_JOB')::int AS ext_r,
              COALESCE(SUM(fr.length_m) FILTER (WHERE fr.status = 'AT_EXTERNAL_JOB' AND COALESCE(fr.entry_basis,'LENGTH') <> 'WEIGHT'), 0)::float AS ext_m,
              COALESCE(SUM(fr.length_m) FILTER (WHERE fr.status = 'AT_EXTERNAL_JOB' AND fr.entry_basis = 'WEIGHT'), 0)::float AS ext_kg,
              COUNT(*) FILTER (WHERE fr.status NOT IN ('SOLD','INACTIVE','AT_EXTERNAL_JOB') AND NOT (fr.status IN ('AVAILABLE','RESERVED') AND fr.length_m > 0 AND NOT ${DEFECTIVE_UNRESOLVED_SQL}))::int AS other_r,
              COALESCE(SUM(fr.length_m) FILTER (WHERE fr.status NOT IN ('SOLD','INACTIVE','AT_EXTERNAL_JOB') AND NOT (fr.status IN ('AVAILABLE','RESERVED') AND fr.length_m > 0 AND NOT ${DEFECTIVE_UNRESOLVED_SQL}) AND COALESCE(fr.entry_basis,'LENGTH') <> 'WEIGHT'), 0)::float AS other_m,
              COALESCE(SUM(fr.length_m) FILTER (WHERE fr.status NOT IN ('SOLD','INACTIVE','AT_EXTERNAL_JOB') AND NOT (fr.status IN ('AVAILABLE','RESERVED') AND fr.length_m > 0 AND NOT ${DEFECTIVE_UNRESOLVED_SQL}) AND fr.entry_basis = 'WEIGHT'), 0)::float AS other_kg,
              COUNT(*) FILTER (WHERE fr.status = 'SOLD')::int AS sold_r,
              COUNT(*) FILTER (WHERE fr.status = 'INACTIVE')::int AS inact_r,
              COUNT(*) FILTER (WHERE ${visExpr})::int AS vis_r,
              COUNT(*) FILTER (WHERE (${visExpr}) AND fr.status = 'AVAILABLE' AND fr.length_m > 0 AND NOT ${DEFECTIVE_UNRESOLVED_SQL})::int AS vis_avail_r,
              COUNT(*) FILTER (WHERE (${visExpr}) AND fr.status = 'RESERVED' AND fr.length_m > 0 AND NOT ${DEFECTIVE_UNRESOLVED_SQL})::int AS vis_res_r,
              MAX(fr.updated_at)::text AS last_roll_at
         FROM fabric_rolls fr
         JOIN fabric_items fi ON fi.id = fr.item_id AND fi.company_id = fr.company_id
        WHERE fr.company_id = $1 AND fr.item_id = ANY($2::uuid[])${authWhCond}
        GROUP BY fr.item_id`,
      params,
    );
    for (const row of statsQ.rows as any[]) rollStatsByItem.set(row.item_id, row);

    // إذا كان هناك فلتر مستودع، نجمع الأرصدة الموجودة في مستودعات أخرى ضمن صلاحيات المستخدم فقط
    if (input.warehouseId) {
      const owParams: unknown[] = [companyId, itemIds, input.warehouseId];
      let owAuth = '';
      if (whScope !== null) {
        owAuth = ' AND fr.warehouse_id = ANY($4::uuid[])';
        owParams.push(whScope);
      }
      const owQ = await db.query(
        `SELECT fr.item_id, fr.warehouse_id, COALESCE(w.name, 'مستودع') AS warehouse_name,
                COUNT(*)::int AS rolls,
                COUNT(*) FILTER (WHERE fr.status = 'AVAILABLE' AND fr.length_m > 0 AND NOT ${DEFECTIVE_UNRESOLVED_SQL})::int AS avail_r,
                COUNT(*) FILTER (WHERE fr.status = 'RESERVED' AND fr.length_m > 0 AND NOT ${DEFECTIVE_UNRESOLVED_SQL})::int AS res_r,
                COUNT(*) FILTER (WHERE fr.status = 'AT_EXTERNAL_JOB')::int AS ext_r,
                COUNT(*) FILTER (WHERE fr.status NOT IN ('SOLD','INACTIVE','AT_EXTERNAL_JOB') AND NOT (fr.status IN ('AVAILABLE','RESERVED') AND fr.length_m > 0 AND NOT ${DEFECTIVE_UNRESOLVED_SQL}))::int AS other_r,
                COALESCE(SUM(fr.length_m) FILTER (WHERE COALESCE(fr.entry_basis,'LENGTH') <> 'WEIGHT'), 0)::float AS meters,
                COALESCE(SUM(fr.length_m) FILTER (WHERE fr.entry_basis = 'WEIGHT'), 0)::float AS kg
           FROM fabric_rolls fr
           LEFT JOIN warehouses w ON w.id = fr.warehouse_id
          WHERE fr.company_id = $1 AND fr.item_id = ANY($2::uuid[])
            AND fr.warehouse_id <> $3::uuid
            AND fr.status NOT IN ('SOLD','INACTIVE')${owAuth}
          GROUP BY fr.item_id, fr.warehouse_id, w.name
          ORDER BY w.name`,
        owParams,
      );
      for (const r of owQ.rows as any[]) {
        const list = otherWhByItem.get(r.item_id) ?? [];
        list.push({
          warehouseId: r.warehouse_id,
          warehouseName: r.warehouse_name,
          rolls: r.rolls,
          availableRolls: r.avail_r,
          reservedRolls: r.res_r,
          externalJobRolls: r.ext_r,
          otherUnavailableRolls: r.other_r,
          meters: r3(r.meters),
          kg: r3(r.kg),
        });
        otherWhByItem.set(r.item_id, list);
      }
    }

    // سجل الحركات (مع عزل المستودعات المصرحة للمستخدم)
    const movParams: unknown[] = [companyId, itemIds];
    let movAuth = '';
    if (whScope !== null) {
      movAuth = ' AND (im.from_warehouse_id = ANY($3::uuid[]) OR im.to_warehouse_id = ANY($3::uuid[]) OR fr.warehouse_id = ANY($3::uuid[]))';
      movParams.push(whScope);
    }
    const movQ = await db.query(
      `SELECT sub.item_id, sub.cnt, sub.last_at, sub.last_type, sub.last_ref
         FROM (
           SELECT fr.item_id,
                  COUNT(*) OVER (PARTITION BY fr.item_id)::int AS cnt,
                  im.created_at::text AS last_at,
                  im.movement_type AS last_type,
                  im.reference_no AS last_ref,
                  ROW_NUMBER() OVER (PARTITION BY fr.item_id ORDER BY im.created_at DESC, im.id DESC) AS rn
             FROM inventory_movements im
             JOIN fabric_rolls fr ON fr.id = im.roll_id AND fr.company_id = im.company_id
            WHERE im.company_id = $1 AND fr.item_id = ANY($2::uuid[])${movAuth}
         ) sub
        WHERE sub.rn = 1`,
      movParams,
    );
    for (const r of movQ.rows as any[]) {
      movByItem.set(r.item_id, { cnt: r.cnt, last_at: r.last_at, last_type: r.last_type, last_ref: r.last_ref });
    }

    // الألوان وأكوادها المعرّفة لكل خامة (بما فيها المنتهية ذات 0 توب) من variants + rolls
    const addColor = (itemId: string, d: RollTaxonomyColorDetail) => {
      const m = colorsByItem.get(itemId) ?? new Map<string, RollTaxonomyColorDetail>();
      const k = d.colorId ?? `${normKey(d.name)}|${normKey(d.code)}`;
      if (!m.has(k)) m.set(k, d);
      colorsByItem.set(itemId, m);
    };
    const varQ = await db.query(
      `SELECT v.item_id, v.color_id, v.is_active,
              COALESCE(NULLIF(fc.name_ar,''), fc.name_tr, '') AS cname,
              COALESCE(NULLIF(fc.color_code,''), fc.supplier_color_code, '') AS ccode,
              fc.hex_color, fc.is_active AS color_active
         FROM fabric_item_variants v
         JOIN fabric_colors fc ON fc.id = v.color_id
        WHERE v.company_id = $1 AND v.item_id = ANY($2::uuid[])`,
      [companyId, itemIds],
    );
    for (const v of varQ.rows as any[]) {
      addColor(v.item_id, {
        colorId: v.color_id,
        name: String(v.cname ?? '').trim(),
        code: String(v.ccode ?? '').trim(),
        hexColor: v.hex_color ?? null,
        isActive: Boolean(v.is_active && v.color_active !== false),
        rollCount: 0, availableRolls: 0, reservedRolls: 0, meters: 0, kg: 0,
        source: 'VARIANT',
      });
    }
    const rColParams: unknown[] = [companyId, itemIds];
    let rColAuth = '';
    if (whScope !== null) {
      rColAuth = ' AND fr.warehouse_id = ANY($3::uuid[])';
      rColParams.push(whScope);
    }
    const rColQ = await db.query(
      `SELECT fr.item_id, fr.color_id,
              COALESCE(NULLIF(fc.name_ar,''), fc.name_tr, '') AS cname,
              COALESCE(NULLIF(fc.color_code,''), fc.supplier_color_code, '') AS ccode,
              fc.hex_color, fc.is_active AS color_active,
              COUNT(*) FILTER (WHERE fr.status NOT IN ('SOLD','INACTIVE'))::int AS active_rolls,
              COUNT(*) FILTER (WHERE fr.status = 'AVAILABLE' AND fr.length_m > 0 AND NOT ${DEFECTIVE_UNRESOLVED_SQL})::int AS avail_rolls,
              COUNT(*) FILTER (WHERE fr.status = 'RESERVED' AND fr.length_m > 0 AND NOT ${DEFECTIVE_UNRESOLVED_SQL})::int AS res_rolls,
              COALESCE(SUM(fr.length_m) FILTER (WHERE fr.status NOT IN ('SOLD','INACTIVE') AND COALESCE(fr.entry_basis,'LENGTH') <> 'WEIGHT'), 0)::float AS meters,
              COALESCE(SUM(fr.length_m) FILTER (WHERE fr.status NOT IN ('SOLD','INACTIVE') AND fr.entry_basis = 'WEIGHT'), 0)::float AS kg
         FROM fabric_rolls fr
         LEFT JOIN fabric_colors fc ON fc.id = fr.color_id
        WHERE fr.company_id = $1 AND fr.item_id = ANY($2::uuid[]) AND fr.color_id IS NOT NULL${rColAuth}
        GROUP BY fr.item_id, fr.color_id, fc.name_ar, fc.name_tr, fc.color_code, fc.supplier_color_code, fc.hex_color, fc.is_active`,
      rColParams,
    );
    for (const rc of rColQ.rows as any[]) {
      const m = colorsByItem.get(rc.item_id) ?? new Map<string, RollTaxonomyColorDetail>();
      const existing = m.get(rc.color_id);
      if (existing) {
        existing.rollCount = rc.active_rolls;
        existing.availableRolls = rc.avail_rolls;
        existing.reservedRolls = rc.res_rolls;
        existing.meters = r3(rc.meters);
        existing.kg = r3(rc.kg);
      } else {
        addColor(rc.item_id, {
          colorId: rc.color_id,
          name: String(rc.cname ?? '').trim(),
          code: String(rc.ccode ?? '').trim(),
          hexColor: rc.hex_color ?? null,
          isActive: Boolean(rc.color_active !== false),
          rollCount: rc.active_rolls,
          availableRolls: rc.avail_rolls,
          reservedRolls: rc.res_rolls,
          meters: r3(rc.meters),
          kg: r3(rc.kg),
          source: 'ROLL',
        });
      }
    }
  }

  // جلب ألوان الشجرة (L3/L4) لجميع عقد L2 المرتبطة (سواءً لـ fabric_items أو لعقد الشجرة فقط)
  const linkedCatIds = [...new Set([
    ...[...itemCategoryMap.values()].filter(Boolean) as string[],
    ...treeOnlyNodes.map((c) => c.id),
  ])];
  const treeColorsByL2 = new Map<string, RollTaxonomyColorDetail[]>();
  if (linkedCatIds.length > 0) {
    const tcQ = await db.query<{ l2_id: string; name: string; code: string; is_active: boolean }>(
      `SELECT c3.parent_id AS l2_id, c3.name AS name, COALESCE(c4.code, '') AS code,
              (c3.is_active AND COALESCE(c4.is_active, true)) AS is_active
         FROM fabric_categories c3
         JOIN fabric_categories l2 ON l2.id = c3.parent_id AND l2.company_id = c3.company_id AND l2.parent_id IS NOT NULL
         LEFT JOIN fabric_categories c4 ON c4.parent_id = c3.id AND c4.company_id = c3.company_id
        WHERE c3.company_id = $1 AND c3.parent_id = ANY($2::uuid[])
        ORDER BY c3.name, c4.code NULLS LAST`,
      [companyId, linkedCatIds],
    );
    for (const tc of tcQ.rows) {
      const list = treeColorsByL2.get(tc.l2_id) ?? [];
      list.push({
        colorId: null,
        name: String(tc.name ?? '').trim(),
        code: String(tc.code ?? '').trim(),
        hexColor: null,
        isActive: Boolean(tc.is_active),
        rollCount: 0, availableRolls: 0, reservedRolls: 0, meters: 0, kg: 0,
        source: 'TREE',
      });
      treeColorsByL2.set(tc.l2_id, list);
    }
  }

  const sortColors = (list: RollTaxonomyColorDetail[]) =>
    [...list].sort((a, b) => compareColorCodes(a.code, b.code, 'asc') || compareColorNames(a.name, b.name));

  const out: Array<RollTaxonomyStatusItem & { exact: boolean }> = [];

  for (const it of itemsRes.rows) {
    const st = rollStatsByItem.get(it.id) ?? {
      avail_r: 0, avail_m: 0, avail_kg: 0,
      res_r: 0, res_m: 0, res_kg: 0,
      ext_r: 0, ext_m: 0, ext_kg: 0,
      other_r: 0, other_m: 0, other_kg: 0,
      sold_r: 0, inact_r: 0,
      vis_r: 0, vis_avail_r: 0, vis_res_r: 0,
      last_roll_at: null,
    };
    const mv = movByItem.get(it.id) ?? { cnt: 0, last_at: null, last_type: null, last_ref: null };
    const totalPhysical = st.avail_r + st.res_r + st.ext_r + st.other_r;
    const hasHistory = mv.cnt > 0 || st.sold_r > 0 || st.inact_r > 0 || totalPhysical > 0;

    let status: RollTaxonomyItemStatus;
    let statusLabel: string;
    let message: string;
    if (st.avail_r > 0) {
      status = 'AVAILABLE';
      statusLabel = 'متوفرة بالمخزون';
      message = `متاح ${st.avail_r} توب للبيع`;
    } else if (st.res_r > 0 && st.ext_r === 0 && st.other_r === 0) {
      status = 'FULLY_RESERVED';
      statusLabel = 'الرصيد محجوز بالكامل';
      message = ROLL_TAXONOMY_MESSAGES.FULLY_RESERVED;
    } else if (st.res_r > 0 || st.ext_r > 0 || st.other_r > 0) {
      status = 'UNAVAILABLE_BALANCE';
      statusLabel = 'رصيد غير متاح للبيع';
      message = ROLL_TAXONOMY_MESSAGES.UNAVAILABLE_BALANCE;
    } else if (hasHistory) {
      status = 'OUT_OF_STOCK';
      statusLabel = 'منتهية الرصيد';
      message = ROLL_TAXONOMY_MESSAGES.OUT_OF_STOCK;
    } else {
      status = 'DEFINED_NO_HISTORY';
      statusLabel = 'معرّفة دون رصيد سابق';
      message = ROLL_TAXONOMY_MESSAGES.DEFINED_NO_HISTORY;
    }

    const hiddenReasons: string[] = [];
    const hiddenReasonCodes: HiddenReasonCode[] = [];
    const hide = (code: HiddenReasonCode, text: string) => { hiddenReasonCodes.push(code); hiddenReasons.push(text); };
    const otherWh = otherWhByItem.get(it.id) ?? [];
    if (totalPhysical > 0 && st.vis_r === 0) {
      if (input.warehouseId && otherWh.length > 0) {
        const desc = otherWh.map((w) => `${w.warehouseName} (${w.rolls} توب${w.meters > 0 ? ` · ${w.meters} م` : ''}${w.kg > 0 ? ` · ${w.kg} كغ` : ''})`).join('، ');
        hide('OTHER_WAREHOUSE', `الرصيد موجود في مستودع آخر ضمن صلاحياتك: ${desc}`);
      }
      if (input.stage && it.fabric_stage && input.stage !== it.fabric_stage) {
        hide('STAGE', `مخفية بسبب فلتر المرحلة الحالي (المعروض: ${stageAr(input.stage)}، مرحلة الخامة: ${stageAr(it.fabric_stage)})`);
      }
      if (input.season && it.season !== input.season) {
        hide('SEASON', 'مخفية بسبب فلتر الموسم الحالي');
      }
      if (input.patternId && ((input.patternId === 'none' && it.pattern_id) || (input.patternId !== 'none' && it.pattern_id !== input.patternId))) {
        hide('PATTERN', 'مخفية بسبب فلتر النمط الحالي');
      }
      if (input.colorId) hide('COLOR', 'مخفية بسبب فلتر اللون الحالي');
      if (input.lotNo) hide('LOT', 'مخفية بسبب فلتر اللوط الحالي');
      if (input.scope && input.scope !== 'all' && status === 'UNAVAILABLE_BALANCE') {
        hide('NOT_SELLABLE', 'غير ظاهرة في نطاق «المتاح للبيع» لأن الرصيد قيد المصنعية الخارجية أو تالف/معلّق');
      } else if (input.scope && input.scope !== 'all' && !hiddenReasons.length) {
        hide('SCOPE', 'مخفية بسبب نطاق العرض الحالي (غيّر النطاق إلى «الكل» أو الفلاتر لعرضها)');
      }
    } else if (input.stage && it.fabric_stage && input.stage !== it.fabric_stage) {
      hide('STAGE_NOTE', `تنبيه: فلتر المرحلة الحالي هو «${stageAr(input.stage)}» بينما مرحلة الخامة «${stageAr(it.fabric_stage)}»`);
    }

    const catNodeId = itemCategoryMap.get(it.id) ?? null;
    const cMap = colorsByItem.get(it.id) ?? new Map<string, RollTaxonomyColorDetail>();
    const existingColorKeys = new Set([...cMap.values()].map((c) => `${normKey(c.name)}|${normKey(c.code)}`));
    const mergedColors = [...cMap.values()];
    if (catNodeId) {
      for (const tc of treeColorsByL2.get(catNodeId) ?? []) {
        const tk = `${normKey(tc.name)}|${normKey(tc.code)}`;
        if (!existingColorKeys.has(tk)) {
          existingColorKeys.add(tk);
          mergedColors.push(tc);
        }
      }
    }

    out.push({
      key: `item:${it.id}`,
      source: 'FABRIC_ITEM',
      itemId: it.id,
      categoryNodeId: catNodeId,
      name: it.name,
      commercialCode: it.commercial_code || '',
      internalCode: it.internal_code || '',
      designCode: it.design_code || it.design_no || '',
      stage: it.fabric_stage,
      season: it.season,
      status,
      statusLabel,
      message,
      balance: {
        availableRolls: st.avail_r,
        availableMeters: r3(st.avail_m),
        availableKg: r3(st.avail_kg),
        reservedRolls: st.res_r,
        reservedMeters: r3(st.res_m),
        reservedKg: r3(st.res_kg),
        externalJobRolls: st.ext_r,
        externalJobMeters: r3(st.ext_m),
        externalJobKg: r3(st.ext_kg),
        otherUnavailableRolls: st.other_r,
        otherUnavailableMeters: r3(st.other_m),
        otherUnavailableKg: r3(st.other_kg),
        soldRolls: st.sold_r,
        inactiveRolls: st.inact_r,
        totalPhysicalRolls: totalPhysical,
      },
      visibleUnderFilters: {
        rolls: st.vis_r,
        availableRolls: st.vis_avail_r,
        reservedRolls: st.vis_res_r,
      },
      hiddenReasons,
      hiddenReasonCodes,
      otherAuthorizedWarehouses: otherWh,
      history: {
        hasHistory,
        movementCount: mv.cnt,
        lastMovementAt: mv.last_at,
        lastMovementType: mv.last_type,
        lastMovementRefNo: mv.last_ref,
        lastRollActivityAt: st.last_roll_at,
      },
      colors: sortColors(mergedColors),
      exact: isExactMatch(qLower, [it.name, it.commercial_code, it.supplier_code, it.design_code, it.design_no, it.internal_code]),
    });
  }

  for (const node of treeOnlyNodes) {
    const isL2 = node.parent_id !== null;
    const itemName = isL2 ? String(node.parent_name ?? node.name) : node.name;
    const itemCode = isL2 ? String(node.code ?? node.name ?? '') : String(node.code ?? '');
    const hiddenReasons: string[] = [];
    const hiddenReasonCodes: HiddenReasonCode[] = [];
    const hide = (code: HiddenReasonCode, text: string) => { hiddenReasonCodes.push(code); hiddenReasons.push(text); };
    if (input.stage && node.fabric_stage && input.stage !== node.fabric_stage) {
      hide('STAGE_NOTE', `تنبيه: فلتر المرحلة الحالي هو «${stageAr(input.stage)}» بينما مرحلة الخامة «${stageAr(node.fabric_stage)}»`);
    }
    out.push({
      key: `cat:${node.id}`,
      source: 'CATEGORY_TREE',
      itemId: null,
      categoryNodeId: node.id,
      name: itemName,
      commercialCode: itemCode,
      internalCode: '',
      designCode: itemCode,
      stage: node.fabric_stage,
      season: null,
      status: 'DEFINED_NO_HISTORY',
      statusLabel: 'معرّفة دون رصيد سابق',
      message: ROLL_TAXONOMY_MESSAGES.DEFINED_NO_HISTORY,
      balance: {
        availableRolls: 0, availableMeters: 0, availableKg: 0,
        reservedRolls: 0, reservedMeters: 0, reservedKg: 0,
        externalJobRolls: 0, externalJobMeters: 0, externalJobKg: 0,
        otherUnavailableRolls: 0, otherUnavailableMeters: 0, otherUnavailableKg: 0,
        soldRolls: 0, inactiveRolls: 0, totalPhysicalRolls: 0,
      },
      visibleUnderFilters: { rolls: 0, availableRolls: 0, reservedRolls: 0 },
      hiddenReasons,
      hiddenReasonCodes,
      otherAuthorizedWarehouses: [],
      history: { hasHistory: false, movementCount: 0, lastMovementAt: null, lastMovementType: null, lastMovementRefNo: null, lastRollActivityAt: null },
      colors: sortColors(treeColorsByL2.get(node.id) ?? []),
      exact: isExactMatch(qLower, [itemName, itemCode, node.name, node.code]),
    });
  }

  out.sort((a, b) =>
    (b.exact ? 1 : 0) - (a.exact ? 1 : 0)
    || statusSortRank(a.status) - statusSortRank(b.status)
    || a.name.localeCompare(b.name, 'ar', { numeric: true, sensitivity: 'base' })
    || a.commercialCode.localeCompare(b.commercialCode, 'en', { numeric: true, sensitivity: 'base' }),
  );

  const totalMatched = out.length;
  const items = out.slice(0, limit).map(({ exact: _exact, ...rest }) => rest);

  return {
    query: rawSearch,
    totalMatched,
    truncated: totalMatched > limit,
    emptyMessage: totalMatched === 0 ? ROLL_TAXONOMY_MESSAGES.UNDEFINED : null,
    items,
  };
}
