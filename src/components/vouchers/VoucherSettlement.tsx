import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { CheckCircle2, ChevronDown, FileText, Printer, X } from 'lucide-react';
import { listOpenInvoices, type OpenInvoice, type VoucherRow, type VoucherType } from '../../lib/api/vouchersApi';
import type { CashboxDto } from '../../lib/api/cashboxesApi';
import { getCustomerStatementByCurrency, getSupplierStatementByCurrency } from '../../lib/api/partyStatementsApi';
import { balanceSideLabel } from '../../lib/statements/balanceSide';
import { balanceAfterVoucher, settlementError } from '../../lib/vouchers/settlement';
import { canAccessRoute } from '../../lib/permissionNav';
import { canSeeCustomerFinanceUser, canSeeFinanceUser } from '../../lib/priceAccess';
import { useLiveRefresh } from '../../lib/liveSync';
import { usePermissions } from '../../hooks/usePermissions';

const fmt = (n: number) => Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const Num = ({ value, currency }: { value: number; currency?: string }) => <bdi dir="ltr" className="whitespace-nowrap tabular-nums">{fmt(value)}{currency && ` ${currency}`}</bdi>;
const SHORT = 4;

/** سند فُتح من فاتورة: ‎?customerId|supplierId= &invoice= &currency= */
export function useInvoicePreset() {
  const [params] = useSearchParams();
  const no = params.get('edit') ? '' : params.get('invoice') ?? '';
  return no ? { no, currency: (params.get('currency') ?? '').toUpperCase(), partyId: params.get('customerId') ?? params.get('supplierId') ?? '' } : null;
}
export type InvoicePreset = ReturnType<typeof useInvoicePreset>;

/** صندوق بعملة الفاتورة التي فُتح منها السند، مرة واحدة بعد وصول الصناديق. */
export function usePresetCashbox(preset: InvoicePreset, cashboxes: CashboxDto[], onPick: (id: string) => void) {
  const applied = useRef('');
  useEffect(() => {
    if (!preset || !cashboxes.length || applied.current === preset.no) return;
    applied.current = preset.no;
    const box = cashboxes.find((c) => c.account_kind !== 'CHECKS' && String(c.currency_code || 'USD').toUpperCase() === preset.currency);
    if (box) onPick(box.id);
  }, [preset, cashboxes, onPick]);
}

/** رصيد الطرف وفواتيره المفتوحة للسند الجاري، والفاتورة التي يخصّها السند (فارغة = على الحساب). */
export function useVoucherSettlement({ voucherType, partyKind, partyId, currency, amount, hasCheck }: {
  voucherType: VoucherType; partyKind: string; partyId: string; currency: string; amount: string; hasCheck: boolean;
}) {
  const { user } = usePermissions();
  const side = partyKind === 'CUSTOMER' ? 'customer' as const : partyKind === 'SUPPLIER' ? 'supplier' as const : null;
  /** القبض يسدّد فاتورة بيع، والصرف يسدّد فاتورة شراء؛ وغير ذلك على الحساب. */
  const linkable = (side === 'customer' && voucherType === 'RECEIPT') || (side === 'supplier' && voucherType === 'PAYMENT');
  const seesBalance = side !== null && Boolean(user) && canAccessRoute(user!, side === 'customer' ? '/customers/statement' : '/suppliers/statement');
  /** مبالغ الفواتير لمن يرى مالية الطرف فقط؛ غيره يسجّل على الحساب كالمعتاد. */
  const seesInvoices = linkable && (side === 'customer' ? canSeeCustomerFinanceUser(user) : canSeeFinanceUser(user, 'suppliers'));
  const [balances, setBalances] = useState<Record<string, number> | null>(null);
  const [invoices, setInvoices] = useState<OpenInvoice[] | null>(null);
  const [failed, setFailed] = useState(false);
  /** الاختيار مقيّد بطرفه: تغيير الطرف يبطله من نفسه. */
  const [choice, setChoice] = useState({ party: '', no: '' });
  const request = useRef(0);

  const load = useCallback(async () => {
    const id = ++request.current;
    if (!side || !partyId) return;
    const [inv, st] = await Promise.allSettled([
      seesInvoices ? listOpenInvoices(side === 'customer' ? 'CUSTOMER' : 'SUPPLIER', partyId) : Promise.resolve(null),
      seesBalance ? (side === 'customer' ? getCustomerStatementByCurrency : getSupplierStatementByCurrency)(partyId, { period: 'full' }) : Promise.reject(new Error('no access')),
    ]);
    if (id !== request.current) return;
    setInvoices(inv.status === 'fulfilled' ? inv.value : null);
    setFailed(inv.status === 'rejected');
    setBalances(st.status === 'fulfilled' ? Object.fromEntries(st.value.data.byCurrency.map((e) => [e.currency.toUpperCase(), e.totals.closingBalance])) : null);
  }, [side, partyId, seesInvoices, seesBalance]);
  useEffect(() => { setInvoices(null); setBalances(null); setFailed(false); void load(); return () => { request.current += 1; }; }, [load]);
  useLiveRefresh(['sales', 'purchases', 'treasury', 'accounts'], () => { void load(); });

  const chosen = linkable && !hasCheck && choice.party === partyId ? choice.no : '';
  const invoice = invoices?.find((i) => i.invoiceNo === chosen && i.currencyCode === currency) ?? null;
  /** أثناء التحميل يبقى رقم المسودة كما هو، وبعده لا يُرسل إلا رقم فاتورة مفتوحة بعملة السند. */
  const invoiceNo = invoice || !invoices ? chosen : '';
  const value = Number(amount) || 0;
  return {
    side, linkable, seesInvoices, partyId, currency, hasCheck, invoices, failed, reload: load, invoice, invoiceNo,
    choose: (no: string, party = partyId) => setChoice({ party, no }),
    before: balances ? balances[currency] ?? 0 : null,
    after: balances && side ? balanceAfterVoucher(side, voucherType, balances[currency] ?? 0, value) : null,
    value,
    overpaid: settlementError(invoice, value),
    reference: invoiceNo ? { referenceDocumentType: voucherType === 'RECEIPT' ? 'SALE_INVOICE' : 'PURCHASE_INVOICE', referenceDocumentNo: invoiceNo } : null,
  };
}
export type VoucherSettlementState = ReturnType<typeof useVoucherSettlement>;

export const VoucherSettlement = ({ s, amount, onAmount, preset = null, cashboxes = [] }: { s: VoucherSettlementState; amount: string; onAmount: (v: string) => void; preset?: InvoicePreset; cashboxes?: CashboxDto[] }) => {
  const { t } = useTranslation('voucherForm');
  const [all, setAll] = useState(false);
  const [query, setQuery] = useState('');
  /** المبلغ الذي ملأه اختيار الفاتورة: يُستبدل مع اختيار غيرها، وما كتبه المستخدم لا يُمسّ. */
  const filled = useRef('');
  useEffect(() => { setAll(false); setQuery(''); filled.current = ''; }, [s.partyId]);
  /** الفاتورة التي فُتح منها السند: تُختار مرة واحدة ويُملأ المبلغ بالمتبقي، ثم الاختيار للمستخدم. */
  const applied = useRef('');
  const [missing, setMissing] = useState('');
  const presetHere = preset !== null && s.linkable && s.partyId === preset.partyId;
  useEffect(() => {
    if (!presetHere || !s.invoices || applied.current === preset!.no) return;
    const wanted = s.invoices.find((i) => i.invoiceNo === preset!.no && i.currencyCode === preset!.currency);
    if (wanted && s.currency !== preset!.currency) return;
    applied.current = preset!.no;
    if (!wanted) { setMissing(preset!.no); return; }
    s.choose(wanted.invoiceNo);
    if (!amount) { filled.current = String(wanted.remaining); onAmount(filled.current); }
  });
  const noBox = presetHere && cashboxes.length > 0 && !cashboxes.some((c) => c.account_kind !== 'CHECKS' && String(c.currency_code || 'USD').toUpperCase() === preset!.currency);
  if (!s.side || !s.partyId) return null;
  /** مسودة مربوطة يفتحها من لا يرى المبالغ: يعرف فاتورتها، وتبقى مربوطة عند حفظه. */
  const keptLink = s.linkable && !s.seesInvoices ? s.invoiceNo : '';
  if (s.before === null && s.linkable && !s.seesInvoices && !s.hasCheck && !keptLink) return null;

  const fill = (v: string) => { filled.current = v; onAmount(v); };
  const pick = (inv: OpenInvoice | null) => {
    s.choose(inv?.invoiceNo ?? '');
    if (!amount || amount === filled.current) fill(inv ? String(inv.remaining) : '');
  };
  const mine = (s.invoices ?? []).filter((i) => i.currencyCode === s.currency);
  const others = [...new Set((s.invoices ?? []).filter((i) => i.currencyCode !== s.currency).map((i) => i.currencyCode))];
  const q = query.trim().toLowerCase();
  const found = q ? mine.filter((i) => i.invoiceNo.toLowerCase().includes(q)) : mine;
  const shown = all || q ? found : [...new Set([...mine.slice(0, SHORT), ...(s.invoice ? [s.invoice] : [])])];
  const balance = (n: number) => <><Num value={n} currency={s.currency} /> <span className="text-[13px] font-semibold">{Math.abs(n) < 0.005 ? t('settled') : balanceSideLabel(s.side!, n)}</span></>;
  const option = 'flex min-h-11 w-full items-center gap-3 rounded-[9px] border px-3 py-2 text-start text-sm transition';
  const cls = (on: boolean) => `${option} ${on ? 'border-[#54349A] bg-[#F4F1FA] font-bold text-[#54349A]' : 'border-[#E5E3EB] bg-white text-[#242333] hover:bg-[#F8F8FA]'}`;
  const dot = (on: boolean) => <span aria-hidden className={`h-4 w-4 shrink-0 rounded-full border-2 ${on ? 'border-[#54349A] bg-[#54349A] shadow-[inset_0_0_0_2px_#fff]' : 'border-[#B9B5C6]'}`} />;

  return (
    <div className="space-y-3 rounded-[11px] border border-[#E5E3EB] bg-[#FBFAFD] p-3" data-testid="voucher-settlement">
      {s.before !== null && (
        <dl className="flex flex-wrap items-baseline gap-x-6 gap-y-1 text-sm" data-testid="voucher-balance">
          <div className="flex flex-wrap items-baseline gap-x-2"><dt className="text-[#68657A]">{t('balance')}</dt><dd className="font-bold text-[#242333]">{balance(s.before)}</dd></div>
          {s.value > 0 && <div className="flex flex-wrap items-baseline gap-x-2"><dt className="text-[#68657A]">{t('after')}</dt><dd className="font-bold text-[#54349A]" data-testid="voucher-balance-after">{balance(s.after!)}</dd></div>}
        </dl>
      )}
      {keptLink && <p className="text-sm text-[#242333]" data-testid="voucher-kept-link">{t('keptLink')} <bdi dir="ltr" className="font-bold">{keptLink}</bdi></p>}
      {s.linkable && s.hasCheck && <p className="text-[13px] text-[#68657A]">{t('check')}</p>}
      {s.linkable && !s.hasCheck && s.failed && <button type="button" onClick={() => void s.reload()} className="min-h-11 text-start text-sm font-bold text-rose-700 underline underline-offset-4">{t('loadFailed')}</button>}
      {s.linkable && !s.hasCheck && s.invoices && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm font-bold text-[#242333]" id="voucher-for-what">{t('forWhat')}</p>
            {mine.length > SHORT * 2 && <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t('search')} aria-label={t('search')} className="h-10 w-40 rounded-[9px] border border-[#D5D2DE] bg-white px-3 text-sm" />}
          </div>
          <div role="radiogroup" aria-labelledby="voucher-for-what" className="space-y-1.5">
            <button type="button" role="radio" aria-checked={!s.invoice} onClick={() => pick(null)} className={cls(!s.invoice)} data-testid="voucher-on-account">
              {dot(!s.invoice)}<span>{t('onAccount')}</span><span className="text-[13px] font-normal text-[#68657A]">{t('onAccountHint')}</span>
            </button>
            {shown.map((i) => {
              const on = i.invoiceNo === s.invoice?.invoiceNo;
              return (
                <button key={i.id} type="button" role="radio" aria-checked={on} onClick={() => pick(i)} className={cls(on)} data-testid="voucher-invoice">
                  {dot(on)}
                  <span className="min-w-0 flex-1"><bdi dir="ltr" className="font-bold">{i.invoiceNo}</bdi> <bdi dir="ltr" className="text-[13px] font-normal text-[#68657A]">{i.invoiceDate}</bdi></span>
                  <span className="shrink-0"><span className="text-[13px] font-normal text-[#68657A]">{t('remaining')}</span> <b><Num value={i.remaining} currency={i.currencyCode} /></b></span>
                </button>
              );
            })}
          </div>
          {presetHere && missing && !s.invoice && <p role="status" data-testid="voucher-preset-missing" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm font-bold text-amber-900">{t('notOpen', { no: missing })}</p>}
          {noBox && !missing && <p role="status" data-testid="voucher-preset-no-box" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm font-bold text-amber-900">{t('noBox', { no: preset!.no, currency: preset!.currency })}</p>}
          {q && !found.length && <p className="text-[13px] text-[#68657A]">{t('noMatch')}</p>}
          {!q && !all && mine.length > shown.length && <button type="button" onClick={() => setAll(true)} className="block min-h-11 text-sm font-bold text-[#54349A] hover:underline">{t('showAll', { count: mine.length })}</button>}
          {!mine.length && <p className="text-[13px] text-[#68657A]">{t('none', { currency: s.currency })}</p>}
          {others.length > 0 && <p className="text-[13px] text-[#68657A]">{t('otherCurrency', { list: others.join('، ') })}</p>}
          {s.invoice && Math.abs(s.value - s.invoice.remaining) > 0.005 && (
            <button type="button" data-testid="voucher-pay-full" onClick={() => fill(String(s.invoice!.remaining))} className="inline-flex min-h-11 items-center gap-2 rounded-[9px] border border-[#54349A] bg-white px-4 text-sm font-bold text-[#54349A] hover:bg-[#F4F1FA]">
              {t('payFull')} <Num value={s.invoice.remaining} currency={s.currency} />
            </button>
          )}
          {s.overpaid && s.invoice && <p role="alert" data-testid="voucher-overpaid" className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm font-bold text-rose-800">{t('over', { no: s.invoice.invoiceNo, remaining: fmt(s.invoice.remaining), currency: s.currency })}</p>}
          {mine.length > 0 && <p className="text-[12.5px] leading-relaxed text-[#68657A]">{t('openNote')}</p>}
        </div>
      )}
    </div>
  );
};

/** ما يندر استعماله: مطويّ، ويبقى ظاهراً ما دام فيه قيمة مؤثرة في السند. */
export const VoucherExtras = ({ hint, used, children }: { hint: string; used: boolean; children: React.ReactNode }) => {
  const { t } = useTranslation('voucherForm');
  const [open, setOpen] = useState(false);
  const shown = open || used;
  return (
    <div className="rounded-[11px] border border-[#E5E3EB]">
      <button type="button" data-testid="voucher-extras" aria-expanded={shown} disabled={used} onClick={() => setOpen((v) => !v)} className="flex min-h-12 w-full items-center gap-2 px-3 text-start text-sm font-bold text-[#4C495E] enabled:hover:bg-[#F8F8FA]">
        <ChevronDown className={`h-4 w-4 shrink-0 transition ${shown ? 'rotate-180' : ''}`} />{t('more')}<span className="min-w-0 truncate text-[13px] font-normal text-[#68657A]">{hint}</span>
      </button>
      {shown && <div className="space-y-4 border-t border-[#E5E3EB] p-3">{children}</div>}
    </div>
  );
};

export const VoucherSavedBar = ({ voucher, onOpen, onPrint, onDismiss }: { voucher: VoucherRow; onOpen: () => void; onPrint: () => void; onDismiss: () => void }) => {
  const { t } = useTranslation('voucherForm');
  const btn = 'inline-flex min-h-11 items-center gap-2 rounded-[9px] border border-emerald-300 bg-white px-3 text-sm font-bold text-emerald-900 hover:bg-emerald-100';
  return (
    <div role="status" data-testid="voucher-saved" className="flex flex-wrap items-center gap-3 rounded-xl border border-emerald-300 bg-emerald-50 px-4 py-3 text-emerald-950">
      <CheckCircle2 className="h-5 w-5 shrink-0 text-emerald-600" />
      <p className="min-w-0 flex-1 basis-56 text-sm font-semibold">
        {t(voucher.voucher_type === 'RECEIPT' ? 'savedReceipt' : 'savedPayment')} <bdi dir="ltr" className="font-bold">{voucher.voucher_no}</bdi> · <b><Num value={Number(voucher.amount)} currency={voucher.currency_code} /></b> · {voucher.party_name}
        {voucher.reference_document_no && <> · <bdi dir="ltr">{voucher.reference_document_no}</bdi></>}
      </p>
      <div className="flex items-center gap-2">
        <button type="button" onClick={onOpen} className={btn}><FileText className="h-4 w-4" />{t('open')}</button>
        <button type="button" onClick={onPrint} className={btn}><Printer className="h-4 w-4" />{t('print')}</button>
        <button type="button" onClick={onDismiss} aria-label={t('dismiss')} className="inline-flex h-11 w-11 items-center justify-center rounded-[9px] text-emerald-900 hover:bg-emerald-100"><X className="h-4 w-4" /></button>
      </div>
    </div>
  );
};
