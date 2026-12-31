import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Pencil } from 'lucide-react';
import { getCheckTimeline, updateCheckBeneficiary, type CheckDto, type CheckTimelineEvent } from '../../lib/api/checksApi';
import type { CashboxDto } from '../../lib/api/cashboxesApi';
import { fmtDate, fmtDateTime } from '../../lib/dateFormat';
import { useToast } from '../NonBlockingToast';
import { SideDrawer } from '../common/SideDrawer';
import { CheckImagesPanel } from './CheckImagesPanel';
import { partyLabel } from './CheckDialogs';
import { checkHistory, depositedBank, isOpening } from './checkModel';
import { BTN_PLAIN, BTN_PRIMARY, CARD, FIELD, LINK, Money, Tag } from './treasuryUi';

const Row = ({ label, children }: { label: string; children: React.ReactNode }) => (
  <div className="flex justify-between gap-4"><dt className="shrink-0 text-[#68657A]">{label}</dt><dd className="min-w-0 break-words text-end font-bold">{children}</dd></div>
);

/** طريق الشيك بثلاث محطات: استُلم، أُودع أو سُلّم، حُصّل. المرتجع ينتهي عند الارتجاع. */
const Steps = ({ check }: { check: CheckDto }) => {
  const { t } = useTranslation('checksVault');
  const endorsed = !!check.endorsed_to_name;
  const steps = check.status === 'RETURNED'
    ? [{ key: 'RECEIVED', on: true }, { key: 'RETURNED', on: true, bad: true }]
    : [{ key: 'RECEIVED', on: true }, { key: endorsed ? 'PAID_OUT' : 'DEPOSITED', on: check.status !== 'RECEIVED' }, { key: 'CLEARED', on: check.status === 'CLEARED' }];
  if (check.status === 'CANCELLED') return null;
  return (
    <ol className={`${CARD} flex px-2 py-3.5`} aria-label={t('col.status')}>
      {steps.map((s, i) => (
        <li key={s.key} className={`relative flex-1 pt-6 text-center text-[13px] font-bold ${'bad' in s && s.bad ? 'text-rose-700' : s.on ? 'text-[#242333]' : 'text-[#68657A]'}`}>
          {i > 0 && <span className={`absolute end-1/2 top-[9px] h-0.5 w-full ${s.on ? 'bg-[#54349A]' : 'bg-[#CFCAD9]'}`} />}
          <span className={`absolute start-[calc(50%-7px)] top-[3px] z-[1] h-3.5 w-3.5 rounded-full border-2 ${'bad' in s && s.bad ? 'border-rose-700 bg-rose-700' : s.on ? 'border-[#54349A] bg-[#54349A]' : 'border-[#CFCAD9] bg-white'}`} />
          {t(`steps.${s.key}`)}
        </li>
      ))}
    </ol>
  );
};

const History = ({ checkId, version }: { checkId: string; version: unknown }) => {
  const { t } = useTranslation('checksVault');
  const [events, setEvents] = useState<CheckTimelineEvent[] | null | 'failed'>(null);
  useEffect(() => {
    let live = true;
    void getCheckTimeline(checkId).then((r) => { if (live) setEvents(r); }).catch(() => { if (live) setEvents('failed'); });
    return () => { live = false; };
  }, [checkId, version]);
  return (
    <section className={`${CARD} overflow-hidden`} data-testid="check-timeline">
      <h4 className="px-3.5 py-3 text-lg font-bold">{t('history.title')}</h4>
      {events === null ? <p className="px-3.5 pb-4 text-[#68657A]">{t('loading')}</p>
        : events === 'failed' ? <p className="px-3.5 pb-4 text-sm font-bold text-rose-700">{t('history.failed')}</p>
          : checkHistory(events).map((h, i) => (
            <div key={`${h.at}-${i}`} className="border-t border-[#E5E3EB] px-3.5 py-2.5">
              <p className="break-words font-bold">{h.key ? t(`history.${h.key}`, h.params) : <bdi>{h.note}</bdi>}</p>
              {h.key && h.note && <p className="break-words text-sm"><bdi>{h.note}</bdi></p>}
              <p className="text-[13px] text-[#68657A]"><bdi dir="ltr">{fmtDateTime(h.at)}</bdi>{h.ref && <> · <bdi dir="ltr">{h.ref}</bdi></>}{h.user && <> · <bdi>{h.user}</bdi></>}</p>
            </div>
          ))}
    </section>
  );
};

export const CheckDrawer = ({ check, boxes, due, canEditBeneficiary, version, next, menu, onChanged, onClose }: {
  check: CheckDto; boxes: CashboxDto[]; due: React.ReactNode; canEditBeneficiary: boolean; version: unknown;
  next: { label: string; onClick: () => void } | null; menu: React.ReactNode; onChanged: () => void; onClose: () => void;
}) => {
  const { t } = useTranslation('checksVault');
  const { showToast } = useToast();
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const bank = depositedBank(check, boxes);
  const saveBeneficiary = async () => {
    setBusy(true);
    try {
      await updateCheckBeneficiary(check.id, (editing ?? '').trim() || null);
      setEditing(null);
      onChanged();
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error && e.message ? e.message : t('saveFailed') });
    } finally {
      setBusy(false);
    }
  };
  return (
    <SideDrawer
      title={`${t('check')} ${check.check_no}`} closeLabel={t('gallery.close')} testId="check-drawer" widthClass="max-w-[560px]" onClose={onClose}
      footer={<>
        {next ? <button type="button" className={`${BTN_PRIMARY} min-h-[50px] flex-1 text-base`} data-testid="check-next" onClick={next.onClick}>{next.label}</button>
          : <button type="button" className={`${BTN_PLAIN} min-h-[50px] flex-1`} onClick={onClose}>{t('gallery.close')}</button>}
        <div className="flex items-center">{menu}</div>
      </>}
    >
      <div className="space-y-3.5 text-[#242333]">
        <section className={`${CARD} p-3.5`}>
          <div className="flex items-start justify-between gap-2"><b className="min-w-0 break-words text-base"><bdi>{partyLabel(check)}</bdi></b><Tag kind={check.status}>{t(`st.${check.status}`)}</Tag></div>
          <div className="text-[32px] font-extrabold leading-tight text-[#54349A]"><Money value={check.amount} currency={check.currency_code} /></div>
          <dl className="mt-2.5 space-y-1 border-t border-[#E5E3EB] pt-2.5 text-[15px]">
            <Row label={t('col.bank')}><bdi>{check.bank_name}</bdi></Row>
            <Row label={t('col.dueDate')}><bdi dir="ltr">{fmtDate(check.due_date)}</bdi> {due}</Row>
            <Row label={t('col.receivedDate')}><bdi dir="ltr">{fmtDate(check.received_date)}</bdi></Row>
            <Row label={t('col.voucher')}>{check.voucher_id ? <Link to={`/bonds/records/${check.voucher_id}`} className={LINK}><bdi dir="ltr">{check.voucher_no}</bdi></Link> : t('noVoucher')}</Row>
            {check.account_holder_name && check.account_holder_name !== partyLabel(check) && <Row label={t('form.accountHolderName')}><bdi>{check.account_holder_name}</bdi></Row>}
            {isOpening(check) && <Row label={t('kind.label')}>{t('kind.openingShort')}: {check.opening_pre_deducted ? t('opening.preShort') : t('opening.notPreShort')}</Row>}
            {bank && <Row label={t('detail.bank')}><bdi>{bank.name}</bdi></Row>}
            {check.endorsed_to_name && <Row label={t('detail.endorsed')}><bdi>{check.endorsed_to_name}</bdi>{check.endorsed_voucher_no && <span className="block text-[13px] font-normal text-[#68657A]"><bdi dir="ltr">{check.endorsed_voucher_no}</bdi>{check.endorsed_date && <> · <bdi dir="ltr">{fmtDate(check.endorsed_date)}</bdi></>}</span>}</Row>}
            {check.replacement_kind && <Row label={t('detail.replaced')}>{t(`replace.${check.replacement_kind}`)}</Row>}
            {(check.beneficiary_name || canEditBeneficiary) && editing === null && (
              <Row label={t('form.beneficiaryName')}><bdi>{check.beneficiary_name || '—'}</bdi>{canEditBeneficiary && <button type="button" aria-label={`${t('form.editBeneficiary')} ${t('form.beneficiaryName')}`} data-testid="beneficiary-edit" className="ms-1.5 inline-flex h-8 w-8 items-center justify-center rounded-lg align-middle text-[#54349A] hover:bg-[#F1EDFA]" onClick={() => setEditing(check.beneficiary_name ?? '')}><Pencil className="h-4 w-4" /></button>}</Row>
            )}
          </dl>
          {editing !== null && (
            <form className="mt-2 flex gap-2" onSubmit={(e) => { e.preventDefault(); void saveBeneficiary(); }}>
              <input autoFocus className={FIELD} maxLength={120} value={editing} aria-label={t('form.beneficiaryName')} onChange={(e) => setEditing(e.target.value)} />
              <button type="submit" disabled={busy} className={BTN_PRIMARY}>{t('save')}</button>
              <button type="button" className={BTN_PLAIN} onClick={() => setEditing(null)}>{t('cancel')}</button>
            </form>
          )}
        </section>
        <Steps check={check} />
        <CheckImagesPanel checkId={check.id} onChanged={onChanged} />
        <History checkId={check.id} version={version} />
      </div>
    </SideDrawer>
  );
};
