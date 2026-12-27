/**
 * أداة ترجيع السجلين المشتركين اللذين غُيّر اسمهما بتاريخ 2026-12-22:
 *   - b7c7e609-c036-484a-8f40-6372521aa9b3 -> بيج V1
 *   - f4609ea8-c664-48fa-ac1c-61ea6b0d86a8 -> لبني V2
 *
 * الضوابط:
 *   - الافتراضي معاينة فقط داخل BEGIN READ ONLY (بلا أي كتابة).
 *   - كل خامة لوحدها عبر retargetItemColors (itemIds بعنصر واحد) لتأخذ سجلاً معزولاً.
 *   - ممنوع تعديل السجلين أو أي سجل مشترك.
 *   - ألوان الكارتيلات: تصحيح الربط (fabric_color_id) فقط، بلا تغيير الاسم أو الكود أو الباركود.
 *   - التنفيذ يتطلب: --apply و --approval "<نص موافقة بشير>" و --fingerprint "<بصمة المعاينة>".
 *   - معاملة واحدة مع تحقق داخلي شامل قبل COMMIT (أي اختلاف يلغي العملية بالكامل).
 *
 * الاستخدام:
 *   DATABASE_URL=... tsx server/src/cli/restoreRenamedSharedColors.ts --company <uuid> [--out report.json]
 *   DATABASE_URL=... tsx server/src/cli/restoreRenamedSharedColors.ts --company <uuid> --apply --approval "..." --fingerprint "..." [--out report.json]
 */
import { createHash, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import pg from 'pg';
import {
  findItemTreeMatch,
  loadManualColorOpsMap,
  MANUAL_TAXONOMY_OP_TYPES,
  resolveEffectiveManualCorrection,
  type ManualCorrectionInfo,
} from '../services/cartelaBulkColorService.js';
import { retargetItemColors } from '../services/syncCategoryToMasterData.js';
import { normCode, normText } from '../services/fabricImportAuditCore.js';

export interface RestoreTargetSpec {
  colorId: string;
  targetName: string;
  targetCode: string;
  incidentAt?: string | null;
}

export const DEFAULT_RENAMED_SHARED_COLOR_TARGETS: RestoreTargetSpec[] = [
  {
    colorId: 'b7c7e609-c036-484a-8f40-6372521aa9b3',
    targetName: 'بيج',
    targetCode: 'V1',
    incidentAt: '2026-12-22T09:40:35.930105+00:00',
  },
  {
    colorId: 'f4609ea8-c664-48fa-ac1c-61ea6b0d86a8',
    targetName: 'لبني',
    targetCode: 'V2',
    incidentAt: '2026-12-22T09:38:37.761047+00:00',
  },
];

export const DEFAULT_EGYPT_COMPANY_ID = '523a8dde-e656-48fd-b968-7e8e7c5d7015';

type DbLike = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }>;
};

const keyOf = (name: string, code: string) => `${normText(name)}|${normCode(code)}`;

export interface PostIncidentBlockedRoll {
  id: string;
  barcode: string;
  createdAt: string;
  origName: string;
  origCode: string;
}

export interface RestoreEntry {
  status: 'ELIGIBLE' | 'NEEDS_DECISION' | 'EXCLUDED';
  includedByFlag?: boolean;
  excludedByFlag?: boolean;
  colorId: string;
  currentColorName: string;
  currentColorCode: string;
  targetName: string;
  targetCode: string;
  itemId: string;
  itemName: string;
  designCode: string;
  stage: 'RAW' | 'FINISHED' | null;
  rollCount: number;
  meters: number;
  kg: number;
  reservedCount: number;
  soldCount: number;
  activeVariantCount: number;
  cartelaColorCount: number;
  rollIds: string[];
  cartelaColorIds: string[];
  postIncidentBlockedRolls?: PostIncidentBlockedRoll[];
  treeColors: string[];
  originalColors: string[];
  cartelaColors: string[];
  reason: string;
}

export interface RestorePlanResult {
  companyId: string;
  fingerprint: string;
  includePairs: string[];
  excludePairs: string[];
  targets: RestoreTargetSpec[];
  eligible: RestoreEntry[];
  needsDecision: RestoreEntry[];
  excluded: RestoreEntry[];
  totals: {
    totalPairs: number;
    eligibleItems: number;
    eligibleRolls: number;
    needsDecisionItems: number;
    needsDecisionRolls: number;
    excludedItems: number;
    excludedRolls: number;
  };
}

export function computeRestorePreviewFingerprint(
  companyId: string,
  eligible: RestoreEntry[],
  includePairs: string[] = [],
  excludePairs: string[] = [],
): string {
  const payload = {
    version: 3,
    companyId,
    includePairs: [...new Set(includePairs.map((s) => s.trim().toLowerCase()).filter(Boolean))].sort(),
    excludePairs: [...new Set(excludePairs.map((s) => s.trim().toLowerCase()).filter(Boolean))].sort(),
    eligible: [...eligible]
      .sort((a, b) => a.colorId.localeCompare(b.colorId) || a.itemId.localeCompare(b.itemId))
      .map((e) => ({
        colorId: e.colorId,
        itemId: e.itemId,
        targetName: e.targetName,
        targetCode: e.targetCode,
        includedByFlag: Boolean(e.includedByFlag),
        rollIds: [...e.rollIds].sort(),
        cartelaColorIds: [...e.cartelaColorIds].sort(),
      })),
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export async function planRenamedSharedColorsRestore(
  db: DbLike,
  companyId: string,
  targets: RestoreTargetSpec[] = DEFAULT_RENAMED_SHARED_COLOR_TARGETS,
  options: { includePairs?: string[]; excludePairs?: string[] } = {},
): Promise<RestorePlanResult> {
  const includeSet = new Set((options.includePairs ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean));
  const excludeSet = new Set((options.excludePairs ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean));
  for (const pk of includeSet) {
    if (excludeSet.has(pk)) {
      throw new Error(`تعارض في الخيارات: الزوج ${pk} موجود في --include و --exclude معاً`);
    }
  }
  const targetIds = targets.map((t) => t.colorId);
  const colorsRes = await db.query(
    `SELECT id, name_ar, name_tr, color_code, is_active, company_id
       FROM fabric_colors
      WHERE id = ANY($1::uuid[])`,
    [targetIds],
  );
  const colorById = new Map<string, any>(colorsRes.rows.map((r) => [String(r.id), r]));

  const pairsRes = await db.query(
    `SELECT DISTINCT u.color_id, u.item_id, fi.name AS item_name,
            COALESCE(NULLIF(fi.supplier_code, ''), fi.internal_code, '') AS design_code,
            fi.fabric_stage
       FROM (
         SELECT color_id, item_id FROM fabric_rolls WHERE company_id = $1 AND color_id = ANY($2::uuid[])
         UNION
         SELECT color_id, item_id FROM fabric_item_variants WHERE company_id = $1 AND color_id = ANY($2::uuid[]) AND is_active = true
         UNION
         SELECT cc.fabric_color_id AS color_id, cl.fabric_item_id AS item_id
           FROM cartela_label_colors cc
           JOIN cartela_labels cl ON cl.id = cc.cartela_label_id AND cl.company_id = cc.company_id
          WHERE cc.company_id = $1 AND cc.fabric_color_id = ANY($2::uuid[]) AND cl.fabric_item_id IS NOT NULL
       ) u
       JOIN fabric_items fi ON fi.id = u.item_id AND fi.company_id = $1
      ORDER BY u.color_id, fi.name`,
    [companyId, targetIds],
  );

  const manualTypes = [...MANUAL_TAXONOMY_OP_TYPES];
  const eligible: RestoreEntry[] = [];
  const needsDecision: RestoreEntry[] = [];
  const excluded: RestoreEntry[] = [];

  for (const pair of pairsRes.rows) {
    const colorId = String(pair.color_id);
    const itemId = String(pair.item_id);
    const spec = targets.find((t) => t.colorId === colorId);
    const curColor = colorById.get(colorId);
    if (!spec || !curColor) continue;

    const curName = String(curColor.name_ar || curColor.name_tr || '').trim();
    const curCode = String(curColor.color_code ?? '').trim();
    const stage = (pair.fabric_stage === 'RAW' || pair.fabric_stage === 'FINISHED') ? pair.fabric_stage : null;
    const itemName = String(pair.item_name ?? '').trim();
    const designCode = String(pair.design_code ?? '').trim();

    // Load rolls of (item, color)
    const rollsRes = await db.query(
      `SELECT r.id, r.barcode, r.length_m, r.entry_basis, r.status, r.created_at,
              COALESCE(
                NULLIF(btrim(ir.raw_data->>'colorName'), ''),
                NULLIF(btrim(ir.normalized_data->>'color_name'), ''),
                NULLIF(btrim(ir.raw_data->>'color_name'), ''),
                NULLIF(btrim(ir.normalized_data->>'colorName'), ''),
                ''
              ) AS orig_name,
              COALESCE(
                NULLIF(btrim(ir.raw_data->>'colorCode'), ''),
                NULLIF(btrim(ir.normalized_data->>'color_code'), ''),
                NULLIF(btrim(ir.raw_data->>'color_code'), ''),
                NULLIF(btrim(ir.normalized_data->>'colorCode'), ''),
                ''
              ) AS orig_code
         FROM fabric_rolls r
         LEFT JOIN LATERAL (
           SELECT raw_data, normalized_data
             FROM purchase_import_rows pir
            WHERE pir.company_id = r.company_id AND pir.created_roll_id = r.id
            ORDER BY pir.created_at DESC LIMIT 1
         ) ir ON true
        WHERE r.company_id = $1 AND r.item_id = $2 AND r.color_id = $3
        ORDER BY r.id`,
      [companyId, itemId, colorId],
    );
    const rolls = rollsRes.rows;
    const rollIds = rolls.map((r) => String(r.id));
    let meters = 0;
    let kg = 0;
    let reservedCount = 0;
    let soldCount = 0;
    const origSet = new Set<string>();
    for (const r of rolls) {
      const q = Number(r.length_m) || 0;
      if (r.entry_basis === 'WEIGHT') kg += q; else meters += q;
      if (r.status === 'RESERVED') reservedCount += 1;
      if (r.status === 'SOLD') soldCount += 1;
      const lbl = `${String(r.orig_name ?? '').trim()} ${String(r.orig_code ?? '').trim()}`.trim();
      if (lbl) origSet.add(lbl);
    }

    const varRes = await db.query(
      `SELECT count(*)::int AS cnt FROM fabric_item_variants
        WHERE company_id = $1 AND item_id = $2 AND color_id = $3 AND is_active = true`,
      [companyId, itemId, colorId],
    );
    const activeVariantCount = Number(varRes.rows[0]?.cnt ?? 0);

    const ccRes = await db.query(
      `SELECT cc.id, cl.serial_no, cc.name_ar, cc.color_code, cc.barcode_code
         FROM cartela_label_colors cc
         JOIN cartela_labels cl ON cl.id = cc.cartela_label_id AND cl.company_id = cc.company_id
        WHERE cc.company_id = $1 AND cl.fabric_item_id = $2 AND cc.fabric_color_id = $3
        ORDER BY cl.serial_no, cc.color_no`,
      [companyId, itemId, colorId],
    );
    const cartelaColorIds = ccRes.rows.map((c) => String(c.id));
    const cartelaColors = ccRes.rows.map((c) => `${c.serial_no}: ${c.name_ar} ${c.color_code} (${c.barcode_code})`);

    // Load active tree nodes for item
    const treeMatch = await findItemTreeMatch(db as never, companyId, itemName, designCode, stage);
    const treeNodesRes = treeMatch.level2Id
      ? await db.query(
          `SELECT c3.name AS cname, c4.code AS ccode
             FROM fabric_categories c3
             JOIN fabric_categories c4 ON c4.parent_id = c3.id AND c4.company_id = c3.company_id
            WHERE c3.company_id = $1 AND c3.parent_id = $2
              AND c3.is_active = true AND c4.is_active = true
              AND ($3::text IS NULL OR c3.fabric_stage IS NULL OR c3.fabric_stage = $3::text)
              AND ($3::text IS NULL OR c4.fabric_stage IS NULL OR c4.fabric_stage = $3::text)`,
          [companyId, treeMatch.level2Id, stage],
        )
      : { rows: [] as any[] };
    const treeKeys = new Set<string>();
    const treeColors: string[] = [];
    const sameCodeOtherNames: string[] = [];
    for (const tn of treeNodesRes.rows) {
      const n = String(tn.cname ?? '').trim();
      const c = String(tn.ccode ?? '').trim();
      if (!n && !c) continue;
      treeKeys.add(keyOf(n, c));
      treeColors.push(`${n} ${c}`.trim());
      if (normCode(c) === normCode(spec.targetCode) && normText(n) !== normText(spec.targetName)) {
        sameCodeOtherNames.push(`${n} ${c}`.trim());
      }
    }

    const targetKey = keyOf(spec.targetName, spec.targetCode);
    const hasOldInTree = treeKeys.has(targetKey);

    // Check manual ops strictly AFTER the rename incident using shared loadManualColorOpsMap + resolveEffectiveManualCorrection
    const incidentAt = spec.incidentAt ?? null;
    const incidentMs = incidentAt ? Date.parse(incidentAt) : NaN;
    const [mRollsRes, mColorsMap] = await Promise.all([
      rollIds.length > 0
        ? db.query(
            `SELECT DISTINCT ON (tor.roll_id, o.op_type)
                    tor.roll_id::text AS roll_id, o.id::text AS op_id, o.op_type,
                    o.created_at::text AS created_at, COALESCE(o.reason, '') AS reason,
                    COALESCE(NULLIF(btrim(u.full_name), ''), u.username, '') AS user_name,
                    tor.after_color_id::text AS after_color_id
               FROM taxonomy_operation_rolls tor
               JOIN taxonomy_operations o ON o.id = tor.operation_id
               JOIN fabric_rolls r ON r.id = tor.roll_id AND r.company_id = o.company_id
               LEFT JOIN users u ON u.id = o.user_id
              WHERE o.company_id = $1 AND o.status = 'APPLIED'
                AND o.op_type = ANY($2::text[]) AND tor.roll_id = ANY($3::uuid[])
                AND o.created_at >= r.created_at
                AND (
                  o.op_type NOT IN ('IMPORT_AUDIT_BULK_CORRECTION', 'BULK_COLOR_CORRECTION')
                  OR tor.after_color_id = r.color_id
                )
                ${incidentAt ? 'AND o.created_at > $4::timestamptz' : ''}
              ORDER BY tor.roll_id, o.op_type, o.created_at DESC`,
            incidentAt ? [companyId, manualTypes, rollIds, incidentAt] : [companyId, manualTypes, rollIds],
          )
        : Promise.resolve({ rows: [] as any[] }),
      loadManualColorOpsMap(db as never, companyId, [colorId], incidentAt),
    ]);

    const colorCandidates: ManualCorrectionInfo[] = mColorsMap.get(colorId) ?? [];
    const rollCandMap = new Map<string, ManualCorrectionInfo[]>();
    for (const mr of mRollsRes.rows) {
      if (Number.isFinite(incidentMs) && Date.parse(String(mr.created_at)) <= incidentMs) continue;
      const list = rollCandMap.get(String(mr.roll_id)) ?? [];
      list.push({ opId: mr.op_id, opType: mr.op_type, at: mr.created_at, userName: mr.user_name, reason: mr.reason, afterColorId: mr.after_color_id });
      rollCandMap.set(String(mr.roll_id), list);
    }

    let manualHit: ManualCorrectionInfo | null = null;
    for (const r of rolls) {
      const rawOn = String(r.orig_name ?? '').trim();
      const rawOc = String(r.orig_code ?? '').trim();
      const cand = resolveEffectiveManualCorrection({
        candidates: [...(rollCandMap.get(String(r.id)) ?? []), ...colorCandidates],
        origName: rawOn || spec.targetName,
        origCode: rawOc || spec.targetCode,
        curName,
        curCode,
        curColorId: colorId,
        hasImportOrigin: Boolean(rawOn || rawOc),
        treeKeys,
      });
      if (cand && !cand.displayOnly && (!manualHit || cand.at > manualHit.at)) manualHit = cand;
    }
    if (!rolls.length) {
      const cand = resolveEffectiveManualCorrection({
        candidates: colorCandidates,
        origName: spec.targetName,
        origCode: spec.targetCode,
        curName,
        curCode,
        curColorId: colorId,
        treeKeys,
      });
      if (cand && !cand.displayOnly) manualHit = cand;
    }

    // Check rolls created strictly AFTER incidentAt: allowed ONLY if imported origin matches target
    const postIncidentBlockedRolls: PostIncidentBlockedRoll[] = [];
    if (Number.isFinite(incidentMs)) {
      for (const r of rolls) {
        if (Date.parse(String(r.created_at)) <= incidentMs) continue;
        const oName = String(r.orig_name ?? '').trim();
        const oCode = String(r.orig_code ?? '').trim();
        const origMatchesTarget = Boolean(
          oName
          && oCode
          && normText(oName) === normText(spec.targetName)
          && normCode(oCode) === normCode(spec.targetCode),
        );
        if (!origMatchesTarget) {
          postIncidentBlockedRolls.push({
            id: String(r.id),
            barcode: String(r.barcode ?? ''),
            createdAt: String(r.created_at),
            origName: oName,
            origCode: oCode,
          });
        }
      }
    }

    // Eligibility checks
    const reasons: string[] = [];
    const pairKey = `${colorId}:${itemId}`.toLowerCase();
    const isExcludedByFlag = excludeSet.has(pairKey);
    const dupCodeReason = sameCodeOtherNames.length > 0
      ? `الشجرة تحوي لوناً آخر بنفس الكود ${spec.targetCode}: ${[...new Set(sameCodeOtherNames)].join('، ')}`
      : null;
    if (!hasOldInTree) reasons.push(`الشجرة لا تحوي «${spec.targetName} ${spec.targetCode}»`);
    if (dupCodeReason) reasons.push(dupCodeReason);
    if (manualHit) reasons.push(`تصحيح يدوي لاحق: ${manualHit.opType} (${String(manualHit.at).slice(0, 10)} — ${manualHit.userName || 'مستخدم'})`);
    if (postIncidentBlockedRolls.length > 0) {
      const listStr = postIncidentBlockedRolls
        .map((x) => `${x.barcode} (${`${x.origName} ${x.origCode}`.trim() || 'بلا أصل'})`)
        .join('، ');
      reasons.push(`أتواب أُنشئت بعد الحادثة (${postIncidentBlockedRolls.length}) بلا أصل مطابق للهدف «${spec.targetName} ${spec.targetCode}»: ${listStr}`);
    }

    const canIncludeByFlag = Boolean(
      !isExcludedByFlag
      && includeSet.has(pairKey)
      && hasOldInTree
      && dupCodeReason
      && !manualHit
      && postIncidentBlockedRolls.length === 0,
    );

    const isEligible = !isExcludedByFlag && (reasons.length === 0 || canIncludeByFlag);
    const status: RestoreEntry['status'] = isExcludedByFlag ? 'EXCLUDED' : isEligible ? 'ELIGIBLE' : 'NEEDS_DECISION';
    const entry: RestoreEntry = {
      status,
      includedByFlag: canIncludeByFlag || undefined,
      excludedByFlag: isExcludedByFlag || undefined,
      colorId,
      currentColorName: curName,
      currentColorCode: curCode,
      targetName: spec.targetName,
      targetCode: spec.targetCode,
      itemId,
      itemName,
      designCode,
      stage,
      rollCount: rolls.length,
      meters: Math.round(meters * 1000) / 1000,
      kg: Math.round(kg * 1000) / 1000,
      reservedCount,
      soldCount,
      activeVariantCount,
      cartelaColorCount: cartelaColorIds.length,
      rollIds,
      cartelaColorIds,
      postIncidentBlockedRolls: postIncidentBlockedRolls.length ? postIncidentBlockedRolls : undefined,
      treeColors: [...new Set(treeColors)],
      originalColors: [...origSet],
      cartelaColors,
      reason: isExcludedByFlag
        ? `مستثنى بقرار${reasons.length ? ` — ${reasons.join(' · ')}` : ''}`
        : reasons.length === 0
          ? `مؤهلة: الشجرة تحوي «${spec.targetName} ${spec.targetCode}» بلا تكرار كود وبلا تصحيح يدوي لاحق`
          : canIncludeByFlag
            ? `مُدرَجة عبر --include (المانع الوحيد: ${dupCodeReason})`
            : reasons.join(' · '),
    };

    if (entry.status === 'EXCLUDED') excluded.push(entry);
    else if (entry.status === 'ELIGIBLE') eligible.push(entry);
    else needsDecision.push(entry);
  }

  const normalizedIncludes = [...includeSet].sort();
  const normalizedExcludes = [...excludeSet].sort();
  const fingerprint = computeRestorePreviewFingerprint(companyId, eligible, normalizedIncludes, normalizedExcludes);
  return {
    companyId,
    fingerprint,
    includePairs: normalizedIncludes,
    excludePairs: normalizedExcludes,
    targets,
    eligible,
    needsDecision,
    excluded,
    totals: {
      totalPairs: eligible.length + needsDecision.length + excluded.length,
      eligibleItems: eligible.length,
      eligibleRolls: eligible.reduce((s, e) => s + e.rollCount, 0),
      needsDecisionItems: needsDecision.length,
      needsDecisionRolls: needsDecision.reduce((s, e) => s + e.rollCount, 0),
      excludedItems: excluded.length,
      excludedRolls: excluded.reduce((s, e) => s + e.rollCount, 0),
    },
  };
}

async function captureIntegritySnapshot(db: DbLike, companyId: string, targetIds: string[]) {
  const [rollsRes, colorsRes, ccRes, resvRes, catRes, itemRes] = await Promise.all([
    db.query(
      `SELECT id, barcode, item_id, color_id, status, warehouse_id,
              length_m::text AS length_m,
              actual_weight_kg::text AS actual_weight_kg,
              calculated_weight_kg::text AS calculated_weight_kg,
              entry_basis,
              unit_cost::text AS unit_cost,
              currency_code
         FROM fabric_rolls
        WHERE company_id = $1
        ORDER BY id`,
      [companyId],
    ),
    db.query(
      `SELECT id, name_ar, name_tr, color_code, is_active, updated_at::text AS updated_at
         FROM fabric_colors
        WHERE id = ANY($1::uuid[])
        ORDER BY id`,
      [targetIds],
    ),
    db.query(
      `SELECT id, cartela_label_id, name_ar, color_code, barcode_code, fabric_color_id
         FROM cartela_label_colors
        WHERE company_id = $1
        ORDER BY id`,
      [companyId],
    ),
    db.query(
      `SELECT srr.roll_id::text AS roll_id, srr.reservation_id::text AS reservation_id
         FROM stock_reservation_rolls srr
         JOIN fabric_rolls r ON r.id = srr.roll_id
        WHERE r.company_id = $1
        ORDER BY srr.reservation_id, srr.roll_id`,
      [companyId],
    ),
    db.query(
      `SELECT id, parent_id, name, code, is_active, fabric_stage
         FROM fabric_categories
        WHERE company_id = $1
        ORDER BY id`,
      [companyId],
    ),
    db.query(
      `SELECT id, name, internal_code, supplier_code, design_code, design_no, fabric_stage
         FROM fabric_items
        WHERE company_id = $1
        ORDER BY id`,
      [companyId],
    ),
  ]);
  return {
    rolls: rollsRes.rows,
    colors: colorsRes.rows,
    cartelaColors: ccRes.rows,
    reservations: resvRes.rows,
    categories: catRes.rows,
    items: itemRes.rows,
  };
}

export interface RestoreApplyResult {
  fingerprint: string;
  appliedCount: number;
  appliedRolls: number;
  appliedOperations: Array<{ itemId: string; colorId: string; targetName: string; targetCode: string; operationIds: string[]; detachedRolls: number; cartelaColorsUpdated: number }>;
  verified: {
    rollsTotal: number;
    rollsMoved: number;
    immutableFieldsMatch: boolean;
    reservationsMatch: boolean;
    unlistedItemsUntouched: boolean;
    sharedColorsUntouched: boolean;
    cartelaTextAndBarcodesUntouched: boolean;
    categoriesUntouched: boolean;
    itemsUntouched: boolean;
  };
}

export async function applyRenamedSharedColorsRestore(
  client: pg.PoolClient,
  input: {
    companyId: string;
    approval: string;
    expectedFingerprint: string;
    userId?: string | null;
    targets?: RestoreTargetSpec[];
    includePairs?: string[];
    excludePairs?: string[];
  },
): Promise<RestoreApplyResult> {
  const approval = String(input.approval ?? '').trim();
  if (approval.length < 5) {
    throw new Error('نص موافقة بشير (--approval) مطلوب ويجب ألا يقل عن 5 أحرف');
  }
  const expectedFp = String(input.expectedFingerprint ?? '').trim();
  if (!expectedFp) {
    throw new Error('بصمة المعاينة (--fingerprint) مطلوبة للتنفيذ');
  }

  const targets = input.targets ?? DEFAULT_RENAMED_SHARED_COLOR_TARGETS;
  const targetIds = targets.map((t) => t.colorId);

  await client.query('BEGIN');
  try {
    const plan = await planRenamedSharedColorsRestore(client, input.companyId, targets, {
      includePairs: input.includePairs,
      excludePairs: input.excludePairs,
    });
    if (plan.fingerprint !== expectedFp) {
      throw new Error(`اختلاف بصمة المعاينة! المتوقعة=${expectedFp} الحالية=${plan.fingerprint} — أُلغي التنفيذ`);
    }
    if (plan.eligible.length === 0) {
      await client.query('COMMIT');
      return {
        fingerprint: plan.fingerprint,
        appliedCount: 0,
        appliedRolls: 0,
        appliedOperations: [],
        verified: {
          rollsTotal: 0,
          rollsMoved: 0,
          immutableFieldsMatch: true,
          reservationsMatch: true,
          unlistedItemsUntouched: true,
          sharedColorsUntouched: true,
          cartelaTextAndBarcodesUntouched: true,
          categoriesUntouched: true,
          itemsUntouched: true,
        },
      };
    }

    const before = await captureIntegritySnapshot(client, input.companyId, targetIds);
    const runKey = `restore-renamed-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const appliedOperations: RestoreApplyResult['appliedOperations'] = [];
    const allowedMoves = new Set(plan.eligible.map((e) => `${e.itemId}|${e.colorId}`));
    const allowedCartelaRelinks = new Set(plan.eligible.flatMap((e) => e.cartelaColorIds));

    for (const entry of plan.eligible) {
      const rt = await retargetItemColors(
        client,
        input.companyId,
        [entry.itemId],
        [entry.colorId],
        { name: entry.targetName, code: entry.targetCode },
        `ترجيع لون مشترك (موافقة: ${approval})`,
        {
          preserveBarcodes: true,
          updateCartelaText: false,
          userId: input.userId ?? null,
          requestKey: `${runKey}:${entry.itemId}:${entry.colorId}`,
          deactivateEmptySourceVariants: true,
          forceIsolate: true,
        },
      );
      appliedOperations.push({
        itemId: entry.itemId,
        colorId: entry.colorId,
        targetName: entry.targetName,
        targetCode: entry.targetCode,
        operationIds: rt.operationIds,
        detachedRolls: rt.detached,
        cartelaColorsUpdated: rt.cartelaColors,
      });
    }

    // Internal post-apply verification before COMMIT
    const after = await captureIntegritySnapshot(client, input.companyId, targetIds);
    if (before.rolls.length !== after.rolls.length) {
      throw new Error(`تحقق فشل: تغيّر عدد الأتواب (${before.rolls.length} -> ${after.rolls.length})`);
    }
    const beforeRollById = new Map(before.rolls.map((r) => [String(r.id), r]));
    let rollsMoved = 0;
    for (const ar of after.rolls) {
      const br = beforeRollById.get(String(ar.id));
      if (!br) throw new Error(`تحقق فشل: توب مفقود ${ar.id}`);
      if (
        br.barcode !== ar.barcode
        || br.item_id !== ar.item_id
        || br.status !== ar.status
        || br.warehouse_id !== ar.warehouse_id
        || br.length_m !== ar.length_m
        || br.actual_weight_kg !== ar.actual_weight_kg
        || br.calculated_weight_kg !== ar.calculated_weight_kg
        || br.entry_basis !== ar.entry_basis
        || br.unit_cost !== ar.unit_cost
        || br.currency_code !== ar.currency_code
      ) {
        throw new Error(`تحقق فشل: تغيّرت بيانات غير مسموحة في التوب ${ar.barcode}`);
      }
      if (br.color_id !== ar.color_id) {
        if (!allowedMoves.has(`${ar.item_id}|${br.color_id}`)) {
          throw new Error(`تحقق فشل: نُقل توب لخامة غير مدرجة ${ar.barcode} (${ar.item_id})`);
        }
        rollsMoved += 1;
      }
    }
    if (rollsMoved !== plan.totals.eligibleRolls) {
      throw new Error(`تحقق فشل: نُقل ${rollsMoved} توب بينما المخطط ${plan.totals.eligibleRolls}`);
    }

    if (JSON.stringify(before.reservations) !== JSON.stringify(after.reservations)) {
      throw new Error('تحقق فشل: تغيّرت سجلات الحجوزات');
    }

    if (JSON.stringify(before.colors) !== JSON.stringify(after.colors)) {
      throw new Error('تحقق فشل: تغيّر أحد السجلين المشتركين في fabric_colors');
    }

    if (JSON.stringify(before.categories) !== JSON.stringify(after.categories)) {
      throw new Error('تحقق فشل: تغيّرت عقد الشجرة (fabric_categories) أثناء الترجيع');
    }

    if (JSON.stringify(before.items) !== JSON.stringify(after.items)) {
      throw new Error('تحقق فشل: تغيّرت بيانات الخامات أو الأكواد أو الدسانات (fabric_items) أثناء الترجيع');
    }

    const beforeCcById = new Map(before.cartelaColors.map((c) => [String(c.id), c]));
    for (const ac of after.cartelaColors) {
      const bc = beforeCcById.get(String(ac.id));
      if (!bc) throw new Error(`تحقق فشل: لون كارتيلة جديد غير متوقع ${ac.id}`);
      if (bc.name_ar !== ac.name_ar || bc.color_code !== ac.color_code || bc.barcode_code !== ac.barcode_code) {
        throw new Error(`تحقق فشل: تغيّر اسم/كود/باركود لون الكارتيلة ${ac.barcode_code}`);
      }
      if (bc.fabric_color_id !== ac.fabric_color_id && !allowedCartelaRelinks.has(String(ac.id))) {
        throw new Error(`تحقق فشل: تغيّر ربط لون كارتيلة غير مدرج ${ac.barcode_code}`);
      }
    }

    await client.query('COMMIT');
    return {
      fingerprint: plan.fingerprint,
      appliedCount: appliedOperations.length,
      appliedRolls: rollsMoved,
      appliedOperations,
      verified: {
        rollsTotal: after.rolls.length,
        rollsMoved,
        immutableFieldsMatch: true,
        reservationsMatch: true,
        unlistedItemsUntouched: true,
        sharedColorsUntouched: true,
        cartelaTextAndBarcodesUntouched: true,
        categoriesUntouched: true,
        itemsUntouched: true,
      },
    };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  }
}

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const args = (n: string) => {
  const out: string[] = [];
  for (let i = 0; i < process.argv.length; i += 1) {
    if (process.argv[i] === `--${n}` && process.argv[i + 1]) out.push(process.argv[i + 1]);
  }
  return out;
};
const flag = (n: string) => process.argv.includes(`--${n}`);

async function main() {
  const url = process.env.DATABASE_URL;
  const companyId = arg('company') || DEFAULT_EGYPT_COMPANY_ID;
  const out = arg('out');
  const apply = flag('apply');
  const includePairs = args('include');
  const excludePairs = args('exclude');
  if (!url) throw new Error('DATABASE_URL مطلوب');

  const pool = new pg.Pool({ connectionString: url, max: 2 });
  const client = await pool.connect();
  try {
    if (!apply) {
      await client.query('BEGIN READ ONLY');
      try {
        const plan = await planRenamedSharedColorsRestore(client, companyId, DEFAULT_RENAMED_SHARED_COLOR_TARGETS, {
          includePairs,
          excludePairs,
        });
        await client.query('ROLLBACK');
        const payload = { mode: 'preview', ...plan };
        if (out) await writeFile(out, JSON.stringify(payload, null, 2), 'utf8');
        console.log(JSON.stringify({
          mode: 'preview',
          companyId,
          includePairs: plan.includePairs,
          excludePairs: plan.excludePairs,
          fingerprint: plan.fingerprint,
          totals: plan.totals,
          ...(out ? { out } : {}),
        }, null, 2));
      } catch (e) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw e;
      }
      return;
    }

    const approval = arg('approval') ?? '';
    const fingerprint = arg('fingerprint') ?? '';
    const result = await applyRenamedSharedColorsRestore(client, {
      companyId,
      approval,
      expectedFingerprint: fingerprint,
      userId: arg('user-id') ?? null,
      includePairs,
      excludePairs,
    });
    const payload = { mode: 'apply', ...result };
    if (out) await writeFile(out, JSON.stringify(payload, null, 2), 'utf8');
    console.log(JSON.stringify(payload, null, 2));
  } finally {
    client.release();
    await pool.end();
  }
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
