import type { PoolClient } from 'pg';

type Db = Pick<PoolClient, 'query'>;

export type ExistingCartela = { id: string; serialNo: string; title: string };

/** كارتيلة رئيسية موجودة مسبقاً لنفس (الفرع + الخامة + الدسان). تحمل الكارتيلة الأصلية ليفتحها المستخدم ويضيف إليها الألوان. */
export class CartelaDuplicateError extends Error {
  readonly code = 'CARTELA_DUPLICATE';
  constructor(public existing: ExistingCartela) {
    super(`توجد كارتيلة رئيسية لهذه الخامة والدسان (رقم ${existing.serialNo || '—'}) — افتحها وأضف الألوان إليها بدل إنشاء كارتيلة جديدة`);
  }
}

/** البحث عن كارتيلة رئيسية بنفس الهوية (نفس دالة قاعدة البيانات cartela_identity_key). null = لا تكرار أو هوية ناقصة. */
export async function findCartelaByIdentity(
  db: Db, companyId: string, input: { fabricItemId?: string | null; artCode?: string | null; designNo?: string | null }, excludeId?: string | null,
): Promise<ExistingCartela | null> {
  const key = (await db.query<{ k: string | null }>('SELECT cartela_identity_key($1::uuid, $2, $3) AS k', [input.fabricItemId ?? null, input.artCode ?? '', input.designNo ?? ''])).rows[0]?.k;
  if (!key) return null;
  const r = await db.query<{ id: string; serial_no: string; title: string }>(
    `SELECT id, serial_no, title FROM cartela_labels
      WHERE company_id = $1 AND fabric_variant_id IS NULL
        AND COALESCE(lifecycle, 'active') IN ('active', 'paused')
        AND ($2::uuid IS NULL OR id <> $2::uuid)
        AND cartela_identity_key(fabric_item_id, art_code, design_no) = $3
      ORDER BY created_at LIMIT 1`,
    [companyId, excludeId ?? null, key]);
  const row = r.rows[0];
  return row ? { id: row.id, serialNo: row.serial_no, title: row.title } : null;
}

/** يرمي CartelaDuplicateError إن وُجدت كارتيلة بنفس الهوية؛ يأخذ قفلاً استشارياً يسلسل الطلبات المتزامنة (يُستدعى داخل معاملة). */
export async function assertNoDuplicateCartela(
  db: Db, companyId: string, input: { fabricItemId?: string | null; artCode?: string | null; designNo?: string | null; fabricVariantId?: string | null }, excludeId?: string | null,
): Promise<void> {
  if (input.fabricVariantId) return;
  const key = (await db.query<{ k: string | null }>('SELECT cartela_identity_key($1::uuid, $2, $3) AS k', [input.fabricItemId ?? null, input.artCode ?? '', input.designNo ?? ''])).rows[0]?.k;
  if (!key) return;
  await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('cartela_identity|' || $1::text || '|' || $2, 0))`, [companyId, key]);
  const dup = await findCartelaByIdentity(db, companyId, input, excludeId);
  if (dup) throw new CartelaDuplicateError(dup);
}

/** تحويل خطأ الحارس في قاعدة البيانات (المحفّز) إلى CartelaDuplicateError مع الكارتيلة الأصلية. */
export async function translateIdentityDbError(db: Db, err: unknown): Promise<CartelaDuplicateError | null> {
  const e = err as { code?: string; constraint?: string; detail?: string };
  if (e?.code !== '23505' || e.constraint !== 'uq_cartela_identity') return null;
  const id = String(e.detail ?? '').trim();
  const r = /^[0-9a-f-]{36}$/i.test(id) ? await db.query<{ id: string; serial_no: string; title: string }>('SELECT id, serial_no, title FROM cartela_labels WHERE id = $1', [id]) : null;
  const row = r?.rows[0];
  return new CartelaDuplicateError(row ? { id: row.id, serialNo: row.serial_no, title: row.title } : { id: id, serialNo: '', title: '' });
}
