import React, { useEffect, useId, useRef, useState } from 'react';
import { Download, ExternalLink, FileText, Loader2, MessageCircle, Send, X } from 'lucide-react';
import { StatementPeriodControl } from './StatementPeriodControl';
import { getPartyStatementRange, type PartyStatementRange, type StatementPeriodMode } from '../../lib/api/partyStatementsApi';
import { loadPartyStatementDocument, statementDocKey, type StatementDocument } from '../../lib/statements/statementDocument';
import {
  applyShareMessageTemplate,
  buildShareMessageTemplateVars,
  buildStatementShareMessage,
  shareMessageTemplateKey,
  templatizeShareMessage,
  currencyDisplayName,
  formatShareAmount,
  formatShareDate,
  inferRecipientKind,
  normalizeWhatsappPhone,
  resolveBranchStatementCurrency,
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
 * - عملة الكشف موحّدة حسب الفرع (مصر EGP، تركيا USD، سوريا USD) عبر التحويل المحاسبي المعتمد دون إسقاط أي حركة.
 * - الملخص والمرفق والرسالة من نفس المصدر (loadPartyStatementDocument) ونفس ملف PDF (مهمة تحويل واحدة).
 * - حارس تسلسل (renderSeqRef) يمنع أي نتيجة PDF قديمة من الكتابة فوق المعاينة بعد تغيير الفلاتر أو إلغاء الطلب.
 */
export interface StatementShareModalProps {
  kind: 'customer' | 'supplier';
  partyId: string;
  partyCode?: string | null;
  partyName?: string;
  partyPhone?: string | null;
  telegramEnabled?: boolean;
  initialMode?: StatementPeriodMode;
  initialFrom?: string;
  initialTo?: string;
  initialCurrency?: string;
  viewMode?: StatementViewMode;
  onClose: () => void;
}

type PdfState = {
  key: string;
  seq: number;
  status: 'idle' | 'rendering' | 'ready' | 'error';
  jobId?: string;
  blob?: Blob;
  url?: string;
  error?: string;
  progress?: string;
};

export function StatementShareModal(props: StatementShareModalProps) {
  const { kind, partyId, onClose } = props;
  const viewMode = props.viewMode ?? 'current';
  const [range, setRange] = useState<PartyStatementRange | null>(null);
  const radioId = useId();
  const [rangeError, setRangeError] = useState('');
  const [mode, setMode] = useState<StatementPeriodMode>(props.initialMode ?? 'full');
  const [fromDate, setFromDate] = useState(props.initialFrom ?? '');
  const [toDate, setToDate] = useState(props.initialTo ?? todayYmd());
  const [style, setStyle] = useState<StatementShareStyle>('SY');
  const [statementCurrency, setStatementCurrency] = useState<'EGP' | 'USD' | ''>('');
  const [recipient, setRecipient] = useState<StatementShareRecipient>('party');
  const [doc, setDoc] = useState<StatementDocument | null>(null);
  const [docLoading, setDocLoading] = useState(false);
  const [docError, setDocError] = useState('');
  const [message, setMessage] = useState('');
  const [hasCustomTpl, setHasCustomTpl] = useState(false);
  const [tplSavedNote, setTplSavedNote] = useState(false);
  const [attachPdf, setAttachPdf] = useState<boolean>(() => {
    try { return localStorage.getItem('clotex_share_attach_pdf') !== '0'; } catch { return true; }
  });
  const [pdf, setPdf] = useState<PdfState | null>(null);
  const [chatLinks, setChatLinks] = useState<TelegramChatLinkDto[] | null>(null);
  const [chatLinkId, setChatLinkId] = useState('');
  const [confirmTelegram, setConfirmTelegram] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'warn' | 'err'; text: string } | null>(null);
  const urlsRef = useRef<string[]>([]);
  const renderSeqRef = useRef(0);
  const activeKeyRef = useRef('');

  useEffect(() => () => {
    renderSeqRef.current += 1;
    urlsRef.current.forEach((u) => URL.revokeObjectURL(u));
  }, []);

  // إعدادات الفرع ← صيغة الرسالة وعملة الكشف المعتمدة (مصر EGP، تركيا USD، سوريا USD)
  useEffect(() => {
    let active = true;
    void fetchMe().then((u) => {
      if (!active) return;
      setStyle(resolveStatementShareStyle({ language: u.companyDefaultLanguage, defaultCurrency: u.companyDefaultCurrency }));
      setStatementCurrency(resolveBranchStatementCurrency(u.companyDefaultCurrency));
    }).catch(() => {
      if (active) setDocError('تعذر تحميل إعدادات الفرع لتحديد عملة الكشف المعتمدة — أعد المحاولة.');
    });
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // نطاق «كامل الفترة» للطرف
  useEffect(() => {
    let cancelled = false;
    setRange(null); setRangeError('');
    void getPartyStatementRange(kind, partyId)
      .then((r) => { if (!cancelled) setRange(r.data); })
      .catch((e) => { if (!cancelled) setRangeError(e instanceof Error ? e.message : 'تعذر تحديد فترة الحساب'); });
    return () => { cancelled = true; };
  }, [kind, partyId]);

  // كامل الفترة: من أقدم حركة/افتتاحي أصلي حتى تاريخ اليوم
  useEffect(() => {
    if (mode === 'full' && range) { setFromDate(range.fullFrom); setToDate(range.fullTo); }
  }, [mode, range]);

  const periodValid = /^\d{4}-\d{2}-\d{2}$/.test(fromDate) && /^\d{4}-\d{2}-\d{2}$/.test(toDate) && fromDate <= toDate;
  const requestKey = periodValid && statementCurrency ? statementDocKey({ kind, partyId, fromDate, toDate, currency: statementCurrency, viewMode }) : '';

  // تحميل مستند الكشف (مرتبط بمفتاح طرف + فترة + عملة موحّدة + وضع العرض)
  useEffect(() => {
    activeKeyRef.current = requestKey;
    renderSeqRef.current += 1;
    setDoc(null);
    setPdf(null);
    setDocError('');
    if (!requestKey || !statementCurrency) return;
    let cancelled = false;
    setDocLoading(true);
    const timer = window.setTimeout(() => {
      void loadPartyStatementDocument({ kind, partyId, fromDate, toDate, currency: statementCurrency, viewMode, fallbackName: props.partyName })
        .then((d) => {
          if (cancelled || activeKeyRef.current !== d.key) return;
          setDoc(d);
        })
        .catch((e) => {
          if (cancelled || activeKeyRef.current !== requestKey) return;
          setDocError(e instanceof Error ? e.message : 'تعذر تحميل الكشف');
        })
        .finally(() => { if (!cancelled) setDocLoading(false); });
    }, 200);
    return () => { cancelled = true; window.clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestKey]);

  const partyName = doc?.partyName || props.partyName || '';
  const partyCode = doc?.partyCode ?? props.partyCode ?? null;
  const partyPhone = doc?.partyPhone ?? props.partyPhone ?? null;
  const waPhone = normalizeWhatsappPhone(partyPhone, style);
  const recipientKind = inferRecipientKind(partyName);

  // حفظ خيار إرفاق PDF
  useEffect(() => {
    try { localStorage.setItem('clotex_share_attach_pdf', attachPdf ? '1' : '0'); } catch { /* ignore */ }
  }, [attachPdf]);

  // إعادة صياغة الرسالة عند تغيّر المستند أو المستلم (مع تطبيق القالب الافتراضي المحفوظ تلقائياً إن وجد)
  useEffect(() => {
    if (!doc) { setMessage(''); return; }
    const key = shareMessageTemplateKey(style, kind, recipient);
    let saved: string | null = null;
    try { saved = localStorage.getItem(key); } catch { saved = null; }
    if (saved) {
      const vars = buildShareMessageTemplateVars({ partyName, fromDate: doc.fromDate, toDate: doc.toDate, summary: doc.summary });
      setMessage(applyShareMessageTemplate(saved, vars));
      setHasCustomTpl(true);
    } else {
      setMessage(buildStatementShareMessage({
        kind, recipient, partyName, fromDate: doc.fromDate, toDate: doc.toDate, style, recipientKind, summaries: [doc.summary],
      }));
      setHasCustomTpl(false);
    }
    setTplSavedNote(false);
  }, [doc, recipient, style, kind, partyName, recipientKind]);

  const handleMessageChange = (nextText: string) => {
    setMessage(nextText);
    if (!doc) return;
    try {
      const vars = buildShareMessageTemplateVars({ partyName, fromDate: doc.fromDate, toDate: doc.toDate, summary: doc.summary });
      localStorage.setItem(shareMessageTemplateKey(style, kind, recipient), templatizeShareMessage(nextText, vars));
      setHasCustomTpl(true);
      setTplSavedNote(true);
    } catch { /* ignore */ }
  };

  const resetTemplate = () => {
    try { localStorage.removeItem(shareMessageTemplateKey(style, kind, recipient)); } catch { /* ignore */ }
    setHasCustomTpl(false);
    setTplSavedNote(false);
    if (doc) {
      setMessage(buildStatementShareMessage({
        kind, recipient, partyName, fromDate: doc.fromDate, toDate: doc.toDate, style, recipientKind, summaries: [doc.summary],
      }));
    }
  };

  // تحويل PDF مع حارس تسلسل لمنع أي نتيجة قديمة من الكتابة فوق المعاينة بعد تغيير الفلاتر
  const renderPdf = async (d: StatementDocument): Promise<PdfState | null> => {
    const seq = ++renderSeqRef.current;
    const isStale = () => seq !== renderSeqRef.current || activeKeyRef.current !== d.key;
    setPdf({ key: d.key, seq, status: 'rendering', progress: 'جارٍ تجهيز PDF…' });
    try {
      const { jobId, blob } = await renderDocumentPdfViaJob(d.html, d.fileName, (pr) => {
        if (isStale()) return;
        const label = pr.phase === 'upload' ? `رفع المستند ${(pr.done ?? 0) + 1}/${pr.total ?? 1}` : pr.phase === 'render' ? 'إنشاء PDF على الخادم…' : pr.phase === 'download' ? 'تنزيل الملف…' : 'تجهيز المستند…';
        setPdf((p) => (p && p.seq === seq ? { ...p, progress: label } : p));
      });
      if (isStale()) return null;
      const url = URL.createObjectURL(blob);
      urlsRef.current.push(url);
      const st: PdfState = { key: d.key, seq, status: 'ready', jobId, blob, url };
      setPdf(st);
      return st;
    } catch (e) {
      if (isStale()) return null;
      const st: PdfState = { key: d.key, seq, status: 'error', error: e instanceof Error ? e.message : 'تعذر إنشاء PDF' };
      setPdf(st);
      return null;
    }
  };

  useEffect(() => {
    if (!doc || !attachPdf) return;
    if (pdf?.key === doc.key && (pdf.status === 'ready' || pdf.status === 'rendering')) return;
    void renderPdf(doc);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc, attachPdf]);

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

  const pdfReady = Boolean(doc && pdf && pdf.status === 'ready' && pdf.key === doc.key && pdf.key === activeKeyRef.current);
  const isReady = Boolean(doc && (!attachPdf || pdfReady));

  const download = () => {
    if (isReady && doc && pdf?.blob) downloadPdfBlob(pdf.blob, doc.fileName);
  };

  const copyMessage = async (): Promise<boolean> => {
    try { await navigator.clipboard.writeText(message); return true; } catch { return false; }
  };

  const shareWhatsApp = async () => {
    if (!isReady || !doc) return;
    setNotice(null);
    const target = recipient === 'party' && waPhone ? waPhone : '';
    // عند إرسال رسالة إلى العميل/المورد ولديه رقم هاتف: افتح محادثته مباشرةً عبر wa.me!
    if (recipient === 'party' && target) {
      if (attachPdf && pdf?.blob) {
        downloadPdfBlob(pdf.blob, doc.fileName);
        await copyMessage();
        window.open(`https://wa.me/${target}?text=${encodeURIComponent(message)}`, '_blank', 'noopener,noreferrer');
        setNotice({ tone: 'warn', text: `فُتحت محادثة ${partyName} مباشرةً ونُزّل ملف PDF — أرفقه داخل المحادثة ثم أرسل.` });
      } else {
        window.open(`https://wa.me/${target}?text=${encodeURIComponent(message)}`, '_blank', 'noopener,noreferrer');
        setNotice({ tone: 'ok', text: `فُتحت محادثة ${partyName} مباشرةً بالرسالة النصية.` });
      }
      return;
    }
    // «مشاركة مع شخص آخر» (أو بلا رقم مسجّل): استخدام مشاركة الملف الأصلية إن توفرت
    if (attachPdf && pdf?.blob) {
      const files = [new File([pdf.blob], doc.fileName, { type: 'application/pdf' })];
      const nav = navigator as Navigator & { canShare?: (data: ShareData) => boolean };
      if (nav.canShare && nav.canShare({ files }) && typeof nav.share === 'function') {
        try {
          await nav.share({ files, text: message });
          setNotice({ tone: 'ok', text: 'اختر المحادثة وأكّد الإرسال من واتساب.' });
          return;
        } catch (e) {
          if ((e as { name?: string })?.name === 'AbortError') return;
        }
      }
      downloadPdfBlob(pdf.blob, doc.fileName);
      await copyMessage();
      window.open(`https://wa.me/${target}?text=${encodeURIComponent(message)}`, '_blank', 'noopener,noreferrer');
      setNotice({ tone: 'warn', text: 'نُزّل ملف PDF وفُتحت واتساب — أرفق الملف يدوياً ثم أرسل.' });
      return;
    }
    window.open(`https://wa.me/${target}?text=${encodeURIComponent(message)}`, '_blank', 'noopener,noreferrer');
    setNotice({ tone: 'ok', text: 'فُتحت واتساب بالرسالة النصية.' });
  };

  const sendTelegram = async () => {
    setConfirmTelegram(false);
    if (!isReady || !doc) return;
    if (attachPdf && !pdf?.jobId) return;
    setBusy(true); setNotice(null);
    try {
      const send = (jobId?: string) => sendTelegramDocument({
        documentType: 'STATEMENT',
        partyType: kind,
        partyId,
        targetType: recipient === 'party' ? (kind === 'customer' ? 'CUSTOMER' : 'SUPPLIER') : undefined,
        targetId: recipient === 'party' ? partyId : null,
        message,
        ...(jobId ? { renderJobId: jobId, fileName: doc.fileName, caption: doc.fileName.replace(/\.pdf$/i, '') } : {}),
        eventType: 'STATEMENT_SHARE',
        recipientMode: recipient,
        chatLinkId: recipient === 'other' ? chatLinkId : undefined,
      });
      if (!attachPdf) {
        await send(undefined);
      } else {
        try {
          await send(pdf!.jobId!);
        } catch (e) {
          if (!/انتهت صلاحيتها|غير موجودة/.test(e instanceof Error ? e.message : '')) throw e;
          const st = await renderPdf(doc);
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

  const telegramDisabled = busy || !isReady || (recipient === 'party' ? props.telegramEnabled === false : !chatLinkId);
  const sideOf = (n: number) => (Math.abs(n) < 0.005 ? 'متوازن' : (kind === 'customer' ? n > 0 : n < 0) ? 'مدين' : 'دائن');
  const pendingLabel = kind === 'supplier' ? 'شيكات صادرة قيد الصرف' : 'شيكات قيد التحصيل';
  const toneCls = notice?.tone === 'ok' ? 'bg-emerald-50 text-emerald-800' : notice?.tone === 'warn' ? 'bg-amber-50 text-amber-800' : 'bg-rose-50 text-rose-700';

  return (
    <div className="fixed inset-0 z-[120] flex items-stretch justify-center bg-black/50 p-0 sm:items-center sm:p-3" role="dialog" aria-modal="true" data-testid="statement-share-modal">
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
                  <div className="text-xs text-slate-500" data-testid="share-party-meta">
                    {kind === 'customer' ? 'عميل' : 'مورد'}
                    {partyCode ? <> · كود: <span className="font-mono font-bold text-slate-700" dir="ltr" data-testid="share-party-code">{partyCode}</span></> : null}
                    {doc ? ` · ${doc.rowCount.toLocaleString('en-US')} حركة` : range ? ` · ${range.rowCount.toLocaleString('en-US')} حركة` : ''}
                  </div>
                </div>
                <div className="rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-bold text-indigo-800" data-testid="share-currency-badge">
                  عملة الكشف: {statementCurrency ? currencyDisplayName(statementCurrency, style) : '…'}
                </div>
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
              {docLoading && <div className="flex items-center gap-2 text-sm text-slate-500"><Loader2 className="h-4 w-4 animate-spin" /> جارٍ تحميل الكشف…</div>}
              {docError && <p className="text-sm font-bold text-rose-600">{docError}</p>}
              {doc && (
                <div className="rounded-lg bg-slate-50 p-2 text-sm">
                  <div className="mb-1 font-black text-indigo-700">{currencyDisplayName(doc.currency, style)} <span className="font-normal text-slate-400">· {doc.rowCount.toLocaleString('en-US')} حركة</span></div>
                  <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 sm:grid-cols-3">
                    <span>الافتتاحي: <b>{formatShareAmount(doc.summary.opening)}</b> {Math.abs(doc.summary.opening) >= 0.005 ? sideOf(doc.summary.opening) : ''}</span>
                    <span>المدين: <b>{formatShareAmount(doc.summary.debit)}</b></span>
                    <span>الدائن: <b>{formatShareAmount(doc.summary.credit)}</b></span>
                    <span className="col-span-2">الصافي: <b>{formatShareAmount(doc.summary.closing)}</b> — {sideOf(doc.summary.closing)}</span>
                    {Math.abs(doc.summary.pendingCheques) >= 0.005 && <span>{pendingLabel}: <b>{formatShareAmount(doc.summary.pendingCheques)}</b></span>}
                  </div>
                </div>
              )}
            </section>

            {/* المستلم والرسالة */}
            <section className="rounded-xl border p-3">
              <div className="mb-2 text-xs font-black text-slate-500">المستلم</div>
              <div className="flex flex-wrap gap-2 text-sm font-bold">
                <label className={`flex cursor-pointer items-center gap-1.5 rounded-lg border px-3 py-1.5 ${recipient === 'party' ? 'border-indigo-500 bg-indigo-50' : ''}`}>
                  <input type="radio" name={`${radioId}-share-recipient`} checked={recipient === 'party'} onChange={() => setRecipient('party')} data-testid="share-recipient-party" />
                  إرسال إلى {kind === 'customer' ? 'العميل' : 'المورد'}
                </label>
                <label className={`flex cursor-pointer items-center gap-1.5 rounded-lg border px-3 py-1.5 ${recipient === 'other'} ? 'border-indigo-500 bg-indigo-50' : ''}`}>
                  <input type="radio" name={`${radioId}-share-recipient`} checked={recipient === 'other'} onChange={() => setRecipient('other')} data-testid="share-recipient-other" />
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
              <div className="mt-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-black text-slate-500">نص الرسالة (يُحفظ تلقائياً كافتراضي عند التعديل)</span>
                  <div className="flex items-center gap-2">
                    {tplSavedNote && <span className="font-bold text-emerald-700" data-testid="share-tpl-saved">حُفظ كافتراضي ✓</span>}
                    {hasCustomTpl && (
                      <button type="button" onClick={resetTemplate} className="font-bold text-indigo-600 hover:underline" data-testid="share-tpl-reset">
                        استعادة النص الرسمي
                      </button>
                    )}
                  </div>
                </div>
                <textarea value={message} onChange={(e) => handleMessageChange(e.target.value)} rows={12} dir="auto" className="mt-1 w-full rounded-lg border p-2 font-sans text-[13px] leading-relaxed text-slate-800" data-testid="share-message" />
              </div>
            </section>
          </div>

          {/* معاينة PDF + خيار تفعيل/تعطيل الإرفاق */}
          <section className={`flex flex-col rounded-xl border p-3 ${attachPdf ? 'min-h-[360px]' : ''}`} data-testid="share-pdf-preview">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-black text-slate-500">مرفق PDF</div>
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-bold text-slate-700">
                <input
                  type="checkbox"
                  checked={attachPdf}
                  onChange={(e) => setAttachPdf(e.target.checked)}
                  className="h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                  data-testid="share-attach-pdf-toggle"
                />
                إرفاق ملف PDF ({attachPdf ? 'مفعّل' : 'متوقف'})
              </label>
            </div>
            {!attachPdf ? (
              <div className="rounded-lg border border-dashed border-slate-300 bg-slate-50 p-4 text-center text-xs text-slate-600" data-testid="share-pdf-disabled-note">
                إرفاق PDF غير مفعّل — ستُرسل رسالة نصية فقط. فعّل الخيار أعلاه لإرفاق كشف الحساب التفصيلي.
              </div>
            ) : (
              <>
                {doc && <div className="mb-2 flex items-center gap-1 truncate text-[11px] text-slate-500"><FileText className="h-3.5 w-3.5 shrink-0" /><span className="truncate" dir="auto">{doc.fileName}</span></div>}
                <div className="relative flex-1 overflow-hidden rounded-lg border bg-slate-100">
                  {pdfReady && pdf?.url ? (
                    <iframe title="معاينة كشف الحساب" src={pdf.url} className="h-full min-h-[420px] w-full bg-white" />
                  ) : pdf?.status === 'error' ? (
                    <div className="flex h-full min-h-[200px] flex-col items-center justify-center gap-2 p-4 text-center text-sm text-rose-700">
                      <span>{pdf.error}</span>
                      {doc && <button type="button" onClick={() => void renderPdf(doc)} className="rounded-lg border border-rose-200 bg-white px-3 py-1.5 text-xs font-bold">إعادة المحاولة</button>}
                    </div>
                  ) : (
                    <div className="flex h-full min-h-[200px] items-center justify-center gap-2 text-sm text-slate-500"><Loader2 className="h-4 w-4 animate-spin" />{pdf?.progress ?? (docLoading ? 'جارٍ تحميل الكشف…' : 'بانتظار البيانات…')}</div>
                  )}
                </div>
                {pdfReady && pdf?.url && (
                  <a href={pdf.url} target="_blank" rel="noopener noreferrer" className="mt-2 inline-flex items-center gap-1 self-start text-xs font-bold text-indigo-700"><ExternalLink className="h-3.5 w-3.5" /> فتح الملف بنافذة مستقلة (للجوال)</a>
                )}
              </>
            )}
          </section>
        </div>

        {notice && <p role="status" className={`mx-3 mb-2 rounded-lg p-2 text-sm font-bold ${toneCls}`} data-testid="share-notice">{notice.text}</p>}
        {confirmTelegram && doc && (
          <div className="mx-3 mb-2 rounded-lg border border-sky-200 bg-sky-50 p-3 text-sm" data-testid="share-telegram-confirm">
            <p className="font-bold text-sky-900">تأكيد الإرسال عبر تيليغرام إلى: {recipient === 'party' ? `${partyName} (محادثة ${kind === 'customer' ? 'العميل' : 'المورد'} المسجلة حصراً)` : chatLinks?.find((l) => l.id === chatLinkId)?.targetName}</p>
            <p className="mt-1 text-xs text-sky-800">{attachPdf ? `سيُرسل نص الرسالة وملف PDF المعروض بالمعاينة (${currencyDisplayName(doc.currency, style)}).` : 'سيُرسل نص الرسالة فقط (دون مرفق PDF).'}</p>
            <div className="mt-2 flex gap-2">
              <button type="button" onClick={() => void sendTelegram()} className="rounded-lg bg-sky-600 px-4 py-1.5 text-sm font-bold text-white" data-testid="share-telegram-confirm-yes">تأكيد الإرسال</button>
              <button type="button" onClick={() => setConfirmTelegram(false)} className="rounded-lg border bg-white px-4 py-1.5 text-sm">إلغاء</button>
            </div>
          </div>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2 border-t bg-slate-50 px-3 py-3">
          {!isReady && doc && <span className="me-auto flex items-center gap-1 text-xs text-slate-500"><Loader2 className="h-3.5 w-3.5 animate-spin" /> الأزرار تتفعّل بعد تجهيز المرفق</span>}
          <button type="button" disabled={!isReady || busy} onClick={() => void shareWhatsApp()} className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-bold text-white disabled:opacity-40" data-testid="share-whatsapp">
            <MessageCircle className="h-4 w-4" /> واتساب
          </button>
          <button type="button" disabled={telegramDisabled} onClick={() => setConfirmTelegram(true)} title={recipient === 'party' && props.telegramEnabled === false ? 'تيليغرام غير مفعّل لهذا الطرف' : ''} className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-4 py-2 text-sm font-bold text-white disabled:opacity-40" data-testid="share-telegram">
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />} تيليغرام
          </button>
          <button type="button" disabled={!pdfReady} onClick={download} className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-bold text-slate-700 disabled:opacity-40" data-testid="share-download">
            <Download className="h-4 w-4" /> تنزيل PDF
          </button>
          <button type="button" onClick={onClose} className="rounded-lg border px-4 py-2 text-sm">إغلاق</button>
        </div>
        {doc && <div className="px-3 pb-2 text-center text-[10px] text-slate-400">الفترة: {formatShareDate(doc.fromDate)} — {formatShareDate(doc.toDate)}</div>}
      </div>
    </div>
  );
}
