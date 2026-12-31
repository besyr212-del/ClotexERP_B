import type { CheckDto, CheckTimelineEvent } from '../../lib/api/checksApi';
import type { CashboxDto } from '../../lib/api/cashboxesApi';
import { daysUntil } from '../../lib/businessDate';

export type CheckAction = 'deposit' | 'collect' | 'endorse' | 'return' | 'replace';
export interface CheckPermissions { deposit: boolean; collect: boolean; endorse: boolean; recordReturn: boolean; replace: boolean; /** إقفال شيك مظهّر أو ارتجاع محصّل: محاسب أو مدير (كما يفرضه الخادم). */ accountant: boolean }

export const isOpen = (c: Pick<CheckDto, 'status'>) => c.status === 'RECEIVED' || c.status === 'PAID_OUT';
export const daysLeft = (c: Pick<CheckDto, 'status' | 'due_date'>) => (isOpen(c) ? daysUntil(c.due_date) : null);
export const isOpening = (c: Pick<CheckDto, 'check_kind'>) => c.check_kind === 'OPENING';
export const amountOfCheck = (c: Pick<CheckDto, 'amount'>) => Number(c.amount) || 0;

/** الخطوة التالية للشيك حسب حالته وصلاحية المستخدم: زر واحد. */
export function nextAction(c: CheckDto, p: CheckPermissions): CheckAction | null {
  if (c.status === 'RECEIVED') return p.deposit ? 'deposit' : null;
  if (c.status === 'DEPOSITED') return p.collect ? 'collect' : null;
  if (c.status === 'PAID_OUT') return p.collect && p.accountant ? 'collect' : null;
  if (c.status === 'RETURNED') return p.replace && !c.replacement_kind ? 'replace' : null;
  return null;
}

/** الإجراءات الأقل استعمالاً، في قائمة ⋯. */
export function otherActions(c: CheckDto, p: CheckPermissions): CheckAction[] {
  const out: CheckAction[] = [];
  if (c.status === 'RECEIVED' && p.endorse && c.party_type === 'CUSTOMER' && !isOpening(c)) out.push('endorse');
  if (p.recordReturn) {
    if (c.status === 'RECEIVED' || c.status === 'DEPOSITED') out.push('return');
    else if (c.status === 'PAID_OUT' && p.accountant) out.push('return');
    // محصّل عند المورد لم يدخل بنكنا، فيرفضه الخادم
    else if (c.status === 'CLEARED' && p.accountant && c.party_type === 'CUSTOMER' && !isOpening(c) && c.collection_settled !== false) out.push('return');
  }
  return out;
}

export const depositedBank = (c: CheckDto, boxes: CashboxDto[]) => boxes.find((b) => b.id === c.deposited_to_cashbox_id);
/** صندوق الشيكات الذي يحمل قيمة الشيك: فقط للشيك المستلم بسند قبض. */
export const checkVault = (c: CheckDto, boxes: CashboxDto[]) => (c.voucher_id && !isOpening(c) ? boxes.find((b) => b.id === c.received_cashbox_id) : undefined);

/** دخلت قيمته البنك فعلاً: افتتاحي عند إيداعه، أو عادي سُوّي تحصيله. */
export const isInBank = (c: CheckDto) => (c.status === 'DEPOSITED' || c.status === 'CLEARED') && (isOpening(c) || !!c.collection_settled);

/** أي رصيد يتحرك عند الارتجاع، وهل يرجع الدين على العميل. مرآة لما يفعله returnCheckCore بالخادم، للعرض فقط. */
export function returnImpact(c: CheckDto): { source: 'bank' | 'vault' | null; customer: boolean; supplier: boolean } {
  if (c.status === 'PAID_OUT') return { source: null, customer: true, supplier: true };
  if (isInBank(c)) return { source: 'bank', customer: true, supplier: false };
  if (isOpening(c)) return { source: null, customer: !!c.opening_pre_deducted, supplier: false };
  return c.voucher_id ? { source: 'vault', customer: true, supplier: false } : { source: null, customer: false, supplier: false };
}

export interface PartyEffect { kind: 'CUSTOMER' | 'SUPPLIER'; id: string; delta: number }

/** ما يتغير في رصيدي العميل والمستلم إذا رجع شيك مُظهَّر، مع الرسم على من يتحمّله. فارغ إن نقص أحد الطرفين، فالخادم لا يقيّد شيئاً حينها. */
export function endorsedReturnEffects(c: CheckDto, fee: number, bearer: string): PartyEffect[] {
  if (c.status !== 'PAID_OUT' || isOpening(c) || !c.customer_id || !c.endorsed_to_id) return [];
  if (c.endorsed_to_type !== 'SUPPLIER' && c.endorsed_to_type !== 'CUSTOMER') return [];
  const amount = amountOfCheck(c);
  const customer: PartyEffect = { kind: 'CUSTOMER', id: c.customer_id, delta: amount + (bearer === 'CUSTOMER' ? fee : 0) };
  if (c.endorsed_to_type === 'SUPPLIER') return [customer, { kind: 'SUPPLIER', id: c.endorsed_to_id, delta: amount - (bearer === 'SUPPLIER' ? fee : 0) }];
  if (c.endorsed_to_id === c.customer_id) return [{ ...customer, delta: customer.delta - amount }];
  return [customer, { kind: 'CUSTOMER', id: c.endorsed_to_id, delta: -amount }];
}

export interface HistoryLine { at: string; key: string; params?: Record<string, string>; ref?: string | null; note?: string; user?: string | null }

/** ملاحظات يولّدها الخادم بنفسه: العنوان يقولها، فلا تُكرَّر. */
const AUTO_NOTE = [/^إيداع بنكي بتاريخ/, /^تحصيل شيك افتتاحي بتاريخ/, /^شيك افتتاحي — /, /^ارتجاع شيك افتتاحي$/, /^ارتدّ الشيك المظهّر/, /^إقفال: ارتدّ/, /^ارتجاع قبل التحصيل/, /^تظهير /, /^استُخدم/];
const cleanNote = (note: string) => {
  const collected = /^تحصيل لدى المورد: اندفع الشيك المظهّر(?: — (.*))?$/s.exec(note);
  if (collected) return collected[1] ?? '';
  return AUTO_NOTE.some((re) => re.test(note)) ? '' : note;
};

const REPLACEMENT_KEYS: Array<[string, string]> = [['استُبدل بشيك جديد', 'CHEQUE'], ['سُدِّد نقداً', 'CASH'], ['سُدِّد بتحويل بنكي', 'BANK_TRANSFER'], ['أُبقي على ذمة العميل', 'LEFT_ON_CUSTOMER']];
const BEARER_KEYS: Record<string, string> = { 'الشركة': 'COMPANY', 'العميل': 'CUSTOMER', 'المورد': 'SUPPLIER', 'بلا رسوم': 'NONE' };

/** سجل الشيك بكلام مفهوم: الأحدث أولاً، بلا سطرين لحدث واحد. ما لا يُعرف شكله يُعرض كما كتبه الخادم. */
export function checkHistory(events: CheckTimelineEvent[]): HistoryLine[] {
  const has = (kind: CheckTimelineEvent['kind']) => events.some((e) => e.kind === kind);
  const out: HistoryLine[] = [];
  for (const e of events) {
    const base = { at: e.at, ref: e.ref, user: e.user };
    if (e.kind === 'STATUS') {
      const m = /^(\S+) ← ([A-Z_]+)(?: — (.*))?$/s.exec(e.label);
      if (!m) { out.push({ ...base, key: '', note: e.label }); continue; }
      const [, from, to, note = ''] = m;
      if (from === to || (to === 'RECEIVED' && from === '—' && has('RECEIPT')) || (to === 'PAID_OUT' && has('ENDORSE'))) continue;
      out.push({ ...base, key: to === 'CLEARED' && from === 'PAID_OUT' ? 'CLEARED_BY_SUPPLIER' : to, note: cleanNote(note) });
    } else if (e.kind === 'RECEIPT') out.push({ ...base, key: 'RECEIPT' });
    else if (e.kind === 'ENDORSE') out.push({ ...base, key: 'ENDORSE', params: { name: e.label.replace(/^تظهير\/دفع بالشيك إلى /, '') } });
    else if (e.kind === 'GL') out.push({ ...base, key: 'GL' });
    else if (e.kind === 'FEE') {
      const m = /^رسم ارتجاع (\S+) (\S+) — يتحمّله: (.+?)(?: — (.*))?$/s.exec(e.label);
      if (!m) { out.push({ ...base, key: '', note: e.label }); continue; }
      if (Number(m[1].replace(/,/g, '')) === 0) continue;
      out.push({ ...base, key: `FEE_${BEARER_KEYS[m[3]] ?? 'NONE'}`, params: { amount: `${m[1]} ${m[2]}` }, note: m[4] ?? '' });
    } else {
      const text = e.label.replace(/^معالجة الشيك المرتجع: /, '');
      const hit = REPLACEMENT_KEYS.find(([label]) => text.startsWith(label));
      out.push(hit ? { ...base, key: `REPLACED_${hit[1]}`, note: text.slice(hit[0].length).replace(/^ — /, '') } : { ...base, key: '', note: e.label });
    }
  }
  return out.reverse();
}
