import i18n from '../../i18n/config';

const t = (key: string, options?: Record<string, unknown>) => i18n.t(key, { ns: 'terminology', ...options });

export type VoucherNarrativeCheck = {
  checkNo?: string | null;
  bankName?: string | null;
  dueDate?: string | null;
  amount?: number | string | null;
};

export type VoucherNarrativeLineMethod = {
  paymentMethod?: string | null;
  channel?: string | null;
  accountKind?: string | null;
  amount?: number | string | null;
};

export type VoucherNarrativeInput = {
  voucherType: 'RECEIPT' | 'PAYMENT';
  partyName: string;
  amount: number;
  currencyCode: string;
  paymentMethod?: string | null;
  cashboxName?: string | null;
  referenceDocumentNo?: string | null;
  purpose?: string | null;
  description?: string | null;
  checks?: VoucherNarrativeCheck[] | null;
  lineMethods?: VoucherNarrativeLineMethod[] | null;
};

type CanonicalMethod = 'CASH' | 'BANK' | 'INSTAPAY' | 'WALLET' | 'CHECK';

function canonicalLineMethod(l: VoucherNarrativeLineMethod): CanonicalMethod | '' {
  const pm = String(l.paymentMethod ?? '').trim().toUpperCase();
  const ch = String(l.channel ?? '').trim().toUpperCase();
  const kind = String(l.accountKind ?? '').trim().toUpperCase();
  if (!pm && !ch && !kind) return '';
  if (pm === 'CHECK' || pm === 'CHEQUE' || kind === 'CHECKS') return 'CHECK';
  if (ch === 'INSTAPAY' || pm === 'INSTAPAY') return 'INSTAPAY';
  if (pm === 'WALLET' || kind === 'WALLET') return 'WALLET';
  if (pm === 'BANK' || pm === 'TRANSFER' || pm === 'BANK_TRANSFER' || kind === 'BANK') return 'BANK';
  return 'CASH';
}

function formatCheckLabel(checks: VoucherNarrativeCheck[], isAr: boolean): string {
  const valid = checks.filter((c) => String(c.checkNo ?? '').trim());
  if (!valid.length) return isAr ? 'بموجب شيك' : 'çek ile';
  const parts = valid.map((c) => {
    const no = String(c.checkNo ?? '').trim();
    const bank = String(c.bankName ?? '').trim();
    const due = String(c.dueDate ?? '').trim().slice(0, 10);
    if (isAr) {
      let s = `رقم ${no}`;
      if (bank) s += ` — ${bank}`;
      if (due) s += ` (استحقاق ${due})`;
      return s;
    }
    let s = `${no}`;
    if (bank) s += ` — ${bank}`;
    if (due) s += ` (vade ${due})`;
    return s;
  });
  if (isAr) return `بموجب شيك ${parts.join('، ')}`;
  return `${parts.join(', ')} numaralı çek ile`;
}

function methodPhrase(method: CanonicalMethod, checks: VoucherNarrativeCheck[], isAr: boolean): string {
  if (method === 'CASH') return t('voucherNarrative.cashOnly');
  if (method === 'BANK') return t('voucherNarrative.viaBankTransfer');
  if (method === 'INSTAPAY') return t('voucherNarrative.viaInstapay');
  if (method === 'WALLET') return t('voucherNarrative.viaWallet');
  if (method === 'CHECK') return formatCheckLabel(checks, isAr);
  return '';
}

function paymentMethodLabel(
  input: Pick<VoucherNarrativeInput, 'paymentMethod' | 'checks' | 'lineMethods' | 'currencyCode'>,
): { label: string; isCashOnly: boolean } {
  const isAr = i18n.language === 'ar';
  const checks = (input.checks ?? []).filter((c) => String(c.checkNo ?? '').trim());
  const rawLines = input.lineMethods ?? [];

  const groupedAmounts = new Map<CanonicalMethod, number>();
  let hasLineAmounts = false;
  for (const line of rawLines) {
    const m = canonicalLineMethod(line);
    if (!m) continue;
    const amt = Number(line.amount);
    const add = Number.isFinite(amt) && amt > 0 ? amt : 0;
    if (add > 0) hasLineAmounts = true;
    groupedAmounts.set(m, (groupedAmounts.get(m) ?? 0) + add);
  }
  if (checks.length > 0 && !groupedAmounts.has('CHECK')) {
    const checksSum = checks.reduce((sum, c) => {
      const n = Number(c.amount);
      return sum + (Number.isFinite(n) && n > 0 ? n : 0);
    }, 0);
    if (checksSum > 0) hasLineAmounts = true;
    groupedAmounts.set('CHECK', checksSum);
  }

  const distinctMethods = Array.from(groupedAmounts.keys());

  if (distinctMethods.length > 1) {
    const segments = distinctMethods
      .map((m) => {
        const phrase = methodPhrase(m, checks, isAr);
        if (!phrase) return '';
        const sum = groupedAmounts.get(m) ?? 0;
        if (hasLineAmounts && sum > 0) {
          return `${formatAmountLabel(sum, input.currencyCode)} ${phrase}`;
        }
        return phrase;
      })
      .filter(Boolean);
    const joined = segments.join(' + ');
    return { label: hasLineAmounts ? `(${joined})` : joined, isCashOnly: false };
  }

  // وجود بنود شيك أو تفاصيل شيكات يمنع وصف السند بأنه «نقداً» نهائياً (N-0249).
  if (checks.length > 0 || distinctMethods[0] === 'CHECK') {
    return { label: formatCheckLabel(checks, isAr), isCashOnly: false };
  }

  if (distinctMethods.length === 1) {
    const only = distinctMethods[0];
    if (only === 'CASH') return { label: t('voucherNarrative.cashOnly'), isCashOnly: true };
    return { label: methodPhrase(only, checks, isAr), isCashOnly: false };
  }

  const m = String(input.paymentMethod ?? 'CASH').trim().toUpperCase();
  if (m === 'CASH') return { label: t('voucherNarrative.cashOnly'), isCashOnly: true };
  if (m === 'CHECK' || m === 'CHEQUE') return { label: isAr ? 'بموجب شيك' : 'çek ile', isCashOnly: false };
  if (m === 'INSTAPAY') return { label: t('voucherNarrative.viaInstapay'), isCashOnly: false };
  if (m === 'BANK') return { label: t('voucherNarrative.viaBankTransfer'), isCashOnly: false };
  if (m === 'TRANSFER') return { label: t('voucherNarrative.viaTransfer'), isCashOnly: false };
  if (m === 'WALLET') return { label: t('voucherNarrative.viaWallet'), isCashOnly: false };
  return { label: '', isCashOnly: false };
}

function formatAmountLabel(amount: number, currencyCode: string): string {
  const code = currencyCode.trim().toUpperCase() || 'USD';
  const value = Number.isFinite(amount) ? amount : 0;
  const formatted = value % 1 === 0 ? String(Math.round(value)) : value.toFixed(2);
  return `${formatted} ${code}`;
}

const HONORIFIC_PREFIX_RE: Record<string, RegExp> = {
  ar: /^(السيد|السيدة|الأستاذ|الأستاذة)\s/,
  tr: /^(Sayın|Bay|Bayan)\s/,
};

function partyWithHonorific(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return '—';
  const lang = i18n.language === 'ar' ? 'ar' : 'tr';
  if (HONORIFIC_PREFIX_RE[lang].test(trimmed)) return trimmed;
  return t('voucherNarrative.honorificPrefix', { name: trimmed });
}

function purposeLabel(purpose?: string | null): string {
  const p = String(purpose ?? '').trim().toUpperCase();
  if (p === 'ADVANCE') return t('voucherNarrative.purposeAdvance');
  if (p === 'ADVANCE_REFUND') return t('voucherNarrative.purposeAdvanceRefund');
  if (p === 'COMPENSATION') return t('voucherNarrative.purposeCompensation');
  if (p === 'OTHER') return t('voucherNarrative.purposeOther');
  if (p === 'INVOICE_PAYMENT') return t('voucherNarrative.purposeInvoicePayment');
  return '';
}

/** البيان المختصر في بطاقة بيانات العميل/المستفيد */
export function buildVoucherMetaStatement(input: VoucherNarrativeInput): string {
  const desc = String(input.description ?? '').trim();
  if (desc) return desc;

  const { label: payLabel, isCashOnly } = paymentMethodLabel(input);
  const purposeText = purposeLabel(input.purpose);
  const ref = String(input.referenceDocumentNo ?? '').trim();

  if (input.voucherType === 'RECEIPT' && ref) {
    return purposeText
      ? t('voucherNarrative.metaReceiptWithRefAndPurpose', { purpose: purposeText, ref })
      : t('voucherNarrative.metaReceiptWithRefNoPurpose', { ref });
  }
  if (input.voucherType === 'RECEIPT') {
    const party = input.partyName.trim();
    if (purposeText && party) return t('voucherNarrative.metaReceiptNoRefWithPurposeAndParty', { purpose: purposeText, party });
    if (party) return t('voucherNarrative.metaReceiptNoRefWithParty', { party });
    if (!isCashOnly && payLabel) return payLabel;
    return purposeText || t('voucherNarrative.metaReceiptCashOnly');
  }
  const party = input.partyName.trim();
  if (purposeText && party) return t('voucherNarrative.metaPaymentWithPurposeAndParty', { purpose: purposeText, party });
  if (party) return t('voucherNarrative.metaPaymentWithParty', { party });
  if (!isCashOnly && payLabel) return payLabel;
  return purposeText || t('voucherNarrative.metaPaymentCashOnly');
}

/**
 * الفقرة الكاملة أسفل السند — النص الذي يريد الاستاذ بشير مراجعته قبل التنفيذ.
 *
 * أمثلة:
 * - قبض نقدي: تم استلام مبلغ 110 USD نقداً مقابل كشف الفاتورة رقم FB000006.
 * - قبض بشيك: تم استلام مبلغ 3 USD بموجب شيك رقم CHK1 — بنك ... من السيد ...
 * - صرف: تم صرف مبلغ 350 USD إلى السيد نبيل حمصي من الصندوق الرئيسي.
 */
export function buildVoucherNarrativeParagraph(input: VoucherNarrativeInput): string {
  const amountLabel = formatAmountLabel(input.amount, input.currencyCode);
  const { label: payMethod, isCashOnly } = paymentMethodLabel(input);
  const paySuffix = payMethod ? ` ${payMethod}` : '';
  const party = partyWithHonorific(input.partyName);
  const cashbox = String(input.cashboxName ?? '').trim() || t('voucherNarrative.defaultCashbox');
  const ref = String(input.referenceDocumentNo ?? '').trim();
  const desc = String(input.description ?? '').trim();

  if (input.voucherType === 'RECEIPT') {
    if (ref) {
      const refType = String((input as { referenceDocumentType?: string | null }).referenceDocumentType ?? '').trim().toUpperCase();
      if (refType === 'CUSTOMER_ORDER') {
        return `تم استلام مبلغ ${amountLabel}${paySuffix} مقابل طلبية رقم ${ref}.`;
      }
      return t('voucherNarrative.paragraphReceiptWithRef', { amount: amountLabel, method: paySuffix, ref });
    }
    if (desc) {
      return t('voucherNarrative.paragraphReceiptWithDesc', { amount: amountLabel, method: paySuffix, party, desc });
    }
    return t('voucherNarrative.paragraphReceiptPlain', { amount: amountLabel, method: paySuffix, party });
  }

  const paymentAmountWithMethod = !isCashOnly && paySuffix ? `${amountLabel}${paySuffix}` : amountLabel;
  if (desc && !ref) {
    return t('voucherNarrative.paragraphPaymentWithDescNoRef', { amount: paymentAmountWithMethod, party, cashbox, desc });
  }
  if (ref) {
    return t('voucherNarrative.paragraphPaymentWithRef', { amount: paymentAmountWithMethod, party, cashbox, ref });
  }
  return t('voucherNarrative.paragraphPaymentPlain', { amount: paymentAmountWithMethod, party, cashbox });
}

/** أجزاء الفقرة للتمييز البصري (المبلغ والمرجع بخط عريض في القالب) */
export function buildVoucherNarrativeParts(input: VoucherNarrativeInput): {
  beforeAmount: string;
  amount: string;
  middle: string;
  highlight?: string;
  after: string;
} {
  const amountLabel = formatAmountLabel(input.amount, input.currencyCode);
  const paragraph = buildVoucherNarrativeParagraph(input);
  const idx = paragraph.indexOf(amountLabel);
  if (idx < 0) {
    return { beforeAmount: paragraph, amount: amountLabel, middle: '', after: '' };
  }
  const beforeAmount = paragraph.slice(0, idx);
  const afterAmount = paragraph.slice(idx + amountLabel.length);
  const ref = String(input.referenceDocumentNo ?? '').trim();
  if (ref && afterAmount.includes(ref)) {
    const refIdx = afterAmount.indexOf(ref);
    return {
      beforeAmount,
      amount: amountLabel,
      middle: afterAmount.slice(0, refIdx),
      highlight: ref,
      after: afterAmount.slice(refIdx + ref.length),
    };
  }
  return { beforeAmount, amount: amountLabel, middle: '', after: afterAmount };
}
