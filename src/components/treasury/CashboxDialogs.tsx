import React, { useMemo, useRef, useState } from 'react';
import i18n from '../../i18n/config';
import { useTranslation } from 'react-i18next';
import { DateInput } from '../common/DateInput';
import { UnknownOutcomeBanner } from '../common/UnknownOutcomeBanner';
import { useToast } from '../NonBlockingToast';
import { useDefaultCurrency } from '../../hooks/useDefaultCurrency';
import { useIdempotentAttempt } from '../../hooks/useIdempotentAttempt';
import { createCashbox, updateCashbox, type CashboxAccountKind, type CashboxDto } from '../../lib/api/cashboxesApi';
import { confirmCashboxTransfer, createCashboxTransfer, getCashboxTransfer, voidCashboxTransfer, type CashboxTransferDto } from '../../lib/api/cashboxTransfersApi';
import { SUPPORTED_CURRENCIES, getCurrencyName } from '../../lib/currency';
import { todayYmd } from '../../lib/businessDate';
import { fmtDate } from '../../lib/dateFormat';
import { roundMoney2 } from '../../lib/statements/moneyRound';
import { cashboxNameText } from '../../lib/serverTextTr';
import { amountOf, BTN_SOFT, Effects, Field, FIELD, FormDialog, Money } from './treasuryUi';

const errorText = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback);
const balanceOf = (box: CashboxDto) => Number(box.current_balance) || 0;

/** مناقلة جديدة: الصناديق المتاحة بالعملة نفسها فقط، وصندوق الشيكات خارجها لأن رصيده يتحرك بالشيك نفسه. */
export const TransferDialog = ({ boxes, fromId, onClose, onDone, onStale }: {
  boxes: CashboxDto[]; fromId?: string; onClose: () => void; onDone: () => void; onStale: () => void;
}) => {
  const { t } = useTranslation('safes');
  const { showToast } = useToast();
  const usable = useMemo(() => boxes.filter((b) => b.is_active && b.account_kind !== 'CHECKS'), [boxes]);
  const [from, setFrom] = useState(fromId && usable.some((b) => b.id === fromId) ? fromId : (usable.find((b) => balanceOf(b) > 0) ?? usable[0])?.id ?? '');
  const [to, setTo] = useState('');
  const [amountText, setAmountText] = useState('');
  const [date, setDate] = useState(todayYmd());
  const [notes, setNotes] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** أُنشئت المسودة وفشل تأكيدها: لا تُنشأ ثانية. */
  const [draftId, setDraftId] = useState<string | null>(null);
  const lastConfirmRef = useRef(true);

  const source = usable.find((b) => b.id === from);
  const targets = usable.filter((b) => b.id !== from && b.currency_code === source?.currency_code);
  const target = targets.find((b) => b.id === to) ?? targets[0];
  const amount = amountOf(amountText);
  const short = !!source && amount > balanceOf(source);
  const transferSig = useMemo(
    () => JSON.stringify({ from: source?.id ?? '', to: target?.id ?? '', amount, date: date || todayYmd(), notes: notes.trim() }),
    [source?.id, target?.id, amount, date, notes],
  );
  const transferAttempt = useIdempotentAttempt(transferSig);

  const save = async (confirm: boolean) => {
    if (!source || !target) return setError(t('transfer.noTarget'));
    if (!amount) return setError(t('transfer.amountMissing'));
    lastConfirmRef.current = confirm;
    const snap = transferAttempt.beginSubmit(transferSig);
    if (!snap) return;
    setBusy(true);
    setError(null);
    try {
      let transferRow: CashboxTransferDto;
      const existingId = snap.createdDocId ?? draftId;
      if (existingId) {
        if (confirm) {
          if (snap.confirmDispatched) {
            const current = (await getCashboxTransfer(existingId)).data;
            if (current.status === 'CONFIRMED') {
              transferRow = current;
            } else {
              transferAttempt.recordConfirmDispatched();
              transferRow = (await confirmCashboxTransfer(existingId)).data;
            }
          } else {
            transferAttempt.recordConfirmDispatched();
            transferRow = (await confirmCashboxTransfer(existingId)).data;
          }
        } else {
          transferRow = (await getCashboxTransfer(existingId)).data;
        }
      } else {
        const created = (await createCashboxTransfer({
          clientRequestId: snap.clientRequestId,
          transferDate: date || todayYmd(),
          fromCashboxId: source.id,
          toCashboxId: target.id,
          amount,
          currencyCode: source.currency_code,
          notes: notes.trim() || null,
        })).data;
        transferAttempt.recordCreatedDoc(created.id, created.transfer_no);
        if (confirm) {
          setDraftId(created.id);
          if (created.status === 'CONFIRMED') {
            transferRow = created;
          } else {
            transferAttempt.recordConfirmDispatched();
            transferRow = (await confirmCashboxTransfer(created.id)).data;
          }
        } else {
          transferRow = created;
        }
      }
      transferAttempt.finishSuccess('');
      showToast({
        type: 'success',
        message: `${confirm ? t('transfer.confirmSuccess') : t('transfer.saveSuccess')} (${transferRow.transfer_no})`,
      });
      onDone();
    } catch (e) {
      const { unknownOutcome } = transferAttempt.finishError(e);
      if (unknownOutcome) {
        setError(null);
      } else {
        setError(errorText(e, t('transfer.saveError')));
      }
      onStale();
    } finally {
      setBusy(false);
    }
  };
  const locked = draftId !== null || busy || transferAttempt.fieldsLocked;

  return (
    <FormDialog
      title={t('transferModal.title')}
      testId="transfer-dialog"
      onClose={() => {
        if (busy || transferAttempt.submitting) return;
        if (transferAttempt.closeBlocked()) { showToast({ type: 'warning', message: i18n.t('unknownOutcome.closeBlocked', { ns: 'common' }) }); return; }
        onClose();
      }}
      busy={busy || transferAttempt.submitting}
      error={error ?? (!transferAttempt.unknownOutcome && short ? t('transfer.insufficient') : null)}
      disabled={short || transferAttempt.fieldsLocked}
      submitLabel={t('transferModal.saveAndConfirm')}
      submitTestId="transfer-submit"
      onSubmit={() => void save(true)}
      secondary={locked ? undefined : { label: t('transfer.draftButton'), onClick: () => void save(false), testId: 'transfer-draft' }}
    >
      <UnknownOutcomeBanner
        visible={transferAttempt.unknownOutcome}
        verifying={busy || transferAttempt.submitting}
        onVerify={() => void save(lastConfirmRef.current)}
        testId="transfer-unknown-outcome"
      />
      {draftId !== null && !transferAttempt.unknownOutcome && (
        <p className="rounded-[10px] bg-[#FEF3C7] px-3.5 py-2.5 text-sm font-bold text-[#8A3D0C]">{t('transfer.keptAsDraft')}</p>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={t('transferModal.fromBoxLabel')}>
          <select className={FIELD} value={from} disabled={locked} data-testid="transfer-from" onChange={(e) => { setFrom(e.target.value); setTo(''); setError(null); }}>
            {usable.map((b) => <option key={b.id} value={b.id}>{cashboxNameText(b.name)} ({b.currency_code})</option>)}
          </select>
        </Field>
        <Field label={t('transferModal.toBoxLabel')}>
          <select className={FIELD} value={target?.id ?? ''} disabled={locked} data-testid="transfer-to" onChange={(e) => setTo(e.target.value)}>
            {targets.map((b) => <option key={b.id} value={b.id}>{cashboxNameText(b.name)}</option>)}
          </select>
        </Field>
      </div>
      <Field label={<>{t('transferModal.amountLabel')} {source && <bdi dir="ltr">({source.currency_code})</bdi>}</>}>
        <input data-autofocus type="number" inputMode="decimal" min="0" step="0.01" placeholder="0.00" value={amountText} disabled={locked} data-testid="transfer-amount"
          onChange={(e) => { setAmountText(e.target.value); setError(null); }} className={`${FIELD} !h-[58px] !text-[25px] font-extrabold tabular-nums`} />
      </Field>
      {source && balanceOf(source) > 0 && !locked && <button type="button" className={BTN_SOFT} data-testid="transfer-all" onClick={() => { setAmountText(String(roundMoney2(balanceOf(source)))); setError(null); }}>{t('transfer.all')}</button>}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={t('transferModal.dateLabel')}><DateInput className={FIELD} value={date} disabled={locked} onChange={(e) => setDate(e.target.value)} /></Field>
        <Field label={t('transferModal.notesLabel')}><input className={FIELD} value={notes} disabled={locked} onChange={(e) => setNotes(e.target.value)} /></Field>
      </div>
      {source && target ? (
        <Effects testId="transfer-effect" note={t('transfer.hint')} rows={[
          { key: source.id, label: cashboxNameText(source.name), before: balanceOf(source), after: balanceOf(source) - amount, currency: source.currency_code },
          { key: target.id, label: cashboxNameText(target.name), before: balanceOf(target), after: balanceOf(target) + amount, currency: target.currency_code },
        ]} />
      ) : <p className="text-sm text-[#68657A]">{t('transfer.noTarget')}</p>}
    </FormDialog>
  );
};

/** تأكيد مسودة أو إلغاء مناقلة مؤكدة، مع الرصيدين قبل وبعد. */
export const TransferActionDialog = ({ transfer, action, boxes, onClose, onDone, onStale }: {
  transfer: CashboxTransferDto; action: 'confirm' | 'void'; boxes: CashboxDto[]; onClose: () => void; onDone: () => void; onStale: () => void;
}) => {
  const { t } = useTranslation('safes');
  const { showToast } = useToast();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const amount = Number(transfer.amount) || 0;
  const isVoid = action === 'void';
  const payer = boxes.find((b) => b.id === (isVoid ? transfer.to_cashbox_id : transfer.from_cashbox_id));
  const receiver = boxes.find((b) => b.id === (isVoid ? transfer.from_cashbox_id : transfer.to_cashbox_id));
  const short = !!payer && amount > balanceOf(payer);
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      await (isVoid ? voidCashboxTransfer : confirmCashboxTransfer)(transfer.id);
      showToast({ type: 'success', message: isVoid ? t('transfer.voidSuccess') : t('transfer.confirmSuccess') });
      onDone();
    } catch (e) {
      setError(errorText(e, isVoid ? t('transfer.voidError') : t('transfer.confirmError')));
      onStale();
    } finally {
      setBusy(false);
    }
  };
  return (
    <FormDialog
      title={isVoid ? t('transfer.voidTitle') : t('transfer.confirmTitle')} testId={`transfer-${action}-dialog`} onClose={onClose} busy={busy} disabled={short} danger={isVoid}
      submitLabel={isVoid ? t('transfer.voidTitle') : t('transfer.confirmTitle')} submitTestId={`transfer-${action}-submit`} onSubmit={() => void run()}
      error={error ?? (short ? t(isVoid ? 'transfer.insufficientVoid' : 'transfer.insufficient') : null)}
    >
      <div>
        <p className="text-base font-bold"><bdi>{transfer.from_cashbox_name}</bdi> {t('arrow')} <bdi>{transfer.to_cashbox_name}</bdi></p>
        <p className="text-sm text-[#68657A]"><bdi dir="ltr">{transfer.transfer_no}</bdi> · <bdi dir="ltr">{fmtDate(transfer.transfer_date)}</bdi> · <Money value={amount} currency={transfer.currency_code} className="font-bold text-[#242333]" /></p>
      </div>
      {payer && receiver && (
        <Effects testId="transfer-action-effect" rows={[
          { key: payer.id, label: cashboxNameText(payer.name), before: balanceOf(payer), after: balanceOf(payer) - amount, currency: payer.currency_code },
          { key: receiver.id, label: cashboxNameText(receiver.name), before: balanceOf(receiver), after: balanceOf(receiver) + amount, currency: receiver.currency_code },
        ]} note={isVoid ? t('transfer.voidNote') : undefined} />
      )}
    </FormDialog>
  );
};

const KINDS: CashboxAccountKind[] = ['CASH', 'BANK', 'WALLET', 'CHECKS'];

/** صندوق جديد، أو تعديل اسم صندوق وتبعيته. النوع والعملة والرصيد لا تتغير بعد الإنشاء. */
export const CashboxFormDialog = ({ box, boxes, onClose, onDone }: { box?: CashboxDto; boxes: CashboxDto[]; onClose: () => void; onDone: () => void }) => {
  const { t } = useTranslation('safes');
  const { showToast } = useToast();
  const { defaultCurrency } = useDefaultCurrency();
  const [name, setName] = useState(box?.name ?? '');
  const [kind, setKind] = useState<CashboxAccountKind>('CASH');
  const [currency, setCurrency] = useState('');
  const [opening, setOpening] = useState('');
  const [code, setCode] = useState('');
  const [parent, setParent] = useState(box?.parent_cashbox_id ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const parents = boxes.filter((b) => !b.parent_cashbox_id && b.id !== box?.id);
  const hasChildren = !!box && boxes.some((b) => b.parent_cashbox_id === box.id);
  const save = async () => {
    const clean = name.trim();
    if (!clean) return setError(t('box.nameMissing'));
    setBusy(true);
    setError(null);
    try {
      if (box) await updateCashbox(box.id, { name: clean, notes: box.notes, ...(parent ? { parentCashboxId: parent } : {}) });
      else await createCashbox({ code: code.trim() || `CB-${Date.now()}`, name: clean, openingBalance: Number(opening) || 0, currencyCode: currency || defaultCurrency, accountKind: kind, parentCashboxId: parent || null });
      showToast({ type: 'success', message: box ? t('box.saved') : t('createSuccess') });
      onDone();
    } catch (e) {
      setError(errorText(e, box ? t('box.saveError') : t('createError')));
    } finally {
      setBusy(false);
    }
  };
  return (
    <FormDialog title={box ? t('box.edit') : t('modal.newBoxTitle')} testId="cashbox-form" onClose={onClose} busy={busy} error={error} submitLabel={t('save')} submitTestId="cashbox-save" onSubmit={() => void save()}>
      <Field label={t('modal.nameLabel')}><input data-autofocus className={FIELD} value={name} data-testid="cashbox-name" onChange={(e) => { setName(e.target.value); setError(null); }} /></Field>
      {!box && (
        <div className="grid grid-cols-2 gap-3">
          <Field label={t('modal.accountKindLabel')}>
            <select className={FIELD} value={kind} data-testid="cashbox-kind" onChange={(e) => setKind(e.target.value as CashboxAccountKind)}>{KINDS.map((k) => <option key={k} value={k}>{t(`accountKind.${k}`)}</option>)}</select>
          </Field>
          <Field label={t('modal.currencyLabel')}>
            <select className={FIELD} value={currency || defaultCurrency} data-testid="cashbox-currency" onChange={(e) => setCurrency(e.target.value)}>{SUPPORTED_CURRENCIES.map((c) => <option key={c.code} value={c.code}>{getCurrencyName(c.code)} ({c.code})</option>)}</select>
          </Field>
          <Field label={t('modal.openingBalanceLabel')}><input type="number" inputMode="decimal" step="0.01" placeholder="0.00" className={FIELD} value={opening} data-testid="cashbox-opening" onChange={(e) => setOpening(e.target.value)} /></Field>
          <Field label={t('box.codeOptional')}><input className={FIELD} dir="ltr" value={code} onChange={(e) => setCode(e.target.value)} /></Field>
        </div>
      )}
      {!hasChildren && parents.length > 0 && (
        <Field label={t('modal.parentBoxLabel')}>
          <select className={FIELD} value={parent} onChange={(e) => setParent(e.target.value)}>
            {!box?.parent_cashbox_id && <option value="">{t('modal.parentBoxNone')}</option>}
            {parents.map((b) => <option key={b.id} value={b.id}>{cashboxNameText(b.name)}</option>)}
          </select>
        </Field>
      )}
    </FormDialog>
  );
};

/** إيقاف صندوق أو إعادة تشغيله: يُسأل عنه لأنه يخفي الصندوق من القبض والصرف. */
export const ToggleBoxDialog = ({ box, busy, onClose, onConfirm }: { box: CashboxDto; busy: boolean; onClose: () => void; onConfirm: () => void }) => {
  const { t } = useTranslation('safes');
  return (
    <FormDialog title={t('box.stop')} testId="cashbox-stop" onClose={onClose} busy={busy} danger submitLabel={t('box.stop')} submitTestId="cashbox-stop-submit" onSubmit={onConfirm}>
      <p className="text-base font-bold"><bdi>{cashboxNameText(box.name)}</bdi></p>
      <p className="text-sm leading-6 text-[#4C495E]">{t('box.stopNote')}</p>
    </FormDialog>
  );
};
