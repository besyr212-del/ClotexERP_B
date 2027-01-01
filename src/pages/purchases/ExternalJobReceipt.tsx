import { byIdInPane } from '../../lib/workspace/tabContext';
import { useDefaultCurrency } from '../../hooks/useDefaultCurrency';
import { useLiveRefreshUnlessEditing } from '../../lib/liveSync';
import { BarcodeScanButton } from '../../components/common/BarcodeScanner';
import { fmtDate } from '../../lib/dateFormat';
import { fmtDateTime } from '../../lib/dateFormat';
import { displayItemCode } from '../../lib/importDisplay';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams,useSearchParams } from 'react-router-dom';
import { ShareLocationButton } from '../../components/parties/ShareLocationButton';
import { ArrowRight, CheckCircle2, Loader2, Lock, Pencil, Printer, XCircle } from 'lucide-react';
import { pickList, useFreshPickLists } from '../../lib/pickLists';
import {
  getExternalJob, confirmExternalJob, updateExternalJobDraftRolls, updateExternalJobDraftServices, receiveExternalJobLine, setExternalJobFee, postExternalJobFee, voidExternalJob,
  editProcessingExternalJob, voidProcessingExternalJob,
  getExternalJobReceipt, createExternalJobReceipt, approveExternalJobReceiptShortage,
  type ExternalJobDetail, type ExternalJobLine, type ExternalJobReceiptDto,
} from '../../lib/api/externalJobsApi';
import { listWarehouses, type ApiWarehouse } from '../../lib/api/warehousesApi';
import { getNextRollBarcode, listFabricRolls } from '../../lib/api/fabricRollsApi';
import { canMatrix } from '../../lib/api/checkImagesApi';
import { SUPPORTED_CURRENCIES, getCurrencyName } from '../../lib/currency';
import { useToast } from '../../components/NonBlockingToast';
import { PrintRollsBar } from '../../components/inventory/PrintRollsBar';
import { ApiRequestError } from '../../lib/api/client';
import { commercialDsanFrom } from '../../lib/rolls/rollDisplay';
import { renderExternalJobDispatchA4Html } from '../../lib/printing/renderExternalJobDispatchA4';
import { openDocumentPrintWindow } from '../../lib/printing/documentPrint';
import { fetchMe, type AuthUser } from '../../lib/api/authApi';
import i18n from '../../i18n/config';
import { CategoryPathPicker, emptyCategoryPath, type CategoryPath } from '../../components/inventory/CategoryPathPicker';
import { ExternalManufacturingLifecycle } from '../../components/purchases/ExternalManufacturingLifecycle';

export const ExternalJobReceipt = () => {
  const { defaultCurrency } = useDefaultCurrency();
  const { t } = useTranslation('externalJobs');
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const [query]=useSearchParams();
  const back=query.get('from')==='manufacturing'?'/manufacturing?section=external':'/purchases/external-jobs';
  const { showToast } = useToast();

  const [job, setJob] = useState<ExternalJobDetail | null>(null);
  const [loading, setLoading] = useState(true);
  /** سطور استُلمت للتو من المصنعية — لطباعة ستيكرات أتواب الاستلام بزر. */
  const [recvLineIds, setRecvLineIds] = useState<string[]>([]);

  const [feeAmount, setFeeAmount] = useState('');
  const [feeCurrencyCode, setFeeCurrencyCode] = useState('USD');
  const [savingFee, setSavingFee] = useState(false);
  const [postingFee, setPostingFee] = useState(false);
  const [voiding, setVoiding] = useState(false);

  const [currentUser, setCurrentUser] = useState<AuthUser | null>(null);

  const [reauthModal, setReauthModal] = useState<'edit' | 'void' | null>(null);
  const [editDescription, setEditDescription] = useState('');
  const [editNotes, setEditNotes] = useState('');

  const [warehouses, setWarehouses] = useState<ApiWarehouse[]>([]);
  const [receipt, setReceipt] = useState<ExternalJobReceiptDto | null>(null);
  const [sentLengthM, setSentLengthM] = useState(0);
  const [sentWeightKg, setSentWeightKg] = useState(0);
  const [receiptLoading, setReceiptLoading] = useState(false);
  const [returnedLengthM, setReturnedLengthM] = useState('');
  const [returnedWeightKg, setReturnedWeightKg] = useState('');
  const [destinationWarehouseId, setDestinationWarehouseId] = useState('');
  const [rollStatus, setRollStatus] = useState<'AVAILABLE' | 'DAMAGED'>('AVAILABLE');
  const [resultPath, setResultPath] = useState<CategoryPath>(emptyCategoryPath);
  const [receiptNotes, setReceiptNotes] = useState('');
  const [savingReceipt, setSavingReceipt] = useState(false);
  const [shortageAmount, setShortageAmount] = useState('');
  const [shortageNotes, setShortageNotes] = useState('');
  const [approvingShortage, setApprovingShortage] = useState(false);

  const [draftBusy, setDraftBusy] = useState(false);
  const [draftBarcode, setDraftBarcode] = useState('');
  const [draftServiceQtys, setDraftServiceQtys] = useState<string[]>([]);
  const runDraft = async (fn: () => Promise<void>) => {
    setDraftBusy(true);
    try { await fn(); await load(); }
    catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : t('toast.loadJobFailed') }); }
    finally { setDraftBusy(false); }
  };

  const basisUnit = (basis: string) => t(basis === 'KG' ? 'draft.unitKg' : basis === 'ROLL' ? 'draft.unitRoll' : basis === 'FIXED' ? 'draft.unitFixed' : 'draft.unitMeter');
  const notifyManualServices = (services: Array<{ name: string; basis: string; quantity: number; sent: number | null; state: 'FOLLOWED' | 'MANUAL' }>) => {
    const manual = services.filter((s) => s.state === 'MANUAL');
    if (manual.length) {
      showToast({
        type: 'warning',
        message: manual.map((s) => s.sent === null
          ? t('draft.serviceNoWeight', { name: s.name, quantity: s.quantity, unit: basisUnit(s.basis) })
          : t('draft.serviceManual', { name: s.name, quantity: s.quantity, sent: s.sent, unit: basisUnit(s.basis) })).join(' '),
      });
      return true;
    }
    return false;
  };
  const draftServicesDirty = Boolean(
    job?.draft_services?.some((s, idx) => {
      if (s.basis === 'FIXED') return false;
      const raw = (draftServiceQtys[idx] ?? String(Number(s.quantity))).trim();
      if (raw === '') return true;
      const num = Number(raw);
      return !Number.isFinite(num) || Math.abs(num - Number(s.quantity)) >= 0.0005;
    }),
  );
  const saveDraftServicesIfDirty = async (jobId: string, currentServices: NonNullable<ExternalJobDetail['draft_services']>, notifySuccess = false) => {
    if (!currentServices.length) return;
    const dirty = currentServices.some((s, idx) => {
      if (s.basis === 'FIXED') return false;
      const raw = (draftServiceQtys[idx] ?? String(Number(s.quantity))).trim();
      if (raw === '') return true;
      const num = Number(raw);
      return !Number.isFinite(num) || Math.abs(num - Number(s.quantity)) >= 0.0005;
    });
    if (!dirty && !notifySuccess) return;
    const quantities: Array<number | null> = currentServices.map((s, idx) => {
      if (s.basis === 'FIXED') return 1;
      const raw = (draftServiceQtys[idx] ?? String(Number(s.quantity))).trim();
      if (raw === '') return null;
      const num = Number(raw);
      if (!Number.isFinite(num) || !(num > 0)) throw new Error(t('draft.invalidServiceQty'));
      return num;
    });
    const { data } = await updateExternalJobDraftServices(jobId, quantities);
    const warned = notifyManualServices(data.services);
    if (notifySuccess && !warned) showToast({ type: 'success', message: t('draft.servicesSaved') });
  };
  /** يحفظ أي تعديل معلّق على كمية الخدمة أولاً، ثم يحفظ أتواب المسودة وينبّه لكمية خدمة عُدّلت يدوياً فلم تتبع المرسل. */
  const saveDraftRolls = async (jobId: string, rollIds: string[]) => {
    if (job?.draft_services?.length) await saveDraftServicesIfDirty(jobId, job.draft_services, false);
    const { data } = await updateExternalJobDraftRolls(jobId, rollIds);
    notifyManualServices(data.services);
  };

  const loadedId = useRef('');
  const load = useCallback(async () => {
    if (!id) return;
    // إعادة الجلب لا تفكّ الشاشة: حقول الاستلام المفتوحة داخلها تبقى
    if (loadedId.current !== id) setLoading(true);
    try {
      const res = await getExternalJob(id);
      loadedId.current = id;
      setJob(res.data);
      setDraftServiceQtys((res.data.draft_services ?? []).map((s) => String(Number(s.quantity))));
      setFeeAmount(res.data.fee_amount != null ? String(res.data.fee_amount) : '');
      setFeeCurrencyCode(res.data.fee_currency_code ?? defaultCurrency);
      setEditDescription(res.data.process_description ?? '');
      setEditNotes(res.data.notes ?? '');
      if (res.data.job_kind === 'PROCESSING') {
        setReceiptLoading(true);
        try {
          const receiptRes = await getExternalJobReceipt(id);
          setReceipt(receiptRes.data.receipt);
          setSentLengthM(receiptRes.data.sentLengthM);
          setSentWeightKg(receiptRes.data.sentWeightKg);
        } finally {
          setReceiptLoading(false);
        }
      }
    } catch (e) {
      showToast({ type: 'error', message: e instanceof ApiRequestError ? e.message : t('toast.loadJobFailed') });
    } finally {
      setLoading(false);
    }
  }, [id, showToast, t]);
  useLiveRefreshUnlessEditing(['external', 'inventory'], () => void load());

  useEffect(() => { void load(); }, [load]);
  // الوصول من إشعار «بحاجة إلى تسعير» (?tab=pricing): ننزل مباشرة إلى بطاقة التسعير/الأجرة في المستند نفسه
  const wantsPricing = query.get('tab') === 'pricing';
  useEffect(() => {
    if (!wantsPricing || !job || job.job_kind === 'PROCESSING') return;
    const timer = setTimeout(() => byIdInPane('external-fee-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 150);
    return () => clearTimeout(timer);
  }, [wantsPricing, job?.id]);
  useEffect(() => { void fetchMe().then(setCurrentUser).catch(() => setCurrentUser(null)); }, []);
  useEffect(() => { listWarehouses({ status: 'active' }).then(setWarehouses).catch(() => {}); }, []);
  useFreshPickLists(['inventory'], [
    pickList({ rows: warehouses, load: () => listWarehouses({ status: 'active' }), apply: setWarehouses, selected: [destinationWarehouseId] }),
  ]);

  const handleCreateReceipt = async () => {
    if (!id || !returnedLengthM.trim() || !destinationWarehouseId) return;
    setSavingReceipt(true);
    try {
      await createExternalJobReceipt(id, {
        returnedLengthM: Number(returnedLengthM),
        returnedWeightKg: returnedWeightKg.trim() ? Number(returnedWeightKg) : null,
        destinationWarehouseId,
        rollStatus,
        resultMaterialName: resultPath.material && resultPath.dsan ? resultPath.material : null,
        resultDsan: resultPath.material && resultPath.dsan ? resultPath.dsan : null,
        resultColorName: resultPath.material && resultPath.dsan && resultPath.colorName ? resultPath.colorName : null,
        resultColorCode: resultPath.colorCode || null,
        notes: receiptNotes.trim() || null,
      });
      showToast({ type: 'success', message: t('receiptSection.createdSuccess') });
      await load();
    } catch (e) {
      showToast({ type: 'error', message: e instanceof ApiRequestError ? e.message : t('receiptSection.createFailed') });
    } finally {
      setSavingReceipt(false);
    }
  };

  const handleApproveShortage = async () => {
    if (!id || !shortageAmount.trim()) return;
    setApprovingShortage(true);
    try {
      await approveExternalJobReceiptShortage(id, {
        amountM: Number(shortageAmount),
        notes: shortageNotes.trim() || null,
      });
      showToast({ type: 'success', message: t('receiptSection.shortageApprovedSuccess') });
      setShortageAmount('');
      setShortageNotes('');
      await load();
    } catch (e) {
      showToast({ type: 'error', message: e instanceof ApiRequestError ? e.message : t('receiptSection.shortageApproveFailed') });
    } finally {
      setApprovingShortage(false);
    }
  };

  const handleSaveFee = async () => {
    if (!id || !feeAmount.trim()) return;
    setSavingFee(true);
    try {
      await setExternalJobFee(id, Number(feeAmount), feeCurrencyCode);
      showToast({ type: 'success', message: t('toast.feeSaved') });
      await load();
    } catch (e) {
      showToast({ type: 'error', message: e instanceof ApiRequestError ? e.message : t('toast.feeSaveFailed') });
    } finally {
      setSavingFee(false);
    }
  };

  const handlePostFee = async () => {
    if (!id) return;
    setPostingFee(true);
    try {
      await postExternalJobFee(id);
      showToast({ type: 'success', message: t('toast.feePosted') });
      await load();
    } catch (e) {
      showToast({ type: 'error', message: e instanceof ApiRequestError ? e.message : t('toast.feePostFailed') });
    } finally {
      setPostingFee(false);
    }
  };

  const handleVoid = async () => {
    if (!id || !job) return;
    if (!window.confirm(t('voidConfirm'))) return;
    setVoiding(true);
    try {
      await voidExternalJob(id, null);
      showToast({ type: 'success', message: t('toast.voidSuccess') });
      navigate(back);
    } catch (e) {
      showToast({ type: 'error', message: e instanceof ApiRequestError ? e.message : t('toast.voidFailed') });
    } finally {
      setVoiding(false);
    }
  };

  const handlePrint = async () => {
    if (!job) return;
    const lang: 'ar' | 'tr' = i18n.language === 'tr' ? 'tr' : 'ar';
    let locationQrSvg: string | undefined;
    if (job.dispatch_location_url) {
      try { locationQrSvg = await (await import('../../lib/printing/qrGenerator')).generateQrSvg(job.dispatch_location_url, { size: 70, margin: 1 }); } catch { /* يُطبع الرابط بلا QR */ }
    }
    const html = renderExternalJobDispatchA4Html({ job, lang, locationQrSvg });
    const ok = openDocumentPrintWindow(html, job.job_no);
    if (!ok) showToast({ type: 'error', message: t('processingNew.printPopupBlocked') });
  };

  const handleEditSubmit = async (password: string) => {
    if (!id) return;
    try {
      await editProcessingExternalJob(id, {
        password,
        processDescription: editDescription.trim() || null,
        notes: editNotes.trim() || null,
      });
      showToast({ type: 'success', message: t('processingNew.editSuccess') });
      setReauthModal(null);
      await load();
    } catch (e) {
      throw e instanceof ApiRequestError ? e : new Error(t('processingNew.editFailed'));
    }
  };

  const handleVoidProcessingSubmit = async (password: string) => {
    if (!id) return;
    try {
      await voidProcessingExternalJob(id, { password });
      showToast({ type: 'success', message: t('toast.voidSuccess') });
      navigate(back);
    } catch (e) {
      throw e instanceof ApiRequestError ? e : new Error(t('toast.voidFailed'));
    }
  };

  if (loading) {
    return (
      <div className="max-w-5xl mx-auto py-20 text-center">
        <Loader2 className="w-8 h-8 animate-spin mx-auto text-slate-400" />
      </div>
    );
  }

  if (!job) {
    return (
      <div className="max-w-5xl mx-auto py-20 text-center text-slate-500">
        {t('jobNotFound')}
      </div>
    );
  }

  const sentLines = job.lines.filter((l) => l.line_status === 'SENT');
  const receivedLines = job.lines.filter((l) => l.line_status === 'RECEIVED');
  const canPrice = currentUser?.role === 'admin' || currentUser?.role === 'accountant';
  const canEditFee = job.document_status === 'CONFIRMED' && !job.fee_posted_at && canPrice;
  const canPostFee = canEditFee && job.fee_amount != null;
  const canVoid = job.document_status === 'CONFIRMED' && receivedLines.length === 0;

  const justReceivedRollIds = job.lines.filter((l) => recvLineIds.includes(l.id)).map((l) => l.roll_id);

  return (
    <div className="max-w-5xl mx-auto space-y-6">
      <PrintRollsBar rollIds={justReceivedRollIds} title={t('receivedRolls')} onDismiss={() => setRecvLineIds([])} />
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div className="flex items-center gap-4">
          <button onClick={() => navigate(back)} className="p-2 bg-white border border-slate-200 rounded-lg text-slate-600 hover:bg-slate-50 transition">
            <ArrowRight className="ltr:rotate-180 w-5 h-5" />
          </button>
          <div>
            <h2 className="text-2xl font-bold text-slate-900 font-mono">{job.job_no}</h2>
            <p className="text-slate-500 mt-1 text-sm">{job.supplier_name} — {fmtDate(job.sent_date)}</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <ShareLocationButton name={job.dispatch_location_name} url={job.dispatch_location_url} partyName={job.supplier_name} docNo={job.job_no} />
          <button onClick={handlePrint} className="flex items-center gap-2 px-3 py-2 rounded-lg border border-slate-200 bg-white text-slate-700 text-sm font-bold hover:bg-slate-50 transition">
            <Printer className="w-4 h-4" /> {t('processingNew.print')}
          </button>
          <span className={`px-3 py-1.5 rounded-lg text-sm font-bold ${
            job.document_status === 'CONFIRMED' ? 'bg-emerald-100 text-emerald-700'
              : job.document_status === 'VOIDED' ? 'bg-rose-100 text-rose-700'
              : 'bg-amber-100 text-amber-700'
          }`}>
            {job.document_status === 'CONFIRMED' ? t('status.confirmed')
              : job.document_status === 'VOIDED' ? t('status.voided')
              : t('status.draft')}
          </span>
        </div>
      </div>

      {job.document_status === 'DRAFT' && (
        <div data-testid="draft-panel" className="rounded-xl border border-amber-300 bg-amber-50 p-4 space-y-3">
          <div className="font-bold text-amber-900">{t('draft.banner')}</div>
          <ul className="space-y-1 text-sm">
            {job.lines.map((l) => (
              <li key={l.id} className="flex items-center justify-between gap-2 rounded bg-white px-3 py-1.5">
                <span className="font-mono">{l.current_barcode ?? l.sent_barcode ?? l.roll_id.slice(0, 8)} · {l.current_length_m ?? l.sent_length_m ?? ''}</span>
                <button type="button" disabled={draftBusy || job.lines.length <= 1} className="text-xs font-bold text-rose-700 disabled:opacity-40"
                  onClick={() => void runDraft(async () => { await saveDraftRolls(job.id, job.lines.filter((x) => x.id !== l.id).map((x) => x.roll_id)); })}>{t('draft.remove')}</button>
              </li>))}
          </ul>
          {!!job.draft_services?.length && (
            <div data-testid="draft-services" className="space-y-2 rounded-lg border border-amber-200 bg-white/80 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm font-bold text-amber-900">{t('draft.services')}</span>
                {job.draft_services.some((s) => s.basis !== 'FIXED') && (
                  <button
                    type="button"
                    data-testid="draft-save-services-btn"
                    disabled={draftBusy || !draftServicesDirty}
                    onClick={() => void runDraft(async () => { await saveDraftServicesIfDirty(job.id, job.draft_services ?? [], true); })}
                    className="rounded-lg border border-amber-300 bg-amber-100 px-3 py-1 text-xs font-bold text-amber-950 hover:bg-amber-200 disabled:opacity-40"
                  >
                    {t('draft.saveServices')}
                  </button>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-3">
                {job.draft_services.map((s, idx) => (
                  <div key={`${s.name}-${idx}`} className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-sm">
                    <span className="font-bold text-slate-800">{s.name}</span>
                    {s.basis === 'FIXED' ? (
                      <span className="text-xs text-slate-500">({basisUnit(s.basis)})</span>
                    ) : (
                      <>
                        <input
                          type="number"
                          min="0.001"
                          step="0.001"
                          dir="ltr"
                          data-testid={`draft-service-qty-${idx}`}
                          aria-label={`${t('lifecycle.serviceQuantity')} ${s.name}`}
                          placeholder={t('draft.autoQtyPlaceholder')}
                          disabled={draftBusy}
                          value={draftServiceQtys[idx] ?? String(Number(s.quantity))}
                          onChange={(e) => setDraftServiceQtys((prev) => {
                            const next = prev.length === job.draft_services!.length ? [...prev] : job.draft_services!.map((x) => String(Number(x.quantity)));
                            next[idx] = e.target.value;
                            return next;
                          })}
                          className="w-24 rounded border border-slate-300 px-2 py-0.5 text-sm font-mono text-slate-900 focus:outline-none focus:ring-2 focus:ring-amber-500"
                        />
                        <span className="text-xs font-semibold text-slate-600">{basisUnit(s.basis)}</span>
                      </>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
          <div className="flex flex-wrap items-end gap-2">
            <BarcodeScanButton mode="single" onDetect={async (code) => {
              try {
                const res = await listFabricRolls({ barcode: code.trim(), pageSize: 5 });
                const roll = res.data.find((r) => r.barcode.trim().toLowerCase() === code.trim().toLowerCase());
                if (!roll) return { ok: false, message: t('draft.notFound') };
                if (roll.status !== 'AVAILABLE') return { ok: false, message: t('draft.notAvailable') };
                if (job.lines.some((x) => x.roll_id === roll.id)) return { ok: false, message: t('job.alreadyAdded') };
                setDraftBarcode(code); return { ok: true, meters: Number(roll.length_m) || 0 };
              } catch { return { ok: false, message: t('job.checkFailed') }; }
            }} className="inline-flex items-center rounded border border-slate-300 bg-white p-1.5 text-slate-700" />
            <input value={draftBarcode} onChange={(e) => setDraftBarcode(e.target.value)} placeholder={t('draft.addBarcode')} className="rounded border px-2 py-1 text-sm font-mono" />
            <button type="button" disabled={draftBusy || !draftBarcode.trim()} className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-bold disabled:opacity-50"
              onClick={() => void runDraft(async () => {
                const res = await listFabricRolls({ barcode: draftBarcode.trim(), pageSize: 5 });
                const roll = res.data.find((r) => r.barcode.trim().toLowerCase() === draftBarcode.trim().toLowerCase());
                if (!roll) throw new Error(t('draft.notFound'));
                if (roll.status !== 'AVAILABLE') throw new Error(t('draft.notAvailable'));
                await saveDraftRolls(job.id, [...job.lines.map((x) => x.roll_id), roll.id]);
                setDraftBarcode('');
              })}>{t('draft.add')}</button>
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" data-testid="draft-confirm-btn" disabled={draftBusy || !canMatrix(currentUser, 'external.jobs', 'approve')} title={canMatrix(currentUser, 'external.jobs', 'approve') ? undefined : t('draft.noPerm')}
              className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-bold text-white disabled:opacity-50"
              onClick={() => void runDraft(async () => {
                if (job.draft_services?.length) await saveDraftServicesIfDirty(job.id, job.draft_services, false);
                await confirmExternalJob(job.id);
                showToast({ type: 'success', message: t('draft.confirmed') });
              })}>{t('draft.confirm')}</button>
            <button type="button" data-testid="draft-cancel-btn" disabled={draftBusy} className="rounded-lg border border-rose-300 bg-white px-4 py-2 text-sm font-bold text-rose-700"
              onClick={async () => {
                const why = window.prompt(t('draft.reason')); if (why === null) return;
                setDraftBusy(true);
                try { await voidExternalJob(job.id, why.trim() || null); showToast({ type: 'success', message: t('draft.cancelled') }); navigate(back); }
                catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : t('toast.loadJobFailed') }); setDraftBusy(false); }
              }}>{t('draft.cancel')}</button>
          </div>
        </div>
      )}

      {job.job_kind === 'PROCESSING' && (
        <div className="bg-white rounded-xl border border-emerald-200 shadow-sm p-5 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="font-bold text-emerald-800">{t('processingNew.infoCardTitle')}</h3>
            {canVoid && (
              <div className="flex items-center gap-2">
                <button
                  onClick={() => setReauthModal('edit')}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-700 text-xs font-bold hover:bg-slate-50 transition"
                >
                  <Pencil className="w-3.5 h-3.5" /> {t('processingNew.edit')}
                </button>
                <button
                  onClick={() => setReauthModal('void')}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-rose-200 bg-rose-50 text-rose-700 text-xs font-bold hover:bg-rose-100 transition"
                >
                  <XCircle className="w-3.5 h-3.5" /> {t('voidButton')}
                </button>
              </div>
            )}
          </div>
          <div className="grid sm:grid-cols-2 gap-2 text-sm">
            <div><span className="text-slate-500">{t('processingNew.summaryOrderNo')}: </span><strong className="font-mono">#{job.supplier_order_no}</strong></div>
            <div><span className="text-slate-500">{t('processingNew.stageStepTitle')}: </span><strong>{job.fabric_stage === 'RAW' ? t('processingNew.stageRaw') : t('processingNew.stageFinished')}</strong></div>
            <div><span className="text-slate-500">{t('processingNew.preparationTypeLabel')}: </span><strong>{job.preparation_type_name || '—'}</strong></div>
            <div><span className="text-slate-500">{t('processingNew.sourceWarehouseLabel')}: </span><strong>{job.source_warehouse_name || '—'}</strong></div>
            {job.expected_shrinkage_percent != null && job.expected_shrinkage_percent !== '' && (
              <div data-testid="expected-shrinkage-internal"><span className="text-slate-500">{t('job.expectedShrinkage')}{' '}</span>{Number(job.expected_shrinkage_percent)}%</div>
            )}
            {job.process_description && (
              <div className="sm:col-span-2"><span className="text-slate-500">{t('processingNew.processDescriptionLabel')}: </span>{job.process_description}</div>
            )}
          </div>
        </div>
      )}

      {reauthModal && (
        <ReauthModal
          title={reauthModal === 'edit' ? t('processingNew.editModalTitle') : t('processingNew.voidModalTitle')}
          onClose={() => setReauthModal(null)}
          onSubmit={reauthModal === 'edit' ? handleEditSubmit : handleVoidProcessingSubmit}
        >
          {reauthModal === 'edit' && (
            <div className="space-y-3">
              <div className="space-y-1">
                <label className="text-xs font-bold text-slate-600">{t('processingNew.processDescriptionLabel')}</label>
                <textarea
                  value={editDescription}
                  onChange={(e) => setEditDescription(e.target.value)}
                  rows={2}
                  className="w-full p-2 bg-white border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 resize-none"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-bold text-slate-600">{t('processingNew.notesLabel')}</label>
                <input
                  type="text"
                  value={editNotes}
                  onChange={(e) => setEditNotes(e.target.value)}
                  className="w-full p-2 bg-white border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>
            </div>
          )}
        </ReauthModal>
      )}

      {/* Fee card — غير معروض لمهام "مصنعية" بهذه المرحلة؛ لا تسعير ولا
          أجرة ولا حساب تكلفة لهذا النوع حالياً بناءً على طلب صريح. */}
      {job.job_kind !== 'PROCESSING' && (
      <div id="external-fee-card" className="bg-white rounded-xl border border-slate-200 shadow-sm p-5 space-y-4 scroll-mt-20">
        <h3 className="font-bold text-slate-800">{t('fee.title')}</h3>

        {!canPrice && job.document_status === 'CONFIRMED' && !job.fee_posted_at && (
          <p className="text-xs text-amber-700 font-bold bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
            {t('pricing.noPermission')}
          </p>
        )}

          <div className="grid md:grid-cols-3 gap-4">
            <div className="space-y-1.5">
              <label className="text-sm font-bold text-slate-700">{t('fee.amountLabel')}</label>
              <input
                type="number"
                min={0}
                step="0.01"
                value={feeAmount}
                onChange={(e) => setFeeAmount(e.target.value)}
                disabled={!canEditFee}
                className="w-full p-2.5 bg-white border border-slate-300 rounded-lg text-sm disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                dir="ltr"
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-sm font-bold text-slate-700">{t('fee.currencyLabel')}</label>
              <select
                value={feeCurrencyCode}
                onChange={(e) => setFeeCurrencyCode(e.target.value)}
                disabled={!canEditFee}
                className="w-full p-2.5 bg-white border border-slate-300 rounded-lg text-sm disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-indigo-500"
              >
                {SUPPORTED_CURRENCIES.map((c) => (
                  <option key={c.code} value={c.code}>{getCurrencyName(c.code)} ({c.code})</option>
                ))}
              </select>
            </div>
            <div className="flex items-end gap-2">
              {canEditFee && (
                <button
                  onClick={() => void handleSaveFee()}
                  disabled={savingFee || !feeAmount.trim()}
                  className="px-4 py-2.5 rounded-lg bg-slate-700 text-white text-sm font-bold hover:bg-slate-800 disabled:opacity-50 transition"
                >
                  {t('fee.save')}
                </button>
              )}
              {canPostFee && (
                <button
                  onClick={() => void handlePostFee()}
                  disabled={postingFee}
                  className="px-4 py-2.5 rounded-lg bg-indigo-600 text-white text-sm font-bold hover:bg-indigo-700 disabled:opacity-50 transition"
                >
                  {t('fee.post')}
                </button>
              )}
            </div>
          </div>
        {job.fee_posted_at && (
          <p className="text-xs text-emerald-700 font-bold">{t('fee.postedNote')}</p>
        )}
      </div>
      )}

      {job.job_kind === 'PROCESSING' && job.document_status !== 'DRAFT' && id && <ExternalManufacturingLifecycle key={id} jobId={id} />}

      {/* مصنعية: لا يوجد استلام دفعات ولا حالة "بانتظار الاستلام" — الأتواب
          تُخصَم من المستودع فوراً عند الإرسال وتنتهي عملية المهمة هناك. هذا
          جدول عرض فقط لما أُرسل، بلا أي إجراء استلام. */}
      {job.job_kind === 'PROCESSING' ? (
        <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
          <div className="px-5 py-3 bg-slate-50 border-b border-slate-200 flex items-center justify-between">
            <h3 className="font-bold text-slate-800">{t('processingNew.sentRollsTitle')}</h3>
            <span className="text-xs text-slate-500">{t('processingNew.sentRollsCount', { count: sentLines.length })}</span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-start [&_th]:text-start text-sm">
              <thead className="bg-slate-50 text-slate-500">
                <tr>
                  <th className="px-4 py-2">{t('lines.colItem')}</th>
                  <th className="px-4 py-2">{t('job.dsanCode')}</th>
                  <th className="px-4 py-2">{t('job.colorCode')}</th>
                  <th className="px-4 py-2">{t('lines.colSentColor')}</th>
                  <th className="px-4 py-2">{t('processingNew.colLength')}</th>
                  <th className="px-4 py-2">{t('processingNew.colWeight')}</th>
                  <th className="px-4 py-2">{t('job.rollNo')}</th>
                  <th className="px-4 py-2">{t('lines.colBarcode')}</th>
                  <th className="px-4 py-2">{t('job.lotNo')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {sentLines.map((line, idx) => (
                  <tr key={line.id}>
                    <td className="px-4 py-2 font-medium text-slate-800">{line.item_name}</td>
                    <td className="px-4 py-2 font-mono text-xs text-slate-600">{commercialDsanFrom(line.item_internal_code, line.item_supplier_code) || '—'}</td>
                    <td className="px-4 py-2 font-mono text-xs text-slate-600">{line.sent_color_code || '—'}</td>
                    <td className="px-4 py-2 text-slate-500">{line.sent_color_name_ar || '—'}</td>
                    <td className="px-4 py-2 text-slate-600 font-mono">{(job as { qty_unit?: string; is_kg_job?: boolean }).qty_unit === 'KG' || (job as { is_kg_job?: boolean }).is_kg_job || (line as { entry_basis?: string }).entry_basis === 'WEIGHT' ? '—' : Number(line.sent_length_m).toFixed(2)}</td>
                    <td className="px-4 py-2 text-slate-600 font-mono">{(job as { qty_unit?: string; is_kg_job?: boolean }).qty_unit === 'KG' || (job as { is_kg_job?: boolean }).is_kg_job || (line as { entry_basis?: string }).entry_basis === 'WEIGHT' ? Number(line.roll_weight_kg ?? line.sent_length_m).toFixed(2) : (line.roll_weight_kg != null ? Number(line.roll_weight_kg).toFixed(2) : '—')}</td>
                    <td className="px-4 py-2 text-center text-slate-500">{idx + 1}</td>
                    <td className="px-4 py-2 font-mono text-xs text-slate-600">{line.sent_barcode || line.current_barcode}</td>
                    <td className="px-4 py-2 font-mono text-xs text-slate-600">{line.roll_lot_no || '—'}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot className="bg-slate-50 font-bold text-slate-800 border-t border-slate-200">
                <tr>
                  <td colSpan={4} className="px-4 py-2 text-start">{t('job.totalRolls', { n: sentLines.length })}</td>
                  <td className="px-4 py-2 font-mono">{(job as { qty_unit?: string; is_kg_job?: boolean }).qty_unit === 'KG' || (job as { is_kg_job?: boolean }).is_kg_job || sentLines.every((l) => (l as { entry_basis?: string }).entry_basis === 'WEIGHT') ? '—' : sentLines.reduce((s, l) => s + (Number(l.sent_length_m) || 0), 0).toFixed(2)}</td>
                  <td className="px-4 py-2 font-mono">{(job as { qty_unit?: string; is_kg_job?: boolean }).qty_unit === 'KG' || (job as { is_kg_job?: boolean }).is_kg_job || sentLines.every((l) => (l as { entry_basis?: string }).entry_basis === 'WEIGHT') ? sentLines.reduce((s, l) => s + (Number(l.roll_weight_kg ?? l.sent_length_m) || 0), 0).toFixed(2) : sentLines.reduce((s, l) => s + (l.roll_weight_kg != null ? Number(l.roll_weight_kg) : 0), 0).toFixed(2)}</td>
                  <td colSpan={3} />
                </tr>
              </tfoot>
            </table>
          </div>
        </div>
      ) : null}

      {job.job_kind === 'PROCESSING' && job.document_status !== 'DRAFT' && receipt !== null && (
        <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-5 space-y-4">
          <h3 className="font-bold text-slate-800">{t('receiptSection.title')}</h3>

          {receiptLoading ? (
            <div className="text-center text-slate-500 py-4"><Loader2 className="w-5 h-5 animate-spin inline ml-2" />{t('receiptSection.loading')}</div>
          ) : receipt ? (() => {
            const isKgR = (job as { qty_unit?: string; is_kg_job?: boolean }).qty_unit === 'KG'
              || Boolean((job as { is_kg_job?: boolean }).is_kg_job)
              || (sentLines.length > 0 && sentLines.every((l) => (l as { entry_basis?: string }).entry_basis === 'WEIGHT'));
            return (
            <div className="space-y-3">
              <div className="grid sm:grid-cols-2 md:grid-cols-4 gap-3 text-sm">
                <div><span className="text-slate-500">{t('receiptSection.sentLabel')}: </span><strong className="font-mono">{isKgR ? `${sentLengthM.toFixed(2)} ${t('job.kg')}` : `${sentLengthM.toFixed(2)} ${t('meterAbbr')} / ${sentWeightKg.toFixed(2)} ${t('processingNew.colWeight')}`}</strong></div>
                <div><span className="text-slate-500">{t('receiptSection.returnedLabel')}: </span><strong className="font-mono">{isKgR ? `${Number(receipt.returned_weight_kg ?? receipt.returned_length_m).toFixed(2)} ${t('job.kg')}` : `${Number(receipt.returned_length_m).toFixed(2)} ${t('meterAbbr')}${receipt.returned_weight_kg != null ? ` / ${Number(receipt.returned_weight_kg).toFixed(2)}` : ''}`}</strong></div>
                <div><span className="text-slate-500">{t('receiptSection.destinationLabel')}: </span><strong>{receipt.destination_warehouse_name || '—'}</strong></div>
                <div><span className="text-slate-500">{t('receiptSection.rollStatusLabel')}: </span><strong>{receipt.roll_status === 'DAMAGED' ? t('receiptSection.statusDamaged') : t('receiptSection.statusAvailable')}</strong></div>
              </div>
              {(() => {
                const diff = sentLengthM - Number(receipt.returned_length_m) - Number(receipt.shortage_approved_length_m || 0);
                const u = isKgR ? t('job.kg') : t('meterAbbr');
                return diff > 0.001 ? (
                  <div className="space-y-2">
                    <p className="text-sm font-bold text-amber-700">
                      {t('receiptSection.differenceLabel')}: {diff.toFixed(2)} {u}
                      {Number(receipt.shortage_approved_length_m) > 0 && (
                        <span className="text-xs text-slate-500 font-normal"> ({t('receiptSection.alreadyApproved', { amount: Number(receipt.shortage_approved_length_m).toFixed(2) })})</span>
                      )}
                    </p>
                    {canPrice ? (
                      <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 flex flex-wrap gap-2 items-end">
                        <div className="space-y-1">
                          <label className="text-xs text-slate-600">{t('receiptSection.shortageAmountLabel')}</label>
                          <input
                            type="number" min={0} max={diff} step="0.001"
                            value={shortageAmount}
                            onChange={(e) => setShortageAmount(e.target.value)}
                            className="w-28 rounded border border-slate-300 px-2 py-1.5 text-sm" dir="ltr"
                          />
                        </div>
                        <div className="flex-1 min-w-[180px] space-y-1">
                          <label className="text-xs text-slate-600">{t('receiptSection.shortageNotesLabel')}</label>
                          <input
                            value={shortageNotes}
                            onChange={(e) => setShortageNotes(e.target.value)}
                            className="w-full rounded border border-slate-300 px-2 py-1.5 text-sm"
                          />
                        </div>
                        <button
                          type="button"
                          disabled={approvingShortage || !shortageAmount.trim()}
                          onClick={() => void handleApproveShortage()}
                          className="rounded-lg bg-amber-700 px-4 py-1.5 text-sm font-bold text-white hover:bg-amber-800 disabled:opacity-50"
                        >
                          {approvingShortage ? t('receiptSection.approving') : t('receiptSection.approveShortageButton')}
                        </button>
                      </div>
                    ) : (
                      <p className="text-xs text-slate-500">{t('pricing.noPermission')}</p>
                    )}
                  </div>
                ) : null;
              })()}
            </div>
            );
          })() : (
            <div className="space-y-3">
              <p className="text-xs text-slate-500">{t('receiptSection.subtitle', { sent: sentLengthM.toFixed(2) })}</p>
              <div className="grid sm:grid-cols-2 md:grid-cols-4 gap-3">
                <div className="space-y-1">
                  <label className="text-sm font-bold text-slate-700">{t('receiptSection.returnedLengthLabel')}</label>
                  <input
                    type="number" min={0} step="0.01"
                    value={returnedLengthM}
                    onChange={(e) => setReturnedLengthM(e.target.value)}
                    className="w-full p-2.5 bg-white border border-slate-300 rounded-lg text-sm" dir="ltr"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-sm font-bold text-slate-700">{t('receiptSection.returnedWeightLabel')}</label>
                  <input
                    type="number" min={0} step="0.01"
                    value={returnedWeightKg}
                    onChange={(e) => setReturnedWeightKg(e.target.value)}
                    className="w-full p-2.5 bg-white border border-slate-300 rounded-lg text-sm" dir="ltr"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-sm font-bold text-slate-700">{t('receiptSection.destinationLabel')}</label>
                  <select
                    value={destinationWarehouseId}
                    onChange={(e) => setDestinationWarehouseId(e.target.value)}
                    className="w-full p-2.5 bg-white border border-slate-300 rounded-lg text-sm"
                  >
                    <option value="">{t('receiptSection.chooseWarehouse')}</option>
                    {warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
                  </select>
                </div>
                <div className="space-y-1">
                  <label className="text-sm font-bold text-slate-700">{t('receiptSection.rollStatusLabel')}</label>
                  <select
                    value={rollStatus}
                    onChange={(e) => setRollStatus(e.target.value as 'AVAILABLE' | 'DAMAGED')}
                    className="w-full p-2.5 bg-white border border-slate-300 rounded-lg text-sm"
                  >
                    <option value="AVAILABLE">{t('receiptSection.statusAvailable')}</option>
                    <option value="DAMAGED">{t('receiptSection.statusDamaged')}</option>
                  </select>
                </div>
              </div>
              <div className="space-y-1">
                <p className="text-sm font-bold text-slate-700">{t('job.resultClass')}</p>
                <CategoryPathPicker
                  stage={warehouses.find((w) => w.id === destinationWarehouseId)?.fabric_stage === 'RAW' ? 'RAW' : 'FINISHED'}
                  value={resultPath}
                  onChange={setResultPath}
                />
              </div>
              <div className="space-y-1">
                <label className="text-sm font-bold text-slate-700">{t('receiptSection.notesLabel')}</label>
                <input
                  value={receiptNotes}
                  onChange={(e) => setReceiptNotes(e.target.value)}
                  className="w-full p-2.5 bg-white border border-slate-300 rounded-lg text-sm"
                />
              </div>
              <button
                type="button"
                disabled={savingReceipt || !returnedLengthM.trim() || !destinationWarehouseId}
                onClick={() => void handleCreateReceipt()}
                className="px-4 py-2.5 rounded-lg bg-emerald-600 text-white text-sm font-bold hover:bg-emerald-700 disabled:opacity-50 transition"
              >
                {savingReceipt ? t('receiptSection.saving') : t('receiptSection.createButton')}
              </button>
            </div>
          )}
        </div>
      )}

      {job.job_kind !== 'PROCESSING' && (
        <>
          {/* Pending receipt lines */}
          <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
            <div className="px-5 py-3 bg-slate-50 border-b border-slate-200 flex items-center justify-between">
              <h3 className="font-bold text-slate-800">{t('lines.pendingTitle')}</h3>
              <span className="text-xs text-slate-500">{t('lines.pendingCount', { count: sentLines.length })}</span>
            </div>
            {sentLines.length === 0 ? (
              <p className="px-5 py-8 text-center text-slate-400 text-sm">{t('lines.noPending')}</p>
            ) : (
              <div className="divide-y divide-slate-100">
                {sentLines.map((line) => (
                  <ReceiptLineRow
                    key={line.id}
                    jobId={job.id}
                    line={line}
                    defaultWastePct={null}
                    onReceived={() => { setRecvLineIds((p) => [...p, line.id]); void load(); }}
                  />
                ))}
              </div>
            )}
          </div>

          {/* Received lines */}
          {receivedLines.length > 0 && (
            <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
              <div className="px-5 py-3 bg-slate-50 border-b border-slate-200">
                <h3 className="font-bold text-slate-800">{t('lines.receivedTitle')}</h3>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-start [&_th]:text-start text-sm">
                  <thead className="bg-slate-50 text-slate-500">
                    <tr>
                      <th className="px-4 py-2">{t('lines.colItem')}</th>
                      <th className="px-4 py-2">{t('job.dsanCode')}</th>
                      <th className="px-4 py-2">{t('job.colorCode')}</th>
                      <th className="px-4 py-2">{t('lines.colSentColor')}</th>
                      <th className="px-4 py-2">{t('lines.colNewColor')}</th>
                      <th className="px-4 py-2">{t('lines.colLength')}</th>
                      <th className="px-4 py-2">{t('job.rollNo')}</th>
                      <th className="px-4 py-2">{t('lines.colBarcode')}</th>
                      <th className="px-4 py-2">{t('lines.colReceivedAt')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {receivedLines.map((line, idx) => (
                      <tr key={line.id}>
                        <td className="px-4 py-2 font-medium text-slate-800">{line.item_name}</td>
                        <td className="px-4 py-2 font-mono text-xs text-slate-600">{commercialDsanFrom(line.item_internal_code, line.item_supplier_code) || '—'}</td>
                        <td className="px-4 py-2 font-mono text-xs text-slate-600">{line.new_color_code || line.sent_color_code || '—'}</td>
                        <td className="px-4 py-2 text-slate-500">{line.sent_color_name_ar || '—'}</td>
                        <td className="px-4 py-2 text-emerald-700 font-medium">{line.new_color_name_ar || '—'}</td>
                        <td className="px-4 py-2 text-slate-600">{line.new_length_m ?? line.sent_length_m}</td>
                        <td className="px-4 py-2 text-center text-slate-500">{idx + 1}</td>
                        <td className="px-4 py-2 font-mono text-xs text-slate-600">{line.new_barcode || line.current_barcode}</td>
                        <td className="px-4 py-2 text-slate-500 text-xs">{line.received_at ? fmtDateTime(new Date(line.received_at)) : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}

      {canVoid && job.job_kind === 'GENERAL' && (
        <div className="flex justify-end">
          <button
            onClick={() => void handleVoid()}
            disabled={voiding}
            className="flex items-center gap-2 px-4 py-2 rounded-lg border border-rose-200 bg-rose-50 text-rose-700 text-sm font-bold hover:bg-rose-100 disabled:opacity-50 transition"
          >
            {voiding ? <Loader2 className="w-4 h-4 animate-spin" /> : <XCircle className="w-4 h-4" />}
            {t('voidButton')}
          </button>
        </div>
      )}
    </div>
  );
};

const ReceiptLineRow = ({
  jobId,
  line,
  defaultWastePct,
  onReceived,
}: {
  jobId: string;
  line: ExternalJobLine;
  defaultWastePct?: string | number | null;
  onReceived: () => void;
}) => {
  const { t } = useTranslation('externalJobs');
  const { showToast } = useToast();

  const [colorName, setColorName] = useState('');
  const [colorCode, setColorCode] = useState('');
  const [changeBarcode, setChangeBarcode] = useState(false);
  const [newBarcode, setNewBarcode] = useState('');
  const [lengthChanged, setLengthChanged] = useState(false);
  const [newLength, setNewLength] = useState('');
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);

  // باركود تسلسلي حقيقي (يبدأ من 0000001) من الخادم — بدل رقم عشوائي محلي.
  const generateRandomBarcode = async () => {
    try {
      const barcode = await getNextRollBarcode();
      setNewBarcode(barcode);
    } catch {
      // احتياطي صامت — الخانة تبقى كما هي، يمكن كتابة باركود يدوي بدلاً منه.
    }
  };

  const handleReceive = async () => {
    if (!colorName.trim() && !colorCode.trim()) {
      showToast({ type: 'error', message: t('receive.colorRequired') });
      return;
    }
    setSaving(true);
    try {
      await receiveExternalJobLine(jobId, line.id, {
        newColorName: colorName.trim() || null,
        newColorCode: colorCode.trim() || null,
        newBarcode: changeBarcode ? newBarcode.trim() || null : null,
        newLengthM: lengthChanged && newLength.trim() ? Number(newLength) : null,
        receiptNotes: notes.trim() || null,
      });
      showToast({ type: 'success', message: t('receive.success') });
      onReceived();
    } catch (e) {
      showToast({ type: 'error', message: e instanceof ApiRequestError ? e.message : t('receive.failed') });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="p-4 space-y-3">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div>
          <p className="font-mono text-xs text-slate-500">{line.current_barcode}</p>
          <p className="font-bold text-slate-800">{line.item_name}</p>
          <p className="text-xs text-slate-500">
            {t('receive.sentAs')}: {line.sent_color_name_ar || '—'} · {line.sent_length_m} {t('meterAbbr')}
          </p>
          {defaultWastePct != null && line.sent_length_m != null && (
            <p className="text-xs text-amber-700 font-bold mt-0.5">
              {t('processingNew.expectedLengthHint', {
                value: (Number(line.sent_length_m) * (1 - Number(defaultWastePct) / 100)).toFixed(2),
              })}
            </p>
          )}
        </div>
      </div>

      <div className="grid md:grid-cols-2 gap-3">
        <div className="space-y-1">
          <label className="text-xs font-bold text-slate-600">{t('receive.newColorNameLabel')}</label>
          <input
            type="text"
            value={colorName}
            onChange={(e) => setColorName(e.target.value)}
            className="w-full p-2 bg-white border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
          />
        </div>
        <div className="space-y-1">
          <label className="text-xs font-bold text-slate-600">{t('receive.newColorCodeLabel')}</label>
          <input
            type="text"
            value={colorCode}
            onChange={(e) => setColorCode(e.target.value)}
            className="w-full p-2 bg-white border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
            dir="ltr"
          />
        </div>
      </div>

      <div className="grid md:grid-cols-2 gap-3">
        <div className="space-y-1.5">
          <label className="flex items-center gap-2 text-xs font-bold text-slate-600">
            <input type="checkbox" checked={changeBarcode} onChange={(e) => setChangeBarcode(e.target.checked)} className="accent-indigo-600" />
            {t('receive.changeBarcodeLabel')}
          </label>
          {changeBarcode && (
            <div className="flex gap-2">
              <input
                type="text"
                value={newBarcode}
                onChange={(e) => setNewBarcode(e.target.value)}
                className="flex-1 p-2 bg-white border border-slate-300 rounded-lg text-sm font-mono focus:outline-none focus:ring-2 focus:ring-indigo-500"
                dir="ltr"
              />
              <button type="button" onClick={() => void generateRandomBarcode()} className="px-3 py-2 rounded-lg border border-slate-200 bg-slate-50 text-slate-700 text-xs font-bold hover:bg-slate-100">
                {t('receive.generateBarcode')}
              </button>
            </div>
          )}
        </div>
        <div className="space-y-1.5">
          <label className="flex items-center gap-2 text-xs font-bold text-slate-600">
            <input type="checkbox" checked={lengthChanged} onChange={(e) => setLengthChanged(e.target.checked)} className="accent-indigo-600" />
            {t('receive.lengthChangedLabel')}
          </label>
          {lengthChanged && (
            <input
              type="number"
              min={0}
              step="0.01"
              value={newLength}
              onChange={(e) => setNewLength(e.target.value)}
              className="w-full p-2 bg-white border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
              dir="ltr"
            />
          )}
        </div>
      </div>

      <div className="space-y-1">
        <label className="text-xs font-bold text-slate-600">{t('receive.notesLabel')}</label>
        <input
          type="text"
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          className="w-full p-2 bg-white border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
        />
      </div>

      <div className="flex justify-end">
        <button
          onClick={() => void handleReceive()}
          disabled={saving}
          className="flex items-center gap-2 px-4 py-2 rounded-lg bg-emerald-600 text-white text-sm font-bold hover:bg-emerald-700 disabled:opacity-50 transition"
        >
          {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-4 h-4" />}
          {t('receive.submit')}
        </button>
      </div>
    </div>
  );
};

/** نافذة إعادة مصادقة بكلمة المرور — تُستخدَم لتعديل/إلغاء مهمة مصنعية. */
const ReauthModal = ({
  title,
  onClose,
  onSubmit,
  children,
}: {
  title: string;
  onClose: () => void;
  onSubmit: (password: string) => Promise<void>;
  children?: React.ReactNode;
}) => {
  const { t } = useTranslation('externalJobs');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async () => {
    if (!password.trim()) {
      setError(t('processingNew.passwordRequired'));
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await onSubmit(password);
    } catch (e) {
      const code = e instanceof ApiRequestError ? e.body?.code : undefined;
      if (code === 'PASSWORD_INVALID') setError(t('processingNew.passwordInvalid'));
      else if (code === 'REAUTH_RATE_LIMITED') setError(t('processingNew.rateLimited'));
      else setError(e instanceof ApiRequestError ? e.message : t('processingNew.genericActionFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div className="bg-white rounded-xl shadow-2xl max-w-md w-full border border-slate-200">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200">
          <h3 className="text-lg font-bold text-slate-900 flex items-center gap-2">
            <Lock className="w-4 h-4 text-slate-500" /> {title}
          </h3>
          <button onClick={onClose} className="text-slate-500 hover:text-slate-800">×</button>
        </div>
        <div className="p-5 space-y-3">
          {children}
          {error && <p className="text-sm text-rose-600 bg-rose-50 p-2 rounded-lg">{error}</p>}
          <div className="space-y-1">
            <label className="text-xs font-bold text-slate-600">{t('processingNew.passwordLabel')}</label>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') void handleSubmit(); }}
              className="w-full p-2 bg-white border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
              dir="ltr"
              autoFocus
            />
          </div>
          <div className="flex justify-end gap-2 pt-1">
            <button onClick={onClose} className="px-4 py-2 rounded-lg border border-slate-200 text-slate-700 hover:bg-slate-50 text-sm">
              {t('create.cancel')}
            </button>
            <button
              onClick={() => void handleSubmit()}
              disabled={submitting}
              className="px-4 py-2 rounded-lg bg-indigo-600 text-white font-bold hover:bg-indigo-700 transition disabled:opacity-50 text-sm flex items-center gap-2"
            >
              {submitting && <Loader2 className="w-4 h-4 animate-spin" />}
              {t('processingNew.confirm')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
