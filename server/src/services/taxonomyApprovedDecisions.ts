/**
 * N-0235: مرجع مشترك لقرارات التصحيح المعتمدة وحماية الخامات غير المستهدفة.
 * - يقرأ قرارات التصحيح المعتمدة من `taxonomy_operations` (status = 'APPLIED' و summary->'approvedDecision').
 * - عند التراجع (`undoOperation`) تتحول العملية إلى 'UNDONE' فيُعاد فتح التعارض تلقائياً دون ترحيل إضافي.
 * - يمنع خدمات إعادة المزامنة/إصلاح الاستيراد من إعادة الأتواب المعتمدة إلى قيم الاستيراد القديمة.
 */
import { createHash } from 'node:crypto';

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export interface ApprovedDecisionRecord {
  operationId: string;
  itemId: string;
  approvedFingerprint: string;
  approvedRollIds: string[];
  decidedAt: string;
  decidedByUserId: string | null;
  reason: string;
  resolvedConflictKinds: string[];
  differsFromImportOriginal: boolean;
}

export interface ItemAuditFingerprintInput {
  itemId: string;
  itemName: string;
  itemCode: string;
  itemStage: string | null;
  rolls: Array<{ id: string; color_id: string | null; variant_id: string | null; status: string }>;
  variants: Array<{ id: string; color_id: string; is_active: boolean }>;
  treeNodes: Array<{ l3Id: string; l4Id: string; name: string; code: string; isActive: boolean }>;
  cartelaColors: Array<{ id: string; cartela_label_id: string; name_ar: string; color_code: string; fabric_color_id: string | null }>;
}

/** بصمة حتمية لحالة الخامة الكاملة لاكتشاف أي اختلاف جديد فعلي بعد اعتماد القرار. */
export function computeItemAuditFingerprint(input: ItemAuditFingerprintInput): string {
  const payload = {
    itemId: input.itemId,
    name: input.itemName.normalize('NFKC').trim().toLowerCase(),
    code: input.itemCode.normalize('NFKC').trim().toUpperCase(),
    stage: input.itemStage ?? null,
    rolls: input.rolls.map((r) => [String(r.id), r.color_id ?? '', r.variant_id ?? '', String(r.status ?? '')]).sort(),
    variants: input.variants.map((v) => [String(v.id), String(v.color_id), Boolean(v.is_active)]).sort(),
    tree: input.treeNodes.map((t) => [String(t.l3Id), String(t.l4Id), t.name.trim(), t.code.trim(), Boolean(t.isActive)]).sort(),
    cartelas: input.cartelaColors.map((c) => [
      String(c.id),
      String(c.cartela_label_id),
      String(c.name_ar ?? '').trim(),
      String(c.color_code ?? '').trim().toUpperCase(),
      c.fabric_color_id ?? '',
    ]).sort(),
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 32);
}

/** أحدث قرار تصحيح معتمد (`APPLIED`) لكل خامة ضمن الشركة. */
export async function getLatestApprovedDecisionsByItem(
  db: Db,
  companyId: string,
): Promise<Map<string, ApprovedDecisionRecord>> {
  const res = await db.query(
    `SELECT id, reason, user_id, created_at, summary
       FROM taxonomy_operations
      WHERE company_id = $1
        AND status = 'APPLIED'
        AND jsonb_typeof(summary) = 'object'
        AND summary ? 'approvedDecision'
      ORDER BY created_at DESC, id DESC`,
    [companyId],
  );
  const map = new Map<string, ApprovedDecisionRecord>();
  for (const row of res.rows) {
    const ad = row.summary?.approvedDecision;
    if (!ad || typeof ad !== 'object') continue;
    const itemId = String(ad.itemId ?? row.summary?.itemId ?? '').trim();
    if (!itemId || map.has(itemId)) continue;
    const approvedRollIds = Array.isArray(ad.approvedRollIds)
      ? ad.approvedRollIds.map((x: unknown) => String(x)).filter(Boolean)
      : [];
    map.set(itemId, {
      operationId: String(row.id),
      itemId,
      approvedFingerprint: String(ad.approvedFingerprint ?? ''),
      approvedRollIds,
      decidedAt: String(ad.decidedAt ?? (row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at ?? '')),
      decidedByUserId: ad.decidedByUserId ? String(ad.decidedByUserId) : (row.user_id ? String(row.user_id) : null),
      reason: String(ad.reason ?? row.reason ?? ''),
      resolvedConflictKinds: Array.isArray(ad.resolvedConflictKinds)
        ? ad.resolvedConflictKinds.map((x: unknown) => String(x))
        : [],
      differsFromImportOriginal: Boolean(ad.differsFromImportOriginal),
    });
  }
  return map;
}

/** مجموعة معرّفات الأتواب المشمولة بقرارات تصحيح معتمدة (`APPLIED`) لمنع إرجاعها لقيم الاستيراد القديمة. */
export async function getApprovedCorrectionRollIds(
  db: Db,
  companyId: string,
): Promise<Set<string>> {
  const byItem = await getLatestApprovedDecisionsByItem(db, companyId);
  const out = new Set<string>();
  for (const d of byItem.values()) {
    for (const rid of d.approvedRollIds) out.add(rid);
  }
  return out;
}

/** بصمة سريعة لكل السجلات غير المستهدفة للتحقق قبل وبعد التنفيذ من عدم المساس بها. */
export async function snapshotNonTargetState(
  db: Db,
  companyId: string,
  targetItemId: string,
  watchedColorIds: string[],
): Promise<{
  otherRollsHash: string;
  otherCartelasHash: string;
  watchedColorsHash: string;
}> {
  const uniqColors = [...new Set(watchedColorIds.filter(Boolean))].sort();
  const rHash = await db.query(
    `SELECT count(*)::text AS cnt,
            COALESCE(md5(string_agg(id::text || ':' || COALESCE(item_id::text,'') || ':' || COALESCE(color_id::text,'') || ':' || COALESCE(variant_id::text,''), '|' ORDER BY id)), '') AS h
       FROM fabric_rolls
      WHERE company_id = $1 AND item_id <> $2`,
    [companyId, targetItemId],
  );
  const cHash = await db.query(
    `SELECT count(*)::text AS cnt,
            COALESCE(md5(string_agg(c.id::text || ':' || COALESCE(c.name_ar,'') || ':' || COALESCE(c.color_code,'') || ':' || COALESCE(c.barcode_code,'') || ':' || COALESCE(c.fabric_color_id::text,''), '|' ORDER BY c.id)), '') AS h
       FROM cartela_label_colors c
       LEFT JOIN cartela_labels cl ON cl.id = c.cartela_label_id
      WHERE c.company_id = $1 AND cl.fabric_item_id IS DISTINCT FROM $2`,
    [companyId, targetItemId],
  );
  let watchedColorsHash = '0:';
  if (uniqColors.length > 0) {
    const fcHash = await db.query(
      `SELECT count(*)::text AS cnt,
              COALESCE(md5(string_agg(id::text || ':' || COALESCE(name_ar,'') || ':' || COALESCE(name_tr,'') || ':' || COALESCE(color_code,'') || ':' || COALESCE(supplier_color_code,'') || ':' || COALESCE(is_active::text,''), '|' ORDER BY id)), '') AS h
         FROM fabric_colors
        WHERE id = ANY($1::uuid[])`,
      [uniqColors],
    );
    watchedColorsHash = `${fcHash.rows[0]?.cnt ?? '0'}:${fcHash.rows[0]?.h ?? ''}`;
  }
  return {
    otherRollsHash: `${rHash.rows[0]?.cnt ?? '0'}:${rHash.rows[0]?.h ?? ''}`,
    otherCartelasHash: `${cHash.rows[0]?.cnt ?? '0'}:${cHash.rows[0]?.h ?? ''}`,
    watchedColorsHash,
  };
}
