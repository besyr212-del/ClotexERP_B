import type { Pool, PoolClient } from 'pg';

export type PartyType = 'CUSTOMER' | 'SUPPLIER';

type DbConn = Pick<Pool, 'query'> | PoolClient;

export async function insertPartyActivityLog(
  db: DbConn,
  input: {
    companyId: string;
    partyType: PartyType;
    partyId: string | null;
    partyName: string;
    activityType: string;
    description: string;
    userId: string | null;
    referenceType?: string | null;
    referenceId?: string | null;
    referenceNo?: string | null;
    amount?: number | null;
    currencyCode?: string | null;
  },
): Promise<string> {
  const res = await db.query<{ id: string }>(
    `INSERT INTO party_activity_logs (
       company_id, party_type, party_id, party_name, activity_type,
       reference_type, reference_id, reference_no, amount, currency_code,
       description, created_by_user_id
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     RETURNING id`,
    [
      input.companyId,
      input.partyType,
      input.partyId,
      input.partyName,
      input.activityType,
      input.referenceType ?? null,
      input.referenceId ?? null,
      input.referenceNo ?? null,
      input.amount ?? null,
      input.currencyCode ?? null,
      input.description,
      input.userId,
    ],
  );
  return res.rows[0].id;
}

const clip = (v: unknown) => { const s = v == null || v === '' ? '—' : String(v); return s.length > 60 ? `${s.slice(0, 57)}…` : s; };
/** وصف مختصر لما تغيّر بين صورتين من بيانات الطرف (للسجل). حقول الاتصال/الأساسية فقط، بلا أي قيمة مالية أو معرّف تيليغرام. */
export function describePartyChanges(before: Record<string, unknown> | undefined, after: Record<string, unknown>, labels: Record<string, string>): string {
  if (!before) return '';
  const parts: string[] = [];
  for (const [k, label] of Object.entries(labels)) {
    const a = before[k] ?? null, b = after[k] ?? null;
    if (String(a ?? '') !== String(b ?? '')) parts.push(`${label}: ${clip(a)} ← ${clip(b)}`);
  }
  return parts.join('؛ ');
}
