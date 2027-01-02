import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { ApiRequestError } from '../../lib/api/client';
import { cancelVoucher, getVoucherCancelPreview, type VoucherCancelPreview, type VoucherRow } from '../../lib/api/vouchersApi';
import { cashboxNameText } from '../../lib/serverTextTr';
import { Effects, Field, FormDialog, LINK, Tag } from '../treasury/treasuryUi';

const MIN_REASON = 3;

/** إلغاء السند أو تصحيحه: ما سيتغير كما يحسبه الخادم، وسبب إلزامي. الممنوع يظهر بسببه وزره مقفل. */
export const VoucherCancelDialog = ({ voucher, correcting = false, onClose, onDone }: { voucher: VoucherRow; correcting?: boolean; onClose: () => void; onDone: () => void }) => {
  const { t } = useTranslation('voucherForm');
  const [preview, setPreview] = useState<VoucherCancelPreview | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const draft = voucher.status === 'DRAFT';
  useEffect(() => {
    let alive = true;
    getVoucherCancelPreview(voucher.id).then((p) => { if (alive) setPreview(p); }, (e) => { if (alive) setError(e instanceof ApiRequestError ? e.message : t('cancel.failed')); });
    return () => { alive = false; };
  }, [voucher.id, t]);

  const submit = async () => {
    setBusy(true); setError(null);
    try { await cancelVoucher(voucher.id, reason.trim()); onDone(); }
    catch (e) {
      setError(e instanceof ApiRequestError ? e.message : t('cancel.failed'));
      setBusy(false);
      // تغيّر شيء منذ فتح النافذة (شيك أُودع مثلاً): يظهر السبب الجديد
      getVoucherCancelPreview(voucher.id).then(setPreview, () => undefined);
    }
  };
  const block = preview?.block ?? null;
  const negative = (preview?.cashboxes ?? []).filter((c) => c.after < 0 && c.after < c.before);
  const rows = preview && !block ? [
    ...preview.cashboxes.map((c) => ({ key: c.id, label: cashboxNameText(c.name), before: c.before, after: c.after, currency: c.currency })),
    ...(preview.party ?? []).filter((p) => p.before !== p.after).map((p) => ({ key: `party-${p.currency}`, label: t('cancel.party', { name: voucher.party_name }), before: p.before, after: p.after, currency: p.currency })),
    ...(preview.invoice ? [{ key: 'invoice', label: `${t('cancel.invoice')} ${preview.invoice.no}`, before: preview.invoice.before, after: preview.invoice.after, currency: preview.invoice.currency }] : []),
  ] : [];

  return (
    <FormDialog
      testId="voucher-cancel" title={t(draft ? 'cancel.draftTitle' : correcting ? 'cancel.correctTitle' : 'cancel.title', { no: voucher.voucher_no })} danger={!correcting}
      submitLabel={t(draft ? 'cancel.confirmDraft' : correcting ? 'cancel.confirmCorrect' : 'cancel.confirm')} submitTestId="voucher-cancel-confirm" cancelLabel={t('cancel.back')}
      busy={busy} disabled={!preview || Boolean(block) || reason.trim().length < MIN_REASON} error={block ? null : error} onClose={() => { if (!busy) onClose(); }} onSubmit={() => void submit()}
    >
      {!preview && !error && <p className="text-[15px] text-[#68657A]">{t('cancel.loading')}</p>}
      {block ? (
        <div role="alert" data-testid="voucher-cancel-blocked" className="space-y-2 rounded-[10px] border border-rose-200 bg-rose-50 px-3.5 py-3 text-[15px] font-bold text-rose-800">
          <p>{block.message}</p>
          {block.checkId && <Link to={`/treasury/checks-vault?check=${block.checkId}`} data-testid="voucher-cancel-open-check" className={`${LINK} inline-flex min-h-11 items-center`}>{t('cancel.openCheck')}</Link>}
        </div>
      ) : preview && (
        <>
          {correcting && <p className="text-[15px] leading-7 text-[#242333]">{t('cancel.correctNote')}</p>}
          <Effects testId="voucher-cancel-effects" rows={rows} note={draft ? t('cancel.draftNote') : undefined} />
          {preview.checks.length > 0 && <ul className="space-y-1.5 text-[15px]" data-testid="voucher-cancel-checks">
            {preview.checks.map((c) => <li key={c.id} className="flex flex-wrap items-center gap-2"><span>{t('cancel.check', { no: '' })}<bdi dir="ltr" className="font-bold">{c.no}</bdi></span>
              <Tag kind={c.status}>{t(`status.${c.status}`, { ns: 'checksVault', defaultValue: c.status })}</Tag><span aria-hidden>←</span><Tag kind={c.nextStatus}>{t(`status.${c.nextStatus}`, { ns: 'checksVault', defaultValue: c.nextStatus })}</Tag></li>)}
          </ul>}
          {negative.map((c) => <p key={c.id} role="status" data-testid="voucher-cancel-negative" className="rounded-lg bg-[#FEF3C7] px-3 py-2 text-[15px] font-bold text-[#8A3D0C]">{t('cancel.negative', { name: cashboxNameText(c.name) })}</p>)}
          <Field label={t('cancel.reason')}>
            <textarea data-autofocus data-testid="voucher-cancel-reason" rows={2} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} className="w-full rounded-[9px] border border-[#E5E3EB] bg-white px-3 py-2 text-base focus:border-[#54349A] focus:outline-none focus:ring-1 focus:ring-[#54349A]" />
          </Field>
        </>
      )}
    </FormDialog>
  );
};
