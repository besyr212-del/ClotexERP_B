import type { Pool, PoolClient } from 'pg';

type DbQuery = Pool | Pick<PoolClient, 'query'>;

/**
 * calculated_weight_kg = length_m * (width_cm / 100) * gsm / 1000
 * e.g. 100m * 1.5m * 150 g/m² / 1000 = 22.5 kg
 */
export function calcWeight(
  lengthM: number | null | undefined,
  widthCm: number | null | undefined,
  gsm: number | null | undefined,
): number | null {
  if (
    lengthM != null && lengthM >= 0 &&
    widthCm != null && widthCm > 0 &&
    gsm != null && gsm > 0
  ) {
    return parseFloat((lengthM * (widthCm / 100) * (gsm / 1000)).toFixed(3));
  }
  return null;
}

/**
 * Generate a unique barcode per company — تسلسلي حقيقي يبدأ من 0000001، لا
 * عشوائي. كل الباركودات القديمة (عشوائية، وُلِّدت دوماً بين 1000000 و
 * 9999999 — انظر الاحتياطي بالأسفل) تبدأ بالضرورة برقم غير صفري بخانتها
 * الأولى، فنطاق "0xxxxxx" الجديد لا يتقاطع معها إطلاقاً مهما كثرت — أي
 * "مراعاة الأرقام الموجودة حالياً" مضمونة تلقائياً دون أي فحص تصادم إضافي
 * على ذلك النطاق القديم. يُطبَّق على أي توب جديد بأي نوع عملية إدخال
 * (مخزون/شراء/مرتجع/مصنعية) لأن كل الأنواع تمر بنفس مسار إنشاء التوب.
 * Format: 7 numeric digits, matching printed sticker and invoice scan policy.
 */
/**
 * هل الباركود حرّ؟ باركود توب ملغى/محذوف (INACTIVE وطوله 0) يُعاد استعماله: يُؤرشَف باركوده القديم (~VOID~) ويصير الرقم حراً.
 * أي توب فعّال (أو غير صفري) يبقى محجوزاً لباركوده.
 */
export async function claimBarcodeIfFree(db: DbQuery, companyId: string, barcode: string, userId?: string | null): Promise<boolean> {
  // تزامن بين أجهزة/معاملات: قفل استشاري على هذا الباركود تحديداً يدوم حتى نهاية المعاملة (لا يحجب غيره من الباركودات).
  // من يطلب الباركود نفسه أثناء بقاء الأولى مفتوحة يفشل القفل فينتقل للرقم التالي بدل أن يصطدم بقيد التفرّد عند الحفظ.
  const lock = await db.query<{ ok: boolean }>(`SELECT pg_try_advisory_xact_lock(hashtextextended($1::text, 0)) AS ok`, [`roll-barcode:${companyId}:${barcode}`]);
  if (lock.rows[0] && lock.rows[0].ok === false) return false;
  const { rows } = await db.query<{ id: string; status: string; length_m: string | null }>(
    "SELECT id, status, length_m FROM fabric_rolls WHERE company_id=$1 AND (upper(btrim(barcode))=upper(btrim($2)) OR barcode LIKE $2 || '~VOID~%')",
    [companyId, barcode],
  );
  if (rows.length === 0) {
    // محجوز عبر «الباركود التالي»؟ الحجز دائم (لا ينتهي ولا يُعاد منحه): صاحبه وحده يستعمله، ويبقى محجوزاً حتى لو أُلغيت العملية.
    const res = await db.query<{ reserved_by: string | null }>(
      `SELECT reserved_by FROM roll_barcode_reservations WHERE company_id=$1 AND barcode=$2`,
      [companyId, barcode],
    );
    if (res.rows.length && !(userId && res.rows[0].reserved_by === userId)) return false;
    return true;
  }
  // سياسة (2026-12-08): باركود التوب الملغى يبقى محجوزاً لتاريخه ولا يُعاد منحه لتوب آخر أبداً.
  return false;
}

/**
 * فحص باركود صريح عند الحفظ: يمنع فقط وجود توب فعلي بالباركود نفسه (أو حفظ متزامن لنفس الرقم).
 * حجز «الباركود التالي» لمستخدم آخر لا يمنع الحفظ (هو اقتراح للشاشات لا ملكية)؛ التفرد النهائي يضمنه فهرس قاعدة البيانات.
 */
export type BarcodeBlocker =
  | { reason: 'EXISTS'; rollId: string; status: string; lengthM: number; itemName: string | null; createdAt: string }
  | { reason: 'RESERVED'; reservedAt: string }
  | { reason: 'BUSY' };
export interface BarcodeConflict { index: number; barcode: string; reason: 'EXISTS' | 'RESERVED' | 'DUPLICATE_IN_REQUEST'; itemName?: string | null; status?: string; createdAt?: string }
/** يفحص كل الباركودات المُدخلة دفعة واحدة قبل أي كتابة: يعيد كل التعارضات (لا أولها فقط) ليُعالَج التوب المتعارض دون فقدان بقية الأتواب. */
export async function collectBarcodeConflicts(db: DbQuery, companyId: string, userId: string | null, barcodes: Array<string | null | undefined>): Promise<BarcodeConflict[]> {
  const out: BarcodeConflict[] = []; const seen = new Map<string, number>();
  for (let i = 0; i < barcodes.length; i++) {
    const b = barcodes[i]?.trim(); if (!b) continue;
    const key = b.toUpperCase();
    if (seen.has(key)) { out.push({ index: i, barcode: b, reason: 'DUPLICATE_IN_REQUEST' }); continue; }
    seen.set(key, i);
    const { rows } = await db.query<{ status: string; name: string | null; created_at: string }>(
      `SELECT r.status, i.name, r.created_at::text AS created_at FROM fabric_rolls r LEFT JOIN fabric_items i ON i.id=r.item_id AND i.company_id=r.company_id
        WHERE r.company_id=$1 AND (upper(btrim(r.barcode))=upper(btrim($2)) OR r.barcode LIKE $2 || '~VOID~%') LIMIT 1`, [companyId, b]);
    if (rows.length) { out.push({ index: i, barcode: b, reason: 'EXISTS', itemName: rows[0].name, status: rows[0].status, createdAt: rows[0].created_at }); continue; }
    const rs = await db.query<{ reserved_by: string | null }>('SELECT reserved_by FROM roll_barcode_reservations WHERE company_id=$1 AND barcode=$2', [companyId, b]);
    if (rs.rows.length && !(userId && rs.rows[0].reserved_by === userId)) out.push({ index: i, barcode: b, reason: 'RESERVED' });
  }
  return out;
}
export function barcodeConflictError(conflicts: BarcodeConflict[]) {
  const first = conflicts[0];
  const why = (c: BarcodeConflict) => c.reason === 'EXISTS' ? `مستخدم لتوب موجود (${c.itemName ?? '—'}، ${c.status ?? ''})` : c.reason === 'RESERVED' ? 'محجوز لمستخدم آخر' : 'مكرر ضمن الأتواب المُدخلة';
  const list = conflicts.slice(0, 5).map((c) => `التوب رقم ${c.index + 1} — الباركود ${c.barcode}: ${why(c)}`).join('؛ ');
  return Object.assign(new Error(`لم يُحفظ شيء — ${conflicts.length} توب بباركود متعارض: ${list}${conflicts.length > 5 ? '…' : ''}. بياناتك محفوظة على الشاشة؛ عدّل الباركود المحدد أو اطلب تخصيص أرقام جديدة له.`), { code: 'BARCODE_CONFLICT', conflicts, firstBarcode: first.barcode });
}
export async function barcodeSaveBlocker(db: DbQuery, companyId: string, barcode: string, userId?: string | null): Promise<BarcodeBlocker | null> {
  const lock = await db.query<{ ok: boolean }>(`SELECT pg_try_advisory_xact_lock(hashtextextended($1::text, 0)) AS ok`, [`roll-barcode:${companyId}:${barcode}`]);
  if (lock.rows[0] && lock.rows[0].ok === false) return { reason: 'BUSY' };
  const { rows } = await db.query<{ id: string; status: string; length_m: string | null; name: string | null; created_at: string }>(
    `SELECT r.id, r.status, r.length_m, i.name, r.created_at::text AS created_at
       FROM fabric_rolls r LEFT JOIN fabric_items i ON i.id=r.item_id AND i.company_id=r.company_id
      WHERE r.company_id=$1 AND (upper(btrim(r.barcode))=upper(btrim($2)) OR r.barcode LIKE $2 || '~VOID~%') LIMIT 1`, [companyId, barcode]);
  if (!rows.length) {
    // محجوز لمستخدم آخر (مسودة/شاشة مفتوحة عنده): لا يُستعمل بإدخال يدوي كي لا يفشل حفظه لاحقاً.
    const rs = await db.query<{ reserved_by: string | null; reserved_at: string }>('SELECT reserved_by, reserved_at::text FROM roll_barcode_reservations WHERE company_id=$1 AND barcode=$2', [companyId, barcode]);
    if (rs.rows.length && !(userId && rs.rows[0].reserved_by === userId)) return { reason: 'RESERVED', reservedAt: rs.rows[0].reserved_at };
    return null;
  }
  return { reason: 'EXISTS', rollId: rows[0].id, status: rows[0].status, lengthM: Number(rows[0].length_m ?? 0), itemName: rows[0].name, createdAt: rows[0].created_at };
}

/**
 * الباركود المقترح للشاشات (قبل الحفظ): يُحجز في قاعدة البيانات فوراً وبشكل دائم للمستخدم (لا ينتهي ولا يُعاد منحه) فلا يُعرض على جهاز آخر.
 * طلبان من الجهاز نفسه يعطيان رقمين مختلفين. الحجز لا يغيّر أي باركود موجود.
 */
export async function reserveNextBarcode(db: DbQuery, companyId: string, userId: string | null, draftId: string | null = null): Promise<string> {
  // يجب أن يبقى قفل الباركود قائماً حتى يُثبَّت الحجز (COMMIT)، وإلا تسلّل مولّد آخر (استلام/قص) بين الفحص والحجز وأخذ الرقم نفسه.
  // لذلك مع Pool نفتح معاملة قصيرة خاصة بالحجز؛ ومع عميل داخل معاملة قائمة يكفي قفل تلك المعاملة.
  if (typeof (db as Pool).totalCount === 'number') {
    const c = await (db as Pool).connect();
    try { await c.query('BEGIN'); const b = await reserveNextBarcodeIn(c, companyId, userId, draftId); await c.query('COMMIT'); return b; }
    catch (e) { await c.query('ROLLBACK').catch(() => undefined); throw e; }
    finally { c.release(); }
  }
  return reserveNextBarcodeIn(db, companyId, userId, draftId);
}
async function reserveNextBarcodeIn(db: DbQuery, companyId: string, userId: string | null, draftId: string | null): Promise<string> {
  const maxSequential = await db.query<{ max_barcode: string | null }>(
    `SELECT GREATEST((SELECT MAX(barcode) FROM fabric_rolls WHERE company_id=$1 AND barcode ~ '^0[0-9]{6}$'),
                    (SELECT MAX(barcode) FROM roll_barcode_reservations WHERE company_id=$1 AND barcode ~ '^0[0-9]{6}$'))::text AS max_barcode`,
    [companyId],
  );
  const current = Number(maxSequential.rows[0]?.max_barcode ?? 0);
  for (let offset = 1; offset <= 500; offset++) {
    const next = current + offset;
    if (next > 999999) break;
    const barcode = String(next).padStart(7, '0');
    if (!(await claimBarcodeIfFree(db, companyId, barcode))) continue;
    const got = await db.query(
      `INSERT INTO roll_barcode_reservations (company_id, barcode, reserved_by, draft_id) VALUES ($1,$2,$3,$4)
       ON CONFLICT (company_id, barcode) DO NOTHING
       RETURNING 1`,
      [companyId, barcode, userId, draftId],
    );
    if (got.rows.length) return barcode;
  }
  return generateBarcode(db, companyId);
}

export async function generateBarcode(db: DbQuery, companyId: string): Promise<string> {
  const maxSequential = await db.query<{ max_barcode: string | null }>(
    `SELECT GREATEST((SELECT MAX(barcode) FROM fabric_rolls WHERE company_id=$1 AND barcode ~ '^0[0-9]{6}$'),
                    (SELECT MAX(barcode) FROM roll_barcode_reservations WHERE company_id=$1 AND barcode ~ '^0[0-9]{6}$'))::text AS max_barcode`,
    [companyId],
  );
  const current = Number(maxSequential.rows[0]?.max_barcode ?? 0);
  for (let offset = 1; offset <= 100; offset++) {
    const next = current + offset;
    if (next > 999999) break; // النطاق التسلسلي الجديد (0000001–0999999) ممتلئ بالكامل — احتياطي أدناه
    const barcode = String(next).padStart(7, '0');
    if (await claimBarcodeIfFree(db, companyId, barcode)) return barcode;
  }

  // احتياطي نادر جداً (قرابة مليون توب لنفس الشركة) — نفس أسلوب التوليد
  // العشوائي القديم ضمن النطاق الأعلى (1000000–9999999) فقط.
  for (let attempt = 0; attempt < 100; attempt++) {
    const barcode = String(Math.floor(1000000 + Math.random() * 9000000));
    const { rows } = await db.query<{ id: string }>(
      'SELECT id FROM fabric_rolls WHERE company_id=$1 AND barcode=$2',
      [companyId, barcode],
    );
    if (rows.length === 0) return barcode;
  }

  throw new Error('Unable to generate a unique 7-digit barcode');
}

const VOID_BARCODE_MARKER = '~VOID~';

/** True when an existing roll may be replaced/re-imported under the same barcode. */
export function isReusableInactiveRoll(
  status: string,
  lengthM: number | string | null | undefined,
): boolean {
  if (process.env.CLOTEX_ALLOW_BARCODE_REUSE !== '1') return false; // لا إعادة استخدام لباركود توب ملغى (سياسة 2026-12-08)
  if (status !== 'INACTIVE') return false;
  const len = typeof lengthM === 'string' ? parseFloat(lengthM) : Number(lengthM ?? 0);
  return !Number.isFinite(len) || len <= 1e-6;
}

/** Archive barcode on voided/inactive roll so the original sticker barcode can be reused. */
export async function archiveFabricRollBarcode(
  db: DbQuery,
  companyId: string,
  rollId: string,
  currentBarcode: string,
): Promise<string> {
  const trimmed = currentBarcode.trim();
  // سياسة (2026-12-08): لا يُغيَّر باركود التوب الملغى ولا يُحرَّر؛ يبقى محجوزاً لتاريخه فلا يُعاد منحه.
  if (process.env.CLOTEX_ALLOW_BARCODE_REUSE !== '1') return trimmed;
  if (!trimmed || trimmed.includes(VOID_BARCODE_MARKER)) return trimmed;

  const suffix = rollId.replace(/-/g, '').slice(0, 8);
  let candidate = `${trimmed}${VOID_BARCODE_MARKER}${suffix}`;
  let n = 0;
  for (;;) {
    const dup = await db.query<{ id: string }>(
      'SELECT id FROM fabric_rolls WHERE company_id=$1 AND barcode=$2 AND id<>$3 LIMIT 1',
      [companyId, candidate, rollId],
    );
    if (!dup.rows.length) break;
    n += 1;
    candidate = `${trimmed}${VOID_BARCODE_MARKER}${suffix}~${n}`;
  }

  await db.query(
    'UPDATE fabric_rolls SET barcode=$3, updated_at=now() WHERE id=$1 AND company_id=$2',
    [rollId, companyId, candidate],
  );
  return candidate;
}

export type RollStatus =
  | 'AVAILABLE'
  | 'RESERVED'
  | 'SOLD'
  | 'DAMAGED'
  | 'TRANSFERRED'
  | 'INACTIVE'
  | 'AT_EXTERNAL_JOB';

export const VALID_STATUSES: RollStatus[] = [
  'AVAILABLE', 'RESERVED', 'SOLD', 'DAMAGED', 'TRANSFERRED', 'INACTIVE', 'AT_EXTERNAL_JOB',
];

/** Returns an Arabic error message if the status transition is obviously illegal. */
export function validateStatusTransition(
  from: RollStatus,
  to: RollStatus,
): string | null {
  if (from === 'SOLD' && to === 'AVAILABLE') {
    return 'لا يمكن تحويل ثوب مباع إلى متاح مباشرة. يجب إنشاء إذن إرجاع أولاً.';
  }
  if (from === 'DAMAGED' && to === 'SOLD') {
    return 'لا يمكن بيع ثوب تالف.';
  }
  if (from === 'AT_EXTERNAL_JOB' && (to === 'SOLD' || to === 'TRANSFERRED')) {
    return 'الثوب موجود بمهمة خارجية مفتوحة — يجب استلامه أولاً.';
  }
  return null;
}
