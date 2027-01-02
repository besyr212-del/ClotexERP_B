import type { CheckDto } from '../api/checksApi';
import type { CashboxAccountKind, CashboxDto } from '../api/cashboxesApi';
import type { VoucherLineInput, VoucherRow, VoucherType } from '../api/vouchersApi';

/** وسائل الدفع كما يختارها المحاسب. «إنستا باي» اسم للعرض: يدخل حساباً بنكياً أو محفظة، والقيد حسب نوع الحساب. */
export type PayMethod = 'CASH' | 'BANK' | 'INSTAPAY' | 'WALLET' | 'CHECK';

export interface PayCheck {
  checkNo: string;
  bankName: string;
  accountHolderName: string;
  beneficiaryName?: string;
  dueDate: string;
  imageData: string | null;
}

export interface PayLine {
  key: string;
  method: PayMethod;
  cashboxId: string;
  amount: string;
  ref: string;
  date: string;
  /** صورة إيصال الحوالة. */
  image: string | null;
  /** شيك جديد في القبض. */
  check: PayCheck;
  /** شيك مستلم في الدفع. */
  checkId: string;
  checkCurrency: string;
  /** بند المسودة الذي صورته محفوظة في الخادم وتبقى كما هي. */
  keepImageFrom: string | null;
}

let seq = 0;
export const emptyPayCheck = (): PayCheck => ({ checkNo: '', bankName: '', accountHolderName: '', beneficiaryName: '', dueDate: '', imageData: null });
export const newPayLine = (method: PayMethod, patch: Partial<PayLine> = {}): PayLine => ({
  key: `pl-${++seq}`, method, cashboxId: '', amount: '', ref: '', date: '', image: null, check: emptyPayCheck(), checkId: '', checkCurrency: '', keepImageFrom: null, ...patch,
});

const KINDS: Record<PayMethod, CashboxAccountKind[]> = { CASH: ['CASH'], BANK: ['BANK'], INSTAPAY: ['BANK', 'WALLET'], WALLET: ['WALLET'], CHECK: [] };
const currencyOf = (c: Pick<CashboxDto, 'currency_code'>) => String(c.currency_code || 'USD').trim().toUpperCase();

/** الوسائل المتاحة لعملة السند. */
export const methodsFor = (currency: string): PayMethod[] => ['CASH', 'BANK', ...(currency === 'EGP' ? ['INSTAPAY' as const] : []), 'WALLET', 'CHECK'];

/** حسابات الوسيلة بعملة السند. خزينة الشيكات لا تظهر أبداً. */
export const accountsFor = <T extends Pick<CashboxDto, 'account_kind' | 'currency_code'>>(method: PayMethod, currency: string, boxes: T[]): T[] =>
  boxes.filter((b) => KINDS[method].includes(b.account_kind) && currencyOf(b) === currency);

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
export const lineAmount = (l: Pick<PayLine, 'amount'>): number => { const n = Number(l.amount); return Number.isFinite(n) && n > 0 ? r2(n) : 0; };
export const payTotal = (lines: PayLine[]): number => r2(lines.reduce((s, l) => s + lineAmount(l), 0));

export type PayField = 'method' | 'account' | 'amount' | 'checkNo' | 'bankName' | 'dueDate' | 'checkId';
export type PayErrors = Partial<Record<PayField, 'noAccounts' | 'account' | 'amount' | 'checkNo' | 'bankName' | 'dueDate' | 'checkId' | 'checkCurrency' | 'instapay'>>;

/** الناقص في البند، لكل حقل رسالته. فارغ = جاهز. */
export function payLineErrors(l: PayLine, type: VoucherType, currency: string, boxes: CashboxDto[]): PayErrors {
  const e: PayErrors = {};
  if (l.method === 'CHECK') {
    if (type === 'PAYMENT') {
      if (!l.checkId) e.checkId = 'checkId';
      else if (l.checkCurrency && l.checkCurrency !== currency) e.checkId = 'checkCurrency';
      return e;
    }
    if (!l.check.checkNo.trim()) e.checkNo = 'checkNo';
    if (!l.check.bankName.trim()) e.bankName = 'bankName';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(l.check.dueDate)) e.dueDate = 'dueDate';
  } else {
    const accounts = accountsFor(l.method, currency, boxes);
    if (l.method === 'INSTAPAY' && currency !== 'EGP') e.method = 'instapay';
    else if (!accounts.length) e.account = 'noAccounts';
    else if (!accounts.some((b) => b.id === l.cashboxId)) e.account = 'account';
  }
  if (!lineAmount(l)) e.amount = 'amount';
  return e;
}

/** سند نقدي أو بنكي بوسيلة واحدة وبلا تفاصيل: يُرسل كما كان دائماً، بالصندوق في رأس السند. */
export const isPlainVoucher = (lines: PayLine[]): boolean =>
  lines.length === 1 && (lines[0].method === 'CASH' || lines[0].method === 'BANK') && !lines[0].ref.trim() && !lines[0].date && !lines[0].image;

export function payPayload(lines: PayLine[], type: VoucherType, boxes: CashboxDto[]): { cashboxId: string | null; lines: VoucherLineInput[] | undefined } {
  if (isPlainVoucher(lines)) return { cashboxId: lines[0].cashboxId, lines: undefined };
  return {
    // بند واحد غير شيك: حسابه في رأس السند أيضاً، لأن السجل والتقارير تقرأ الرأس. القيد من البند وحده.
    cashboxId: lines.length === 1 && lines[0].method !== 'CHECK' ? lines[0].cashboxId : null,
    lines: lines.map((l): VoucherLineInput => {
      const amount = lineAmount(l);
      if (l.method === 'CHECK') {
        if (type === 'PAYMENT') return { cashboxId: null, paymentMethod: 'CHECK', amount, checkId: l.checkId };
        return {
          cashboxId: null, paymentMethod: 'CHECK', amount,
          checkDetails: {
            checkNo: l.check.checkNo.trim(), bankName: l.check.bankName.trim(), accountHolderName: l.check.accountHolderName.trim() || null,
            beneficiaryName: l.check.beneficiaryName?.trim() || null, dueDate: l.check.dueDate, imageData: l.check.imageData,
          },
          ...(l.keepImageFrom && !l.check.imageData ? { keepCheckImageFromLineId: l.keepImageFrom } : {}),
        };
      }
      const kind = boxes.find((b) => b.id === l.cashboxId)?.account_kind;
      return {
        cashboxId: l.cashboxId, paymentMethod: kind === 'BANK' ? 'BANK' : kind === 'WALLET' ? 'WALLET' : 'CASH', amount,
        transactionRef: l.ref.trim() || null, transactionDate: l.date || null, attachmentImage: l.image,
        ...(l.method === 'INSTAPAY' ? { channel: 'INSTAPAY' as const } : {}),
      };
    }),
  };
}

const METHOD_OF_KIND: Partial<Record<string, PayMethod>> = { BANK: 'BANK', WALLET: 'WALLET', CHECKS: 'CHECK' };

/** بنود سند محفوظ، للتعديل أو للتصحيح. السند القديم بلا بنود يصير بنداً واحداً من رأسه. */
export function payLinesOf(v: VoucherRow, { keepImages, checks }: { keepImages: boolean; checks: CheckDto[] }): PayLine[] {
  const rows = v.lines ?? [];
  if (!rows.length) return [newPayLine(METHOD_OF_KIND[v.cashbox_kind ?? ''] ?? 'CASH', { cashboxId: v.cashbox_id ?? '', amount: String(Number(v.amount)) })];
  return rows.map((l) => {
    const amount = String(Number(l.amount));
    if (l.payment_method === 'CHECK') {
      const d = l.check_details;
      const received = checks.find((c) => c.id === l.check_id);
      return newPayLine('CHECK', {
        amount: v.voucher_type === 'PAYMENT' && !received ? '' : amount, checkId: received?.id ?? '', checkCurrency: received ? String(received.currency_code).toUpperCase() : '',
        check: { checkNo: d?.checkNo ?? '', bankName: d?.bankName ?? '', accountHolderName: d?.accountHolderName ?? '', beneficiaryName: d?.beneficiaryName ?? '', dueDate: String(d?.dueDate ?? '').slice(0, 10), imageData: null },
        keepImageFrom: keepImages && l.check_has_image ? l.id : null,
      });
    }
    return newPayLine(l.channel === 'INSTAPAY' ? 'INSTAPAY' : METHOD_OF_KIND[l.account_kind] ?? 'CASH', {
      cashboxId: l.cashbox_id, amount, ref: l.transaction_ref ?? '', date: String(l.transaction_date ?? '').slice(0, 10), image: l.attachment_image ?? null,
    });
  });
}

/** بصمة قصيرة لمحتوى صورة: تتغير إذا تغيّرت الصورة، ولا تحمل الصورة نفسها. */
export function imageMark(image: string | null | undefined): string {
  if (!image) return '';
  let h = 2166136261;
  for (let i = 0; i < image.length; i += 1) h = Math.imul(h ^ image.charCodeAt(i), 16777619);
  return `${image.length}:${(h >>> 0).toString(36)}`;
}

/** ما يدخل من البنود في بصمة النموذج: كل ما يُحفظ. */
export const paySignature = (lines: PayLine[]) => lines.map(({ key: _key, image, check, ...rest }) => ({ ...rest, image: imageMark(image), check: { ...check, imageData: imageMark(check.imageData) } }));
