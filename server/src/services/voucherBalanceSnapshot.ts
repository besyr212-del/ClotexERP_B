import type { Pool, PoolClient } from 'pg';
import { lockDocumentSequence } from '../utils/documentNumbers.js';
import { getPartyVoucherBalances, type PartyKind } from './partyStatementService.js';

type Db = Pool | PoolClient;

/** رصيد الطرف قبل السند وبعده، لكل عملة على حدة: { "EGP": { before, after } }. */
export type PartyBalanceSnapshot = Record<string, { before: number; after: number }>;

const round2 = (n: number) => Math.round(n * 100) / 100;

export const isBalanceParty = (partyType: string | null | undefined): partyType is PartyKind => partyType === 'CUSTOMER' || partyType === 'SUPPLIER';

/**
 * C-075: قفل على مستوى الطرف، حتى يكون «بعد» السند الأول هو «قبل» الثاني.
 * الترتيب الثابت في كل المسارات: الفاتورة، ثم السند، ثم الطرف، ثم الشيكات، ثم رقم السند الجديد، ثم الصناديق، ثم رقم القيد.
 */
export async function lockVoucherParty(client: PoolClient, companyId: string, partyType: string | null | undefined, partyId: string | null | undefined): Promise<void> {
  if (!isBalanceParty(partyType) || !partyId) return;
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`${companyId}:party_balance:${partyType}:${partyId}`]);
}

/** شيكات السند ثم صناديقه بترتيب واحد، فلا يتقابل سندان كل منهما ينتظر الآخر. */
export async function lockVoucherAccounts(client: PoolClient, companyId: string, checkIds: Array<string | null | undefined>, cashboxIds: Array<string | null | undefined>): Promise<void> {
  const checks = checkIds.filter((x): x is string => Boolean(x));
  const boxes = cashboxIds.filter((x): x is string => Boolean(x));
  if (checks.length) await client.query('SELECT id FROM checks WHERE company_id=$1 AND id = ANY($2::uuid[]) ORDER BY id FOR UPDATE', [companyId, checks]);
  if (boxes.length) await client.query('SELECT id FROM cashboxes WHERE company_id=$1 AND id = ANY($2::uuid[]) ORDER BY id FOR UPDATE', [companyId, boxes]);
}

/** دفعة من داخل فاتورة: تُؤخذ أقفال سندها قبل قيد الفاتورة، لأن السند العادي يقفل الصندوق قبل رقم القيد. */
export async function lockInvoicePayment(client: PoolClient, companyId: string, side: PartyKind, partyId: string, cashboxId: string | null | undefined): Promise<void> {
  await lockVoucherParty(client, companyId, side, partyId);
  await lockDocumentSequence(client, companyId, side === 'CUSTOMER' ? 'RECEIPT_VOUCHER' : 'PAYMENT_VOUCHER');
  await lockVoucherAccounts(client, companyId, [], [cashboxId]);
}

/** إلغاء مستند له سند: أقفال السند قبل عكس قيد المستند، بالترتيب نفسه. */
export async function lockVoucherForParentCancel(client: PoolClient, companyId: string, voucherId: string | null | undefined): Promise<void> {
  if (!voucherId) return;
  const v = (await client.query('SELECT party_type, party_id, cashbox_id FROM vouchers WHERE id=$1 AND company_id=$2 FOR UPDATE', [voucherId, companyId])).rows[0];
  if (!v) return;
  await lockVoucherParty(client, companyId, v.party_type, v.party_id);
  const lines = (await client.query('SELECT cashbox_id, check_id FROM voucher_lines WHERE company_id=$1 AND voucher_id=$2', [companyId, voucherId])).rows;
  await lockVoucherAccounts(client, companyId, lines.map((l) => l.check_id), [v.cashbox_id, ...lines.map((l) => l.cashbox_id)]);
}

/**
 * يحفظ رصيد الطرف مع السند في المعاملة نفسها. يُستدعى بعد أن يصبح السند (وفاتورته إن أنشأته) مثبّتاً،
 * لأن الكشف لا يرى إلا المثبّت. «قبل» = «بعد» ناقص أثر هذا السند وحده. فشل الحساب لا يوقف التثبيت.
 */
export async function saveVoucherBalanceSnapshot(client: PoolClient, companyId: string, voucherId: string): Promise<void> {
  await client.query('SAVEPOINT voucher_balance_snapshot');
  try {
    const v = (await client.query<{ party_type: string | null; party_id: string | null }>(
      `SELECT party_type, party_id FROM vouchers WHERE id=$1 AND company_id=$2 AND status='CONFIRMED'`, [voucherId, companyId])).rows[0];
    if (v && isBalanceParty(v.party_type) && v.party_id) {
      const rows = await getPartyVoucherBalances(client, v.party_type, companyId, v.party_id, { voucherId });
      const snapshot: PartyBalanceSnapshot = {};
      for (const r of rows) snapshot[r.currency] = { before: r.before, after: r.after };
      await client.query('UPDATE vouchers SET party_balance_snapshot=$3::jsonb WHERE id=$1 AND company_id=$2', [voucherId, companyId, JSON.stringify(snapshot)]);
    }
    await client.query('RELEASE SAVEPOINT voucher_balance_snapshot');
  } catch (e) {
    await client.query('ROLLBACK TO SAVEPOINT voucher_balance_snapshot');
    console.error('[voucher-balance] تعذّر حفظ رصيد الطرف مع السند', (e as Error).message);
  }
}

export interface VoucherPartyBalance {
  /** SAVED: محفوظ وقت التثبيت. COMPUTED: محسوب الآن لسند أقدم. DRAFT: «بعد» متوقع. UNAVAILABLE: غير متاح، لا صفر. */
  source: 'SAVED' | 'COMPUTED' | 'DRAFT' | 'UNAVAILABLE';
  rows: Array<{ currency: string; before: number | null; after: number | null; now: number | null }>;
}

/** رصيد الطرف لشاشة السند: المحفوظ كما هو، ومعه الرصيد الآن. لا يُطلب إلا لمن يرى مالية الطرف. */
export async function voucherPartyBalance(db: Db, companyId: string, v: {
  id: string; status: string; voucher_type: string; party_type: string | null; party_id: string | null; amount: string | number; currency_code: string;
  party_balance_snapshot: PartyBalanceSnapshot | null;
}): Promise<VoucherPartyBalance | null> {
  if (!isBalanceParty(v.party_type) || !v.party_id) return null;
  const saved = v.party_balance_snapshot;
  const source = v.status === 'DRAFT' ? 'DRAFT' : saved ? 'SAVED' : v.status === 'CONFIRMED' ? 'COMPUTED' : 'UNAVAILABLE';
  try {
    const live = await getPartyVoucherBalances(db, v.party_type, companyId, v.party_id, { voucherId: v.id, upToVoucher: source === 'COMPUTED' });
    const byCurrency = new Map(live.map((r) => [r.currency, r]));
    const own = String(v.currency_code || 'USD').trim().toUpperCase();
    const currencies = [...new Set([own, ...byCurrency.keys(), ...Object.keys(saved ?? {})])];
    const sign = (v.voucher_type === 'RECEIPT') === (v.party_type === 'CUSTOMER') ? -1 : 1;
    return {
      source,
      rows: currencies.map((currency) => {
        const entry = byCurrency.get(currency);
        const now = entry?.now ?? 0;
        if (source === 'DRAFT') return { currency, before: now, after: currency === own ? round2(now + sign * Number(v.amount)) : now, now };
        if (source === 'SAVED') return { currency, before: saved?.[currency]?.before ?? 0, after: saved?.[currency]?.after ?? 0, now };
        if (source === 'COMPUTED') return { currency, before: entry?.before ?? 0, after: entry?.after ?? 0, now };
        return { currency, before: null, after: null, now };
      }),
    };
  } catch (e) {
    console.error('[voucher-balance] تعذّر حساب رصيد الطرف للعرض', (e as Error).message);
    return { source: saved && source === 'SAVED' ? 'SAVED' : 'UNAVAILABLE', rows: source === 'SAVED' ? Object.entries(saved ?? {}).map(([currency, s]) => ({ currency, ...s, now: null })) : [] };
  }
}
