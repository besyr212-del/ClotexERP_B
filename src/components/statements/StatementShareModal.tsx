import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Download, ExternalLink, FileText, Loader2, MessageCircle, Send, X } from 'lucide-react';
import { StatementPeriodControl } from './StatementPeriodControl';
import { getPartyStatementRange, type PartyStatementRange, type StatementPeriodMode } from '../../lib/api/partyStatementsApi';
import { loadPartyStatementDocument, statementDocKey, type StatementDocument } from '../../lib/statements/statementDocument';
import {
  buildStatementShareMessage,
  currencyDisplayName,
  formatShareAmount,
  formatShareDate,
  normalizeWhatsappPhone,
  resolveStatementShareStyle,
  type StatementShareRecipient,
  type StatementShareStyle,
} from '../../lib/statements/statementShareMessage';
import { downloadPdfBlob, renderDocumentPdfViaJob } from '../../lib/api/documentPdfApi';
import { listTelegramChatLinks, sendTelegramDocument, type TelegramChatLinkDto } from '../../lib/api/telegramApi';
import { fetchMe } from '../../lib/api/authApi';
import type { StatementViewMode } from '../../lib/supplierStatementServiceDetail';
import { todayYmd } from '../../lib/businessDate';

/**
 * N-0244 — «مشاركة كشف الحساب — معاينة» (مكوّن واحد يُفتح من أرصدة الأطراف ومن داخل الكشف).
 * - الملخص والمرفق والرسالة من نفس المصدر (loadPartyStatementDocument) ونفس ملف PDF (مهمة تحويل واحدة).
 * - المرفق مربوط بمفتاح (طرف + فترة + عملة)؛ أي تغيير يُلغي المرفق السابق فلا يُرسل ملف قديم.
 * - لا يُرسل شيء دون تأكيد المستخدم، وفتح محادثة واتساب لا يعني أن الرسالة أُرسلت.
 */
export interface StatementShareModalProps {
  kind: 'customer' | 'supplier';
  partyId: string;
  partyName?: string;
  partyPhone?: string | null;
  telegramEnabled?: boolean;
  initialMode?: StatementPeriodMode;
  initialFrom?: string;
  initialTo?: string;
  /** عملة محددة أو ALL (كل العملات — ملخص ومرفق مستقل لكل عملة). */
  initialCurrency?: string;
  viewMode?: StatementViewMode;
  onClose: () => void;
}

type PdfState = { key: string; status: 'idle' | 'rendering' | 'ready' | 'error'; jobId?: string; blob?: Blob; url?: string; error?: string; progress?: string };

const ALL = 'ALL';

export function StatementShareModal(props: StatementShareModalProps) {
  const { kind, partyId, onClose } = props;
  const viewMode = props.viewMode ?? 'current';
  const [range, setRange] = useState<PartyStatementRange | null>(null);
  const [rangeError, setRangeError] = useState('');
  const [mode, setMode] = useState<StatementPeriodMode>(props.initialMode ?? 'full');
  const [fromDate, setFromDate] = useState(props.initialFrom ?? '');
  const [toDate, setToDate] = useState(props.initialTo ?? todayYmd());
  const [currency, setCurrency] = useState<string>(props.initialCurrency ? props.initialCurrency.toUpperCase() : '');
  const [recipient, setRecipient] = useState<StatementShareRecipient>('party');
  const [style, setStyle] = useState<StatementShareStyle>('SY');
  const [branchCurrency, setBranchCurrency] = useState<string>('');
  const [docs, setDocs] = useState<StatementDocument[]>([]);
  const [docsLoading, setDocsLoading] = useState(false);
  const [docsError, setDocsError] = useState('');
  const [activeCurrency, setActiveCurrency] = useState('');
  const [message, setMessage] = useState('');
  const [pdfs, setPdfs] = useState<Record<string, PdfState>>({});
  const [chatLinks, setChatLinks] = useState<TelegramChatLinkDto[] | null>(null);
  const [chatLinkId, setChatLinkId] = useState('');
  const [confirmTelegram, setConfirmTelegram] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'warn' | 'err'; text: string } | null>(null);
  const urlsRef = useRef<string[]>([]);

  useEffect(() => () => { urlsRef.current.forEach((u) => URL.revokeObjectURL(u)); }, []);

  // إعدادات الفرع (اللغة/العملة الافتراضية) ← صيغة الرسالة وعملة الفرع عند غياب حركات للطرف
  useEffect(() => {
    void fetchMe().then((u) => {
      setStyle(resolveStatementShareStyle({ language: u.companyDefaultLanguage, defaultCurrency: u.companyDefaultCurrency }));
      if (u.companyDefaultCurrency) setBranchCurrency(String(u.companyDefaultCurrency).toUpperCase());
    }).catch(() => undefined);
  }, []);

  // نطاق «كامل الفترة» وعملات الطرف الفعلية
  useEffect(() => {
    let cancelled = false;
    setRange(null); setRangeError('');
    void getPartyStatementRange(kind, partyId).then((r) => {
      if (cancelled) return;
      setRange(r.data);
      setCurrency((cur) => {
        const list = r.data.currencies.map((c) => c.toUpperCase());
        if (cur && (cur === ALL || list.includes(cur))) return cur;
        return list.length === 1 ? list[0] : list.length ? ALL : (branchCurrency || '');
      });
    }).catch((e) => { if (!cancelled) setRangeError(e instanceof Error ? e.message : 'تعذر تحديد فترة الحساب'); });
    return () => { cancelled = true; };
  }, [kind, partyId, branchCurrency]);

  // كامل الفترة: من أقدم حركة للطرف حتى اليوم
  useEffect(() => {
    if (mode === 'full' && range) { setFromDate(range.fullFrom); setToDate(range.fullTo); }
  }, [mode, range]);

  const currencies = useMemo(() => (range?.currencies ?? []).map((c) => c.toUpperCase()), [range]);
  const selectedCurrencies = useMemo(() => (currency === ALL ? currencies : currency ? [currency] : []), [currency, currencies]);
  const periodValid = /^\d{4}-\d{2}-\d{2}$/.test(fromDate) && /^\d{4}-\d{2}-\d{2}$/.test(toDate) && fromDate <= toDate;
  const requestKey = periodValid && selectedCurrencies.length ? `${kind}|${partyId}|${fromDate}|${toDate}|${selectedCurrencies.join(',')}|${viewMode}` : '';

  // تحميل الكشف لكل عملة مختارة (تسلسلياً — لا طلبات متوازية بلا حد)
  useEffect(() => {
    if (!requestKey) { setDocs([]); return; }
    let cancelled = false;
    setDocsLoading(true); setDocsError(''); setDocs([]);
    const timer = window.setTimeout(() => {
      void (async () => {
        const out: StatementDocument[] = [];
        try {
          for (const cur of selectedCurrencies) {
            const d = await loadPartyStatementDocument({ kind, partyId, fromDate, toDate, currency: cur, viewMode, fallbackName: props.partyName });
            if (cancelled) return;
            out.push(d);
          }
          // تُخفى العملة التي لا حركة ولا رصيد ولا شيكات لها بالفترة (إلا إن كانت الوحيدة)
          const shown = out.filter((d) => d.rowCount > 0 || Math.abs(d.summary.opening) > 0.005 || Math.abs(d.summary.pendingCheques) > 0.005);
          const final = shown.length ? shown : out.slice(0, 1);
          setDocs(final);
          setActiveCurrency((a) => (final.some((d) => d.currency === a) ? a : final[0]?.currency ?? ''));
        } catch (e) {
          if (!cancelled) setDocsError(e instanceof Error ? e.message : 'تعذر تحميل الكشف');
        } finally {
          if (!cancelled) setDocsLoading(false);
        }
      })();
    }, 250);
    return () => { cancelled = true; window.clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestKey]);

  const partyName = docs[0]?.partyName || props.partyName || '';
  const partyPhone = docs[0]?.partyPhone ?? props.partyPhone ?? null;
  const waPhone = normalizeWhatsappPhone(partyPhone, style);

  // الرسالة تُعاد صياغتها عند تغيير الطرف/الفترة/العملة/المستلم (ويبقى تعديل المستخدم حتى التغيير التالي)
  useEffect(() => {
    if (!docs.length) { setMessage(''); return; }
    setMessage(buildStatementShareMessage({ kind, recipient, partyName, fromDate: docs[0].fromDate, toDate: docs[0].toDate, style, summaries: docs.map((d) => d.summary) }));
  }, [docs, recipient, style, kind, partyName]);

  // PDF حقيقي لكل عملة (نفس الملف للمعاينة والتنزيل والإرسال) — لا يُعاد استخدام ملف أقدم عند تغيّر المفتاح
  useEffect(() => {
    let cancelled = false;
    const validKeys = new Set(docs.map((d) => d.key));
    setPdfs((prev) => {
      const next: Record<string, PdfState> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (validKeys.has(k) && v.key === k) next[k] = v;
      }
      return next;
    });
    void (async () => {
      for (const d of docs) {
        if (cancelled) return;
        await renderPdf(d, () => cancelled);
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docs]);

  const renderPdf = async (d: StatementDocument, isCancelled: () => boolean = () => false): Promise<PdfState | null> => {
    setPdfs((p) => ({ ...p, [d.key]: { key: d.key, status: 'rendering', progress: 'جارٍ تجهيز PDF…' } }));
    try {
      const { jobId, blob } = await renderDocumentPdfViaJob(d.html, d.fileName, (pr) => {
        if (isCancelled()) return;
        const label = pr.phase === 'upload' ? `رفع المستند ${(pr.done ?? 0) + 1}/${pr.total ?? 1}` : pr.phase === 'render' ? 'إنشاء PDF على الخادم…' : pr.phase === 'download' ? 'تنزيل الملف…' : 'تجهيز المستند…';
        setPdfs((p) => ({ ...p, [d.key]: { ...(p[d.key] ?? { key: d.key, status: 'rendering' }), progress: label } }));
      });
      const url = URL.createObjectURL(blob);
      urlsRef.current.push(url);
      const st: PdfState = { key: d.key, status: 'ready', jobId, blob, url };
      setPdfs((p) => ({ ...p, [d.key]: st }));
      return st;
    } catch (e) {
      const st: PdfState = { key: d.key, status: 'error', error: e instanceof Error ? e.message : 'تعذر إنشاء PDF' };
      setPdfs((p) => ({ ...p, [d.key]: st }));
      return null;
    }
  };

  const activeDoc = docs.find((d) => d.currency === activeCurrency) ?? docs[0];
  const activePdf = activeDoc ? pdfs[activeDoc.key] : undefined;
  const allReady = docs.length > 0 && docs.every((d) => pdfs[d.key]?.status === 'ready' && pdfs[d.key]?.key === statementDocKey(d));

  // تيليغرام «لشخص آخر»: محادثات المستخدمين/الموظفين/الآخرين فقط (لا العملاء/الموردين)
  useEffect(() => {
    if (recipient !== 'other' || chatLinks) return;
    void listTelegramChatLinks({ active: true, pageSize: 200 })
      .then((r) => setChatLinks(r.data.filter((l) => l.isActive && ['USER', 'EMPLOYEE', 'OTHER'].includes(l.targetType))))
      .catch(() => setChatLinks([]));
  }, [recipient, chatLinks]);

  const changeMode = (m: StatementPeriodMode) => {
    setMode(m);
    if (m === 'custom' && !fromDate && range) { setFromDate(range.fullFrom); setToDate(range.fullTo); }
  };

  const download = () => {
    for (const d of docs) {
      const p = pdfs[d.key];
      if (p?.blob) downloadPdfBlob(p.blob, d.fileName);
    }
  };

  const copyMessage = async (): Promise<boolean> => {
    try { await navigator.clipboard.writeText(message); return true; } catch { return false; }
  };

  const shareWhatsApp = async () => {
    if (!allReady) return;
    setNotice(null);
    const files = docs.map((d) => new File([pdfs[d.key]!.blob!], d.fileName, { type: 'application/pdf' }));
    const nav = navigator as Navigator & { canShare?: (data: ShareData) => boolean };
    if (nav.canShare && nav.canShare({ files }) && typeof nav.share === 'function') {
      try {
        await nav.share({ files, text: message });
        setNotice({ tone: 'ok', text: recipient === 'party' ? `اختر محادثة ${partyName}${waPhone ? ` (${partyPhone})` : ''} وأكّد الإرسال من واتساب. فتح المحادثة لا يعني الإرسال.` : 'اختر المحادثة وأكّد الإرسال من واتساب.' });
        return;
      } catch (e) {
        if ((e as { name?: string })?.name === 'AbortError') return;
      }
    }
    // بديل: تنزيل الملف + نسخ الرسالة + فتح المحادثة، مع تنبيه لإرفاق الملف يدوياً
    download();
    const copied = await copyMessage();
    const target = recipient === 'party' && waPhone ? waPhone : '';
    window.open(`https://wa.me/${target}?text=${encodeURIComponent(message)}`, '_blank', 'noopener,noreferrer');
    setNotice({ tone: 'warn', text: `نُزّل ملف PDF${copied ? ' ونُسخت الرسالة' : ''} وفُتحت محادثة واتساب — أرفق الملف يدوياً ثم أرسل. فتح المحادثة لا يعني أن الرسالة أُرسلت.` });
  };

  const sendTelegram = async () => {
    setConfirmTelegram(false);
    if (!allReady) return;
    setBusy(true); setNotice(null);
    try {
      for (const d of docs) {
        const send = (jobId: string) => sendTelegramDocument({
          documentType: 'STATEMENT',
          partyType: kind,
          partyId,
          targetType: recipient === 'party' ? (kind === 'customer' ? 'CUSTOMER' : 'SUPPLIER') : undefined,
          targetId: recipient === 'party' ? partyId : null,
          message: docs.length > 1 && d !== docs[0] ? `${partyName} — ${currencyDisplayName(d.currency, style)}` : message,
          renderJobId: jobId,
          fileName: d.fileName,
          caption: d.fileName.replace(/\.pdf$/i, ''),
          eventType: 'STATEMENT_SHARE',
          recipientMode: recipient,
          chatLinkId: recipient === 'other' ? chatLinkId : undefined,
        });
        try {
          await send(pdfs[d.key]!.jobId!);
        } catch (e) {
          // الملف الجاهز انتهت صلاحيته على الخادم: يُعاد تجهيز نفس المستند ثم يُرسل
          if (!/انتهت صلاحيتها|غير موجودة/.test(e instanceof Error ? e.message : '')) throw e;
          const st = await renderPdf(d);
          if (!st?.jobId) throw e;
          await send(st.jobId);
        }
      }
      const who = recipient === 'party' ? partyName : chatLinks?.find((l) => l.id === chatLinkId)?.targetName ?? '';
      setNotice({ tone: 'ok', text: `أُرسل الكشف عبر تيليغرام إلى ${who}.` });
    } catch (e) {
      setNotice({ tone: 'err', text: e instanceof Error ? e.message : 'تعذر الإرسال عبر تيليغرام' });
    } finally {
      setBusy(false);
    }
  };

  const telegramDisabled = busy || !allReady || (recipient === 'party' ? props.telegramEnabled === false : !chatLinkId);
  const sideOf = (n: number) => (Math.abs(n) < 0.005 ? 'متوازن' : (kind === 'customer' ? n > 0 : n < 0) ? 'مدين' : 'دائن');
  const toneCls = notice?.tone === 'ok' ? 'bg-emerald-50 text-emerald-800' : notice?.tone === 'warn' ? 'bg-amber-50 text-amber-800' : 'bg-rose-50 text-rose-700';

  return (
    <div className="fixed inset-0 z-[90] flex items-stretch justify-center bg-black/50 p-0 sm:items-center sm:p-3" role="dialog" aria-modal="true" data-testid="statement-share-modal">
      <div className="flex max-h-[100dvh] w-full max-w-6xl flex-col overflow-hidden bg-white shadow-2xl sm:max-h-[94vh] sm:rounded-2xl" dir="rtl">
        <div className="flex items-center justify-between border-b px-4 py-3">
          <h3 className="text-base font-black sm:text-lg">مشاركة كشف الحساب — معاينة</h3>
          <button type="button" onClick={onClose} aria-label="إغلاق" className="rounded p-1 hover:bg-slate-100"><X className="h-5 w-5" /></button>
        </div>

        <div className="grid flex-1 gap-3 overflow-y-auto p-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] lg:p-4">
          <div className="space-y-3">
            {/* الحساب */}
            <section className="rounded-xl border p-3">
              <div className="mb-2 text-xs font-black text-slate-500">الحساب</div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="font-black text-slate-900" data-testid="share-party-name">{partyName || '…'}</div>
                  <div className="text-xs text-slate-500">{kind === 'customer' ? 'عميل' : 'مورد'}{range ? ` · ${range.rowCount.toLocaleString('en-US')} حركة` : ''}</div>
                </div>
                <label className="text-xs font-bold text-slate-500">
                  العملة
                  <select value={currency} onChange={(e) => setCurrency(e.target.value)} className="mt-0.5 block rounded-lg border px-2 py-1.5 text-sm font-semibold text-slate-800" data-testid="share-currency">
                    {currencies.length > 1 && <option value={ALL}>كل العملات (ملخص مستقل لكل عملة)</option>}
                    {currencies.map((c) => <option key={c} value={c}>{currencyDisplayName(c, style)}</option>)}
                    {!currencies.length && currency && <option value={currency}>{currency}</option>}
                  </select>
                </label>
              </div>
            </section>

            {/* الفترة */}
            <section className="rounded-xl border p-3">
              <div className="mb-2 text-xs font-black text-slate-500">الفترة</div>
              <StatementPeriodControl
                compact
                mode={mode}
                fromDate={fromDate}
                toDate={toDate}
                fullFrom={range?.fullFrom}
                fullTo={range?.fullTo}
                loading={!range && !rangeError}
                onModeChange={changeMode}
                onRangeChange={(f, t) => { setMode('custom'); setFromDate(f); setToDate(t); }}
                testIdPrefix="share-period"
              />
              {!periodValid && fromDate && <p className="mt-1 text-xs font-bold text-rose-600">تاريخ البداية يجب أن يسبق تاريخ النهاية.</p>}
              {rangeError && <p className="mt-1 text-xs font-bold text-rose-600">{rangeError}</p>}
            </section>

            {/* الملخص */}
            <section className="rounded-xl border p-3" data-testid="share-summary">
              <div className="mb-2 text-xs font-black text-slate-500">ملخص الحساب</div>
              {docsLoading && <div className="flex items-center gap-2 text-sm text-slate-500"><Loader2 className="h-4 w-4 animate-spin" /> جارٍ تحميل الكشف…</div>}
              {docsError && <p className="text-sm font-bold text-rose-600">{docsError}</p>}
              <div className="grid gap-2">
                {docs.map((d) => (
                  <div key={d.key} className="rounded-lg bg-slate-50 p-2 text-sm">
                    <div className="mb-1 font-black text-indigo-700">{currencyDisplayName(d.currency, style)} <span className="font-normal text-slate-400">· {d.rowCount.toLocaleString('en-US')} حركة</span></div>
                    <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 sm:grid-cols-3">
                      <span>الافتتاحي: <b>{formatShareAmount(d.summary.opening)}</b> {Math.abs(d.summary.opening) >= 0.005 ? sideOf(d.summary.opening) : ''}</span>
                      <span>المدين: <b>{formatShareAmount(d.summary.debit)}</b></span>
                      <span>الدائن: <b>{formatShareAmount(d.summary.credit)}</b></span>
                      <span className="col-span-2 sm:col-span-2">الصافي: <b>{formatShareAmount(d.summary.closing)}</b> — {sideOf(d.summary.closing)}</span>
                      {Math.abs(d.summary.pendingCheques) >= 0.005 && <span>شيكات قيد التحصيل: <b>{formatShareAmount(d.summary.pendingCheques)}</b></span>}
                    </div>
                  </div>
                ))}
              </div>
            </section>

            {/* المستلم والرسالة */}
            <section className="rounded-xl border p-3">
              <div className="mb-2 text-xs font-black text-slate-500">المستلم</div>
              <div className="flex flex-wrap gap-2 text-sm font-bold">
                <label className={`flex cursor-pointer items-center gap-1.5 rounded-lg border px-3 py-1.5 ${recipient === 'party' ? 'border-indigo-500 bg-indigo-50' : ''}`}>
                  <input type="radio" name="share-recipient" checked={recipient === 'party'} onChange={() => setRecipient('party')} data-testid="share-recipient-party" />
                  إرسال إلى {kind === 'customer' ? 'العميل' : 'المورد'}
                </label>
                <label className={`flex cursor-pointer items-center gap-1.5 rounded-lg border px-3 py-1.5 ${recipient === 'other' ? 'border-indigo-500 bg-indigo-50' : ''}`}>
                  <input type="radio" name="share-recipient" checked={recipient === 'other'} onChange={() => setRecipient('other')} data-testid="share-recipient-other" />
                  مشاركة مع شخص آخر
                </label>
              </div>
              {recipient === 'party' ? (
                <p className="mt-2 text-xs text-slate-600" data-testid="share-party-contact">
                  المستلم: <b>{partyName}</b> — {partyPhone ? <span dir="ltr" className="font-mono">{partyPhone}</span> : <span className="text-amber-700">لا يوجد رقم هاتف مسجّل (واتساب سيفتح دون رقم)</span>}
                </p>
              ) : (
                <div className="mt-2 text-xs text-slate-600">
                  <p>رسالة محايدة لا تُرسل للطرف ولا تغيّر بيانات تواصله.</p>
                  <label className="mt-1 block font-bold">
                    محادثة تيليغرام (اختياري)
                    <select value={chatLinkId} onChange={(e) => setChatLinkId(e.target.value)} className="mt-0.5 block w-full rounded-lg border px-2 py-1.5 font-normal" data-testid="share-chat-link">
                      <option value="">— اختر محادثة —</option>
                      {(chatLinks ?? []).map((l) => <option key={l.id} value={l.id}>{l.targetName}{l.telegramUsername ? ` (@${l.telegramUsername})` : ''}</option>)}
                    </select>
                  </label>
                  {chatLinks && !chatLinks.length && <p className="mt-1 text-amber-700">لا توجد محادثات تيليغرام متاحة لك — يمكن المشاركة عبر واتساب أو تنزيل الملف.</p>}
                </div>
              )}
              <label className="mt-3 block text-xs font-black text-slate-500">
                نص الرسالة (قابل للتعديل)
                <textarea value={message} onChange={(e) => setMessage(e.target.value)} rows={12} dir="auto" className="mt-1 w-full rounded-lg border p-2 font-sans text-[13px] leading-relaxed text-slate-800" data-testid="share-message" />
              </label>
            </section>
          </div>

          {/* معاينة PDF */}
          <section className="flex min-h-[360px] flex-col rounded-xl border p-3" data-testid="share-pdf-preview">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-black text-slate-500">معاينة المرفق (PDF)</div>
              {docs.length > 1 && (
                <div className="flex overflow-hidden rounded-lg border text-xs font-bold">
                  {docs.map((d) => <button key={d.key} type="button" onClick={() => setActiveCurrency(d.currency)} className={`px-2.5 py-1 ${d.currency === activeDoc?.currency ? 'bg-indigo-600 text-white' : 'bg-white'}`}>{d.currency}</button>)}
                </div>
              )}
            </div>
            {activeDoc && <div className="mb-2 flex items-center gap-1 truncate text-[11px] text-slate-500"><FileText className="h-3.5 w-3.5 shrink-0" /><span className="truncate" dir="auto">{activeDoc.fileName}</span></div>}
            <div className="relative flex-1 overflow-hidden rounded-lg border bg-slate-100">
              {activePdf?.status === 'ready' && activePdf.url ? (
                <iframe title="معاينة كشف الحساب" src={activePdf.url} className="h-full min-h-[420px] w-full bg-white" />
              ) : activePdf?.status === 'error' ? (
                <div className="flex h-full min-h-[200px] flex-col items-center justify-center gap-2 p-4 text-center text-sm text-rose-700">
                  <span>{activePdf.error}</span>
                  {activeDoc && <button type="button" onClick={() => void renderPdf(activeDoc)} className="rounded-lg border border-rose-200 bg-white px-3 py-1.5 text-xs font-bold">إعادة المحاولة</button>}
                </div>
              ) : (
                <div className="flex h-full min-h-[200px] items-center justify-center gap-2 text-sm text-slate-500"><Loader2 className="h-4 w-4 animate-spin" />{activePdf?.progress ?? (docsLoading ? 'جارٍ تحميل الكشف…' : 'بانتظار البيانات…')}</div>
              )}
            </div>
            {activePdf?.status === 'ready' && activePdf.url && (
              <a href={activePdf.url} target="_blank" rel="noopener noreferrer" className="mt-2 inline-flex items-center gap-1 self-start text-xs font-bold text-indigo-700"><ExternalLink className="h-3.5 w-3.5" /> فتح الملف بنافذة مستقلة (للجوال)</a>
            )}
          </section>
        </div>

        {notice && <p role="status" className={`mx-3 mb-2 rounded-lg p-2 text-sm font-bold ${toneCls}`} data-testid="share-notice">{notice.text}</p>}
        {confirmTelegram && (
          <div className="mx-3 mb-2 rounded-lg border border-sky-200 bg-sky-50 p-3 text-sm" data-testid="share-telegram-confirm">
            <p className="font-bold text-sky-900">تأكيد الإرسال عبر تيليغرام إلى: {recipient === 'party' ? `${partyName} (محادثة ${kind === 'customer' ? 'العميل' : 'المورد'} المسجلة)` : chatLinks?.find((l) => l.id === chatLinkId)?.targetName}</p>
            <p className="mt-1 text-xs text-sky-800">سيُرسل نص الرسالة و{docs.length > 1 ? `${docs.length} ملفات PDF` : 'ملف PDF'} المعروض{docs.length > 1 ? 'ة' : ''} بالمعاينة.</p>
            <div className="mt-2 flex gap-2">
              <button type="button" onClick={() => void sendTelegram()} className="rounded-lg bg-sky-600 px-4 py-1.5 text-sm font-bold text-white" data-testid="share-telegram-confirm-yes">تأكيد الإرسال</button>
              <button type="button" onClick={() => setConfirmTelegram(false)} className="rounded-lg border bg-white px-4 py-1.5 text-sm">إلغاء</button>
            </div>
          </div>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2 border-t bg-slate-50 px-3 py-3">
          {!allReady && docs.length > 0 && <span className="me-auto flex items-center gap-1 text-xs text-slate-500"><Loader2 className="h-3.5 w-3.5 animate-spin" /> الأزرار تتفعّل بعد تجهيز المرفق</span>}
          <button type="button" disabled={!allReady || busy} onClick={() => void shareWhatsApp()} className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-bold text-white disabled:opacity-40" data-testid="share-whatsapp">
            <MessageCircle className="h-4 w-4" /> واتساب
          </button>
          <button type="button" disabled={telegramDisabled} onClick={() => setConfirmTelegram(true)} title={recipient === 'party' && props.telegramEnabled === false ? 'تيليغرام غير مفعّل لهذا الطرف' : ''} className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-4 py-2 text-sm font-bold text-white disabled:opacity-40" data-testid="share-telegram">
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />} تيليغرام
          </button>
          <button type="button" disabled={!allReady} onClick={download} className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-bold text-slate-700 disabled:opacity-40" data-testid="share-download">
            <Download className="h-4 w-4" /> تنزيل PDF
          </button>
          <button type="button" onClick={onClose} className="rounded-lg border px-4 py-2 text-sm">إغلاق</button>
        </div>
        {docs[0] && <div className="px-3 pb-2 text-center text-[10px] text-slate-400">الفترة: {formatShareDate(docs[0].fromDate)} — {formatShareDate(docs[0].toDate)}</div>}
      </div>
    </div>
  );
}
