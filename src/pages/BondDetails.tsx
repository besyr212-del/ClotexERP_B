import React, { useCallback, useEffect, useState } from 'react';
import { useLiveRefresh } from '../lib/liveSync';
import { fmtDate } from '../lib/dateFormat';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, ArrowDownRight, ArrowUpRight, Loader2, Printer } from 'lucide-react';
import { ApiRequestError } from '../lib/api/client';
import { confirmVoucher, getVoucher, type VoucherRow } from '../lib/api/vouchersApi';
import { useToast } from '../components/NonBlockingToast';
import { VoucherPrintModal } from '../components/VoucherPrintModal';
import { TelegramSendButton } from '../components/telegram/TelegramSendButton';
import { sendTelegramVoucherFromRow } from '../lib/telegramVoucher';
import { voucherPurposeAr } from '../lib/voucherPurpose';
import { AuditTrailModal } from '../components/accounts/AuditTrailModal';
import { cashboxNameText } from '../lib/serverTextTr';
import { VoucherCancelDialog } from '../components/vouchers/VoucherCancelDialog';
import { usePermissions } from '../hooks/usePermissions';
import { canMatrix } from '../lib/api/checkImagesApi';

function typeLabel(t: ReturnType<typeof useTranslation>['t'], voucherType: string) {
  return voucherType === 'RECEIPT' ? t('type.receipt') : t('type.payment');
}

function partyTypeLabel(t: ReturnType<typeof useTranslation>['t'], partyType: string | null | undefined) {
  if (partyType === 'CUSTOMER') return t('partyType.customer');
  if (partyType === 'SUPPLIER') return t('partyType.supplier');
  if (partyType === 'EMPLOYEE') return t('partyType.employee');
  if (partyType === 'PARTNER') return t('partyType.partner');
  if (partyType === 'GL_ACCOUNT') return t('partyType.glAccount');
  if (partyType === 'OTHER') return t('partyType.other');
  return partyType || '—';
}

function statusLabel(t: ReturnType<typeof useTranslation>['t'], status: string) {
  if (status === 'DRAFT') return t('status.draft');
  if (status === 'CONFIRMED') return t('status.confirmed');
  if (status === 'CANCELLED') return t('status.cancelled');
  return status;
}

/** voucherId/onClose: معروض داخل درج فوق شاشة أخرى. */
export const BondDetails = ({ voucherId, onClose }: { voucherId?: string; onClose?: () => void } = {}) => {
  const { t } = useTranslation('bondDetails');
  const { showToast } = useToast();
  const navigate = useNavigate();
  const params = useParams();
  const id = String(voucherId ?? params.id ?? '');
  const [auditOpen, setAuditOpen] = useState(false);

  const [bond, setBond] = useState<VoucherRow | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<'cancel' | 'correct' | null>(null);
  const [busy, setBusy] = useState(false);
  const [printModalOpen, setPrintModalOpen] = useState(false);
  const [telegramBusy, setTelegramBusy] = useState(false);

  const load = useCallback(async () => {
    if (!id) return;
    setLoading(true);
    setError(null);
    try {
      const res = await getVoucher(id);
      setBond(res.data);
    } catch (e) {
      setBond(null);
      setError(e instanceof ApiRequestError ? e.message : t('error.loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [id, t]);
  useLiveRefresh(['treasury', 'accounts'], () => void load());

  useEffect(() => {
    void load();
  }, [load]);

  const doConfirm = async () => {
    if (!bond) return;
    setBusy(true);
    try {
      await confirmVoucher(bond.id);
      showToast({ type: 'success', message: t('toast.confirmSuccess') });
      await load();
    } catch (e) {
      showToast({ type: 'error', message: e instanceof ApiRequestError ? e.message : t('toast.confirmError') });
    } finally {
      setBusy(false);
    }
  };

  const handleSendTelegram = async () => {
    if (!bond) return;
    setTelegramBusy(true);
    try {
      await sendTelegramVoucherFromRow(bond);
      showToast({ type: 'success', message: t('toast.telegramSent') });
    } catch (e) {
      showToast({
        type: 'error',
        message: e instanceof Error ? e.message : t('toast.telegramError'),
      });
    } finally {
      setTelegramBusy(false);
    }
  };

  const { user } = usePermissions();
  /** السلفة والعهدة لكل منهما شاشته، وطرف لا تعرفه شاشة السند لا يُصحَّح منها. */
  const correctAllowed = Boolean(bond) && !['EMPLOYEE_ADVANCE', 'CUSTODY'].includes(bond?.reference_document_type ?? '') && bond?.party_type !== 'EMPLOYEE'
    && canMatrix(user, 'treasury.vouchers', 'delete') && canMatrix(user, 'treasury.vouchers', 'create');
  const correctable = correctAllowed && bond?.status === 'CONFIRMED';
  const openCorrection = () => { if (!bond) return; onClose?.(); navigate(`${bond.voucher_type === 'PAYMENT' ? '/bonds/payment' : '/bonds/collection'}?correct=${bond.id}`); };
  /** شيك سند القبض الملغى يبقى رقمه محجوزاً، فلا يكتمل تصحيحه. */
  const receiptCheck = bond?.voucher_type === 'RECEIPT' && Boolean(bond.lines?.some((l) => l.payment_method === 'CHECK'));

  /** شيك سند القبض يُنشأ سجله عند الترحيل: قبله بياناته في السطر نفسه وبلا حالة. */
  const checks = (bond?.lines ?? []).filter((l) => l.payment_method === 'CHECK').map((l) => ({
    id: l.id, no: l.check_no ?? l.check_details?.checkNo, due: l.check_due_date ?? l.check_details?.dueDate, bank: l.check_bank_name ?? l.check_details?.bankName,
    status: l.check_status ?? null, amount: Number(l.amount) || 0,
  }));

  return (
    <div className="max-w-7xl mx-auto space-y-6">
      <div className="flex justify-between items-end">
        <div>
          <h2 className="text-2xl font-bold text-slate-900">{t('page.title')}</h2>
          <p className="text-slate-500 mt-1">{t('page.subtitle')}</p>
        </div>
        {!onClose && <button
          type="button"
          onClick={() => navigate('/bonds/records')}
          className="bg-white border border-slate-200 text-slate-700 px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-slate-50 transition shadow-sm font-medium"
        >
          <ArrowLeft className="w-4 h-4" />
          <span>{t('page.backToRecords')}</span>
        </button>}
      </div>

      {error && <div className="rounded-lg border border-rose-200 bg-rose-50 text-rose-800 px-4 py-3 text-sm">{error}</div>}

      {loading ? (
        <div className="flex items-center justify-center py-20 text-slate-500">
          <Loader2 className="w-8 h-8 animate-spin mr-2" />
          {t('loading')}
        </div>
      ) : !bond ? (
        <div className="rounded-xl border border-slate-200 bg-white p-12 text-center text-slate-500">{t('notFound')}</div>
      ) : (
        <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
          <div className="p-6 border-b border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div
                className={`w-11 h-11 rounded-full flex items-center justify-center ${
                  bond.voucher_type === 'RECEIPT' ? 'bg-emerald-100 text-emerald-700' : 'bg-rose-100 text-rose-700'
                }`}
              >
                {bond.voucher_type === 'RECEIPT' ? <ArrowDownRight className="w-6 h-6" /> : <ArrowUpRight className="w-6 h-6" />}
              </div>
              <div>
                <div className="text-sm text-slate-500">{t('header.voucherNoLabel')}</div>
                <div className="text-xl font-bold text-slate-900 font-mono">{bond.voucher_no}</div>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <span className="px-2 py-1 rounded text-xs font-bold bg-slate-100 text-slate-700">{statusLabel(t, bond.status)}</span>
              <button
                type="button"
                onClick={() => setPrintModalOpen(true)}
                className="px-3 py-2 rounded-lg bg-white border border-slate-200 text-slate-700 text-sm font-semibold hover:bg-slate-50"
              >
                <span className="inline-flex items-center gap-2">
                  <Printer className="w-4 h-4" />
                  {t('header.print')}
                </span>
              </button>
              <button type="button" onClick={() => setAuditOpen(true)} className="px-3 py-2 rounded-lg bg-white border border-slate-200 text-slate-700 text-sm font-semibold hover:bg-slate-50" data-testid="btn-voucher-audit">{t('header.auditLog')}</button>
              {bond.status === 'CONFIRMED' ? (
                <TelegramSendButton
                  size="toolbar"
                  label={t('header.sendTelegram')}
                  busy={telegramBusy}
                  onClick={handleSendTelegram}
                />
              ) : null}
              {bond.status === 'DRAFT' && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => navigate(`${bond.voucher_type === 'PAYMENT' ? '/bonds/payment' : '/bonds/collection'}?edit=${bond.id}`)}
                  className="px-3 py-2 rounded-lg bg-white border border-slate-300 text-slate-800 text-sm font-semibold hover:bg-slate-50 disabled:opacity-60"
                >
                  {t('header.edit')}
                </button>
              )}
              {bond.status === 'DRAFT' && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void doConfirm()}
                  className="px-3 py-2 rounded-lg bg-emerald-600 text-white text-sm font-semibold hover:bg-emerald-700 disabled:opacity-60"
                >
                  {t('header.confirm')}
                </button>
              )}
              {correctable && !receiptCheck && (
                <button type="button" disabled={busy} onClick={() => setDialog('correct')} data-testid="voucher-correct" className="px-3 py-2 rounded-lg bg-white border border-[#54349A] text-[#54349A] text-sm font-semibold hover:bg-[#F1EDFA] disabled:opacity-60">{t('correction.correct')}</button>
              )}
              {/* أُغلقت الشاشة بعد الإلغاء وقبل حفظ البديل */}
              {correctAllowed && bond.status === 'CANCELLED' && !bond.corrected_by_voucher_id && !receiptCheck && (
                <button type="button" onClick={openCorrection} data-testid="voucher-correct-resume" className="px-3 py-2 rounded-lg bg-white border border-[#54349A] text-[#54349A] text-sm font-semibold hover:bg-[#F1EDFA]">{t('correction.resume')}</button>
              )}
              {(bond.status === 'CONFIRMED' || bond.status === 'DRAFT') && (
                <button
                  type="button"
                  disabled={busy}
                  data-testid="voucher-cancel-open"
                  onClick={() => setDialog('cancel')}
                  className="px-3 py-2 rounded-lg bg-rose-600 text-white text-sm font-semibold hover:bg-rose-700 disabled:opacity-60"
                >
                  {t(bond.status === 'DRAFT' ? 'header.cancelDraft' : 'header.cancel')}
                </button>
              )}
            </div>
          </div>

          {correctable && receiptCheck && <p data-testid="voucher-correct-unavailable" className="mx-6 mt-4 text-sm text-slate-600">{t('correction.correctReceiptCheck')}</p>}
          {([['correctsLink', bond.corrects_voucher_id, bond.corrects_voucher_no], ['correctedByLink', bond.corrected_by_voucher_id, bond.corrected_by_voucher_no]] as const).map(([key, linkId, no]) => linkId && (
            <p key={key} data-testid={`voucher-${key}`} className="mx-6 mt-4 rounded-xl border border-[#DDD3F1] bg-[#F1EDFA] px-4 py-3 text-sm font-semibold text-[#242333]">
              {t(`correction.${key}`)} <Link to={`/bonds/records/${linkId}`} onClick={() => onClose?.()} className="font-bold text-[#54349A] hover:underline"><bdi dir="ltr">{no}</bdi></Link>
            </p>
          ))}

          {bond.status === 'CONFIRMED' && bond.reference_document_type === 'EMPLOYEE_ADVANCE' && (
            <div
              className="mx-6 mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950"
              data-testid="employee-advance-cancel-block"
            >
              <span className="font-semibold">{t('employeeAdvanceBlock.message')}</span>
              <Link
                to="/salaries"
                onClick={() => onClose?.()}
                data-testid="link-go-to-advances"
                className="inline-flex items-center rounded-lg bg-amber-700 px-3 py-1.5 text-xs font-bold text-white hover:bg-amber-800 transition"
              >
                {t('employeeAdvanceBlock.goToAdvances')}
              </Link>
            </div>
          )}

          <div className="p-6 grid grid-cols-1 md:grid-cols-2 gap-6">
            <div className="rounded-xl border border-slate-200 p-4">
              <div className="text-sm text-slate-500 mb-2">{t('basic.title')}</div>
              <div className="space-y-2 text-sm">
                <div className="flex justify-between gap-4">
                  <span className="text-slate-500">{t('basic.type')}</span>
                  <span className="font-semibold text-slate-900">{typeLabel(t, bond.voucher_type)}</span>
                </div>
                <div className="flex justify-between gap-4">
                  <span className="text-slate-500">{t('basic.date')}</span>
                  <span className="font-semibold text-slate-900">{fmtDate(bond.voucher_date)}</span>
                </div>
                <div className="flex justify-between gap-4">
                  <span className="text-slate-500">{t('basic.amount')}</span>
                  <span className="font-semibold text-slate-900 font-mono">
                    {Number(bond.amount).toLocaleString(undefined, { minimumFractionDigits: 2 })} {bond.currency_code}
                  </span>
                </div>
                <div className="flex justify-between gap-4">
                  <span className="text-slate-500">{t('basic.exchangeRate')}</span>
                  <span className="font-semibold text-slate-900 font-mono" dir="ltr">
                    {bond.exchange_rate_to_usd ? Number(bond.exchange_rate_to_usd).toLocaleString(undefined, { maximumFractionDigits: 6 }) : '1'}
                  </span>
                </div>
                <div className="flex justify-between gap-4">
                  <span className="text-slate-500">{t('basic.amountUsd')}</span>
                  <span className="font-semibold text-slate-900 font-mono">
                    {bond.amount_usd ? Number(bond.amount_usd).toLocaleString(undefined, { minimumFractionDigits: 2 }) : '—'} USD
                  </span>
                </div>
                <div className="flex justify-between gap-4">
                  <span className="text-slate-500">{t('basic.paymentMethod')}</span>
                  <span className="font-semibold text-slate-900">
                    {bond.payment_method === 'CHECK' || (bond.payment_method === 'OTHER' && Boolean(bond.lines?.some((l) => l.payment_method === 'CHECK' || l.check_no)))
                      ? t('paymentMethods.check')
                      : bond.payment_method === 'CASH'
                        ? t('paymentMethods.cash')
                        : bond.payment_method === 'BANK'
                          ? t('paymentMethods.bank')
                          : bond.payment_method === 'BANK_TRANSFER' || bond.payment_method === 'TRANSFER'
                            ? t('paymentMethods.bankTransfer')
                            : bond.payment_method}
                  </span>
                </div>
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 p-4">
              <div className="text-sm text-slate-500 mb-2">{t('party.title')}</div>
              <div className="space-y-2 text-sm">
                <div className="flex justify-between gap-4">
                  <span className="text-slate-500">{t('party.party')}</span>
                  <span className="font-semibold text-slate-900">{bond.party_name || '—'}</span>
                </div>
                <div className="flex justify-between gap-4">
                  <span className="text-slate-500">{t('party.partyType')}</span>
                  <span className="font-semibold text-slate-900">{partyTypeLabel(t, bond.party_type)}</span>
                </div>
                <div className="flex justify-between gap-4">
                  <span className="text-slate-500">{t('party.purpose')}</span>
                  <span className="font-semibold text-slate-900">{voucherPurposeAr(bond.purpose)}</span>
                </div>
                <div className="flex justify-between gap-4">
                  <span className="text-slate-500">{t('party.cashbox')}</span>
                  <span className="font-semibold text-slate-900">
                    {bond.cashbox_name ? cashboxNameText(bond.cashbox_name) : (bond.payment_method === 'CHECK' || (bond.payment_method === 'OTHER' && Boolean(bond.lines?.some((l) => l.payment_method === 'CHECK' || l.check_no))) ? t('party.checksPortfolio') : '—')}
                  </span>
                </div>
                <div className="flex justify-between gap-4">
                  <span className="text-slate-500">{t('party.cashboxCode')}</span>
                  <span className="font-semibold text-slate-900">{bond.cashbox_code || '—'}</span>
                </div>
              </div>
            </div>

            {checks.length > 0 && (
              <div className="rounded-xl border border-slate-200 p-4 md:col-span-2" data-testid="voucher-checks">
                <div className="text-sm text-slate-500 mb-2">{t('checks.title')}</div>
                <ul className="divide-y divide-slate-100 text-sm">
                  {checks.map((c) => (
                    <li key={c.id} className="flex flex-wrap gap-x-6 gap-y-1 py-2">
                      <span className="text-slate-500">{t('checks.no')} <bdi dir="ltr" className="font-semibold text-slate-900">{c.no || '—'}</bdi></span>
                      <span className="text-slate-500">{t('checks.due')} <bdi dir="ltr" className="font-semibold text-slate-900">{c.due ? fmtDate(c.due) : '—'}</bdi></span>
                      <span className="text-slate-500">{t('checks.status')} <b className="text-slate-900">{c.status ? t(`status.${c.status}`, { ns: 'checksVault', defaultValue: c.status }) : t('checks.pending')}</b></span>
                      <span className="text-slate-500">{t('checks.amount')} <bdi dir="ltr" className="font-semibold tabular-nums text-slate-900">{c.amount.toLocaleString('en-US', { minimumFractionDigits: 2 })} {bond.currency_code}</bdi></span>
                      {c.bank && <span className="text-slate-500">{t('checks.bank')} <bdi className="font-semibold text-slate-900">{c.bank}</bdi></span>}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <div className="rounded-xl border border-slate-200 p-4 md:col-span-2">
              <div className="text-sm text-slate-500 mb-2">{t('notes.title')}</div>
              <div className="space-y-2 text-sm">
                <div className="flex justify-between gap-4">
                  <span className="text-slate-500">{t('notes.description')}</span>
                  <span className="font-semibold text-slate-900">{bond.description || '—'}</span>
                </div>
                <div className="flex justify-between gap-4">
                  <span className="text-slate-500">{t('notes.notes')}</span>
                  <span className="font-semibold text-slate-900">{bond.notes || '—'}</span>
                </div>
                <div className="flex justify-between gap-4">
                  <span className="text-slate-500">{t('notes.reference')}</span>
                  <span className="font-semibold text-slate-900">
                    {bond.reference_document_type ? t(`reference.${bond.reference_document_type}`, { defaultValue: bond.reference_document_type }) : '—'} {bond.reference_document_no ? <bdi dir="ltr">{bond.reference_document_no}</bdi> : null}
                  </span>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {bond && dialog && (
        <VoucherCancelDialog voucher={bond} correcting={dialog === 'correct'} onClose={() => setDialog(null)} onDone={() => {
          const correcting = dialog === 'correct';
          setDialog(null);
          showToast({ type: 'success', message: t('toast.cancelSuccess') });
          if (correcting) openCorrection(); else void load();
        }} />
      )}
      <VoucherPrintModal
        isOpen={printModalOpen}
        voucher={bond}
        onClose={() => setPrintModalOpen(false)}
      />
      {auditOpen ? <AuditTrailModal title={bond.voucher_no} path={`/api/vouchers/${id}/audit`} onClose={() => setAuditOpen(false)} /> : null}

    </div>
  );
};

