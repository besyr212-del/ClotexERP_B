import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { FileText, Loader2, Printer, Save, Search } from 'lucide-react';
import { useCurrencyWithBranchDefault, useDefaultCurrency } from '../../hooks/useDefaultCurrency';
import { useIdempotentAttempt } from '../../hooks/useIdempotentAttempt';
import { usePermissions } from '../../hooks/usePermissions';
import { ApiRequestError } from '../../lib/api/client';
import { listCashboxes, type CashboxDto } from '../../lib/api/cashboxesApi';
import { canMatrix } from '../../lib/api/checkImagesApi';
import { listChecks, type CheckDto } from '../../lib/api/checksApi';
import { listCustomers, type ApiCustomer } from '../../lib/api/customersApi';
import { listExchangeRates, type ExchangeRateDto } from '../../lib/api/exchangeRatesApi';
import { listPartnerAccounts } from '../../lib/api/partnerAccountsApi';
import { listSuppliers, type ApiSupplier } from '../../lib/api/suppliersApi';
import { confirmVoucherForAttempt, createVoucher, endorseCheckAtomic, getVoucher, updateVoucher, type VoucherPayload, type VoucherRow, type VoucherType } from '../../lib/api/vouchersApi';
import { todayYmd } from '../../lib/businessDate';
import { convertToUsd, getCurrencyLabel, normalizeExchangeRate, round2 } from '../../lib/currency';
import { focusNextFormControl } from '../../lib/forms/enterNavigation';
import { isNativeEgpRateIgnored } from '../../lib/nativeLedgerUi';
import { pickList, useFreshPickLists } from '../../lib/pickLists';
import { sendTelegramVoucherFromRow } from '../../lib/telegramVoucher';
import { usePartnerPickList } from '../../lib/usePartnerPickList';
import { getPaymentPurposeOptions, getReceiptPurposeOptions, type VoucherPurpose } from '../../lib/voucherPurpose';
import { accountsFor, lineAmount, newPayLine, payLineErrors, payLinesOf, payPayload, paySignature, payTotal, type PayLine } from '../../lib/vouchers/paymentMeans';
import { findMatchingRegisteredParty, resolveVoucherParty, type ResolvedVoucherParty, type VoucherPartyFocusTarget } from '../../lib/vouchers/resolveVoucherParty';
import { ConvertCurrencyField, NO_CONVERSION, conversionPayload, type CurrencyConversion } from '../ConvertCurrencyField';
import { ExchangeRateField, resolveExchangeRate } from '../ExchangeRateField';
import { useToast } from '../NonBlockingToast';
import { SmartPartySearch } from '../SmartPartySearch';
import { VoucherPrintModal } from '../VoucherPrintModal';
import { GlAccountPicker } from '../accounts/GlAccountPicker';
import { GlVoucherPanel } from '../accounts/GlVoucherPanel';
import { SearchPicker } from '../accounts/SearchPicker';
import { BranchCurrencyUnknownNotice } from '../common/BranchCurrencyUnknownNotice';
import { DateInput } from '../common/DateInput';
import { UnknownOutcomeBanner } from '../common/UnknownOutcomeBanner';
import { BTN_PLAIN, BTN_PRIMARY, CARD, FIELD, LABEL, Money } from '../treasury/treasuryUi';
import { PartyStatementButton } from '../workspace/PartyStatementPanel';
import { PaymentMeans } from './PaymentMeans';
import { VoucherEffect, VoucherExtras, VoucherPartyBalance, VoucherSavedBar, VoucherSettlement, useInvoicePreset, useVoucherSettlement } from './VoucherSettlement';

type PartyKind = 'CUSTOMER' | 'SUPPLIER' | 'PARTNER' | 'GL_ACCOUNT' | 'OTHER';
const CURRENCIES = ['EGP', 'USD', 'SYP', 'TRY'] as const;
type Currency = (typeof CURRENCIES)[number];
const currencyParam = (v: string | null): Currency | null => { const c = String(v ?? '').trim().toUpperCase(); return (CURRENCIES as readonly string[]).includes(c) ? c as Currency : null; };
const partyKindOf = (v: string | null): PartyKind => (v === 'CUSTOMER' || v === 'SUPPLIER' || v === 'PARTNER' || v === 'GL_ACCOUNT' ? v : 'OTHER');

/**
 * شاشة إدخال السند، للقبض وللدفع.
 * الروابط: ‎?customerId ?supplierId ?invoice ?currency ?method=check ?glAccount&amount ?edit=<مسودة> ?correct=<سند ملغى>
 */
const VoucherFormBody = ({ type }: { type: VoucherType }) => {
  const receipt = type === 'RECEIPT';
  const { t: tv, i18n } = useTranslation('voucherForm');
  const kind = receipt ? 'receipt' : 'payment';
  const navigate = useNavigate();
  const { showToast } = useToast();
  const { user } = usePermissions();
  const [params] = useSearchParams();
  const sourceId = params.get('edit') ?? params.get('correct');
  const correcting = !params.get('edit') && Boolean(params.get('correct'));
  const presetGl = params.get('glAccount') ?? '';
  const invoicePreset = useInvoicePreset();

  const [cashboxes, setCashboxes] = useState<CashboxDto[]>([]);
  const [customers, setCustomers] = useState<ApiCustomer[]>([]);
  const [suppliers, setSuppliers] = useState<ApiSupplier[]>([]);
  const [checks, setChecks] = useState<CheckDto[]>([]);
  const [rates, setRates] = useState<ExchangeRateDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);

  const [partyKind, setPartyKind] = useState<PartyKind>(presetGl ? 'GL_ACCOUNT' : receipt ? 'CUSTOMER' : 'SUPPLIER');
  const [partyId, setPartyId] = useState(presetGl || (params.get(receipt ? 'customerId' : 'supplierId') ?? ''));
  const [partyName, setPartyName] = useState('');
  const [partners, setPartners] = usePartnerPickList(partyKind === 'PARTNER' ? partyId : '');
  const [gl, setGl] = useState({ name: '', type: '', op: '', who: '' });
  const [orderNo, setOrderNo] = useState('');
  const [purpose, setPurpose] = useState<VoucherPurpose>('INVOICE_PAYMENT');
  const [description, setDescription] = useState('');
  const [voucherDate, setVoucherDate] = useState(() => todayYmd());
  const [lines, setLines] = useState<PayLine[]>(() => [newPayLine(params.get('method') === 'check' ? 'CHECK' : 'CASH', { amount: Number(params.get('amount')) > 0 ? String(Number(params.get('amount'))) : '' })]);

  const branch = useDefaultCurrency();
  const [currency, setCurrency] = useCurrencyWithBranchDefault<Currency>(CURRENCIES);
  /** اختار المحاسب العملة بنفسه: الحسابات التي ليست بها تُترك ليختارها، ولا تُختار عنه. */
  const currencyChosen = useRef(false);
  const [manualRate, setManualRate] = useState(false);
  const [rateText, setRateText] = useState('1');
  const [conversion, setConversion] = useState<CurrencyConversion>(NO_CONVERSION);
  const nativeEgp = isNativeEgpRateIgnored(branch.defaultCurrency, currency);
  const usesRate = !nativeEgp && manualRate;
  const storedRate = useMemo(() => { const n = Number(rates.find((r) => r.currency_code === currency)?.exchange_rate_to_usd); return Number.isFinite(n) && n > 0 ? n : null; }, [rates, currency]);

  const [editing, setEditing] = useState<{ id: string; no: string } | null>(null);
  const [corrects, setCorrects] = useState<{ id: string; no: string } | null>(null);
  const savedParty = useRef<{ id: string; name: string } | null>(null);
  const [showErrors, setShowErrors] = useState(false);
  const [partyError, setPartyError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<VoucherRow | null>(null);
  const [printing, setPrinting] = useState<VoucherRow | null>(null);
  const form = useRef<HTMLDivElement>(null);
  const partyBox = useRef<HTMLDivElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);

  const total = payTotal(lines);
  const sole = lines.length === 1 ? lines[0] : null;
  const partner = partyKind === 'PARTNER' ? partners.find((p) => p.id === partyId) : undefined;
  const settle = useVoucherSettlement({ voucherType: type, partyKind, partyId, currency, total, hasCheck: lines.some((l) => l.method === 'CHECK'), glType: gl.type, partnerBalances: partner?.balances });

  useEffect(() => { const wanted = currencyParam(params.get('currency')); if (wanted) setCurrency(wanted); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    void (async () => {
      try {
        const [c, cust, sup, r, chk] = await Promise.all([
          listCashboxes({ active: true }), listCustomers({ pageSize: 500 }), listSuppliers({ pageSize: 500 }), listExchangeRates(),
          // من لا يرى الشيكات يدفع من الصندوق: منعُها لا يوقف تحميل الصناديق والأطراف
          receipt ? { rows: [] } : listChecks({ status: 'RECEIVED', sortBy: 'dueDate', pageSize: 200 }).catch((e) => {
            if (e instanceof ApiRequestError && e.statusCode === 403) return { rows: [] as CheckDto[] };
            throw e;
          }),
        ]);
        setCashboxes(c.data); setCustomers(cust.data); setSuppliers(sup.data); setRates(r.data); setChecks(chk.rows);
      } catch { setLoadFailed(true); } finally { setLoading(false); }
    })();
  }, [receipt]);
  // صندوق أو طرف أو شيك أُضيف من تبويب أو جهاز آخر: تتجدد القوائم وحدها، وأسعار الصرف تبقى كما فُتح بها السند
  useFreshPickLists(['treasury', 'accounts', 'customers', 'suppliers'], [
    pickList({ rows: cashboxes, load: async () => (await listCashboxes({ active: true })).data, apply: setCashboxes, selected: lines.map((l) => l.cashboxId) }),
    pickList({ rows: customers, load: async () => (await listCustomers({ pageSize: 500 })).data, apply: setCustomers, selected: [partyId] }),
    pickList({ rows: suppliers, load: async () => (await listSuppliers({ pageSize: 500 })).data, apply: setSuppliers, selected: [partyId] }),
    pickList({ rows: partners, load: async () => (await listPartnerAccounts({ active: 'true' })).data, apply: setPartners, selected: partyKind === 'PARTNER' ? [partyId] : [] }),
    ...(receipt ? [] : [pickList({ rows: checks, load: async () => (await listChecks({ status: 'RECEIVED', sortBy: 'dueDate', pageSize: 200 })).rows, apply: setChecks, selected: lines.map((l) => l.checkId), label: (c: CheckDto) => c.check_no })]),
  ]);
  // الحساب الأول بعملة السند جاهز للبند، ما دام المحاسب لم يغيّر العملة بنفسه
  useEffect(() => {
    if (!cashboxes.length || currencyChosen.current) return;
    setLines((prev) => {
      const next = prev.map((l) => {
        if (l.method === 'CHECK') return l;
        const options = accountsFor(l.method, currency, cashboxes);
        if (l.cashboxId && (options.some((b) => b.id === l.cashboxId) || !cashboxes.some((b) => b.id === l.cashboxId))) return l;
        const cashboxId = options[0]?.id ?? '';
        return cashboxId === l.cashboxId ? l : { ...l, cashboxId };
      });
      return next.some((l, i) => l !== prev[i]) ? next : prev;
    });
  }, [cashboxes, currency]);

  // ───── فتح مسودة للتعديل، أو سند ملغى ليُصحَّح بسند جديد ─────
  useEffect(() => {
    if (!sourceId || loading || loadFailed) return;
    void (async () => {
      try {
        const v = (await getVoucher(sourceId)).data;
        const refuse = correcting
          ? (v.status !== 'CANCELLED' ? 'correct.notCancelled' : v.corrected_by_voucher_id ? 'correct.exists' : null)
          : (v.status !== 'DRAFT' ? 'edit.notDraft' : null);
        if (refuse || v.voucher_type !== type) { showToast({ type: 'warning', message: tv(refuse ?? 'edit.otherType', { no: v.corrected_by_voucher_no ?? '' }) }); return; }
        // شيك المسودة قد لا يكون بين أول الشيكات المحمّلة
        let known = checks;
        const missing = (v.lines ?? []).filter((l) => l.check_id && l.check_no && !checks.some((c) => c.id === l.check_id));
        if (!receipt && missing.length) {
          const found = await Promise.all(missing.map((l) => listChecks({ status: 'RECEIVED', search: l.check_no!, pageSize: 50 }).then((r) => r.rows, () => [])));
          known = [...checks, ...found.flat().filter((c, i, all) => missing.some((l) => l.check_id === c.id) && all.findIndex((x) => x.id === c.id) === i)];
          setChecks(known);
        }
        const k = partyKindOf(v.party_type);
        savedParty.current = v.party_id ? { id: v.party_id, name: v.party_name || '' } : null;
        if (correcting) setCorrects({ id: v.id, no: v.voucher_no }); else setEditing({ id: v.id, no: v.voucher_no });
        setLines(payLinesOf(v, { keepImages: !correcting, checks: known }));
        setVoucherDate(String(v.voucher_date).slice(0, 10));
        setPartyKind(k); setPartyId(v.party_id || ''); setPartyName(v.party_id ? '' : v.party_name || '');
        setPurpose((v.purpose as VoucherPurpose) || 'INVOICE_PAYMENT');
        setDescription(v.description || '');
        setOrderNo(v.reference_document_type === 'CUSTOMER_ORDER' ? v.reference_document_no || '' : '');
        if (v.reference_document_type === (receipt ? 'SALE_INVOICE' : 'PURCHASE_INVOICE')) settle.choose(v.reference_document_no || '', v.party_id || '');
        const c = currencyParam(v.currency_code);
        if (c) setCurrency(c);
        setRateText(String(v.exchange_rate_to_usd ?? '1'));
        setManualRate(c !== 'USD' && Number(v.amount_usd) > 0);
        if (v.convert_to_currency_code) setConversion({ enabled: true, code: v.convert_to_currency_code, rate: String(v.convert_rate ?? '') });
      } catch (e) {
        showToast({ type: 'error', message: e instanceof ApiRequestError ? e.message : tv('edit.loadFailed') });
      }
    })();
  }, [sourceId, loading]); // eslint-disable-line react-hooks/exhaustive-deps

  const pickParty = (id: string) => { setPartyId(id); if (id) setPartyName(''); setOrderNo(''); setPartyError(null); };
  const changeKind = (k: PartyKind) => { setPartyKind(k); setPartyId(''); setPartyName(''); setOrderNo(''); setPartyError(null); setGl({ name: '', type: '', op: '', who: '' }); };
  const rateTextOf = (c: Currency) => String(rates.find((r) => r.currency_code === c)?.exchange_rate_to_usd ?? '1');
  const changeCurrency = (c: Currency) => {
    currencyChosen.current = true;
    setCurrency(c);
    setRateText(rateTextOf(c));
    setLines((prev) => prev.map((l) => (l.method === 'CHECK' || accountsFor(l.method, c, cashboxes).some((b) => b.id === l.cashboxId) ? l : { ...l, cashboxId: '' })));
  };
  const pickCheck = (key: string, check: CheckDto | null) => {
    const code = String(check?.currency_code ?? '').toUpperCase();
    setLines((prev) => prev.map((l) => (l.key === key ? { ...l, checkId: check?.id ?? '', amount: check ? String(Number(check.amount)) : '', checkCurrency: code } : l)));
    // شيك وحده: عملة السند عملته
    const c = currencyParam(code);
    if (check && sole && c && c !== currency) { setCurrency(c); setRateText(rateTextOf(c)); }
  };

  const errors = lines.map((l) => payLineErrors(l, type, currency, cashboxes));
  const resolveParty = () => resolveVoucherParty({
    voucherKind: type, partyKind, partyId, partyName, glName: gl.name, customers, suppliers, partnerAccounts: partners,
    editingSavedPartyName: savedParty.current?.id === partyId ? savedParty.current.name : null, tv,
  });
  const party = resolveParty();
  const rate = currency !== 'USD' && !usesRate ? 1 : resolveExchangeRate({ currencyCode: currency, manual: usesRate, manualValue: rateText, storedRate, normalize: normalizeExchangeRate });
  const branchUnknown = !sourceId && !editing && !branch.loaded;
  /** أول ما يمنع الحفظ، بالكلمات. فارغ = جاهز. */
  const firstBad = errors.findIndex((e) => Object.keys(e).length > 0);
  const blocker = branchUnknown ? tv('blocked.branch')
    : !party.ok ? party.message
      : settle.conflict ? tv('blocked.checkWithInvoice')
        : firstBad >= 0 ? tv('blocked.line', { no: firstBad + 1, method: tv(`means.method.${lines[firstBad].method}`), what: tv(`means.error.${Object.values(errors[firstBad])[0]}`, { method: tv(`means.method.${lines[firstBad].method}`), currency }) })
          : settle.overpaid && settle.invoice ? tv('over', { no: settle.invoice.invoiceNo, remaining: settle.invoice.remaining.toLocaleString('en-US'), currency })
            : !rate ? tv('blocked.rate')
              : null;

  const signature = useMemo(() => JSON.stringify({
    editing: editing?.id ?? null, corrects: corrects?.id ?? null, partyKind, partyId, partyName: partyName.trim(), gl, orderNo: orderNo.trim(), settleRef: settle.reference, purpose, description: description.trim(),
    lines: paySignature(lines), currency, voucherDate, usesRate, rateText, conversion,
  }), [editing, corrects, partyKind, partyId, partyName, gl, orderNo, settle.reference?.referenceDocumentNo, purpose, description, lines, currency, voucherDate, usesRate, rateText, conversion]); // eslint-disable-line react-hooks/exhaustive-deps
  const attempt = useIdempotentAttempt(signature);
  const lastAction = useRef<'draft' | 'confirm'>('confirm');
  const locked = saving || attempt.fieldsLocked;

  const clearForm = () => {
    attempt.resetAttempt('');
    setEditing(null); setCorrects(null); savedParty.current = null; currencyChosen.current = false;
    settle.choose('');
    pickParty(''); setPartyName(''); setDescription(''); setPurpose('INVOICE_PAYMENT'); setConversion(NO_CONVERSION);
    setLines([newPayLine('CASH', { cashboxId: accountsFor('CASH', currency, cashboxes)[0]?.id ?? '' })]);
    setShowErrors(false); setError(null);
  };
  // الرابط قد يحمل المسودة أو الفاتورة: لا يعيدهما تحديث الصفحة
  const startNew = () => { clearForm(); navigate(receipt ? '/bonds/collection' : '/bonds/payment', { replace: true }); };

  const focusParty = (target?: VoucherPartyFocusTarget) => {
    if ((target === 'OTHER_NAME' || target === 'MANUAL_NAME') && nameInput.current) nameInput.current.focus();
    else partyBox.current?.querySelector('input')?.focus();
  };
  /** الضغط والسند ناقص: لا يُرسل شيء، وتظهر الرسائل تحت الحقول وينتقل المؤشر لأول حقل ناقص. */
  const showMissing = () => {
    setShowErrors(true);
    if (!party.ok) { setPartyError(party.message); focusParty(party.focusTarget); return; }
    window.setTimeout(() => form.current?.querySelector<HTMLElement>('[data-testid="pay-line"] [aria-invalid="true"], [data-testid="pay-line"] [role="combobox"]')?.focus(), 0);
  };

  /** آخر ما حُفظ من هذه الشاشة: من ينشئ ويثبّت ولا يعدّل يثبّت مسودته كما حفظها بلا تعديل عليها. */
  const savedDraft = useRef<{ id: string; no: string; body: string } | null>(null);
  const persist = async (p: VoucherPayload): Promise<{ id: string; voucher_no: string; status?: string }> => {
    const body = JSON.stringify({ ...p, clientRequestId: undefined, correctsVoucherId: undefined });
    if (editing && !canMatrix(user, 'treasury.vouchers', 'edit')) {
      if (savedDraft.current?.id === editing.id && savedDraft.current.body === body) return { id: editing.id, voucher_no: editing.no };
      throw new ApiRequestError(tv('edit.noPermission', { no: editing.no }), 403);
    }
    const { data } = await (editing ? updateVoucher(editing.id, p) : createVoucher(p));
    savedDraft.current = { id: data.id, no: data.voucher_no, body };
    return data;
  };

  /** آخر ما أُرسل: «تحقق» بعد انقطاع الرد يعيد الطلب نفسه حرفياً، حتى لو تغيّر المتبقي على الفاتورة بعده. */
  const sent = useRef<{ payload: VoucherPayload; endorse: Parameters<typeof endorseCheckAtomic>[0] | null } | null>(null);
  const buildRequest = (who: ResolvedVoucherParty, usedRate: number, clientRequestId: string) => {
    const desc = (partyKind === 'GL_ACCOUNT' ? [gl.op, gl.who.trim() ? `${receipt ? 'الدافع' : 'المستفيد'}: ${gl.who.trim()}` : '', description].filter(Boolean).join(' — ') : description) || null;
    const common = {
      voucherDate, partyId: who.partyId, partyName: who.partyName, purpose: partyKind === 'GL_ACCOUNT' ? 'OTHER' as const : purpose, description: desc,
      exchangeRateToUsd: usedRate, convertToUsd: !nativeEgp && (currency === 'USD' || usesRate),
    };
    const payload: VoucherPayload = {
      ...common, ...(editing ? {} : { clientRequestId, correctsVoucherId: corrects?.id }),
      voucherType: type, partyType: who.partyType, amount: total, currencyCode: currency, amountUsd: currency !== 'USD' && !usesRate ? 0 : round2(convertToUsd(total, usedRate)),
      ...conversionPayload(conversion),
      ...(settle.reference ?? (receipt && orderNo.trim() ? { referenceDocumentType: 'CUSTOMER_ORDER', referenceDocumentNo: orderNo.trim() } : {})),
      ...payPayload(lines, type, cashboxes),
    };
    const endorse = !receipt && sole?.checkId && !editing && !corrects && !conversion.enabled && who.partyType !== 'GL_ACCOUNT'
      ? { ...common, clientRequestId, checkId: sole.checkId, partyType: who.partyType } : null;
    return { payload, endorse };
  };

  const save = async (action: 'draft' | 'confirm') => {
    const verifying = attempt.unknownOutcome && sent.current !== null;
    if (!verifying && (blocker || !party.ok || !rate)) { showMissing(); return; }
    lastAction.current = action;
    const snap = attempt.beginSubmit(signature);
    if (!snap) return;
    setSaving(true); setError(null);
    if (!verifying) sent.current = buildRequest(party.party!, rate!, snap.clientRequestId);
    const { payload, endorse } = sent.current!;
    try {
      if (action === 'draft') {
        const d = snap.createdDocId ? { id: snap.createdDocId, voucher_no: snap.createdDocNo ?? '' } : await persist(payload);
        attempt.finishSuccess('');
        // الحفظ أو التثبيت التالي من الشاشة نفسها يعدّل هذه المسودة ولا ينشئ سنداً ثانياً؛ «سند جديد» يبدأ غيره
        setEditing({ id: d.id, no: d.voucher_no });
        showToast({ type: 'success', message: tv('draftSaved', { no: d.voucher_no }) });
        return;
      }
      let row: VoucherRow;
      if (snap.createdDocId) {
        attempt.recordConfirmDispatched();
        row = await confirmVoucherForAttempt(snap.createdDocId, { confirmAlreadySentInThisAttempt: snap.confirmDispatched });
      } else if (endorse) {
        row = (await endorseCheckAtomic(endorse)).data;
      } else {
        const d = await persist(payload);
        attempt.recordCreatedDoc(d.id, d.voucher_no);
        // المسودة محفوظة قبل التثبيت: إعادة المحاولة بعد فشله تعدّلها هي، فلا تُنشأ مسودة ثانية
        setEditing({ id: d.id, no: d.voucher_no });
        attempt.recordConfirmDispatched();
        row = await confirmVoucherForAttempt(d.id, { confirmAlreadySentInThisAttempt: snap.confirmDispatched, knownStatus: d.status });
      }
      const names = [...new Set(lines.map((l) => cashboxes.find((c) => c.id === l.cashboxId)?.name).filter(Boolean))].join(' + ');
      const done = { ...row, cashbox_name: row.cashbox_name || names || null };
      setSaved(done); setPrinting(done);
      showToast({ type: 'success', message: tv('posted', { no: row.voucher_no }) });
      clearForm();
      if (!receipt) void listChecks({ status: 'RECEIVED', sortBy: 'dueDate', pageSize: 200 }).then((r) => setChecks(r.rows), () => undefined);
      sendTelegramVoucherFromRow(done).catch((e) => console.warn('Telegram voucher failed', e));
    } catch (e) {
      const { unknownOutcome } = attempt.finishError(e);
      if (!unknownOutcome) setError(e instanceof ApiRequestError ? e.message : tv('saveFailed'));
    } finally { setSaving(false); }
  };

  const typedName = partyName.trim();
  const offLedgerName = Boolean(typedName) && partyKind !== 'GL_ACCOUNT' && !(partyKind !== 'OTHER' && partyId)
    && !findMatchingRegisteredParty(typedName, customers, suppliers, partyKind === 'CUSTOMER' ? 'CUSTOMER' : partyKind === 'SUPPLIER' ? 'SUPPLIER' : receipt ? 'CUSTOMER' : 'SUPPLIER');
  const manualName = partyKind !== 'OTHER' && partyKind !== 'GL_ACCOUNT' && !partyId;
  const nameField = (label: string) => (
    <label className="block"><span className={LABEL}>{label}</span>
      <input ref={nameInput} data-testid="voucher-party-name" value={partyName} maxLength={200} onChange={(e) => { setPartyName(e.target.value); setPartyError(null); }} onKeyDown={focusNextFormControl} className={FIELD} />
      {offLedgerName && <span data-testid="manual-no-statement-notice" className="mt-1 block text-[13px] font-bold text-amber-800">{tv('manualNoStatementNotice')}</span>}
    </label>
  );
  const purposes = receipt ? getReceiptPurposeOptions() : getPaymentPurposeOptions();
  const purposeHint = purposes.find((o) => o.value === purpose)?.hint;
  /** اختيار الفاتورة يكتب مبلغ البند الوحيد فقط، إلا الشيك المستلم فمبلغه منه. */
  const fillSole = sole && !(sole.method === 'CHECK' && !receipt) ? (amount: string) => setLines((prev) => (prev.length === 1 ? [{ ...prev[0], amount }] : prev)) : null;
  const off = blocker || locked ? 'opacity-50' : '';

  return (
    <div className="mx-auto max-w-[1240px] space-y-4 pb-20" data-testid="voucher-form">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="flex flex-wrap items-baseline gap-x-3 text-2xl font-bold text-[#242333]">
          {tv(`pageTitle.${kind}`)}
          {editing && <bdi dir="ltr" data-testid="voucher-draft-no" className="text-base text-[#54349A]">{editing.no}</bdi>}
          {editing && <span className="text-base font-semibold text-[#68657A]">{tv('draft')}</span>}
        </h2>
        <div className="flex flex-wrap gap-2">
          {editing && <button type="button" data-testid="voucher-new" disabled={locked} onClick={startNew} className={BTN_PLAIN}>{tv('newVoucher')}</button>}
          <button type="button" data-testid="voucher-search" onClick={() => navigate(`/bonds/records?type=${type}`)} className={BTN_PLAIN}><Search className="h-4 w-4" />{tv('searchVoucher')}</button>
        </div>
      </div>

      {saved && <VoucherSavedBar voucher={saved} onOpen={() => navigate(`/bonds/records/${saved.id}`)} onPrint={() => setPrinting(saved)} onDismiss={() => setSaved(null)} />}
      {corrects && <p role="status" data-testid="voucher-correcting" className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-[15px] font-bold text-amber-950">{tv('correct.banner', { no: corrects.no })}</p>}
      <BranchCurrencyUnknownNotice visible={branchUnknown} loading={branch.loading} onRetry={branch.retry} />
      <UnknownOutcomeBanner visible={attempt.unknownOutcome} verifying={locked && saving} onVerify={() => void save(lastAction.current)} />
      {loadFailed && <p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 font-bold text-rose-800">{tv('metaFailed')}</p>}

      {loading ? <p className="flex items-center gap-2 p-6 text-[#68657A]"><Loader2 className="h-5 w-5 animate-spin" />{tv('loading')}</p> : (
        <fieldset disabled={locked} className="m-0 min-w-0 border-0 p-0">
          <div ref={form} data-enter-scope className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(280px,330px)]">
            <div className={`${CARD} min-w-0 space-y-4 p-4`}>
              <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,9rem),1fr))] gap-3">
                <label className="block min-w-0"><span className={LABEL}>{tv('partyKind')}</span>
                  <select value={partyKind} data-testid="voucher-party-kind" onChange={(e) => changeKind(e.target.value as PartyKind)} onKeyDown={focusNextFormControl} className={FIELD}>
                    {(receipt ? ['CUSTOMER', 'SUPPLIER'] : ['SUPPLIER', 'CUSTOMER']).map((k) => <option key={k} value={k}>{tv(`kind.${k}`)}</option>)}
                    <option value="PARTNER">{tv('partyKindPartner')}</option>
                    <option value="GL_ACCOUNT">{tv('partyKindGlAccount')}</option>
                    <option value="OTHER">{tv('kind.OTHER')}</option>
                  </select>
                </label>
                {partyKind !== 'GL_ACCOUNT' && <label className="block min-w-0"><span className={LABEL}>{tv('purpose')}</span>
                  <select value={purpose} title={purposeHint} onChange={(e) => setPurpose(e.target.value as VoucherPurpose)} onKeyDown={focusNextFormControl} className={FIELD}>
                    {purposes.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                </label>}
                <label className="block min-w-0"><span className={LABEL}>{tv('currency')}</span>
                  <select value={currency} data-testid="voucher-currency" disabled={branchUnknown} onChange={(e) => changeCurrency(e.target.value as Currency)} className={`${FIELD} disabled:bg-slate-100`}>
                    {CURRENCIES.map((c) => <option key={c} value={c}>{getCurrencyLabel(c)}</option>)}
                  </select>
                </label>
                <label className="block min-w-0"><span className={LABEL}>{tv('date')}</span><DateInput value={voucherDate} onChange={(e) => setVoucherDate(e.target.value)} onKeyDown={focusNextFormControl} className={FIELD} /></label>
              </div>

              <div className="space-y-2">
                {partyKind === 'OTHER' ? nameField(tv(`otherName.${kind}`)) : (
                  <div ref={partyBox} className="space-y-2">
                    {partyKind === 'CUSTOMER' && <SmartPartySearch options={customers} selectedId={partyId} onSelect={pickParty} placeholder={tv('searchCustomerPlaceholder')} />}
                    {partyKind === 'SUPPLIER' && <SmartPartySearch options={suppliers} selectedId={partyId} onSelect={pickParty} placeholder={tv('searchSupplierPlaceholder')} />}
                    {partyKind === 'PARTNER' && <SearchPicker value={partyId} onChange={pickParty} items={partners.map((x) => ({ id: x.id, title: x.name, subtitle: x.code }))} placeholder={tv('searchPartnerPlaceholder')} testId="party-search" />}
                    {partyKind === 'GL_ACCOUNT' && <GlAccountPicker value={partyId} onChange={(id, acc) => { setPartyId(id); setPartyError(null); setGl((g) => ({ ...g, name: acc ? `${acc.code} — ${acc.name}` : '', type: acc?.type ?? '' })); }} />}
                  </div>
                )}
                {partyError && <p role="alert" data-testid="voucher-party-error" className="text-[13px] font-bold text-rose-700">{partyError}</p>}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <VoucherPartyBalance s={settle} />
                  {settle.side && <PartyStatementButton side={settle.side} partyId={partyId} name={(settle.side === 'customer' ? customers : suppliers).find((x) => x.id === partyId)?.name} />}
                </div>
                {partyKind === 'GL_ACCOUNT' && <GlVoucherPanel kind={type} accountType={gl.type} accountLabel={gl.name} cashboxName={cashboxes.find((c) => c.id === sole?.cashboxId)?.name ?? ''} amount={total} currency={currency} op={gl.op} onOp={(op) => setGl((g) => ({ ...g, op }))} who={gl.who} onWho={(who) => setGl((g) => ({ ...g, who }))} />}
                {(purpose === 'ADVANCE' || purpose === 'ADVANCE_REFUND' || (purpose === 'COMPENSATION' && !receipt && partyKind === 'CUSTOMER')) && partyKind !== 'GL_ACCOUNT' && <p className="text-[13px] text-[#4C495E]">{tv(`hint.${purpose}`)}</p>}
              </div>

              <PaymentMeans type={type} currency={currency} lines={lines} onChange={setLines} errors={errors} showErrors={showErrors} cashboxes={cashboxes} checks={checks} onPickCheck={pickCheck} />
              <VoucherSettlement s={settle} amount={sole?.amount ?? String(total || '')} onAmount={fillSole} preset={invoicePreset} cashboxes={cashboxes} />

              <label className="block"><span className={LABEL}>{tv('description')}</span><input value={description} onChange={(e) => setDescription(e.target.value)} onKeyDown={focusNextFormControl} placeholder={tv('descriptionHint')} className={FIELD} /></label>

              <VoucherExtras key={editing?.id ?? corrects?.id ?? 'new'} hint={tv(receipt ? 'moreHintReceipt' : 'moreHintPayment')} used={usesRate || conversion.enabled || (manualName && Boolean(typedName)) || Boolean(orderNo.trim())}>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  {!branchUnknown && <ExchangeRateField currencyCode={currency} branchDefaultCurrency={branch.defaultCurrency} storedRate={storedRate} manual={usesRate} noConversionWhenOff onManualChange={setManualRate} value={rateText} onValueChange={setRateText} onKeyDown={focusNextFormControl} />}
                  {!branchUnknown && usesRate && currency !== 'USD' && Number(rateText) > 0 && total > 0 && <p className="text-[13px] font-bold text-[#54349A]" dir="ltr">{total.toLocaleString('en-US')} {currency} ÷ {Number(rateText)} = {round2(total / Number(rateText)).toLocaleString('en-US')} USD</p>}
                  <ConvertCurrencyField amount={total} currencyCode={currency} rates={rates} value={conversion} onChange={setConversion} />
                </div>
                {receipt && partyKind === 'CUSTOMER' && partyId && !settle.invoiceNo && <label className="block"><span className={LABEL}>{tv('order')}</span><input aria-label={tv('orderAriaReceipt')} value={orderNo} onChange={(e) => setOrderNo(e.target.value)} className={FIELD} /></label>}
                {manualName && nameField(tv('manualName'))}
              </VoucherExtras>
            </div>

            <aside className={`${CARD} space-y-3 p-4 lg:sticky lg:top-3`} data-testid="voucher-summary">
              <div>
                <p className="text-[15px] font-bold text-[#68657A]">{tv('total')}</p>
                <p data-testid="voucher-total" className="text-[32px] font-bold leading-tight text-[#242333]"><Money value={total} currency={currency} /></p>
              </div>
              {lines.length > 1 && <ul className="space-y-1 text-[15px]">
                {lines.map((l) => <li key={l.key} className="flex flex-wrap items-baseline justify-between gap-x-2"><span className="text-[#4C495E]">{tv(`means.method.${l.method}`)}</span><b><Money value={lineAmount(l)} /></b></li>)}
              </ul>}
              <VoucherEffect s={settle} />
              {settle.invoice && !settle.conflict && <p className="text-[15px] text-[#68657A]">{tv('forInvoice')} <bdi dir="ltr" className="font-bold text-[#242333]">{settle.invoice.invoiceNo}</bdi></p>}
              {error && <p role="alert" data-testid="voucher-error" className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm font-bold text-rose-800">{error}</p>}
              {blocker && <p data-testid="voucher-blocker" className="rounded-lg bg-[#FEF3C7] px-3 py-2 text-sm font-bold text-[#8A3D0C]">{blocker}</p>}
              <div className="space-y-2">
                {/* مقفل بسبب ظاهر: الضغط لا يرسل شيئاً، ويدلّ على الحقل الناقص */}
                <button type="button" data-testid="voucher-save" aria-disabled={Boolean(blocker)} onClick={() => void save('confirm')} className={`${BTN_PRIMARY} min-h-[50px] w-full text-base ${off}`}>{saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Printer className="h-4 w-4" />}{tv('saveConfirm')}</button>
                <button type="button" data-testid="voucher-save-draft" aria-disabled={Boolean(blocker)} onClick={() => void save('draft')} className={`${BTN_PLAIN} min-h-[50px] w-full text-base ${off}`}><Save className="h-4 w-4" />{tv('saveDraft')}</button>
                <p className="flex items-start gap-1.5 text-[13px] text-[#68657A]"><FileText className="mt-0.5 h-3.5 w-3.5 shrink-0" />{tv('draftNote')}</p>
              </div>
            </aside>
          </div>
        </fieldset>
      )}

      <VoucherPrintModal isOpen={Boolean(printing)} voucher={printing ?? saved} onClose={() => setPrinting(null)} />
    </div>
  );
};

/** رابط جديد (فاتورة أخرى، مسودة أخرى) = نموذج جديد بما يحمله الرابط. */
export const VoucherForm = ({ type }: { type: VoucherType }) => {
  const [params] = useSearchParams();
  return <VoucherFormBody key={params.toString()} type={type} />;
};
