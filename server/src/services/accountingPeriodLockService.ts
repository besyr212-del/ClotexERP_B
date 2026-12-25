import type { Pool, PoolClient } from 'pg';
import { insertAuditLog } from './auditLogService.js';

type Db = Pick<Pool | PoolClient, 'query'>;

export async function getPeriodLock(db: Db, companyId: string): Promise<{ lockedThrough: string | null; reason: string | null; updatedAt: string | null }> {
  const r = (await db.query(`SELECT locked_through::text AS d, reason, updated_at FROM accounting_period_locks WHERE company_id=$1`, [companyId])).rows[0];
  return { lockedThrough: r?.d ?? null, reason: r?.reason ?? null, updatedAt: r ? new Date(r.updated_at).toISOString() : null };
}

/** يرفض تاريخاً يقع ضمن فترة مقفلة. null/undefined = لا فحص (تاريخ اليوم يُفحص عند الحاجة بتمريره صراحة). */
export async function assertPeriodOpen(db: Db, companyId: string, date: string | null | undefined): Promise<void> {
  if (!date) return;
  const lock = await getPeriodLock(db, companyId);
  if (lock.lockedThrough && date.slice(0, 10) <= lock.lockedThrough) {
    throw Object.assign(
      new Error(`الفترة المحاسبية مقفلة حتى ${lock.lockedThrough}؛ لا يُسمح بحركة بتاريخ ${date.slice(0, 10)}`),
      { code: 'PERIOD_LOCKED', statusCode: 409 },
    );
  }
}

export async function setPeriodLock(pool: Pool, companyId: string, userId: string, input: { lockedThrough: string | null; reason: string }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.lockedThrough ?? '') && input.lockedThrough !== null) throw Object.assign(new Error('تاريخ غير صالح'), { code: 'VALIDATION' });
  if (input.reason.trim().length < 3) throw Object.assign(new Error('السبب مطلوب'), { code: 'VALIDATION' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const before = await getPeriodLock(client, companyId);
    if (input.lockedThrough === null) await client.query('DELETE FROM accounting_period_locks WHERE company_id=$1', [companyId]);
    else await client.query(
      `INSERT INTO accounting_period_locks(company_id, locked_through, reason, updated_by_user_id, updated_at) VALUES ($1,$2,$3,$4,now())
       ON CONFLICT (company_id) DO UPDATE SET locked_through=EXCLUDED.locked_through, reason=EXCLUDED.reason, updated_by_user_id=EXCLUDED.updated_by_user_id, updated_at=now()`,
      [companyId, input.lockedThrough, input.reason.trim(), userId]);
    await insertAuditLog(client, { companyId, userId, action: 'ACCOUNTING_PERIOD_LOCK_SET', entityType: 'accounting_period', entityId: companyId,
      details: { reason: input.reason.trim(), before: { lockedThrough: before.lockedThrough }, after: { lockedThrough: input.lockedThrough } } });
    await client.query('COMMIT');
    return await getPeriodLock(client, companyId);
  } catch (e) { await client.query('ROLLBACK').catch(() => undefined); throw e; } finally { client.release(); }
}
