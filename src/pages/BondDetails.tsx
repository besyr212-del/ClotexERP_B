import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  ArrowDownRight,
  ArrowLeft,
  ArrowUpRight,
  CheckCircle2,
  ExternalLink,
  FileSpreadsheet,
  History,
  Image as ImageIcon,
  Loader2,
  Pencil,
  Printer,
  X,
} from 'lucide-react';
import { useLiveRefresh } from '../lib/liveSync';
import { fmtDate } from '../lib/dateFormat';
import { ApiRequestError } from '../lib/api/client';
import { confirmVoucher, getVoucher, type VoucherRow } from '../lib/api/vouchersApi';
import { getCheckImage, listChecks, type CheckDto } from '../lib/api/checksApi';
import { canMatrix, getCheckImageContent, listCheckImages } from '../lib/api/checkImagesApi';
import { canAccessRoute, canViewModule } from '../lib/permissionNav';
import { balanceSideLabel } from '../lib/statements/balanceSide';
import { exportHtmlToExcel } from '../lib/excelExport';
import { buildVoucherFileName, pdfFileStem } from '../lib/printing/documentFileNames';
import { renderVoucherA5Html, voucherRowToPrintData } from '../lib/printing/renderVoucherA5';
import { sendTelegramVoucherFromRow } from '../lib/telegramVoucher';
import { voucherPurposeAr } from '../lib/voucherPurpose';
import {
  canVoucherAction,
  normalizeVoucherDisplayLines,
  voucherPaymentMethodLabel,
} from '../lib/vouchers/voucherMethodDisplay';
import { usePermissions } from '../hooks/usePermissions';
import { useWorkspaceTabActive } from '../lib/workspace/tabContext';
import { useToast } from '../components/NonBlockingToast';
import { VoucherPrintModal } from '../components/VoucherPrintModal';
import { TelegramSendButton } from '../components/telegram/TelegramSendButton';
import { AuditTrailModal } from '../components/accounts/AuditTrailModal';
import { VoucherCancelDialog } from '../components/vouchers/VoucherCancelDialog';
import { BTN, BTN_PLAIN, BTN_PRIMARY, BTN_SOFT, CARD, LINK, Money, Tag } from '../components/treasury/treasuryUi';

const BTN_CANCEL_SECONDARY = `${BTN} border border-rose-200 bg-white text-rose-700 hover:border-rose-300 hover:bg-rose-50`;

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
  return '';
}

function statusLabel(t: ReturnType<typeof useTranslation>['t'], status: string) {
  if (status === 'DRAFT') return t('status.draft');
  if (status === 'CONFIRMED') return t('status.confirmed');
  if (status === 'CANCELLED') return t('status.cancelled');
  return status;
}

const BalanceAmount = ({
  partyType,
  value,
  currency,
  settledText,
}: {
  partyType: string | null;
  value: number;
  currency: string;
  settledText: string;
}) => {
  const kind = partyType === 'SUPPLIER' ? 'supplier' : 'customer';
  const side = Math.abs(value) < 0.005 ? '' : balanceSideLabel(kind, value);
  return (
    <span className="inline-flex flex-wrap items-baseline gap-1.5">
      <Money value={Math.abs(value)} currency={currency} />
      <span className="text-[13px] font-semibold text-[#68657A]">{side || settledText}</span>
    </span>
  );
};

const LightboxModal = ({
  src,
  title,
  closeLabel,
  onClose,
}: {
  src: string;
  title: string;
  closeLabel: string;
  onClose: () => void;
}) => {
  const tabActive = useWorkspaceTabActive();
  useEffect(() => {
    if (!tabActive) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [tabActive, onClose]);

  return createPortal(
    <div
      className="fixed inset-0 z-[1300] flex items-center justify-center bg-slate-950/70 p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      data-testid="voucher-image-lightbox"
    >
      <div
        className="flex max-h-[90dvh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3 border-b border-[#E5E3EB] px-4 py-2.5">
          <h3 className="min-w-0 truncate text-base font-bold text-[#242333]">{title}</h3>
          <button
            type="button"
            onClick={onClose}
            aria-label={closeLabel}
            className="inline-flex h-10 w-10 items-center justify-center rounded-lg text-[#68657A] hover:bg-[#F8F8FA]"
          >
            <X className="h-5 w-5" />
          </button>
        </div>
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-[#F8F8FA] p-4">
          <img src={src} alt={title} className="max-h-[76dvh] w-auto max-w-full rounded-lg object-contain" />
        </div>
      </div>
    </div>,
    document.body,
  );
};

/** voucherId/onClose: معروض داخل درج فوق شاشة أخرى. */
export const BondDetails = ({ voucherId, onClose }: { voucherId?: string; onClose?: () => void } = {}) => {
  const { t, i18n } = useTranslation('bondDetails');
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
  const [lightbox, setLightbox] = useState<{ src: string; title: string } | null>(null);
  const [extraChecks, setExtraChecks] = useState<Record<string, CheckDto>>({});
  const [checkImages, setCheckImages] = useState<Record<string, string>>({});

  const { user } = usePermissions();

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

  const canEdit = canVoucherAction(user, 'edit');
  const canApprove = canVoucherAction(user, 'approve');
  const canDelete = canVoucherAction(user, 'delete');
  const canCreate = canVoucherAction(user, 'create');
  const canPrint = canVoucherAction(user, 'print');
  const canExport = canVoucherAction(user, 'export');
  const canViewChecks = Boolean(user) && canViewModule(user, 'treasury.checks');
  const canViewCheckImages = Boolean(user) && canViewChecks && canMatrix(user, 'treasury.check_images', 'view');
  const canOpenInvoice = Boolean(user) && canAccessRoute(user, '/invoices/statement');

  /** السلفة والعهدة لكل منهما شاشته، وطرف لا تعرفه شاشة السند لا يُصحَّح منها. */
  const correctAllowed =
    Boolean(bond) &&
    !['EMPLOYEE_ADVANCE', 'CUSTODY'].includes(bond?.reference_document_type ?? '') &&
    bond?.party_type !== 'EMPLOYEE' &&
    canDelete &&
    canCreate;
  const correctable = correctAllowed && bond?.status === 'CONFIRMED';
  const openCorrection = () => {
    if (!bond) return;
    onClose?.();
    navigate(`${bond.voucher_type === 'PAYMENT' ? '/bonds/payment' : '/bonds/collection'}?correct=${bond.id}`);
  };
  /** شيك سند القبض الملغى يبقى رقمه محجوزاً، فلا يكتمل تصحيحه. */
  const receiptCheck = bond?.voucher_type === 'RECEIPT' && Boolean(bond.lines?.some((l) => l.payment_method === 'CHECK'));

  const displayLines = useMemo(
    () => (bond ? normalizeVoucherDisplayLines(bond, { lng: i18n.language }) : []),
    [bond, i18n.language],
  );
  const methodSummary = useMemo(
    () => (bond ? voucherPaymentMethodLabel(bond, { lng: i18n.language }) : ''),
    [bond, i18n.language],
  );
  const checkLines = useMemo(() => displayLines.filter((l) => l.method === 'CHECK'), [displayLines]);

  // إغناء بيانات الشيكات المثبتة (الساحب/المستفيد لشيك مظهَّر، وصورة الشيك لمن يملك صلاحية صور الشيكات)
  useEffect(() => {
    const confirmedChecks = checkLines.filter((c) => Boolean(c.checkId));
    if (!confirmedChecks.length || !canViewChecks) {
      setExtraChecks({});
      setCheckImages({});
      return undefined;
    }
    let alive = true;
    void (async () => {
      const dtoMap: Record<string, CheckDto> = {};
      await Promise.all(
        confirmedChecks.map(async (c) => {
          if (!c.checkId || (c.checkHolderName && c.checkBeneficiaryName)) return;
          try {
            const res = await listChecks({ search: c.checkNo ?? undefined, pageSize: 50 });
            const hit = res.rows.find((r) => r.id === c.checkId);
            if (hit) dtoMap[c.checkId] = hit;
          } catch {
            // لا صلاحية أو خطأ عابر: نكتفي بما في السند
          }
        }),
      );
      if (!alive) return;
      setExtraChecks(dtoMap);

      if (!canViewCheckImages) {
        setCheckImages({});
        return;
      }
      const imgMap: Record<string, string> = {};
      await Promise.all(
        confirmedChecks.map(async (c) => {
          if (!c.checkId) return;
          try {
            const metas = await listCheckImages(c.checkId);
            if (metas.length > 0) {
              const img = await getCheckImageContent(metas[0].id, 'effective');
              if (img) {
                imgMap[c.checkId] = img;
                return;
              }
            }
          } catch {
            // fallback to legacy check image
          }
          try {
            const legacy = await getCheckImage(c.checkId);
            if (legacy) imgMap[c.checkId] = legacy;
          } catch {
            // ignore
          }
        }),
      );
      if (alive) setCheckImages(imgMap);
    })();
    return () => {
      alive = false;
    };
  }, [checkLines, canViewChecks, canViewCheckImages]);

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

  const handleExportExcel = () => {
    if (!bond) return;
    const html = renderVoucherA5Html(voucherRowToPrintData(bond), { colorMode: 'color' });
    exportHtmlToExcel(
      html,
      pdfFileStem(
        buildVoucherFileName(
          bond.voucher_type,
          String(bond.party_name ?? '').trim(),
          String(bond.voucher_no ?? bond.id),
        ),
      ),
      String(bond.voucher_no ?? 'voucher'),
    );
  };

  const currencyUpper = String(bond?.currency_code || 'USD').trim().toUpperCase();
  const isNativeEgpUnconverted = bond?.usd_converted === false && currencyUpper === 'EGP';
  const showUsdConversion = Boolean(bond && bond.usd_converted === true && currencyUpper !== 'USD');
  const showOptionalConversion = Boolean(
    bond &&
      !isNativeEgpUnconverted &&
      bond.convert_to_currency_code &&
      Number(bond.converted_amount ?? 0) > 0,
  );

  const balanceRows = useMemo(() => {
    const pb = bond?.party_balance;
    if (!pb || !pb.rows.length) return [];
    const filtered = pb.rows.filter(
      (r) =>
        r.currency === currencyUpper ||
        Math.abs(r.before ?? 0) >= 0.005 ||
        Math.abs(r.after ?? 0) >= 0.005 ||
        Math.abs(r.now ?? 0) >= 0.005,
    );
    return filtered.length ? filtered : pb.rows;
  }, [bond?.party_balance, currencyUpper]);

  const descriptionText = (bond?.description ?? '').trim();
  const notesText = (bond?.notes ?? '').trim();
  const refType = (bond?.reference_document_type ?? '').trim();
  const refNo = (bond?.reference_document_no ?? '').trim();
  const hasReference = Boolean(refType || refNo);
  const isInvoiceReference = (refType === 'SALE_INVOICE' || refType === 'PURCHASE_INVOICE') && Boolean(refNo);
  const receiptAttachments = useMemo(
    () =>
      displayLines
        .map((l, idx) => (l.attachmentImage ? { id: l.id, index: idx + 1, src: l.attachmentImage, label: l.methodLabel } : null))
        .filter((x): x is { id: string; index: number; src: string; label: string } => Boolean(x)),
    [displayLines],
  );
  const showNotesSection = Boolean(descriptionText || notesText || hasReference || receiptAttachments.length > 0);

  return (
    <div className={`mx-auto max-w-5xl space-y-4 text-[#242333] ${onClose ? 'pb-6' : 'pb-24'}`} data-testid="voucher-details-root">
      {!onClose && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-xl font-extrabold text-[#242333]">{t('page.title')}</h2>
          <button
            type="button"
            onClick={() => navigate('/bonds/records')}
            data-testid="voucher-back-btn"
            className={BTN_PLAIN}
          >
            <ArrowLeft className="h-4 w-4 rtl:rotate-180" />
            <span>{t('page.backToRecords')}</span>
          </button>
        </div>
      )}

      {error && (
        <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm font-bold text-rose-800">
          {error}
        </div>
      )}

      {loading ? (
        <div className="flex items-center justify-center py-16 text-[#68657A]">
          <Loader2 className="me-2 h-6 w-6 animate-spin text-[#54349A]" />
          {t('loading')}
        </div>
      ) : !bond ? (
        <div className={`${CARD} p-10 text-center text-[#68657A]`}>{t('notFound')}</div>
      ) : (
        <div className="space-y-3.5">
          {/* ───── الرأس المختصر والأزرار حسب الحالة والصلاحية ───── */}
          <section className={`${CARD} overflow-hidden`} data-testid="voucher-header-card">
            <div className="flex flex-wrap items-start justify-between gap-4 p-4 sm:p-5">
              <div className="min-w-0 flex-1 basis-64 space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${
                      bond.voucher_type === 'RECEIPT' ? 'bg-[#E3F5EB] text-[#12613C]' : 'bg-[#F1EDFA] text-[#54349A]'
                    }`}
                  >
                    {bond.voucher_type === 'RECEIPT' ? <ArrowDownRight className="h-5 w-5" /> : <ArrowUpRight className="h-5 w-5" />}
                  </span>
                  <bdi dir="ltr" className="font-mono text-xl font-extrabold text-[#242333]" data-testid="voucher-no">
                    {bond.voucher_no}
                  </bdi>
                  <Tag kind={bond.voucher_type === 'RECEIPT' ? 'CASH' : 'CHECKS'}>{typeLabel(t, bond.voucher_type)}</Tag>
                  <Tag kind={bond.status}>{statusLabel(t, bond.status)}</Tag>
                  <Tag kind="BANK">{methodSummary}</Tag>
                  <span className="text-sm font-semibold text-[#68657A]">
                    <bdi dir="ltr">{fmtDate(bond.voucher_date)}</bdi>
                  </span>
                </div>

                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 pt-0.5">
                  {bond.party_name?.trim() && (
                    <span className="text-base font-extrabold text-[#242333]" data-testid="voucher-party-name">
                      <bdi>{bond.party_name}</bdi>
                    </span>
                  )}
                  {partyTypeLabel(t, bond.party_type) && (
                    <span className="text-sm font-semibold text-[#68657A]">{partyTypeLabel(t, bond.party_type)}</span>
                  )}
                  {bond.purpose && (
                    <span className="text-sm text-[#68657A]">· {voucherPurposeAr(bond.purpose)}</span>
                  )}
                </div>
              </div>

              <div className="shrink-0 text-end">
                <div className="text-xs font-bold text-[#68657A]">{t('header.total')}</div>
                <div
                  className="text-[28px] font-extrabold leading-tight text-[#54349A] sm:text-[32px]"
                  data-testid="voucher-total-amount"
                >
                  <Money value={bond.amount} currency={bond.currency_code} />
                </div>
                {showUsdConversion && (
                  <div className="mt-1 space-x-2 text-xs font-semibold text-[#68657A] rtl:space-x-reverse" data-testid="voucher-usd-conversion">
                    <span>
                      {t('basic.amountUsd')}: <Money value={Number(bond.amount_usd ?? 0)} currency="USD" />
                    </span>
                    <span>
                      ({t('basic.exchangeRate')}:{' '}
                      <bdi dir="ltr">
                        {Number(bond.exchange_rate_to_usd ?? 1).toLocaleString('en-US', { maximumFractionDigits: 6 })}
                      </bdi>
                      )
                    </span>
                  </div>
                )}
                {showOptionalConversion && (
                  <div className="mt-1 text-xs font-semibold text-[#54349A]" data-testid="voucher-optional-conversion">
                    {t('basic.convertedAmount')}:{' '}
                    <Money value={Number(bond.converted_amount ?? 0)} currency={bond.convert_to_currency_code ?? undefined} />
                    {bond.convert_rate ? (
                      <span className="ms-1 text-[#68657A]">
                        ({t('basic.convertedRate', { rate: Number(bond.convert_rate).toLocaleString('en-US', { maximumFractionDigits: 6 }) })})
                      </span>
                    ) : null}
                  </div>
                )}
              </div>
            </div>

            {/* شريط الإجراءات: مجموعة الطباعة/الإجراء الأساسي منفصلة عن الإلغاء الثانوي */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#E5E3EB] bg-[#FBFAFD] px-4 py-2.5 sm:px-5">
              <div className="flex flex-wrap items-center gap-2">
                {bond.status === 'DRAFT' && canEdit && (
                  <button
                    type="button"
                    disabled={busy}
                    data-testid="voucher-edit"
                    onClick={() => {
                      onClose?.();
                      navigate(`${bond.voucher_type === 'PAYMENT' ? '/bonds/payment' : '/bonds/collection'}?edit=${bond.id}`);
                    }}
                    className={BTN_PLAIN}
                  >
                    <Pencil className="h-4 w-4" />
                    {t('header.edit')}
                  </button>
                )}
                {bond.status === 'DRAFT' && canApprove && (
                  <button
                    type="button"
                    disabled={busy}
                    data-testid="voucher-confirm"
                    onClick={() => void doConfirm()}
                    className={BTN_PRIMARY}
                  >
                    <CheckCircle2 className="h-4 w-4" />
                    {t('header.confirm')}
                  </button>
                )}
                {(bond.status === 'CONFIRMED' || bond.status === 'CANCELLED') && canPrint && (
                  <button
                    type="button"
                    data-testid="voucher-print"
                    onClick={() => setPrintModalOpen(true)}
                    className={bond.status === 'CONFIRMED' ? BTN_PRIMARY : BTN_PLAIN}
                  >
                    <Printer className="h-4 w-4" />
                    {t('header.print')}
                  </button>
                )}
                {bond.status === 'CONFIRMED' && canExport && (
                  <button
                    type="button"
                    data-testid="voucher-export"
                    onClick={handleExportExcel}
                    className={BTN_PLAIN}
                  >
                    <FileSpreadsheet className="h-4 w-4" />
                    {t('header.export')}
                  </button>
                )}
                {bond.status === 'CONFIRMED' && canPrint && (
                  <TelegramSendButton
                    size="toolbar"
                    label={t('header.sendTelegram')}
                    busy={telegramBusy}
                    onClick={handleSendTelegram}
                  />
                )}
                <button
                  type="button"
                  onClick={() => setAuditOpen(true)}
                  className={BTN_PLAIN}
                  data-testid="btn-voucher-audit"
                >
                  <History className="h-4 w-4" />
                  {t('header.auditLog')}
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {correctable && !receiptCheck && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setDialog('correct')}
                    data-testid="voucher-correct"
                    className={BTN_SOFT}
                  >
                    {t('correction.correct')}
                  </button>
                )}
                {/* أُغلقت الشاشة بعد الإلغاء وقبل حفظ البديل */}
                {correctAllowed && bond.status === 'CANCELLED' && !bond.corrected_by_voucher_id && !receiptCheck && (
                  <button
                    type="button"
                    onClick={openCorrection}
                    data-testid="voucher-correct-resume"
                    className={BTN_SOFT}
                  >
                    {t('correction.resume')}
                  </button>
                )}
                {(bond.status === 'CONFIRMED' || bond.status === 'DRAFT') && canDelete && (
                  <button
                    type="button"
                    disabled={busy}
                    data-testid="voucher-cancel-open"
                    onClick={() => setDialog('cancel')}
                    className={BTN_CANCEL_SECONDARY}
                  >
                    {t(bond.status === 'DRAFT' ? 'header.cancelDraft' : 'header.cancel')}
                  </button>
                )}
              </div>
            </div>
          </section>

          {correctable && receiptCheck && (
            <p data-testid="voucher-correct-unavailable" className="px-1 text-sm text-[#68657A]">
              {t('correction.correctReceiptCheck')}
            </p>
          )}
          {(
            [
              ['correctsLink', bond.corrects_voucher_id, bond.corrects_voucher_no],
              ['correctedByLink', bond.corrected_by_voucher_id, bond.corrected_by_voucher_no],
            ] as const
          ).map(
            ([key, linkId, no]) =>
              linkId && (
                <p
                  key={key}
                  data-testid={`voucher-${key}`}
                  className="rounded-xl border border-[#DDD3F1] bg-[#F1EDFA] px-4 py-3 text-sm font-semibold text-[#242333]"
                >
                  {t(`correction.${key}`)}{' '}
                  <Link to={`/bonds/records/${linkId}`} onClick={() => onClose?.()} className={LINK}>
                    <bdi dir="ltr">{no}</bdi>
                  </Link>
                </p>
              ),
          )}

          {bond.status === 'CONFIRMED' && bond.reference_document_type === 'EMPLOYEE_ADVANCE' && (
            <div
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950"
              data-testid="employee-advance-cancel-block"
            >
              <span className="font-semibold">{t('employeeAdvanceBlock.message')}</span>
              <Link
                to="/salaries"
                onClick={() => onClose?.()}
                data-testid="link-go-to-advances"
                className="inline-flex min-h-9 items-center rounded-lg bg-amber-700 px-3 py-1.5 text-xs font-bold text-white transition hover:bg-amber-800"
              >
                {t('employeeAdvanceBlock.goToAdvances')}
              </Link>
            </div>
          )}

          {/* ───── رصيد الطرف قبل السند وبعده والرصيد الآن (C-077 بند 5) ───── */}
          {balanceRows.length > 0 && (
            <section className="grid grid-cols-1 gap-3.5 sm:grid-cols-2" data-testid="voucher-party-balance">
              {bond.status === 'DRAFT' ? (
                <>
                  <div className={`${CARD} p-4`} data-testid="voucher-balance-live">
                    <h3 className="mb-2 text-sm font-bold text-[#68657A]">{t('balance.draftNow')}</h3>
                    <div className="space-y-1.5 text-base font-extrabold text-[#242333]" data-testid="voucher-balance-now">
                      {balanceRows.map((r) =>
                        r.now !== null ? (
                          <div key={r.currency}>
                            <BalanceAmount partyType={bond.party_type} value={r.now} currency={r.currency} settledText={t('balance.settled')} />
                          </div>
                        ) : null,
                      )}
                    </div>
                  </div>
                  <div className={`${CARD} p-4`} data-testid="voucher-balance-recorded">
                    <h3 className="mb-2 text-sm font-bold text-[#68657A]">{t('balance.afterConfirm')}</h3>
                    <div className="space-y-1.5 text-base font-extrabold text-[#54349A]" data-testid="voucher-balance-after">
                      {balanceRows.map((r) =>
                        r.after !== null ? (
                          <div key={r.currency}>
                            <BalanceAmount partyType={bond.party_type} value={r.after} currency={r.currency} settledText={t('balance.settled')} />
                          </div>
                        ) : null,
                      )}
                    </div>
                  </div>
                </>
              ) : (
                <>
                  <div className={`${CARD} space-y-2 p-4`} data-testid="voucher-balance-recorded">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="text-sm font-bold text-[#68657A]">{t('balance.recordedTitle')}</h3>
                      {bond.status === 'CANCELLED' && (
                        <span
                          className="rounded-md bg-[#FDE8EA] px-2 py-0.5 text-xs font-bold text-[#9F1C28]"
                          data-testid="voucher-cancelled-on"
                        >
                          {bond.cancelled_at
                            ? t('balance.cancelledOn', { date: fmtDate(bond.cancelled_at) })
                            : t('balance.cancelledNoDate')}
                        </span>
                      )}
                    </div>
                    {balanceRows.some((r) => r.before !== null && r.after !== null) && (
                      <dl className="space-y-1.5 text-[15px]">
                        {balanceRows.map((r) =>
                          r.before !== null && r.after !== null ? (
                            <div key={r.currency} className="space-y-1 border-t border-[#F1F0F4] pt-1.5 first:border-t-0 first:pt-0">
                              <div className="flex flex-wrap items-baseline justify-between gap-2">
                                <dt className="text-[#68657A]">{t('balance.before')}</dt>
                                <dd className="font-bold text-[#242333]" data-testid="voucher-balance-before">
                                  <BalanceAmount partyType={bond.party_type} value={r.before} currency={r.currency} settledText={t('balance.settled')} />
                                </dd>
                              </div>
                              <div className="flex flex-wrap items-baseline justify-between gap-2">
                                <dt className="text-[#68657A]">{t('balance.after')}</dt>
                                <dd className="font-bold text-[#54349A]" data-testid="voucher-balance-after">
                                  <BalanceAmount partyType={bond.party_type} value={r.after} currency={r.currency} settledText={t('balance.settled')} />
                                </dd>
                              </div>
                            </div>
                          ) : null,
                        )}
                      </dl>
                    )}
                  </div>

                  {balanceRows.some((r) => r.now !== null) && (
                    <div className={`${CARD} p-4`} data-testid="voucher-balance-live">
                      <h3 className="mb-2 text-sm font-bold text-[#68657A]">{t('balance.nowTitle')}</h3>
                      <div className="space-y-1.5 text-lg font-extrabold text-[#242333]" data-testid="voucher-balance-now">
                        {balanceRows.map((r) =>
                          r.now !== null ? (
                            <div key={r.currency}>
                              <BalanceAmount partyType={bond.party_type} value={r.now} currency={r.currency} settledText={t('balance.settled')} />
                            </div>
                          ) : null,
                        )}
                      </div>
                    </div>
                  )}
                </>
              )}
            </section>
          )}

          {/* ───── جدول وسائل الدفع لكل سند (C-077 بند 3) ───── */}
          <section className={`${CARD} overflow-hidden`} data-testid="voucher-payment-means">
            <div className="border-b border-[#E5E3EB] px-4 py-3">
              <h3 className="text-base font-extrabold text-[#242333]">{t('means.title')}</h3>
            </div>

            {/* عرض الجدول على الشاشات المتوسطة والكبيرة */}
            <div className="hidden overflow-x-auto sm:block">
              <table className="w-full text-start text-sm">
                <thead className="bg-[#F8F8FA] text-[13px] font-bold text-[#68657A]">
                  <tr>
                    <th className="px-4 py-2.5 text-start">{t('means.colMethod')}</th>
                    <th className="px-4 py-2.5 text-start">
                      {bond.voucher_type === 'RECEIPT' ? t('means.colAccountIn') : t('means.colAccountOut')}
                    </th>
                    <th className="px-4 py-2.5 text-start">{t('means.colAmount')}</th>
                    <th className="px-4 py-2.5 text-start">{t('means.colRef')}</th>
                    <th className="px-4 py-2.5 text-start">{t('means.colDate')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E5E3EB]">
                  {displayLines.map((line) => {
                    const refLabel =
                      line.transactionRef ||
                      (line.method === 'CHECK' && line.checkNo ? t('means.checkRef', { no: line.checkNo }) : '');
                    return (
                      <tr key={line.id} data-testid="voucher-means-row">
                        <td className="px-4 py-3 font-bold text-[#242333]">{line.methodLabel}</td>
                        <td className="px-4 py-3 font-semibold text-[#242333]">
                          {line.accountName ? <bdi>{line.accountName}</bdi> : null}
                        </td>
                        <td className="px-4 py-3 font-bold text-[#242333]">
                          <Money value={line.amount} currency={line.currencyCode} />
                        </td>
                        <td className="px-4 py-3 text-[#4C495E]">
                          <div className="flex flex-wrap items-center gap-2">
                            {refLabel ? <bdi dir="ltr">{refLabel}</bdi> : null}
                            {line.attachmentImage && (
                              <button
                                type="button"
                                data-testid="voucher-line-receipt-btn"
                                onClick={() => setLightbox({ src: line.attachmentImage!, title: t('means.viewReceipt') })}
                                className="inline-flex min-h-8 items-center gap-1 rounded-lg border border-[#DDD3F1] bg-[#F1EDFA] px-2.5 py-1 text-xs font-bold text-[#54349A] hover:border-[#54349A]"
                              >
                                <ImageIcon className="h-3.5 w-3.5" />
                                {t('means.viewReceipt')}
                              </button>
                            )}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-[#4C495E]">
                          {line.transactionDate ? <bdi dir="ltr">{fmtDate(line.transactionDate)}</bdi> : null}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
                <tfoot className="border-t-2 border-[#E5E3EB] bg-[#FBFAFD]">
                  <tr>
                    <td colSpan={2} className="px-4 py-3 text-sm font-extrabold text-[#242333]">
                      {t('means.total')}
                    </td>
                    <td colSpan={3} className="px-4 py-3 text-base font-extrabold text-[#54349A]" data-testid="voucher-means-total">
                      <Money value={bond.amount} currency={bond.currency_code} />
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>

            {/* عرض البطاقات على الهاتف 390×844 بلا تمرير أفقي */}
            <div className="divide-y divide-[#E5E3EB] sm:hidden">
              {displayLines.map((line) => {
                const refLabel =
                  line.transactionRef ||
                  (line.method === 'CHECK' && line.checkNo ? t('means.checkRef', { no: line.checkNo }) : '');
                return (
                  <div key={line.id} className="space-y-1.5 p-3.5 text-sm" data-testid="voucher-means-card">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <span className="font-extrabold text-[#242333]">{line.methodLabel}</span>
                      <span className="text-base font-extrabold text-[#54349A]">
                        <Money value={line.amount} currency={line.currencyCode} />
                      </span>
                    </div>
                    {line.accountName && (
                      <div className="flex flex-wrap justify-between gap-2">
                        <span className="text-[#68657A]">
                          {bond.voucher_type === 'RECEIPT' ? t('means.colAccountIn') : t('means.colAccountOut')}
                        </span>
                        <span className="font-semibold text-[#242333]">
                          <bdi>{line.accountName}</bdi>
                        </span>
                      </div>
                    )}
                    {refLabel && (
                      <div className="flex flex-wrap justify-between gap-2">
                        <span className="text-[#68657A]">{t('means.colRef')}</span>
                        <bdi dir="ltr" className="font-semibold text-[#242333]">{refLabel}</bdi>
                      </div>
                    )}
                    {line.transactionDate && (
                      <div className="flex flex-wrap justify-between gap-2">
                        <span className="text-[#68657A]">{t('means.colDate')}</span>
                        <bdi dir="ltr" className="font-semibold text-[#242333]">{fmtDate(line.transactionDate)}</bdi>
                      </div>
                    )}
                    {line.attachmentImage && (
                      <div className="pt-1">
                        <button
                          type="button"
                          onClick={() => setLightbox({ src: line.attachmentImage!, title: t('means.viewReceipt') })}
                          className="inline-flex min-h-10 items-center gap-1.5 rounded-lg border border-[#DDD3F1] bg-[#F1EDFA] px-3 py-1.5 text-xs font-bold text-[#54349A]"
                        >
                          <ImageIcon className="h-4 w-4" />
                          {t('means.viewReceipt')}
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
              <div className="flex items-baseline justify-between gap-2 bg-[#FBFAFD] px-3.5 py-3">
                <span className="text-sm font-extrabold text-[#242333]">{t('means.total')}</span>
                <span className="text-base font-extrabold text-[#54349A]">
                  <Money value={bond.amount} currency={bond.currency_code} />
                </span>
              </div>
            </div>
          </section>

          {/* ───── قسم الشيكات (C-077 بند 4) ───── */}
          {checkLines.length > 0 && (
            <section className={`${CARD} overflow-hidden`} data-testid="voucher-checks">
              <div className="border-b border-[#E5E3EB] px-4 py-3">
                <h3 className="text-base font-extrabold text-[#242333]">{t('checks.title')}</h3>
              </div>
              <ul className="divide-y divide-[#E5E3EB]">
                {checkLines.map((c) => {
                  const extra = c.checkId ? extraChecks[c.checkId] : undefined;
                  const holder = c.checkHolderName || (extra?.account_holder_name ?? '').trim() || null;
                  const beneficiary = c.checkBeneficiaryName || (extra?.beneficiary_name ?? '').trim() || null;
                  const isDraftCheck = !c.checkId || bond.status === 'DRAFT';
                  const imgSrc = c.checkId && canViewCheckImages ? checkImages[c.checkId] : undefined;

                  return (
                    <li key={c.id} className="space-y-2 p-4 text-sm" data-testid="voucher-check-row">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="flex flex-wrap items-center gap-2">
                          {c.checkNo && (
                            <span className="text-base font-extrabold text-[#242333]">
                              {t('checks.no')}: <bdi dir="ltr">{c.checkNo}</bdi>
                            </span>
                          )}
                          {isDraftCheck ? (
                            <Tag kind="DRAFT">{t('checks.pending')}</Tag>
                          ) : (
                            <Tag kind={c.checkStatus ?? 'RECEIVED'}>
                              {c.checkStatus
                                ? t(`status.${c.checkStatus}`, { ns: 'checksVault', defaultValue: c.checkStatus })
                                : t('checks.pending')}
                            </Tag>
                          )}
                        </div>
                        <div className="text-base font-extrabold text-[#54349A]">
                          <Money value={c.amount} currency={c.currencyCode} />
                        </div>
                      </div>

                      <div className="flex flex-wrap gap-x-6 gap-y-1.5 text-sm">
                        {c.checkBankName && (
                          <span>
                            <span className="text-[#68657A]">{t('checks.bank')}: </span>
                            <b className="text-[#242333]"><bdi>{c.checkBankName}</bdi></b>
                          </span>
                        )}
                        {holder && (
                          <span>
                            <span className="text-[#68657A]">{t('checks.drawer')}: </span>
                            <b className="text-[#242333]"><bdi>{holder}</bdi></b>
                          </span>
                        )}
                        {beneficiary && (
                          <span>
                            <span className="text-[#68657A]">{t('checks.beneficiary')}: </span>
                            <b className="text-[#242333]"><bdi>{beneficiary}</bdi></b>
                          </span>
                        )}
                        {c.checkDueDate && (
                          <span>
                            <span className="text-[#68657A]">{t('checks.due')}: </span>
                            <b className="text-[#242333]"><bdi dir="ltr">{fmtDate(c.checkDueDate)}</bdi></b>
                          </span>
                        )}
                      </div>

                      {(imgSrc || (canViewCheckImages && isDraftCheck && c.checkHasImage) || (!isDraftCheck && c.checkId && canViewChecks)) && (
                        <div className="flex flex-wrap items-center gap-3 pt-1">
                          {imgSrc && (
                            <button
                              type="button"
                              data-testid="voucher-check-image-btn"
                              onClick={() => setLightbox({ src: imgSrc, title: `${t('checks.viewImage')} ${c.checkNo ?? ''}`.trim() })}
                              className="inline-flex min-h-9 items-center gap-2 rounded-lg border border-[#DDD3F1] bg-[#F1EDFA] px-3 py-1 text-xs font-bold text-[#54349A] hover:border-[#54349A]"
                            >
                              <img src={imgSrc} alt="" className="h-6 w-9 rounded object-cover" />
                              <span>{t('checks.viewImage')}</span>
                            </button>
                          )}
                          {!imgSrc && canViewCheckImages && isDraftCheck && c.checkHasImage && (
                            <span className="text-xs font-bold text-[#12613C]" data-testid="voucher-draft-check-image-note">
                              {t('checks.savedDraftImage')}
                            </span>
                          )}
                          {!isDraftCheck && c.checkId && canViewChecks && (
                            <Link
                              to={`/treasury/checks-vault?check=${c.checkId}`}
                              onClick={() => onClose?.()}
                              data-testid="voucher-check-vault-link"
                              className={`${LINK} inline-flex min-h-9 items-center gap-1 text-sm`}
                            >
                              <span>{t('checks.openInVault')}</span>
                              <ExternalLink className="h-3.5 w-3.5" />
                            </Link>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          )}

          {/* ───── قسم واحد للبيان والملاحظات والمرفقات والمستند المرتبط (C-077 بند 7 و9) ───── */}
          {showNotesSection && (
            <section className={`${CARD} space-y-2.5 p-4`} data-testid="voucher-notes-section">
              <h3 className="text-sm font-bold text-[#68657A]">{t('notes.title')}</h3>
              <dl className="space-y-2 text-sm">
                {descriptionText && (
                  <div className="flex flex-wrap justify-between gap-4">
                    <dt className="text-[#68657A]">{t('notes.description')}</dt>
                    <dd className="min-w-0 break-words font-semibold text-[#242333]"><bdi>{descriptionText}</bdi></dd>
                  </div>
                )}
                {notesText && (
                  <div className="flex flex-wrap justify-between gap-4">
                    <dt className="text-[#68657A]">{t('notes.notes')}</dt>
                    <dd className="min-w-0 break-words font-semibold text-[#242333]"><bdi>{notesText}</bdi></dd>
                  </div>
                )}
                {hasReference && (
                  <div className="flex flex-wrap items-center justify-between gap-4">
                    <dt className="text-[#68657A]">{t('notes.reference')}</dt>
                    <dd className="flex flex-wrap items-center gap-2 font-semibold text-[#242333]">
                      {refType && <span>{t(`reference.${refType}`, { defaultValue: refType })}</span>}
                      {refNo && <bdi dir="ltr" className="font-mono font-bold">{refNo}</bdi>}
                      {isInvoiceReference && canOpenInvoice && (
                        <Link
                          to={`/invoices/statement/${encodeURIComponent(refNo)}`}
                          onClick={() => onClose?.()}
                          data-testid="voucher-open-invoice"
                          className={`${LINK} inline-flex items-center gap-1`}
                        >
                          <span>{t('notes.openInvoice')}</span>
                          <ExternalLink className="h-3.5 w-3.5" />
                        </Link>
                      )}
                    </dd>
                  </div>
                )}
                {receiptAttachments.length > 0 && (
                  <div className="flex flex-wrap items-center justify-between gap-4">
                    <dt className="text-[#68657A]">{t('notes.attachments')}</dt>
                    <dd className="flex flex-wrap items-center gap-2">
                      {receiptAttachments.map((att) => (
                        <button
                          key={att.id}
                          type="button"
                          onClick={() => setLightbox({ src: att.src, title: t('notes.receiptAttachment', { index: att.index }) })}
                          className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-[#DDD3F1] bg-[#F1EDFA] px-2.5 py-1 text-xs font-bold text-[#54349A] hover:border-[#54349A]"
                        >
                          <img src={att.src} alt="" className="h-6 w-8 rounded object-cover" />
                          <span>{t('notes.receiptAttachment', { index: att.index })}</span>
                        </button>
                      ))}
                    </dd>
                  </div>
                )}
              </dl>
            </section>
          )}
        </div>
      )}

      {bond && dialog && (
        <VoucherCancelDialog
          voucher={bond}
          correcting={dialog === 'correct'}
          onClose={() => setDialog(null)}
          onDone={() => {
            const correcting = dialog === 'correct';
            setDialog(null);
            showToast({ type: 'success', message: t('toast.cancelSuccess') });
            if (correcting) openCorrection();
            else void load();
          }}
        />
      )}
      <VoucherPrintModal isOpen={printModalOpen} voucher={bond} onClose={() => setPrintModalOpen(false)} />
      {auditOpen && bond ? (
        <AuditTrailModal title={bond.voucher_no} path={`/api/vouchers/${id}/audit`} onClose={() => setAuditOpen(false)} />
      ) : null}
      {lightbox && (
        <LightboxModal
          src={lightbox.src}
          title={lightbox.title}
          closeLabel={t('imageModal.close')}
          onClose={() => setLightbox(null)}
        />
      )}
    </div>
  );
};
