import React from 'react';
import { useTranslation } from 'react-i18next';
import { Banknote, Building2, FileCheck2, Smartphone, Trash2, Zap } from 'lucide-react';
import { CheckPicker } from '../checks/CheckPicker';
import { DateInput } from '../common/DateInput';
import { CheckImageInput } from '../treasury/CheckEntryFields';
import { BTN_SOFT, FIELD, Money } from '../treasury/treasuryUi';
import type { CashboxDto } from '../../lib/api/cashboxesApi';
import type { CheckDto } from '../../lib/api/checksApi';
import type { VoucherType } from '../../lib/api/vouchersApi';
import { accountsFor, methodsFor, newPayLine, type PayErrors, type PayField, type PayLine, type PayMethod } from '../../lib/vouchers/paymentMeans';

const ICONS: Record<PayMethod, React.ComponentType<{ className?: string }>> = { CASH: Banknote, BANK: Building2, INSTAPAY: Zap, WALLET: Smartphone, CHECK: FileCheck2 };

/** على الجوال سطر لوحده تحت اسم الوسيلة، فيبقى زر الحذف بجانب الاسم. */
const imageBox = 'order-last w-full sm:order-none sm:w-auto';

const Cell = ({ label, error, id, className = '', children }: { label: string; error?: string; id: string; className?: string; children: React.ReactNode }) => (
  <div className={`min-w-0 ${className}`}>
    <label htmlFor={id} className="mb-1 block text-[13px] font-bold text-[#68657A]">{label}</label>
    {children}
    {error && <p role="alert" id={`${id}-error`} data-testid="pay-error" className="mt-1 text-[13px] font-bold text-rose-700">{error}</p>}
  </div>
);

/** وسائل دفع السند، للقبض والدفع معاً: بند لكل وسيلة، وحقول كل بند حسب وسيلته. */
export const PaymentMeans = ({ type, currency, lines, onChange, errors, showErrors, cashboxes, checks, onPickCheck }: {
  type: VoucherType;
  currency: string;
  lines: PayLine[];
  onChange: (lines: PayLine[]) => void;
  errors: PayErrors[];
  /** بعد محاولة الحفظ: تظهر رسالة كل حقل ناقص تحته. */
  showErrors: boolean;
  cashboxes: CashboxDto[];
  checks: CheckDto[];
  onPickCheck: (key: string, check: CheckDto | null) => void;
}) => {
  const { t } = useTranslation('voucherForm');
  const patch = (key: string, p: Partial<PayLine>) => onChange(lines.map((l) => (l.key === key ? { ...l, ...p } : l)));
  const add = (method: PayMethod) => {
    const line = newPayLine(method, { cashboxId: accountsFor(method, currency, cashboxes)[0]?.id ?? '' });
    // البند النقدي الأول إن لم يُكتب فيه شيء: الوسيلة الجديدة تحلّ محله، فلا يبقى بند فارغ يمنع الحفظ
    const only = lines.length === 1 ? lines[0] : null;
    const untouched = only && !only.amount && !only.ref.trim() && !only.date && !only.image && !only.checkId && !only.check.checkNo.trim() && !only.check.bankName.trim() && !only.check.imageData && !only.keepImageFrom;
    onChange(untouched && only.method === 'CASH' && method !== 'CASH' ? [line] : [...lines, line]);
  };

  return (
    <section className="space-y-3" data-testid="payment-means">
      <h4 className="text-[15px] font-bold text-[#242333]">{t('means.title')}</h4>
      {lines.map((l, i) => {
        const id = (f: string) => `${l.key}-${f}`;
        const Icon = ICONS[l.method];
        const err = (f: PayField) => {
          const code = errors[i]?.[f];
          // ما لا يُصلَح بالكتابة يظهر فوراً، والناقص بعد محاولة الحفظ
          if (!code || (!showErrors && !['noAccounts', 'checkCurrency', 'instapay'].includes(code) && !(code === 'account' && cashboxes.length > 0 && !l.cashboxId))) return undefined;
          return t(`means.error.${code}`, { method: t(`means.method.${l.method}`), currency });
        };
        const invalid = (f: PayField) => (err(f) ? { 'aria-invalid': true, 'aria-describedby': `${id(f)}-error` } : {});
        const field = (f: PayField) => `${FIELD} ${err(f) ? '!border-rose-500' : ''}`;
        const amount = (
          <Cell label={t('means.amount', { currency })} error={err('amount')} id={id('amount')}>
            <input id={id('amount')} data-testid="pay-amount" type="number" inputMode="decimal" min="0" step="0.01" dir="ltr" value={l.amount} onChange={(e) => patch(l.key, { amount: e.target.value })} {...invalid('amount')} className={`${field('amount')} text-end font-bold tabular-nums`} />
          </Cell>
        );
        return (
          <div key={l.key} data-testid="pay-line" data-method={l.method} role="group" aria-label={`${i + 1}. ${t(`means.method.${l.method}`)}`} className="rounded-[11px] border border-[#E5E3EB] bg-[#FBFAFD] p-3">
            <div className="mb-1.5 flex flex-wrap items-center gap-2">
              <span className="me-auto inline-flex min-h-8 min-w-0 items-center gap-2 text-[15px] font-bold text-[#54349A]"><Icon className="h-4 w-4 shrink-0" />{t(`means.method.${l.method}`)}</span>
              {l.method === 'CHECK' ? type === 'RECEIPT' && (
                <div className={imageBox}><CheckImageInput compact label={t('means.checkImage')} value={l.check.imageData} savedNote={l.keepImageFrom ? t('means.imageKept') : undefined}
                  onChange={(imageData) => patch(l.key, { check: { ...l.check, imageData }, ...(imageData === null ? { keepImageFrom: null } : {}) })} /></div>
              ) : l.method !== 'CASH' && <div className={imageBox}><CheckImageInput compact label={t('means.receipt')} value={l.image} onChange={(image) => patch(l.key, { image })} /></div>}
              {lines.length > 1 && (
                <button type="button" data-testid="pay-remove" aria-label={t('means.remove', { method: t(`means.method.${l.method}`) })} onClick={() => onChange(lines.filter((x) => x.key !== l.key))} className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-[#68657A] hover:bg-rose-50 hover:text-rose-700"><Trash2 className="h-4 w-4" /></button>
              )}
            </div>
            {err('method') && <p role="alert" data-testid="pay-error" className="mb-2 text-[13px] font-bold text-rose-700">{err('method')}</p>}

            {l.method !== 'CHECK' ? (
              <div className={`grid grid-cols-1 gap-x-3 gap-y-2.5 ${l.method === 'CASH' ? 'sm:grid-cols-2' : 'sm:grid-cols-2 xl:grid-cols-4'}`}>
                <Cell label={t(type === 'RECEIPT' ? 'means.accountIn' : 'means.accountOut')} error={err('account')} id={id('account')}>
                  <select id={id('account')} data-testid="pay-account" value={l.cashboxId} onChange={(e) => patch(l.key, { cashboxId: e.target.value })} {...invalid('account')} className={field('account')}>
                    <option value="">{t('means.chooseAccount')}</option>
                    {accountsFor(l.method, currency, cashboxes).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </select>
                </Cell>
                {amount}
                {l.method !== 'CASH' && <>
                  <Cell label={t('means.ref')} id={id('ref')}><input id={id('ref')} data-testid="pay-ref" value={l.ref} maxLength={120} dir="auto" onChange={(e) => patch(l.key, { ref: e.target.value })} className={FIELD} /></Cell>
                  <Cell label={t('means.date')} id={id('date')}><DateInput id={id('date')} value={l.date} onChange={(e) => patch(l.key, { date: e.target.value })} className={FIELD} /></Cell>
                </>}
              </div>
            ) : type === 'PAYMENT' ? (
              <div className="grid grid-cols-1 gap-x-3 gap-y-2.5 sm:grid-cols-[2fr_1fr]">
                <Cell label={t('means.receivedCheck')} error={err('checkId')} id={id('checkId')}>
                  <CheckPicker checks={checks} value={l.checkId} usedIds={lines.filter((x) => x.key !== l.key && x.checkId).map((x) => x.checkId)} onPick={(c) => onPickCheck(l.key, c)} />
                </Cell>
                <div>
                  <span className="mb-1 block text-[13px] font-bold text-[#68657A]">{t('means.checkAmount')}</span>
                  <p data-testid="pay-check-amount" className="flex h-[46px] items-center text-lg font-bold">{l.amount ? <Money value={l.amount} currency={l.checkCurrency || currency} /> : '—'}</p>
                </div>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-x-3 gap-y-2.5 sm:grid-cols-2 xl:grid-cols-3">
                {([['checkNo', 'checkNo', 60], ['bankName', 'bankName', 120]] as const).map(([f, label, max]) => (
                  <Cell key={f} label={t(`means.${label}`)} error={err(f)} id={id(f)}>
                    <input id={id(f)} data-testid={`pay-${f}`} value={l.check[f]} maxLength={max} dir={f === 'checkNo' ? 'ltr' : 'auto'} onChange={(e) => patch(l.key, { check: { ...l.check, [f]: e.target.value } })} {...invalid(f)} className={field(f)} />
                  </Cell>
                ))}
                <Cell label={t('means.dueDate')} error={err('dueDate')} id={id('dueDate')}>
                  <DateInput id={id('dueDate')} data-testid="pay-dueDate" value={l.check.dueDate} onChange={(e) => patch(l.key, { check: { ...l.check, dueDate: e.target.value } })} {...invalid('dueDate')} className={field('dueDate')} />
                </Cell>
                {amount}
                {(['accountHolderName', 'beneficiaryName'] as const).map((f) => (
                  <Cell key={f} label={t(`means.${f}`)} id={id(f)}>
                    <input id={id(f)} value={l.check[f] ?? ''} maxLength={120} dir="auto" onChange={(e) => patch(l.key, { check: { ...l.check, [f]: e.target.value } })} className={FIELD} />
                  </Cell>
                ))}
              </div>
            )}
          </div>
        );
      })}

      <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('means.add')}>
        <span className="text-sm font-bold text-[#68657A]">{t('means.add')}</span>
        {methodsFor(currency).map((m) => {
          const Icon = ICONS[m];
          return <button key={m} type="button" data-testid={`pay-add-${m}`} onClick={() => add(m)} className={`${BTN_SOFT} !px-3`}><Icon className="h-4 w-4" />{t(`means.method.${m}`)}</button>;
        })}
      </div>
    </section>
  );
};
