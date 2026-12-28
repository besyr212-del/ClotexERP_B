type Db = { query: <T extends object>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }> };

export const ROLL_BARCODE_AS_CODE = 'هذا الرقم باركود توب وليس كود خامة — اكتب كود الخامة';

/** من بين الأكواد المعطاة: ما هو باركود توب في الشركة نفسها، أي ليس كود خامة (باركود التوب 7 أرقام فأكثر). */
export async function rollBarcodesAmong(db: unknown, companyId: string, codes: Array<string | null | undefined>): Promise<Set<string>> {
  const candidates = [...new Set(codes.map((c) => String(c ?? '').trim()).filter((c) => /^\d{7,}$/.test(c)))];
  if (!candidates.length) return new Set();
  const found = await (db as Db).query<{ barcode: string }>(
    'SELECT DISTINCT barcode FROM fabric_rolls WHERE company_id=$1 AND barcode = ANY($2::text[])', [companyId, candidates]);
  return new Set(found.rows.map((r) => r.barcode));
}
