import React, { useEffect, useId, useMemo, useState } from 'react';
import i18n from '../../i18n/config';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { apiFetch } from '../../lib/api/client';
import { createCheck, depositCheck, markCheckCleared, returnCheck, type CheckDto } from '../../lib/api/checksApi';
import type { CashboxDto } from '../../lib/api/cashboxesApi';
import { endorseCheckAtomic } from '../../lib/api/vouchersApi';
import { savePreferredCurrency, useDefaultCurrency } from '../../hooks/useDefaultCurrency';
import { useIdempotentAttempt } from '../../hooks/useIdempotentAttempt';
import { UnknownOutcomeBanner } from '../common/UnknownOutcomeBanner';
import { todayYmd } from '../../lib/businessDate';
import { fmtDate } from '../../lib/dateFormat';
import { SUPPORTED_CURRENCIES, getCurrencyName } from '../../lib/currency';
import { cashboxNameText } from '../../lib/serverTextTr';
import { DateInput } from '../common/DateInput';
import { useToast } from '../NonBlockingToast';
import { CheckImageInput } from './CheckEntryFields';
import { PartyPicker } from './PartyPicker';
import { amountOfCheck, checkVault, depositedBank, endorsedReturnEffects, isInBank, isOpening, returnImpact } from './checkModel';
import { amountOf, Effects, Field, FIELD, FormDialog, LABEL, LINK, Money, type EffectRow } from './treasuryUi';

/** نوافذ إجراءات الشيك. كل نافذة تقول ما سيتغير قبل التأكيد؛ التنفيذ والقيود في الخادم كما هي. */

interface ActionProps { check: CheckDto; boxes: CashboxDto[]; onClose: () => void; onDone: () => void; onStale: () => void }

const balance = (b: CashboxDto) => Number(b.current_balance) || 0;
const change = (b: CashboxDto, delta: number): EffectRow => ({ key: b.id, label: cashboxNameText(b.name), before: balance(b), after: balance(b) + delta, currency: b.currency_code });

export const partyLabel = (c: CheckDto) => c.party_name || c.account_holder_name || '—';

const CheckHead = ({ check }: { check: CheckDto }) => {
  const { t } = useTranslation('checksVault');
  return (
    <div>
      <b className="text-base"><bdi>{partyLabel(check)}</bdi></b>
      <p className="text-[15px]">{t('check')} <bdi dir="ltr">{check.check_no}</bdi> · <Money value={check.amount} currency={check.currency_code} className="font-bold" /> · {t('dueShort')} <bdi dir="ltr">{fmtDate(check.due_date)}</bdi></p>
    </div>
  );
};

const Option = ({ name, checked, onChange, testId, children, end }: { name: string; checked: boolean; onChange: () => void; testId?: string; children: React.ReactNode; end?: React.ReactNode }) => (
  <label className="mb-2 flex min-h-12 cursor-pointer items-center gap-2.5 rounded-[10px] border border-[#E5E3EB] px-3 py-2.5 text-[15px] has-[:checked]:border-[#54349A] has-[:checked]:bg-[#F1EDFA]">
    <input type="radio" name={name} checked={checked} onChange={onChange} data-testid={testId} className="h-5 w-5 shrink-0 accent-[#54349A]" />
    <span className="min-w-0 flex-1 break-words">{children}</span>{end}
  </label>
);

/** يشغّل الإجراء ويعرض خطأ الخادم داخل النافذة نفسها. */
function useAction(successMessage: string, failMessage: string, props: Pick<ActionProps, 'onDone' | 'onStale'>) {
  const { showToast } = useToast();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
      showToast({ type: 'success', message: successMessage });
      props.onDone();
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : failMessage);
      props.onStale();
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, setError, run };
}

/** رصيد الطرف بعملة الشيك من كشفه. null حتى يصل، أو إن لم يُسمح للمستخدم برؤيته. */
function usePartyBalance(kind: string | null | undefined, id: string | null | undefined, currency: string): number | null {
  const [value, setValue] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    setValue(null);
    if (id) {
      void apiFetch<{ ok: boolean; data: { byCurrency?: Array<{ currency: string; totals?: { closingBalance?: number } }> } }>(`/api/${kind === 'CUSTOMER' ? 'customers' : 'suppliers'}/${id}/statement-by-currency`)
        .then((r) => { if (live) setValue(Number(r.data.byCurrency?.find((x) => x.currency === currency)?.totals?.closingBalance ?? 0)); })
        .catch(() => undefined);
    }
    return () => { live = false; };
  }, [kind, id, currency]);
  return value;
}

export const DepositDialog = ({ check, boxes, ...props }: ActionProps) => {
  const { t } = useTranslation('checksVault');
  const group = useId();
  const banks = boxes.filter((b) => b.is_active && b.account_kind === 'BANK' && b.currency_code === check.currency_code);
  const [bankId, setBankId] = useState(banks[0]?.id ?? '');
  const [date, setDate] = useState(todayYmd());
  const { busy, error, run } = useAction(isOpening(check) ? t('deposit.openingDone') : t('deposit.done'), t('deposit.failed'), props);
  const bank = banks.find((b) => b.id === bankId);
  return (
    <FormDialog title={t('deposit.title')} testId="deposit-modal" onClose={props.onClose} busy={busy} disabled={!bank} error={error} submitLabel={t('deposit.submit')} submitTestId="deposit-submit"
      onSubmit={() => void run(() => depositCheck(check.id, bankId, date || todayYmd()))}>
      <CheckHead check={check} />
      <div role="radiogroup" aria-label={t('deposit.bank')}>
        <span className={LABEL}>{t('deposit.bank')}</span>
        {banks.map((b) => <Option key={b.id} name={group} checked={b.id === bankId} onChange={() => setBankId(b.id)} testId="deposit-bank" end={<Money value={b.current_balance} currency={b.currency_code} className="font-bold" />}><bdi>{b.name}</bdi></Option>)}
        {!banks.length && <p className="text-sm font-bold text-rose-700">{t('deposit.noBank', { currency: check.currency_code })}</p>}
      </div>
      <Field label={t('deposit.date')}><DateInput className={FIELD} value={date} onChange={(e) => setDate(e.target.value)} /></Field>
      {/* الافتتاحي ليس له صندوق شيكات: إيداعه هو تحصيله */}
      {isOpening(check)
        ? bank && <Effects testId="deposit-effect" rows={[change(bank, amountOfCheck(check))]} note={t('deposit.openingNote')} />
        : <Effects testId="deposit-effect" note={t('deposit.note')} />}
    </FormDialog>
  );
};

export const CollectDialog = ({ check, boxes, ...props }: ActionProps) => {
  const { t } = useTranslation('checksVault');
  const endorsed = check.status === 'PAID_OUT';
  /** دخل المبلغ البنك من قبل: هذه الخطوة تقفل الشيك فقط، ولا يقبل الخادم معها عمولة. */
  const settled = !endorsed && isInBank(check);
  const [date, setDate] = useState(todayYmd());
  const [feeText, setFeeText] = useState('');
  const [note, setNote] = useState('');
  const { busy, error, run } = useAction(t('collect.done'), t('clear.failed'), props);
  const amount = amountOfCheck(check);
  const fee = endorsed || settled ? 0 : amountOf(feeText);
  const bank = depositedBank(check, boxes);
  const vault = checkVault(check, boxes);
  const rows = endorsed || settled ? [] : [...(bank ? [change(bank, amount - fee)] : []), ...(vault ? [change(vault, -amount)] : [])];
  const hint = endorsed ? t('collect.noteSupplier') : settled ? t('collect.noteSettled') : check.voucher_id ? t('collect.noteCustomer') : check.party_type === 'CUSTOMER' ? t('collect.noteCustomerNow') : undefined;
  return (
    <FormDialog title={endorsed ? t('collect.titleSupplier') : t('collect.title')} testId="check-action-modal" onClose={props.onClose} busy={busy} error={error} submitLabel={t('collect.submit')} submitTestId="check-action-submit"
      onSubmit={() => void run(() => markCheckCleared(check.id, { collectDate: date || todayYmd(), note: note.trim() || null, collectionFee: fee ? { amount: fee, reason: null } : null }))}>
      <CheckHead check={check} />
      {!settled && (
        <div className="grid grid-cols-2 gap-3">
          <Field label={t('collect.date')}><DateInput className={FIELD} value={date} onChange={(e) => setDate(e.target.value)} /></Field>
          {endorsed
            ? <Field label={t('note')}><input className={FIELD} maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
            : <Field label={t('collect.fee')}><input type="number" inputMode="decimal" min="0" step="0.01" placeholder="0.00" className={FIELD} value={feeText} onChange={(e) => setFeeText(e.target.value)} data-testid="fee-amount" /></Field>}
        </div>
      )}
      <Effects testId="collect-effect" rows={rows} note={hint} />
    </FormDialog>
  );
};

/** تظهير لمورد: سند دفع بالشيك يُنشأ ويُؤكَّد بمعاملة واحدة في الخادم. */
export const EndorseDialog = ({ check, boxes, ...props }: ActionProps) => {
  const { t } = useTranslation('checksVault');
  const { showToast } = useToast();
  const [supplier, setSupplier] = useState({ id: '', name: '' });
  const [date, setDate] = useState(todayYmd());
  const [receiver, setReceiver] = useState('');
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const before = usePartyBalance('SUPPLIER', supplier.id, check.currency_code);
  const amount = amountOfCheck(check);
  const vault = checkVault(check, boxes);
  const endorseSig = useMemo(
    () => JSON.stringify({ checkId: check.id, supplierId: supplier.id, date: date || todayYmd(), receiver: receiver.trim(), notes: notes.trim() }),
    [check.id, supplier.id, date, receiver, notes],
  );
  const endorseAttempt = useIdempotentAttempt(endorseSig);

  const submit = async () => {
    if (!supplier.id) {
      setError(t('endorse.pick'));
      return;
    }
    const snap = endorseAttempt.beginSubmit(endorseSig);
    if (!snap) return;
    setBusy(true);
    setError(null);
    try {
      const res = await endorseCheckAtomic({
        clientRequestId: snap.clientRequestId,
        checkId: check.id,
        partyType: 'SUPPLIER',
        partyId: supplier.id,
        partyName: supplier.name,
        voucherDate: date || todayYmd(),
        description: `تظهير شيك ${check.check_no}${receiver.trim() ? ` — المستلم: ${receiver.trim()}` : ''}`,
        notes: notes.trim() || null,
      });
      endorseAttempt.finishSuccess('');
      showToast({ type: 'success', message: `${t('endorse.done')} (${res.data.voucher_no})` });
      props.onDone();
    } catch (e) {
      const { unknownOutcome } = endorseAttempt.finishError(e);
      if (unknownOutcome) {
        setError(null);
      } else {
        setError(e instanceof Error && e.message ? e.message : t('endorse.failed'));
      }
      props.onStale();
    } finally {
      setBusy(false);
    }
  };
  return (
    <FormDialog
      title={t('endorse.title')}
      testId="endorse-modal"
      onClose={() => {
        if (busy || endorseAttempt.submitting) return;
        if (endorseAttempt.closeBlocked()) { showToast({ type: 'warning', message: i18n.t('unknownOutcome.closeBlocked', { ns: 'common' }) }); return; }
        props.onClose();
      }}
      busy={busy || endorseAttempt.submitting}
      disabled={endorseAttempt.fieldsLocked}
      error={error}
      submitLabel={t('endorse.submit')}
      submitTestId="endorse-submit"
      onSubmit={() => void submit()}
    >
      <UnknownOutcomeBanner
        visible={endorseAttempt.unknownOutcome}
        verifying={busy || endorseAttempt.submitting}
        onVerify={() => void submit()}
        testId="endorse-unknown-outcome"
      />
      <fieldset disabled={busy || endorseAttempt.fieldsLocked} className="space-y-3.5 border-0 p-0 m-0 min-w-0">
        <CheckHead check={check} />
        <div><span className={LABEL}>{t('supplier')}</span><PartyPicker kind="SUPPLIER" value={supplier.id} placeholder={t('endorse.search')} onChange={(id, name) => { setSupplier({ id, name }); setError(null); }} /></div>
        <div className="grid grid-cols-2 gap-3">
          <Field label={t('endorse.date')}><DateInput className={FIELD} value={date} onChange={(e) => setDate(e.target.value)} /></Field>
          <Field label={t('endorse.receiver')}><input className={FIELD} value={receiver} onChange={(e) => setReceiver(e.target.value)} /></Field>
        </div>
        <Field label={t('notes')}><input className={FIELD} value={notes} onChange={(e) => setNotes(e.target.value)} /></Field>
        {supplier.id && <Effects testId="endorse-balance" note={t('endorse.note')} rows={[
          ...(before === null ? [] : [{ key: 'supplier', label: t('endorse.owed'), before, after: before - amount, currency: check.currency_code }]),
          ...(vault ? [change(vault, -amount)] : []),
        ]} />}
      </fieldset>
    </FormDialog>
  );
};

export const ReturnDialog = ({ check, boxes, ...props }: ActionProps) => {
  const { t } = useTranslation('checksVault');
  const endorsed = check.status === 'PAID_OUT';
  const bank = depositedBank(check, boxes);
  const payers = boxes.filter((b) => b.is_active && b.currency_code === check.currency_code && b.account_kind !== 'CHECKS');
  const [note, setNote] = useState('');
  const [feeText, setFeeText] = useState('');
  const [bearer, setBearer] = useState<'' | 'COMPANY' | 'CUSTOMER' | 'SUPPLIER'>('');
  const [payerId, setPayerId] = useState((payers.find((b) => b.id === bank?.id) ?? payers.find((b) => Number(b.current_balance) > 0) ?? payers[0])?.id ?? '');
  const { busy, error, setError, run } = useAction(t('return.success'), t('return.failed'), props);
  const amount = amountOfCheck(check);
  const fee = amountOf(feeText);
  const impact = returnImpact(check);
  const customerBefore = usePartyBalance('CUSTOMER', endorsed ? check.customer_id : null, check.currency_code);
  const payeeBefore = usePartyBalance(check.endorsed_to_type, endorsed ? check.endorsed_to_id : null, check.currency_code);
  const source = impact.source === 'bank' ? bank : impact.source === 'vault' ? checkVault(check, boxes) : undefined;
  const payer = fee ? payers.find((b) => b.id === payerId) : undefined;
  const rows: EffectRow[] = [
    ...endorsedReturnEffects(check, fee, bearer).flatMap(({ kind, id, delta }, i) => {
      const before = i ? payeeBefore : customerBefore;
      const name = i ? check.endorsed_to_name || '—' : partyLabel(check);
      return before === null ? [] : [{ key: `${kind}-${id}`, label: t(kind === 'CUSTOMER' ? 'return.customerOwes' : 'return.supplierOwed', { name }), before, after: before + delta, currency: check.currency_code }];
    }),
    ...(source ? [change(source, -amount - (payer?.id === source.id ? fee : 0))] : []),
    ...(payer && payer.id !== source?.id ? [change(payer, -fee)] : []),
  ];
  const submit = () => {
    if (fee && !note.trim()) return setError(t('return.reasonForFee'));
    if (fee && !bearer) return setError(t('return.bearerMissing'));
    if (fee && !payer) return setError(t('return.payerMissing'));
    void run(() => returnCheck(check.id, note.trim() || null, { amount: fee, bearer: fee && bearer ? bearer : 'NONE', reason: fee ? note.trim() : null, cashboxId: fee ? payerId : null }));
  };
  return (
    <FormDialog title={check.status === 'CLEARED' ? t('return.titleAfterCollect') : endorsed ? t('return.titleSupplier') : t('return.title')} testId="check-action-modal" danger
      onClose={props.onClose} busy={busy} error={error} submitLabel={t('return.submit')} submitTestId="check-action-submit" onSubmit={submit}>
      <CheckHead check={check} />
      <Field label={t('return.reason')}><input data-autofocus className={FIELD} value={note} data-testid="return-reason" onChange={(e) => { setNote(e.target.value); setError(null); }} /></Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label={t('return.fee')}><input type="number" inputMode="decimal" min="0" step="0.01" placeholder="0.00" className={FIELD} value={feeText} onChange={(e) => setFeeText(e.target.value)} data-testid="fee-amount" /></Field>
        {fee > 0 && (
          <Field label={t('return.bearer')}>
            <select className={FIELD} value={bearer} data-testid="fee-bearer" onChange={(e) => { setBearer(e.target.value as typeof bearer); setError(null); }}>
              <option value="" disabled>{t('return.bearerChoose')}</option>
              <option value="COMPANY">{t('bearer.COMPANY')}</option>
              <option value="CUSTOMER">{t('bearer.CUSTOMER')}</option>
              {endorsed && <option value="SUPPLIER">{t('bearer.SUPPLIER')}</option>}
            </select>
          </Field>
        )}
      </div>
      {fee > 0 && <Field label={t('return.paidFrom')}><select className={FIELD} value={payerId} data-testid="fee-payer" onChange={(e) => setPayerId(e.target.value)}>{payers.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></Field>}
      <Effects testId="return-effect" rows={rows} note={impact.supplier ? t('return.noteSupplier') : impact.customer ? t('return.noteCustomer') : t('return.noteNone')} />
    </FormDialog>
  );
};

const REPLACE_KINDS = ['CHEQUE', 'CASH', 'BANK_TRANSFER', 'LEFT_ON_CUSTOMER'] as const;

/** معالجة المرتجع توثيق فقط؛ المبلغ نفسه يُسجَّل بسند قبض. */
export const ReplaceDialog = ({ check, ...props }: ActionProps) => {
  const { t } = useTranslation('checksVault');
  const group = useId();
  const [kind, setKind] = useState<(typeof REPLACE_KINDS)[number]>('LEFT_ON_CUSTOMER');
  const [note, setNote] = useState('');
  const { busy, error, setError, run } = useAction(t('replace.done'), t('saveFailed'), props);
  const submit = () => {
    if (kind !== 'LEFT_ON_CUSTOMER' && !note.trim()) return setError(t('replace.noteMissing'));
    void run(() => apiFetch(`/api/checks/${check.id}/replace`, { method: 'POST', body: JSON.stringify({ kind, note: note.trim() || null }) }));
  };
  return (
    <FormDialog title={t('replace.title')} testId="replace-modal" onClose={props.onClose} busy={busy} error={error} submitLabel={t('save')} submitTestId="replace-submit" onSubmit={submit}>
      <CheckHead check={check} />
      <div role="radiogroup" aria-label={t('replace.title')} data-testid="replace-kind">
        {REPLACE_KINDS.map((k) => <Option key={k} name={group} checked={kind === k} onChange={() => { setKind(k); setError(null); }} testId={`replace-${k}`}>{t(`replace.${k}`)}</Option>)}
      </div>
      <Field label={t('replace.note')}><input className={FIELD} maxLength={300} value={note} onChange={(e) => { setNote(e.target.value); setError(null); }} data-testid="replace-note" /></Field>
      <Effects note={t('replace.hint')} />
    </FormDialog>
  );
};

interface Settings { collectionFeeAccountId: string | null; returnFeeAccountId: string | null; expenseAccounts: Array<{ id: string; code: string; name: string }> }

/** حسابا عمولة التحصيل ورسوم الارتجاع. لا يغيّران قيوداً سابقة. */
export const CheckSettingsDialog = ({ onClose }: { onClose: () => void }) => {
  const { t } = useTranslation('checksVault');
  const [data, setData] = useState<Settings | null>(null);
  const [collection, setCollection] = useState('');
  const [returned, setReturned] = useState('');
  const { busy, error, setError, run } = useAction(t('settings.done'), t('saveFailed'), { onDone: onClose, onStale: () => undefined });
  useEffect(() => {
    void apiFetch<{ ok: boolean; data: Settings }>('/api/checks/accounting-settings')
      .then((r) => { setData(r.data); setCollection(r.data.collectionFeeAccountId ?? ''); setReturned(r.data.returnFeeAccountId ?? ''); })
      .catch((e) => setError(e instanceof Error && e.message ? e.message : t('loadFailed')));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const options = <><option value="">{t('form.noSelection')}</option>{data?.expenseAccounts.map((a) => <option key={a.id} value={a.id}>{a.code} — {a.name}</option>)}</>;
  return (
    <FormDialog title={t('settings.title')} testId="check-settings-modal" onClose={onClose} busy={busy} disabled={!data} error={error} submitLabel={t('save')} submitTestId="settings-save"
      onSubmit={() => void run(() => apiFetch('/api/checks/accounting-settings', { method: 'PUT', body: JSON.stringify({ collectionFeeAccountId: collection || null, returnFeeAccountId: returned || null }) }))}>
      {!data ? !error && <p className="text-[#68657A]">{t('loading')}</p> : <>
        <Field label={t('settings.collection')}><select className={FIELD} value={collection} onChange={(e) => setCollection(e.target.value)} data-testid="settings-collection">{options}</select></Field>
        <Field label={t('settings.return')}><select className={FIELD} value={returned} onChange={(e) => setReturned(e.target.value)} data-testid="settings-return">{options}</select></Field>
        <p className="text-sm text-[#68657A]">{t('settings.hint')}</p>
      </>}
    </FormDialog>
  );
};

/** تسجيل شيك بلا سند قبض: عادي للتوثيق، أو افتتاحي مستلم في النظام السابق. */
export const AddCheckDialog = ({ onClose, onDone, canOpening }: { onClose: () => void; onDone: () => void; canOpening: boolean }) => {
  const { t } = useTranslation('checksVault');
  const group = useId();
  const { defaultCurrency } = useDefaultCurrency();
  const [f, setF] = useState({
    checkNo: '', bankName: '', holder: '', beneficiary: '', partyKind: 'CUSTOMER' as 'CUSTOMER' | 'SUPPLIER' | 'OTHER', partyId: '', partyName: '',
    amount: '', currency: '', received: todayYmd(), due: '', opening: false, preDeducted: null as boolean | null, image: null as string | null, keepCurrency: false,
  });
  const { busy, error, setError, run } = useAction(t('form.addSuccess'), t('form.addFailed'), { onDone, onStale: () => undefined });
  const set = (patch: Partial<typeof f>) => { setF((prev) => ({ ...prev, ...patch })); setError(null); };
  const currency = f.currency || defaultCurrency;
  const submit = () => {
    if (!f.checkNo.trim() || !f.bankName.trim() || !f.due || !amountOf(f.amount)) return setError(t('form.incomplete'));
    if (f.opening && !f.partyId) return setError(t('form.openingCustomer'));
    if (f.opening && f.preDeducted === null) return setError(t('form.openingChoice'));
    void run(async () => {
      await createCheck({
        checkNo: f.checkNo.trim(), bankName: f.bankName.trim(), accountHolderName: f.holder.trim() || null, beneficiaryName: f.beneficiary.trim() || null,
        partyType: f.partyKind, partyId: f.partyKind === 'OTHER' ? null : f.partyId || null, partyName: f.partyName.trim() || null,
        amount: amountOf(f.amount), currencyCode: currency, receivedDate: f.received || todayYmd(), dueDate: f.due, imageData: f.image,
        checkKind: f.opening ? 'OPENING' : 'NORMAL', openingPreDeducted: f.opening ? f.preDeducted : null,
      });
      if (f.keepCurrency) savePreferredCurrency(currency);
    });
  };
  const text = (key: 'checkNo' | 'bankName' | 'holder' | 'beneficiary', label: string, extra: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <Field label={label}><input className={FIELD} value={f[key]} data-testid={`add-${key}`} onChange={(e) => set({ [key]: e.target.value })} {...extra} /></Field>
  );
  return (
    <FormDialog wide title={t('addWithoutVoucher')} testId="check-add" onClose={onClose} busy={busy} error={error} submitLabel={t('save')} submitTestId="check-add-submit" onSubmit={submit}>
      <p className="rounded-[10px] bg-[#FEF3C7] px-3.5 py-2.5 text-sm leading-6 text-[#8A3D0C]">{t('form.noVoucherShort')} <Link to="/bonds/collection?method=check" className={LINK}>{t('receive')}</Link></p>
      {canOpening && (
        <Field label={t('kind.label')}>
          <select data-testid="check-kind-select" className={FIELD} value={f.opening ? 'OPENING' : 'NORMAL'} onChange={(e) => { const opening = e.target.value === 'OPENING'; set({ opening, preDeducted: null, ...(opening && f.partyKind !== 'CUSTOMER' ? { partyKind: 'CUSTOMER', partyId: '', partyName: '' } : {}) }); }}>
            <option value="NORMAL">{t('kind.NORMAL')}</option><option value="OPENING">{t('kind.openingLong')}</option>
          </select>
        </Field>
      )}
      {f.opening && (
        <div role="radiogroup" aria-label={t('form.openingChoice')} data-testid="opening-prededucted">
          <span className={LABEL}>{t('form.openingQuestion')}</span>
          <Option name={group} checked={f.preDeducted === true} onChange={() => set({ preDeducted: true })}>{t('opening.pre')}</Option>
          <Option name={group} checked={f.preDeducted === false} onChange={() => set({ preDeducted: false })}>{t('opening.notPre')}</Option>
          <p className="text-sm text-[#68657A]">{t('form.openingNote')}</p>
        </div>
      )}
      <div className="grid grid-cols-2 gap-3">
        {text('checkNo', t('form.checkNo'), { dir: 'ltr' })}{text('bankName', t('form.bankName'))}
        <Field label={t('form.amount')}><input type="number" inputMode="decimal" min="0" step="0.01" placeholder="0.00" className={FIELD} value={f.amount} data-testid="add-amount" onChange={(e) => set({ amount: e.target.value })} /></Field>
        <Field label={t('form.currency')}><select className={FIELD} value={currency} onChange={(e) => set({ currency: e.target.value })}>{SUPPORTED_CURRENCIES.map((c) => <option key={c.code} value={c.code}>{getCurrencyName(c.code)} ({c.code})</option>)}</select></Field>
        <Field label={t('form.dueDate')}><DateInput className={FIELD} value={f.due} data-testid="add-due" onChange={(e) => set({ due: e.target.value })} /></Field>
        <Field label={t('form.receivedDate')}><DateInput className={FIELD} value={f.received} onChange={(e) => set({ received: e.target.value })} /></Field>
      </div>
      <label className="flex min-h-9 items-center gap-2 text-sm text-[#68657A]"><input type="checkbox" className="h-5 w-5 accent-[#54349A]" checked={f.keepCurrency} onChange={(e) => set({ keepCurrency: e.target.checked })} />{t('form.defaultCurrency')}</label>
      <div className="grid gap-3 sm:grid-cols-[1fr_2fr]">
        <Field label={t('form.partyKind')}>
          <select className={FIELD} value={f.partyKind} disabled={f.opening} onChange={(e) => set({ partyKind: e.target.value as typeof f.partyKind, partyId: '', partyName: '' })}>
            <option value="CUSTOMER">{t('form.partyKindCustomer')}</option><option value="SUPPLIER">{t('form.partyKindSupplier')}</option><option value="OTHER">{t('form.partyKindOther')}</option>
          </select>
        </Field>
        <div><span className={LABEL}>{t('form.from')}</span>
          {f.partyKind === 'OTHER' ? <input className={FIELD} aria-label={t('form.from')} value={f.partyName} onChange={(e) => set({ partyName: e.target.value })} />
            : <PartyPicker key={f.partyKind} kind={f.partyKind} value={f.partyId} placeholder={t('form.searchParty')} onChange={(partyId, partyName) => set({ partyId, partyName })} />}
        </div>
      </div>
      <div className="grid grid-cols-2 gap-3">{text('holder', t('form.accountHolderName'))}{text('beneficiary', t('form.beneficiaryName'), { maxLength: 120 })}</div>
      <CheckImageInput value={f.image} onChange={(image) => set({ image })} />
    </FormDialog>
  );
};
