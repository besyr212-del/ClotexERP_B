import type { PoolClient } from 'pg';

type Db = Pick<PoolClient, 'query'>;

/**
 * أصول الرولات (seed ← id): عبر المصنعية الخارجية (كل بند إرسال ساهم في الراجع) وعبر القص من رول أصلي.
 * المعاملان: $1 الشركة، $2 الرولات. يُستخدم بصيغة `WITH RECURSIVE ${ROLL_ANCESTORS_CTE} SELECT ...`.
 */
export const ROLL_ANCESTORS_CTE = `ancestors(seed,id) AS (
  SELECT r,r FROM unnest($2::uuid[]) r
  UNION SELECT a.seed,p.parent_id FROM ancestors a CROSS JOIN LATERAL (
    SELECT q.source_roll_id AS parent_id FROM external_job_return_sources q WHERE q.company_id=$1 AND q.result_roll_id=a.id
    UNION ALL SELECT f.cut_from_roll_id FROM fabric_rolls f WHERE f.company_id=$1 AND f.id=a.id AND f.cut_from_roll_id IS NOT NULL
  ) p
)`;

/** أمر الإنتاج الأصلي لكل رول (سطر لكل رول × أمر). الرول غير المنتَج داخلياً لا يظهر. */
export async function productionOrdersOfRolls(db: Db, companyId: string, rollIds: string[]): Promise<Array<{ seed: string; workOrderId: string; closed: boolean }>> {
  if (!rollIds.length) return [];
  const rows = (await db.query(`WITH RECURSIVE ${ROLL_ANCESTORS_CTE}
    SELECT DISTINCT a.seed,r.work_order_id,
      EXISTS(SELECT 1 FROM manufacturing_cost_closures c WHERE c.company_id=r.company_id AND c.work_order_id=r.work_order_id) AS closed
    FROM ancestors a JOIN manufacturing_raw_roll_outputs o ON o.company_id=$1 AND o.result_fabric_roll_id=a.id
    JOIN manufacturing_weaving_runs r ON r.company_id=o.company_id AND r.id=o.weaving_run_id ORDER BY r.work_order_id`, [companyId, rollIds])).rows;
  return rows.map((r) => ({ seed: String(r.seed), workOrderId: String(r.work_order_id), closed: r.closed === true }));
}

/**
 * هل ينتمي الرول إلى أمر إنتاج لم تُعتمد تكلفته؟ عندها أي رقم على الرول (كأجرة مصبغة وحدها) تكلفة ناقصة،
 * فيُسجَّل البيع أو المرتجع «بلا تكلفة بعد» بدل ربح وهمي. يُستدعى بعد قفل الرول.
 */
export async function isProductionCostPending(db: Db, companyId: string, rollId: string): Promise<boolean> {
  // السعر العام للخامة (C-046) تكلفة مؤقتة صالحة للبيع؛ وأساسه صفر = على التوب أجرة مصنعية فقط، فتكلفته ناقصة
  const g = (await db.query('SELECT general_cost_base::float AS base FROM fabric_rolls WHERE id=$1 AND company_id=$2 AND general_cost_item_id IS NOT NULL', [rollId, companyId])).rows[0];
  if (g) return !(g.base > 0);
  return (await productionOrdersOfRolls(db, companyId, [rollId])).some((o) => !o.closed);
}
