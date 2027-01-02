import i18n from '../../i18n/config';
import type { AuthUser } from '../api/authApi';
import type { VoucherLineRow, VoucherRow } from '../api/vouchersApi';
import { cashboxNameText } from '../serverTextTr';
import type { PayMethod } from './paymentMeans';

export type VoucherActionKey = 'view' | 'create' | 'edit' | 'delete' | 'approve' | 'print' | 'export';

/**
 * C-077 (8): فحص صلاحيات السند الموحّد لكلٍّ من وضع الأدوار (منع المشاهد من الكتابة) ووضع المصفوفة المخصّصة.
 */
export function canVoucherAction(
  user: Pick<AuthUser, 'role' | 'permMode' | 'permMatrix'> | null | undefined,
  action: VoucherActionKey,
): boolean {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.permMode === 'CUSTOM') {
    return (user.permMatrix ?? []).includes(`p:treasury.vouchers.${action}`);
  }
  if (user.role === 'viewer') {
    return action === 'view' || action === 'print' || action === 'export';
  }
  return true;
}

/** يستنتج وسيلة بند واحد من نوع الحساب والقناة وبيانات الشيك. */
export function resolveLinePayMethod(
  line: Pick<VoucherLineRow, 'payment_method' | 'account_kind' | 'channel' | 'check_id' | 'check_no' | 'check_details'>,
): PayMethod {
  if (
    line.payment_method === 'CHECK' ||
    line.account_kind === 'CHECKS' ||
    Boolean(line.check_id) ||
    Boolean(line.check_no) ||
    Boolean(line.check_details?.checkNo)
  ) {
    return 'CHECK';
  }
  if (line.channel === 'INSTAPAY') return 'INSTAPAY';
  if (line.payment_method === 'WALLET' || line.account_kind === 'WALLET') return 'WALLET';
  if (line.payment_method === 'BANK' || line.account_kind === 'BANK') return 'BANK';
  return 'CASH';
}

/** يستنتج وسيلة رأس السند القديم الذي لا يحمل بنوداً في voucher_lines. */
export function resolveHeaderPayMethod(
  voucher: Pick<VoucherRow, 'payment_method' | 'cashbox_kind'>,
): Exclude<PayMethod, 'INSTAPAY'> {
  const pm = String(voucher.payment_method ?? '').trim().toUpperCase();
  const kind = String(voucher.cashbox_kind ?? '').trim().toUpperCase();
  if (pm === 'CHECK' || kind === 'CHECKS') return 'CHECK';
  if (pm === 'WALLET' || kind === 'WALLET') return 'WALLET';
  if (pm === 'BANK' || pm === 'TRANSFER' || pm === 'BANK_TRANSFER' || kind === 'BANK') return 'BANK';
  return 'CASH';
}

/** اسم وسيلة دفع واحدة مترجماً من voucherForm.means.method.* */
export function payMethodLabel(method: PayMethod, lng?: string): string {
  return String(i18n.t(`means.method.${method}`, { ns: 'voucherForm', ...(lng ? { lng } : {}) }));
}

export type VoucherMethodSource = Pick<VoucherRow, 'payment_method' | 'cashbox_kind'> & {
  lines?: Array<Pick<VoucherLineRow, 'payment_method' | 'account_kind' | 'channel' | 'check_id' | 'check_no' | 'check_details'>> | null;
};

/**
 * C-077 (1): دالة واحدة مشتركة لاسم وسيلة الدفع في السند من بنوده، تستعملها التفاصيل والسجل والطباعة وتيليغرام:
 * - بلا بنود: من الرأس.
 * - وسيلة واحدة مهما كان عدد البنود: اسمها، و«شيكات (N)» لعدة شيكات.
 * - أكثر من وسيلة: «متعدد الوسائل».
 */
export function voucherPaymentMethodLabel(
  voucher: VoucherMethodSource,
  opts?: { lng?: string },
): string {
  const lng = opts?.lng;
  const lines = voucher.lines ?? [];
  if (!lines.length) {
    return payMethodLabel(resolveHeaderPayMethod(voucher), lng);
  }
  const methods = lines.map(resolveLinePayMethod);
  const distinct = new Set(methods);
  if (distinct.size > 1) {
    return String(i18n.t('multiMethods', { ns: 'bondDetails', ...(lng ? { lng } : {}) }));
  }
  const only = methods[0];
  if (only === 'CHECK' && lines.length > 1) {
    return String(i18n.t('checksCount', { ns: 'bondDetails', count: lines.length, ...(lng ? { lng } : {}) }));
  }
  return payMethodLabel(only, lng);
}

export interface NormalizedVoucherDisplayLine {
  id: string;
  method: PayMethod;
  methodLabel: string;
  accountName: string;
  cashboxId: string | null;
  amount: number;
  currencyCode: string;
  transactionRef: string | null;
  transactionDate: string | null;
  attachmentImage: string | null;
  checkId: string | null;
  checkNo: string | null;
  checkBankName: string | null;
  checkDueDate: string | null;
  checkStatus: string | null;
  checkHolderName: string | null;
  checkBeneficiaryName: string | null;
  checkHasImage: boolean;
}

/**
 * تطبيع بنود السند لجدول «وسائل الدفع» في التفاصيل والطباعة:
 * السند القديم بلا بنود يظهر بسطر واحد مشتق من الرأس.
 */
export function normalizeVoucherDisplayLines(
  voucher: Pick<
    VoucherRow,
    'amount' | 'currency_code' | 'payment_method' | 'cashbox_id' | 'cashbox_name' | 'cashbox_kind' | 'lines'
  >,
  opts?: { lng?: string },
): NormalizedVoucherDisplayLine[] {
  const lng = opts?.lng;
  const checksPortfolio = String(i18n.t('party.checksPortfolio', { ns: 'bondDetails', ...(lng ? { lng } : {}) }));
  const currency = String(voucher.currency_code || 'USD').trim().toUpperCase();
  const lines = voucher.lines ?? [];

  if (!lines.length) {
    const method = resolveHeaderPayMethod(voucher);
    const rawBox = voucher.cashbox_name ? cashboxNameText(voucher.cashbox_name) : '';
    return [
      {
        id: 'header',
        method,
        methodLabel: payMethodLabel(method, lng),
        accountName: rawBox || (method === 'CHECK' ? checksPortfolio : ''),
        cashboxId: voucher.cashbox_id ?? null,
        amount: Number(voucher.amount) || 0,
        currencyCode: currency,
        transactionRef: null,
        transactionDate: null,
        attachmentImage: null,
        checkId: null,
        checkNo: null,
        checkBankName: null,
        checkDueDate: null,
        checkStatus: null,
        checkHolderName: null,
        checkBeneficiaryName: null,
        checkHasImage: false,
      },
    ];
  }

  return lines.map((line, index) => {
    const method = resolveLinePayMethod(line);
    const checkNo = (line.check_no ?? line.check_details?.checkNo ?? '').trim() || null;
    const rawBox = line.cashbox_name ? cashboxNameText(line.cashbox_name) : '';
    const accountName = rawBox || (method === 'CHECK' ? checksPortfolio : '');
    const txRef = (line.transaction_ref ?? '').trim() || null;
    const txDate = line.transaction_date ? String(line.transaction_date).slice(0, 10) : null;
    return {
      id: line.id || `line-${index}`,
      method,
      methodLabel: payMethodLabel(method, lng),
      accountName,
      cashboxId: line.cashbox_id ?? null,
      amount: Number(line.amount) || 0,
      currencyCode: String(line.currency_code || currency).trim().toUpperCase(),
      transactionRef: txRef,
      transactionDate: txDate,
      attachmentImage: line.attachment_image ?? null,
      checkId: line.check_id ?? null,
      checkNo,
      checkBankName: (line.check_bank_name ?? line.check_details?.bankName ?? '').trim() || null,
      checkDueDate: (line.check_due_date ?? line.check_details?.dueDate ?? '').slice(0, 10) || null,
      checkStatus: line.check_status ?? null,
      checkHolderName: (line.check_details?.accountHolderName ?? '').trim() || null,
      checkBeneficiaryName: (line.check_details?.beneficiaryName ?? '').trim() || null,
      checkHasImage: Boolean(line.check_has_image),
    };
  });
}

/**
 * ملخص الحساب/الصندوق لعرضه في سجل السندات وتيليغرام:
 * - حساب واحد: اسمه.
 * - أكثر من حساب: «N حسابات» (أو «حسابان» بالعربية لـ 2) بدل «—».
 */
export function voucherAccountsSummary(
  voucher: Pick<
    VoucherRow,
    'amount' | 'currency_code' | 'payment_method' | 'cashbox_id' | 'cashbox_name' | 'cashbox_kind' | 'lines'
  >,
  opts?: { lng?: string },
): string {
  const lng = opts?.lng;
  const displayLines = normalizeVoucherDisplayLines(voucher, opts);
  const uniqueAccounts = new Map<string, string>();
  for (const l of displayLines) {
    const key = l.cashboxId || (l.method === 'CHECK' ? '__CHECKS__' : l.accountName);
    if (key && l.accountName && !uniqueAccounts.has(key)) {
      uniqueAccounts.set(key, l.accountName);
    }
  }
  if (uniqueAccounts.size === 0) {
    return voucher.cashbox_name ? cashboxNameText(voucher.cashbox_name) : '';
  }
  if (uniqueAccounts.size === 1) {
    return [...uniqueAccounts.values()][0];
  }
  const activeLng = (lng ?? i18n.language ?? 'ar').toLowerCase();
  if (uniqueAccounts.size === 2 && activeLng.startsWith('ar')) {
    return String(i18n.t('accountsTwo', { ns: 'bondDetails', ...(lng ? { lng } : {}) }));
  }
  return String(i18n.t('accountsCount', { ns: 'bondDetails', count: uniqueAccounts.size, ...(lng ? { lng } : {}) }));
}
