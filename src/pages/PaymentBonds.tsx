import { pickList, useFreshPickLists } from '../lib/pickLists';
import { listPartnerAccounts } from '../lib/api/partnerAccountsApi';
import { usePartnerPickList } from '../lib/usePartnerPickList';
import { fmtDate } from '../lib/dateFormat';
import { DateInput } from '../components/common/DateInput';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useCurrencyWithBranchDefault, useDefaultCurrency } from '../hooks/useDefaultCurrency';
import { isNativeEgpRateIgnored } from '../lib/nativeLedgerUi';
import { CheckPicker } from '../components/checks/CheckPicker';
import { useTranslation } from 'react-i18next';
import { Printer, FileText, Search, CreditCard, Loader2, Plus, Trash2 } from 'lucide-react';
import { createVoucher, updateVoucher, confirmVoucherForAttempt, endorseCheckAtomic, getVoucher, type VoucherLineInput, type VoucherLinePaymentMethod, type VoucherRow } from '../lib/api/vouchersApi';
import { listCashboxes, type CashboxAccountKind, type CashboxDto } from '../lib/api/cashboxesApi';
import { listChecks, type CheckDto } from '../lib/api/checksApi';
import { listCustomers, type ApiCustomer } from '../lib/api/customersApi';
import { listSuppliers, type ApiSupplier } from '../lib/api/suppliersApi';
import { apiFetch, ApiRequestError } from '../lib/api/client';
import { canMatrix } from '../lib/api/checkImagesApi';
import { usePermissions } from '../hooks/usePermissions';
import { sendTelegramVoucherFromRow } from '../lib/telegramVoucher';
import { focusNextFormControl } from '../lib/forms/enterNavigation';
import { listExchangeRates, type ExchangeRateDto } from '../lib/api/exchangeRatesApi';
import { convertToUsd, getCurrencyLabel, normalizeExchangeRate, round2 } from '../lib/currency';
import { useToast } from '../components/NonBlockingToast';
import { VoucherPrintModal } from '../components/VoucherPrintModal';
import { ExchangeRateField, resolveExchangeRate } from '../components/ExchangeRateField';
import { ConvertCurrencyField, NO_CONVERSION, conversionPayload, type CurrencyConversion } from '../components/ConvertCurrencyField';
import {
  getPaymentPurposeOptions,
  type VoucherPurpose,
} from '../lib/voucherPurpose';
import { todayYmd } from '../lib/businessDate';
import { GlAccountPicker } from '../components/accounts/GlAccountPicker';
import { SearchPicker } from '../components/accounts/SearchPicker';
import { SmartPartySearch } from '../components/SmartPartySearch';
import { VoucherExtras, VoucherSavedBar, VoucherSettlement, useInvoicePreset, usePresetCashbox, useVoucherSettlement } from '../components/vouchers/VoucherSettlement';
import { PartyStatementButton } from '../components/workspace/PartyStatementPanel';
import { GlVoucherPanel } from '../components/accounts/GlVoucherPanel';
import { findMatchingRegisteredParty, resolveVoucherParty, type ResolvedVoucherParty, type VoucherPartyFocusTarget } from '../lib/vouchers/resolveVoucherParty';
import { useIdempotentAttempt } from '../hooks/useIdempotentAttempt';
import { UnknownOutcomeBanner } from '../components/common/UnknownOutcomeBanner';
import { BranchCurrencyUnknownNotice } from '../components/common/BranchCurrencyUnknownNotice';

type PartyKind = 'CUSTOMER' | 'SUPPLIER' | 'PARTNER' | 'GL_ACCOUNT' | 'OTHER';

type SplitLine = {
  localId: string;
  cashboxId: string;
  amount: string;
  transactionRef: string;
  transactionDate: string;
  isCheck: boolean;
  checkId: string;
};

let splitLineSeq = 0;
const nextSplitLineId = () => `sl-${++splitLineSeq}`;

const accountKindToPaymentMethod = (kind: CashboxAccountKind): VoucherLinePaymentMethod => {
  if (kind === 'BANK') return 'BANK';
  if (kind === 'WALLET') return 'WALLET';
  return 'CASH';
};

export const PaymentBonds = () => {
  const { t, i18n } = useTranslation('paymentBonds');
  const { t: tv } = useTranslation('voucherForm');
  const navigate = useNavigate();
  const dateLocale = i18n.language === 'ar' ? 'ar-u-ca-gregory-nu-latn' : 'tr-TR';
  const { showToast } = useToast();
  const [cashboxes, setCashboxes] = useState<CashboxDto[]>([]);
  const [customers, setCustomers] = useState<ApiCustomer[]>([]);
  const [suppliers, setSuppliers] = useState<ApiSupplier[]>([]);
  const [loadingMeta, setLoadingMeta] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [voucherNo, setVoucherNo] = useState<string | null>(null);
  const [exchangeRates, setExchangeRates] = useState<ExchangeRateDto[]>([]);
  const [printModalOpen, setPrintModalOpen] = useState(false);
  const [currentVoucher, setCurrentVoucher] = useState<VoucherRow | null>(null);
  /** آخر سند حُفظ: يبقى رقمه ظاهراً فوق النموذج الفارغ حتى إغلاقه. */
  const [savedVoucher, setSavedVoucher] = useState<VoucherRow | null>(null);

  const [amount, setAmount] = useState('');
  const [voucherDate, setVoucherDate] = useState(() => todayYmd());
  const [cashboxId, setCashboxId] = useState('');
  const [partyKind, setPartyKind] = useState<PartyKind>('SUPPLIER');
  const invoicePreset = useInvoicePreset();
  usePresetCashbox(invoicePreset, cashboxes, setCashboxId);
  /** سند لمورد بعينه: ‎?supplierId= */
  const presetSupplierId = useSearchParams()[0].get('supplierId') ?? '';
  const skipPartyResetRef = useRef(false);
  /** النوع الذي يخصّه الطرف المختار: يُفرَّغ الطرف فقط حين يتغيّر النوع. */
  const partyKindRef = useRef<PartyKind>('SUPPLIER');
  const [partyId, setPartyId] = useState(presetSupplierId);
  const [partnerAccounts, setPartnerAccounts] = usePartnerPickList(partyKind === 'PARTNER' ? partyId : '');
  const [glName, setGlName] = useState('');
  const [glType, setGlType] = useState('');
  const [glOp, setGlOp] = useState('');
  const [glWho, setGlWho] = useState('');
  const [partyName, setPartyName] = useState('');
  const [purpose, setPurpose] = useState<VoucherPurpose>('INVOICE_PAYMENT');
  const [description, setDescription] = useState('');
  const {
    defaultCurrency: branchDefaultCurrency,
    loaded: branchCurrencyLoaded,
    loading: branchCurrencyLoading,
    retry: retryBranchCurrency,
  } = useDefaultCurrency();
  const [currencyCode, setCurrencyCode] = useCurrencyWithBranchDefault<'USD' | 'SYP' | 'TRY' | 'EGP'>(['USD', 'SYP', 'TRY', 'EGP'] as const);
  const [exchangeRateToUsd, setExchangeRateToUsd] = useState('1');
  const [manualRate, setManualRate] = useState(false);
  const nativeEgpRateIgnored = isNativeEgpRateIgnored(branchDefaultCurrency, currencyCode);
  const effectiveManualRate = !nativeEgpRateIgnored && manualRate;
  const [conversion, setConversion] = useState<CurrencyConversion>(NO_CONVERSION);
  const storedRate = useMemo(() => {
    const row = exchangeRates.find((r) => r.currency_code === currencyCode);
    const n = row ? Number(row.exchange_rate_to_usd) : NaN;
    return Number.isFinite(n) && n > 0 ? n : null;
  }, [exchangeRates, currencyCode]);
  const [splitMode, setSplitMode] = useState(false);
  const [splitLines, setSplitLines] = useState<SplitLine[]>([]);
  const [availableChecks, setAvailableChecks] = useState<CheckDto[]>([]);

  /** حسابات غير خزينة الشيكات بقائمة الاختيار العادية — الدفع بشيك له مسار
   * خاص (اختيار شيك محدَّد لا حساب) يُحدِّد الخزينة تلقائياً. */
  const splittableCashboxes = useMemo(() => cashboxes.filter((c) => c.account_kind !== 'CHECKS'), [cashboxes]);
  const checksCashbox = useMemo(() => cashboxes.find((c) => c.account_kind === 'CHECKS') ?? null, [cashboxes]);

  const splitLinesSum = useMemo(
    () => round2(splitLines.reduce((sum, l) => sum + (Number(l.amount) || 0), 0)),
    [splitLines],
  );
  const splitMismatch = splitMode && splitLines.length > 0 && Math.abs(splitLinesSum - (Number(amount) || 0)) > 0.01;

  const addSplitLine = () => {
    setSplitLines((prev) => [
      ...prev,
      { localId: nextSplitLineId(), cashboxId: splittableCashboxes[0]?.id || '', amount: '', transactionRef: '', transactionDate: '', isCheck: false, checkId: '' },
    ]);
  };
  const removeSplitLine = (localId: string) => {
    setSplitLines((prev) => prev.filter((l) => l.localId !== localId));
  };
  const updateSplitLine = (localId: string, patch: Partial<SplitLine>) => {
    setSplitLines((prev) => prev.map((l) => (l.localId === localId ? { ...l, ...patch } : l)));
  };

  const toggleSplitLineCheckMode = (localId: string, useCheck: boolean) => {
    setSplitLines((prev) => prev.map((l) => {
      if (l.localId !== localId) return l;
      if (!useCheck) return { ...l, isCheck: false, checkId: '' };
      return { ...l, isCheck: true, checkId: '', cashboxId: checksCashbox?.id || '', amount: '' };
    }));
  };

  const pickSplitLineCheck = (localId: string, check: CheckDto | null) => {
    updateSplitLine(localId, { checkId: check?.id ?? '', amount: check ? check.amount : '' });
    // دفع بشيك واحد: المبلغ والعملة من الشيك نفسه.
    if (check && splitLines.length === 1) {
      setAmount(String(check.amount));
      setCurrencyCode(String(check.currency_code).toUpperCase() as typeof currencyCode);
    }
  };

  const payByCheckOnly = splitMode && splitLines.length === 1 && splitLines[0].isCheck;
  const choosePayMethod = (method: 'cashbox' | 'check') => {
    if (method === 'cashbox') { setSplitMode(false); return; }
    setSplitMode(true);
    setSplitLines([{ localId: nextSplitLineId(), cashboxId: checksCashbox?.id || '', amount: '', transactionRef: '', transactionDate: '', isCheck: true, checkId: '' }]);
  };

  const buildSplitLinesPayload = (): VoucherLineInput[] | undefined =>
    splitMode
      ? splitLines.map((l) => {
          if (l.isCheck) {
            return {
              cashboxId: l.cashboxId,
              paymentMethod: 'CHECK' as VoucherLinePaymentMethod,
              amount: Number(l.amount) || 0,
              checkId: l.checkId || null,
            };
          }
          const box = cashboxes.find((c) => c.id === l.cashboxId);
          return {
            cashboxId: l.cashboxId,
            paymentMethod: accountKindToPaymentMethod(box?.account_kind ?? 'CASH'),
            amount: Number(l.amount) || 0,
            transactionRef: l.transactionRef.trim() || null,
            transactionDate: l.transactionDate || null,
          };
        })
      : undefined;

  const validateSplitLines = (): string | null => {
    if (!splitMode) return null;
    if (splitLines.length === 0) return t('split.noLinesWarning');
    if (splitLines.some((l) => l.isCheck ? !l.checkId : (!l.cashboxId || !(Number(l.amount) > 0)))) {
      return splitLines.some((l) => l.isCheck && !l.checkId) ? t('split.chooseCheckWarning') : t('split.incompleteLineWarning');
    }
    if (splitMismatch) return t('split.sumMismatchWarning', { sum: splitLinesSum, total: Number(amount) || 0 });
    return null;
  };

  const selectedCashbox = useMemo(
    () => cashboxes.find((c) => c.id === cashboxId) ?? null,
    [cashboxes, cashboxId],
  );

  const settle = useVoucherSettlement({ voucherType: 'PAYMENT', partyKind, partyId, currency: currencyCode, amount, hasCheck: splitMode && splitLines.some((l) => l.isCheck) });

  const purposeHint = useMemo(
    () => getPaymentPurposeOptions().find((o) => o.value === purpose)?.hint ?? '',
    [purpose, i18n.language],
  );

  useEffect(() => {
    void (async () => {
      setLoadingMeta(true);
      try {
        const [c, s, cust, r, chk] = await Promise.all([
          listCashboxes({ active: true }),
          listSuppliers({ pageSize: 500 }),
          listCustomers({ pageSize: 500 }),
          listExchangeRates(),
          // من لا يرى الشيكات يدفع من الصندوق: منعُها لا يوقف تحميل الصناديق والأطراف
          listChecks({ status: 'RECEIVED', sortBy: 'dueDate', pageSize: 200 }).catch((e) => {
            if (e instanceof ApiRequestError && e.statusCode === 403) return { rows: [] as CheckDto[] };
            throw e;
          }),
        ]);
        setCashboxes(c.data);
        setSuppliers(s.data);
        setCustomers(cust.data);
        setExchangeRates(r.data);
        setAvailableChecks(chk.rows);
        if (c.data.length) setCashboxId((cur) => cur || c.data[0].id);
      } catch {
        showToast({ type: 'error', message: t('errors.loadFailed') });
      } finally {
        setLoadingMeta(false);
      }
    })();
  }, []);
  // صندوق أو طرف أو شيك أُضيف من تبويب أو جهاز آخر: تتجدد القوائم وحدها، وأسعار الصرف تبقى كما فُتح بها السند
  useFreshPickLists(['treasury', 'accounts', 'customers', 'suppliers'], [
    pickList({ rows: cashboxes, load: async () => (await listCashboxes({ active: true })).data, apply: setCashboxes, selected: [cashboxId, ...splitLines.map((l) => l.cashboxId)] }),
    pickList({ rows: suppliers, load: async () => (await listSuppliers({ pageSize: 500 })).data, apply: setSuppliers, selected: [partyId] }),
    pickList({ rows: customers, load: async () => (await listCustomers({ pageSize: 500 })).data, apply: setCustomers, selected: [partyId] }),
    pickList({ rows: partnerAccounts, load: async () => (await listPartnerAccounts({ active: 'true' })).data, apply: setPartnerAccounts, selected: partyKind === 'PARTNER' ? [partyId] : [] }),
    pickList({
      rows: availableChecks, load: async () => (await listChecks({ status: 'RECEIVED', sortBy: 'dueDate', pageSize: 200 })).rows, apply: setAvailableChecks,
      selected: splitLines.map((l) => l.checkId), label: (c) => c.check_no,
    }),
  ]);

  // ───── تعديل سند مسودة: /bonds/...?edit=<id> (لا تُعدَّل السندات المعتمدة مباشرة) ─────
  const [editParams] = useSearchParams();
  const editId = editParams.get('edit');
  const [editingId, setEditingId] = useState<string | null>(null);
  const editingSavedPartyRef = useRef<{ id: string; name: string } | null>(null);
  const partySearchBoxRef = useRef<HTMLDivElement | null>(null);
  const otherNameInputRef = useRef<HTMLInputElement | null>(null);
  const manualNameInputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    setErr(null);
  }, [partyKind, partyId, partyName]);

  // فتح السند مهيَّأً من شاشة أخرى (مثل سداد مستحق عهدة): ?glAccount=<id>&amount=<n>&currency=<CCY>
  const glAppliedRef = useRef('');
  useEffect(() => {
    const gl = editParams.get('glAccount'); if (!gl || editId) return;
    // مرة واحدة بعد وصول الصناديق: تجديد القائمة لاحقاً لا يعيد المبلغ والعملة فوق ما عدّله الموظف
    const opened = editParams.toString();
    if (glAppliedRef.current === opened) return;
    if (cashboxes.length) glAppliedRef.current = opened;
    skipPartyResetRef.current = partyKindRef.current !== 'GL_ACCOUNT'; setPartyKind('GL_ACCOUNT'); setPartyId(gl);
    const am = Number(editParams.get('amount')); if (am > 0) setAmount(String(am));
    const qCcy = String(editParams.get('currency') || '').trim().toUpperCase();
    if (qCcy === 'USD' || qCcy === 'SYP' || qCcy === 'TRY' || qCcy === 'EGP') {
      setCurrencyCode(qCcy);
      const matchBox = cashboxes.find((b) => String(b.currency_code || '').toUpperCase() === qCcy);
      if (matchBox) setCashboxId(matchBox.id);
    }
    void apiFetch<{ ok: boolean; data: Array<{ id: string; code: string; name: string; type?: string }> }>('/api/gl/accounts/usable')
      .then((r) => {
        const acc = (r.data || []).find((a) => a.id === gl);
        if (acc) { setGlName(`${acc.code} — ${acc.name}`); setGlType(acc.type ?? ''); }
      })
      .catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editParams, editId, cashboxes.length]);

  useEffect(() => {
    if (partyKindRef.current === partyKind) return;
    partyKindRef.current = partyKind;
    if (skipPartyResetRef.current) { skipPartyResetRef.current = false; return; }
    setPartyId('');
    setPartyName('');
    setGlName(''); setGlType(''); setGlOp(''); setGlWho('');
  }, [partyKind]);

  // عملة الصندوق لا القائمة نفسها: تجديد القائمة لا يعيد كتابة سعر صرف أدخله الموظف
  const cashboxCurrency = selectedCashbox ? selectedCashbox.currency_code || 'USD' : null;
  useEffect(() => {
    if (!cashboxCurrency) return;
    const code = String(cashboxCurrency).trim().toUpperCase() as any;
    if (code === 'USD' || code === 'SYP' || code === 'TRY' || code === 'EGP') {
      setCurrencyCode(code);
      const rateRow = exchangeRates.find((r) => r.currency_code === code);
      setExchangeRateToUsd(code === 'USD' ? '1' : String(rateRow?.exchange_rate_to_usd ?? '1'));
    }
  }, [cashboxId, cashboxCurrency, exchangeRates]);

  useEffect(() => {
    if (currencyCode === 'USD') {
      setExchangeRateToUsd('1');
      return;
    }
    const rateRow = exchangeRates.find((r) => r.currency_code === currencyCode);
    setExchangeRateToUsd(String(rateRow?.exchange_rate_to_usd ?? exchangeRateToUsd));
  }, [currencyCode, exchangeRates]);
  useEffect(() => {
    if (!editId || loadingMeta) return;
    void (async () => {
      try {
        const v = (await getVoucher(editId)).data;
        if (v.status !== 'DRAFT') { showToast({ type: 'warning', message: 'لا يُعدَّل إلا السند المحفوظ كمسودة. السند المعتمد يُلغى ثم يُنشأ سند جديد.' }); return; }
        if (v.voucher_type !== 'PAYMENT') { showToast({ type: 'warning', message: 'هذا السند من نوع آخر: افتحه من شاشته.' }); return; }
        const kind: PartyKind = v.party_type === 'CUSTOMER' || v.party_type === 'SUPPLIER' || v.party_type === 'PARTNER' || v.party_type === 'GL_ACCOUNT' ? v.party_type : 'OTHER';
        if (kind !== partyKind) skipPartyResetRef.current = true;
        editingSavedPartyRef.current = v.party_id ? { id: v.party_id, name: v.party_name || '' } : null;
        setEditingId(v.id);
        setVoucherNo(v.voucher_no);
        setAmount(String(Number(v.amount)));
        setVoucherDate(String(v.voucher_date).slice(0, 10));
        setCashboxId(v.cashbox_id || '');
        setPartyKind(kind);
        setPartyId(v.party_id || '');
        setPartyName(v.party_id ? '' : (v.party_name || ''));
        setPurpose(((v.purpose as VoucherPurpose) || 'INVOICE_PAYMENT'));
        setDescription(v.description || '');
        if (v.reference_document_type === 'PURCHASE_INVOICE') settle.choose(v.reference_document_no || '', v.party_id || '');
        setCurrencyCode(String(v.currency_code).toUpperCase() as typeof currencyCode);
        if (v.lines && v.lines.length > 0) {
          setSplitMode(true);
        setSplitLines(v.lines.map((l) => ({ localId: nextSplitLineId(), cashboxId: l.cashbox_id, amount: String(Number(l.amount)), transactionRef: l.transaction_ref || '', transactionDate: String(l.transaction_date || '').slice(0, 10), isCheck: l.payment_method === 'CHECK', checkId: l.check_id || '' })));
        }
        // تتأخر هذه القيم قليلاً كي لا تمحوها تأثيرات اختيار الخزينة/العملة
        setTimeout(() => {
          setExchangeRateToUsd(String(v.exchange_rate_to_usd ?? '1'));
          setManualRate(String(v.currency_code).toUpperCase() !== 'USD' && Number(v.amount_usd) > 0);
          if (v.convert_to_currency_code) setConversion({ enabled: true, code: v.convert_to_currency_code, rate: String(v.convert_rate ?? '') });
        }, 150);
        showToast({ type: 'info', message: `تعديل المسودة ${v.voucher_no}` });
      } catch (e) {
        showToast({ type: 'error', message: e instanceof ApiRequestError ? e.message : 'تعذّر تحميل السند' });
      }
    })();
  }, [editId, loadingMeta]); // eslint-disable-line react-hooks/exhaustive-deps
  const { user } = usePermissions();
  /** آخر ما حُفظ من هذه الشاشة: من ينشئ ويثبّت ولا يعدّل يثبّت مسودته كما حفظها بلا تعديل عليها. */
  const savedDraft = useRef<{ id: string; no: string; body: string } | null>(null);
  /** حفظ: تعديل المسودة إن كنا في وضع التعديل وإلا إنشاء جديد */
  const persistVoucher = async (p: Parameters<typeof createVoucher>[0]): Promise<{ id: string; voucher_no: string; status?: string }> => {
    const { clientRequestId: _cid, ...restForCompare } = p;
    const body = JSON.stringify(restForCompare);
    if (editingId && !canMatrix(user, 'treasury.vouchers', 'edit')) {
      const saved = savedDraft.current;
      if (saved?.id === editingId && saved.body === body) return { id: saved.id, voucher_no: saved.no };
      throw new ApiRequestError(t('errors.noEditPermission', { no: voucherNo ?? '' }), 403);
    }
    const { data } = await (editingId ? updateVoucher(editingId, p) : createVoucher(p));
    savedDraft.current = { id: data.id, no: data.voucher_no, body };
    return data;
  };

  const lastActionRef = useRef<'draft' | 'confirm'>('confirm');
  const formSignature = useMemo(
    () =>
      JSON.stringify({
        editingId,
        partyKind,
        partyId,
        partyName: partyName.trim(),
        glName,
        glOp,
        glWho,
        settleRef: settle.reference ?? null,
        purpose,
        description: description.trim(),
        cashboxId,
        splitMode,
        splitLines: splitLines.map(({ localId: _id, ...rest }) => rest),
        amount,
        currencyCode,
        voucherDate,
        effectiveManualRate,
        exchangeRateToUsd,
        conversion,
      }),
    [
      editingId,
      partyKind,
      partyId,
      partyName,
      glName,
      glOp,
      glWho,
      settle.reference,
      purpose,
      description,
      cashboxId,
      splitMode,
      splitLines,
      amount,
      currencyCode,
      voucherDate,
      effectiveManualRate,
      exchangeRateToUsd,
      conversion,
    ],
  );
  const attempt = useIdempotentAttempt(formSignature);

  /** نموذج فارغ لسند آخر: المسودة المحفوظة تبقى كما هي في السجل. */
  const clearForm = () => {
    attempt.resetAttempt('');
    setEditingId(null);
    editingSavedPartyRef.current = null;
    setVoucherNo(null);
    settle.choose('');
    setAmount('');
    setDescription('');
    setPartyId('');
    setPartyName('');
    setPurpose('INVOICE_PAYMENT');
    setSplitMode(false);
    setSplitLines([]);
  };

  const startNew = () => {
    clearForm();
    setErr(null);
    // الرابط قد يحمل المسودة (?edit=) أو الفاتورة: لا يعيدهما تحديث الصفحة
    navigate('/bonds/payment', { replace: true });
  };

  const focusPartyField = (target: VoucherPartyFocusTarget) => {
    if (target === 'OTHER_NAME') {
      otherNameInputRef.current?.focus();
      return;
    }
    if (target === 'MANUAL_NAME') {
      manualNameInputRef.current?.focus();
      return;
    }
    partySearchBoxRef.current?.querySelector('input')?.focus();
  };

  const manualNoStatementVisible = useMemo(() => {
    const trimmed = partyName.trim();
    if (!trimmed) return false;
    if (partyKind === 'GL_ACCOUNT') return false;
    if (partyKind !== 'OTHER' && Boolean(partyId)) return false;
    return !findMatchingRegisteredParty(
      trimmed,
      customers,
      suppliers,
      partyKind === 'CUSTOMER' ? 'CUSTOMER' : 'SUPPLIER',
    );
  }, [partyName, partyKind, partyId, customers, suppliers]);

  const validatePartyOrNotify = (): ResolvedVoucherParty | null => {
    const partyCheck = resolveVoucherParty({
      voucherKind: 'PAYMENT',
      partyKind,
      partyId,
      partyName,
      glName,
      customers,
      suppliers,
      partnerAccounts,
      editingSavedPartyName:
        editingSavedPartyRef.current && editingSavedPartyRef.current.id === partyId
          ? editingSavedPartyRef.current.name
          : null,
      tv,
    });
    if (!partyCheck.ok) {
      setErr(partyCheck.message);
      showToast({ type: 'warning', message: partyCheck.message });
      focusPartyField(partyCheck.focusTarget);
      return null;
    }
    return partyCheck.party;
  };

  const composeDescription = () => {
    if (partyKind !== 'GL_ACCOUNT') return description;
    return [glOp, glWho.trim() ? `المستفيد: ${glWho.trim()}` : '', description].filter(Boolean).join(' — ');
  };

  const buildAmountsPayload = () => {
    const rate = (currencyCode !== 'USD' && !effectiveManualRate ? 1 : resolveExchangeRate({ currencyCode, manual: effectiveManualRate, manualValue: exchangeRateToUsd, storedRate, normalize: normalizeExchangeRate }));
    const amountOriginal = Number(amount) || 0;
    const amountUsd = currencyCode !== 'USD' && !effectiveManualRate ? 0 : round2(convertToUsd(amountOriginal, rate || 1));
    return { rate, amountOriginal, amountUsd };
  };

  const branchUnknownBlocksNew = !editId && !editingId && !branchCurrencyLoaded;

  const saveDraft = async () => {
    if (branchUnknownBlocksNew) return;
    const party = validatePartyOrNotify();
    if (!party) return;
    if (settle.overpaid && settle.invoice) {
      showToast({ type: 'warning', message: tv('over', { no: settle.invoice.invoiceNo, remaining: settle.invoice.remaining.toLocaleString('en-US'), currency: currencyCode }) });
      return;
    }
    const splitError = validateSplitLines();
    if (splitError) {
      setErr(splitError);
      return;
    }
    if (!splitMode) {
      const boxCurrency = cashboxes.find((c) => c.id === (cashboxId || ''))?.currency_code;
      if (boxCurrency && String(boxCurrency).trim().toUpperCase() !== String(currencyCode).trim().toUpperCase()) {
        setErr(t('errors.currencyMismatch'));
        return;
      }
    }
    const { rate, amountOriginal, amountUsd } = buildAmountsPayload();
    if (!rate) {
      setErr(t('errors.invalidRate'));
      return;
    }
    lastActionRef.current = 'draft';
    const snap = attempt.beginSubmit(formSignature);
    if (!snap) return;
    setSaving(true);
    setErr(null);
    try {
      const res = await persistVoucher({
        ...(editingId ? {} : { clientRequestId: snap.clientRequestId }),
        voucherType: 'PAYMENT',
        voucherDate,
        cashboxId: splitMode ? null : cashboxId || null,
        partyType: party.partyType,
        partyId: party.partyId,
        partyName: party.partyName,
        amount: amountOriginal,
        currencyCode,
        exchangeRateToUsd: rate,
        convertToUsd: !nativeEgpRateIgnored && (currencyCode === 'USD' || effectiveManualRate),
        amountUsd,
        ...conversionPayload(conversion),
        purpose: partyKind === 'GL_ACCOUNT' ? 'OTHER' : purpose,
        description: composeDescription() || null,
        ...settle.reference,
        lines: buildSplitLinesPayload(),
      });
      attempt.finishSuccess('');
      // الحفظ أو التثبيت التالي من الشاشة نفسها يعدّل هذه المسودة ولا ينشئ سنداً ثانياً؛ «سند جديد» يبدأ غيره
      setEditingId(res.id);
      setVoucherNo(res.voucher_no);
      showToast({ type: 'success', message: t('toasts.draftSaved', { no: res.voucher_no }) });
    } catch (e) {
      const { unknownOutcome } = attempt.finishError(e);
      if (unknownOutcome) {
        setErr(null);
        showToast({ type: 'warning', message: i18n.t('unknownOutcome.message', { ns: 'common' }) });
      } else {
        setErr(e instanceof ApiRequestError ? e.message : t('errors.saveFailed'));
      }
    } finally {
      setSaving(false);
    }
  };

  const saveAndConfirm = async () => {
    if (branchUnknownBlocksNew) return;
    const party = validatePartyOrNotify();
    if (!party) return;
    if (settle.overpaid && settle.invoice) {
      showToast({ type: 'warning', message: tv('over', { no: settle.invoice.invoiceNo, remaining: settle.invoice.remaining.toLocaleString('en-US'), currency: currencyCode }) });
      return;
    }
    if (!splitMode && !cashboxId) {
      showToast({ type: 'warning', message: t('errors.selectCashboxToConfirm') });
      return;
    }
    const splitError = validateSplitLines();
    if (splitError) {
      showToast({ type: 'warning', message: splitError });
      return;
    }
    if (!splitMode) {
      const boxCurrency = cashboxes.find((c) => c.id === (cashboxId || ''))?.currency_code;
      if (boxCurrency && String(boxCurrency).trim().toUpperCase() !== String(currencyCode).trim().toUpperCase()) {
        showToast({ type: 'error', message: t('errors.currencyMismatch') });
        return;
      }
    } else {
      const mismatchedLine = splitLines.find((l) => {
        const box = cashboxes.find((c) => c.id === l.cashboxId);
        return box && String(box.currency_code).trim().toUpperCase() !== String(currencyCode).trim().toUpperCase();
      });
      if (mismatchedLine) {
        showToast({ type: 'error', message: t('errors.currencyMismatch') });
        return;
      }
    }
    const { rate, amountOriginal, amountUsd } = buildAmountsPayload();
    if (!rate) {
      showToast({ type: 'error', message: t('errors.invalidRate') });
      return;
    }
    lastActionRef.current = 'confirm';
    const snap = attempt.beginSubmit(formSignature);
    if (!snap) return;
    setSaving(true);
    setErr(null);
    try {
      const linesPayload = buildSplitLinesPayload();
      let savedRow: VoucherRow;
      const singleCheckLine = splitMode && linesPayload && linesPayload.length === 1 && linesPayload[0].paymentMethod === 'CHECK' && linesPayload[0].checkId ? linesPayload[0] : null;
      if (snap.createdDocId) {
        attempt.recordConfirmDispatched();
        savedRow = await confirmVoucherForAttempt(snap.createdDocId, {
          confirmAlreadySentInThisAttempt: snap.confirmDispatched,
        });
      } else if (singleCheckLine && !editingId && (party.partyType === 'SUPPLIER' || party.partyType === 'CUSTOMER' || party.partyType === 'OTHER' || party.partyType === 'PARTNER')) {
        const endorsed = await endorseCheckAtomic({
          clientRequestId: snap.clientRequestId,
          checkId: singleCheckLine.checkId!,
          partyType: party.partyType,
          partyId: party.partyId,
          partyName: party.partyName,
          voucherDate,
          purpose: partyKind === 'GL_ACCOUNT' ? 'OTHER' : purpose,
          description: composeDescription() || null,
          exchangeRateToUsd: rate,
          convertToUsd: !nativeEgpRateIgnored && (currencyCode === 'USD' || effectiveManualRate),
        });
        savedRow = endorsed.data;
      } else {
        const created = await persistVoucher({
          ...(editingId ? {} : { clientRequestId: snap.clientRequestId }),
          voucherType: 'PAYMENT',
          voucherDate,
          cashboxId: splitMode ? null : cashboxId || null,
          partyType: party.partyType,
          partyId: party.partyId,
          partyName: party.partyName,
          amount: amountOriginal,
          currencyCode,
          exchangeRateToUsd: rate,
          convertToUsd: !nativeEgpRateIgnored && (currencyCode === 'USD' || effectiveManualRate),
          amountUsd,
          ...conversionPayload(conversion),
          purpose: partyKind === 'GL_ACCOUNT' ? 'OTHER' : purpose,
          description: composeDescription() || null,
          ...settle.reference,
          lines: linesPayload,
        });
        attempt.recordCreatedDoc(created.id, created.voucher_no);
        // QA13-09: ثبّت معرّف المسودة قبل التأكيد حتى لا تُولّد مسودة مكررة عند إعادة المحاولة بعد فشل
        setEditingId(created.id);
        setVoucherNo(created.voucher_no);
        attempt.recordConfirmDispatched();
        savedRow = await confirmVoucherForAttempt(created.id, {
          confirmAlreadySentInThisAttempt: snap.confirmDispatched,
          knownStatus: created.status,
        });
      }
      setVoucherNo(savedRow.voucher_no);
      const voucherSnapshot: VoucherRow = {
        ...savedRow,
        cashbox_name:
          savedRow.cashbox_name
          || (splitMode
            ? [...new Set(splitLines.map((l) => cashboxes.find((c) => c.id === l.cashboxId)?.name).filter(Boolean))].join(' + ')
            : selectedCashbox?.name || cashboxes.find((cashbox) => cashbox.id === cashboxId)?.name)
          || null,
      };
      setCurrentVoucher(voucherSnapshot);
      setSavedVoucher(voucherSnapshot);
      setPrintModalOpen(true);
      showToast({ type: 'success', message: t('toasts.registered', { no: savedRow.voucher_no }) });
      clearForm();
      try {
        const refreshed = await listChecks({ status: 'RECEIVED', sortBy: 'dueDate', pageSize: 200 });
        setAvailableChecks(refreshed.rows);
      } catch {
        // صامت — القائمة تُحدَّث عند إعادة تحميل الشاشة بأي حال
      }

      try {
        await sendTelegramVoucherFromRow(voucherSnapshot);
      } catch (error) {
        console.warn('Telegram payment voucher failed', error);
      }
    } catch (e) {
      const { unknownOutcome } = attempt.finishError(e);
      showToast({
        type: unknownOutcome ? 'warning' : 'error',
        message: unknownOutcome
          ? i18n.t('unknownOutcome.message', { ns: 'common' })
          : e instanceof ApiRequestError
            ? e.message
            : t('errors.registerFailed'),
      });
      setErr(null);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="max-w-4xl mx-auto space-y-6">
      <div className="flex justify-between items-end">
        <div>
          <h2 className="text-2xl font-bold text-slate-900">{t('page.title')}</h2>
          <p className="text-slate-500 mt-1">
            {t('page.subtitle')}
          </p>
        </div>
        <div className="flex gap-2">
          <button type="button" data-testid="voucher-search" onClick={() => navigate('/bonds/records?type=PAYMENT')} className="inline-flex min-h-11 shrink-0 whitespace-nowrap items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 text-sm font-bold text-slate-700 hover:bg-slate-50">
            <Search className="h-4 w-4" />
            {t('page.searchVoucher')}
          </button>
        </div>
      </div>

      {savedVoucher && <VoucherSavedBar voucher={savedVoucher} onOpen={() => navigate(`/bonds/records/${savedVoucher.id}`)} onPrint={() => { setCurrentVoucher(savedVoucher); setPrintModalOpen(true); }} onDismiss={() => setSavedVoucher(null)} />}

      <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="p-4 border-b border-slate-200 bg-slate-50 flex justify-between items-center">
          <h3 className="font-bold text-slate-900 flex items-center gap-2">
            <FileText className="w-5 h-5 text-rose-500" />
            {t('page.voucherDataLabel')}{' '}
            <span className="text-rose-600 font-mono">
              {voucherNo || (loadingMeta ? '...' : t('page.generatedAfterSave'))}
            </span>
          </h3>
          {editingId && <button type="button" data-testid="voucher-new" disabled={saving || attempt.fieldsLocked} onClick={startNew} className="ms-auto me-3 min-h-9 rounded-lg border border-slate-200 bg-white px-3 text-sm font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50">{t('page.newVoucher')}</button>}
          <div className="text-sm text-slate-500">{t('page.dateLabel')} {fmtDate(new Date())}</div>
        </div>

        <div className="p-6 space-y-6" data-enter-scope>
          <BranchCurrencyUnknownNotice
            visible={branchUnknownBlocksNew}
            loading={branchCurrencyLoading}
            onRetry={retryBranchCurrency}
          />
          <UnknownOutcomeBanner
            visible={attempt.unknownOutcome}
            verifying={saving || attempt.submitting}
            onVerify={() => void (lastActionRef.current === 'draft' ? saveDraft() : saveAndConfirm())}
          />
          {err ? (
            <div className="rounded-lg border border-rose-200 bg-rose-50 text-rose-800 px-3 py-2 text-sm">{err}</div>
          ) : null}
          {loadingMeta ? (
            <div className="flex text-slate-500 items-center">
              <Loader2 className="w-5 h-5 animate-spin ml-2" />
              {t('page.loadingCashboxes')}
            </div>
          ) : (
            <fieldset disabled={saving || attempt.fieldsLocked} className="space-y-6 border-0 p-0 m-0 min-w-0">
              <div className="space-y-4">
                <h4 className="text-sm font-bold text-slate-900 border-b pb-2">{t('sections.beneficiaryAndPurpose')}</h4>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <label className="block text-sm font-medium text-slate-700">{t('fields.partyKind')}</label>
                    <select
                      value={partyKind}
                      onChange={(e) => setPartyKind(e.target.value as PartyKind)}
                      onKeyDown={focusNextFormControl}
                      className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-lg"
                    >
                      <option value="SUPPLIER">{t('partyKindOptions.supplier')}</option>
                      <option value="CUSTOMER">{t('partyKindOptions.customer')}</option>
                      <option value="PARTNER">{tv('partyKindPartner')}</option>
                      <option value="GL_ACCOUNT">{tv('partyKindGlAccount')}</option>
                      <option value="OTHER">{t('partyKindOptions.other')}</option>
                    </select>
                  </div>
                  {partyKind !== 'GL_ACCOUNT' ? (
<div className="space-y-2">
                    <label className="block text-sm font-medium text-slate-700">{t('fields.purpose')}</label>
                    <select
                      value={purpose}
                      onChange={(e) => setPurpose(e.target.value as VoucherPurpose)}
                      onKeyDown={focusNextFormControl}
                      className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-lg"
                    >
                      {getPaymentPurposeOptions().map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                    {purposeHint ? <p className="text-xs text-slate-500">{purposeHint}</p> : null}
                  </div>
) : null}
                </div>

                {partyKind === 'PARTNER' ? (
                  <div ref={partySearchBoxRef}>
                    <SearchPicker value={partyId} onChange={(id) => { setPartyId(id); if (id) setPartyName(''); }} items={partnerAccounts.map((x) => ({ id: x.id, title: x.name, subtitle: x.code }))} placeholder={tv('searchPartnerPlaceholder')} testId="party-search" />
                  </div>
                ) : null}

                {partyKind === 'SUPPLIER' ? (
                  <div ref={partySearchBoxRef} className="space-y-2">
                    <label className="block text-sm font-medium text-slate-700">{t('fields.registeredSupplier')}</label>
                    <SmartPartySearch options={suppliers} selectedId={partyId} onSelect={(id: string) => { setPartyId(id); if (id) setPartyName(''); }} placeholder={tv('searchSupplierPlaceholder')} />
                    <PartyStatementButton side="supplier" partyId={partyId} name={suppliers.find((x) => x.id === partyId)?.name} />
                  </div>
                ) : null}

                {partyKind === 'GL_ACCOUNT' ? (
                  <div className="space-y-2 md:col-span-2">
                    <label className="block text-sm font-medium text-slate-700">{tv('glAccountLabel')}</label>
                    <GlAccountPicker value={partyId} onChange={(id, acc) => { setPartyId(id); setGlName(acc ? `${acc.code} — ${acc.name}` : ''); setGlType(acc?.type ?? ''); }} />
                  </div>
                ) : null}
                {partyKind === 'GL_ACCOUNT' ? (
                  <GlVoucherPanel kind="PAYMENT" accountType={glType} accountLabel={glName} cashboxName={cashboxes.find((c) => c.id === cashboxId)?.name ?? ''} amount={Number(amount) || 0} currency={currencyCode} op={glOp} onOp={setGlOp} who={glWho} onWho={setGlWho} />
                ) : null}


                {partyKind === 'CUSTOMER' ? (
                  <div ref={partySearchBoxRef} className="space-y-2">
                    <label className="block text-sm font-medium text-slate-700">{t('fields.registeredCustomer')}</label>
                    <SmartPartySearch options={customers} selectedId={partyId} onSelect={(id: string) => { setPartyId(id); if (id) setPartyName(''); }} placeholder={tv('searchCustomerPlaceholder')} />
                    <PartyStatementButton side="customer" partyId={partyId} name={customers.find((x) => x.id === partyId)?.name} />
                  </div>
                ) : null}

                {partyKind === 'OTHER' ? (
                <div className="space-y-2">
                  <label className="block text-sm font-medium text-slate-700">
                    {t('fields.beneficiaryName')}
                  </label>
                  <input
                    ref={otherNameInputRef}
                    value={partyName}
                    onChange={(e) => setPartyName(e.target.value)}
                    onKeyDown={focusNextFormControl}
                    className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-lg"
                  />
                  {manualNoStatementVisible ? (
                    <p data-testid="manual-no-statement-notice" className="text-xs font-medium text-amber-700">
                      {tv('manualNoStatementNotice')}
                    </p>
                  ) : null}
                </div>
                ) : null}
                <VoucherSettlement s={settle} amount={amount} onAmount={setAmount} preset={invoicePreset} cashboxes={cashboxes} />
                <div className="space-y-2">
                  <label className="block text-sm font-medium text-slate-700">{t('fields.description')}</label>
                  <input
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    onKeyDown={focusNextFormControl}
                    className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-lg"
                    placeholder={t('fields.descriptionPlaceholder')}
                  />
                </div>
                {purpose === 'ADVANCE_REFUND' ? (
                  <p className="text-xs text-amber-800 bg-amber-50 border border-amber-100 rounded-lg px-3 py-2">
                    {t('hints.advanceRefund')}
                  </p>
                ) : null}
                {partyKind === 'CUSTOMER' && purpose === 'COMPENSATION' ? (
                  <p className="text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2">
                    {t('hints.compensationCustomer')}
                  </p>
                ) : null}
              </div>

              <div className="space-y-4">
                <div className="flex items-center justify-between border-b pb-2">
                  <h4 className="text-sm font-bold text-slate-900">{t('sections.paymentMethod')}</h4>
                  <div className="flex gap-1 rounded-lg border border-slate-200 bg-slate-100 p-1 text-xs font-bold">
                    <button type="button" onClick={() => choosePayMethod('cashbox')} className={`rounded-md px-3 py-1.5 ${!payByCheckOnly ? 'bg-white text-indigo-700 shadow-sm' : 'text-slate-500'}`}>{t('method.cashbox')}</button>
                    <button type="button" disabled={!checksCashbox} onClick={() => choosePayMethod('check')} className={`rounded-md px-3 py-1.5 disabled:opacity-40 ${payByCheckOnly ? 'bg-white text-indigo-700 shadow-sm' : 'text-slate-500'}`}>{t('method.check')}</button>
                  </div>
                </div>

                {!splitMode ? (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                    <div className="space-y-2">
                      <label className="block text-sm font-medium text-slate-700">{t('fields.cashbox')}</label>
                      <div className="relative">
                        <CreditCard className="w-5 h-5 text-slate-400 absolute right-3 top-2.5" />
                        <select
                          value={cashboxId}
                          onChange={(e) => setCashboxId(e.target.value)}
                          onKeyDown={focusNextFormControl}
                          className="w-full p-2.5 pr-10 bg-slate-50 border border-slate-200 rounded-lg"
                        >
                          <option value="">{t('fields.selectCashboxPlaceholder')}</option>
                          {cashboxes.length === 0 && <option value="" disabled>{t('fields.noCashboxes')}</option>}
                          {cashboxes.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name} ({String(c.currency_code || 'USD').toUpperCase()})
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-3">
                    {splitLines.map((line) => (
                      <div key={line.localId} className="space-y-1.5 bg-slate-50 border border-slate-200 rounded-lg p-2">
                        <label className="flex items-center gap-1.5 text-xs font-bold text-slate-600">
                          <input
                            type="checkbox"
                            checked={line.isCheck}
                            disabled={!checksCashbox}
                            onChange={(e) => toggleSplitLineCheckMode(line.localId, e.target.checked)}
                          />
                          {t('split.payByCheckToggle')}
                          {!checksCashbox && <span className="text-slate-400">({t('split.noChecksCashboxHint')})</span>}
                        </label>
                        {line.isCheck ? (
                          <div className="grid grid-cols-1 md:grid-cols-[2fr_1fr_auto] gap-2 items-center">
                            <CheckPicker
                              checks={availableChecks}
                              value={line.checkId}
                              usedIds={splitLines.filter((l) => l.localId !== line.localId && l.checkId).map((l) => l.checkId)}
                              onPick={(check) => pickSplitLineCheck(line.localId, check)}
                            />
                            <input value={line.amount ? `${line.amount} ${currencyCode}` : ''} readOnly className="w-full p-2 bg-slate-100 border border-slate-200 rounded-lg text-sm font-mono" />
                            <button type="button" onClick={() => removeSplitLine(line.localId)} className="p-2 text-rose-500 hover:bg-rose-50 rounded-lg justify-self-center">
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </div>
                        ) : (
                          <div className="grid grid-cols-1 md:grid-cols-[2fr_1fr_1fr_1fr_auto] gap-2 items-center">
                            <select
                              value={line.cashboxId}
                              onChange={(e) => updateSplitLine(line.localId, { cashboxId: e.target.value })}
                              className="w-full p-2 bg-white border border-slate-200 rounded-lg text-sm"
                            >
                              <option value="">{t('fields.selectCashboxPlaceholder')}</option>
                              {splittableCashboxes.map((c) => (
                                <option key={c.id} value={c.id}>
                                  {c.name} ({t(`split.kind.${c.account_kind}`)})
                                </option>
                              ))}
                            </select>
                            <input
                              type="number"
                              value={line.amount}
                              onChange={(e) => updateSplitLine(line.localId, { amount: e.target.value })}
                              placeholder={t('fields.amount')}
                              className="w-full p-2 bg-white border border-slate-200 rounded-lg text-sm font-mono"
                            />
                            <input
                              value={line.transactionRef}
                              onChange={(e) => updateSplitLine(line.localId, { transactionRef: e.target.value })}
                              placeholder={t('split.transactionRefPlaceholder')}
                              className="w-full p-2 bg-white border border-slate-200 rounded-lg text-sm"
                            />
                            <DateInput
                              value={line.transactionDate}
                              onChange={(e) => updateSplitLine(line.localId, { transactionDate: e.target.value })}
                              className="w-full p-2 bg-white border border-slate-200 rounded-lg text-sm"
                            />
                            <button
                              type="button"
                              onClick={() => removeSplitLine(line.localId)}
                              className="p-2 text-rose-500 hover:bg-rose-50 rounded-lg justify-self-center"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </div>
                        )}
                      </div>
                    ))}
                    <button
                      type="button"
                      onClick={addSplitLine}
                      className="flex items-center gap-1 text-sm font-bold text-rose-700 hover:text-rose-800"
                    >
                      <Plus className="w-4 h-4" /> {t('split.addLineButton')}
                    </button>
                    <div className={`text-sm font-bold flex justify-between px-1 ${splitMismatch ? 'text-rose-600' : 'text-slate-600'}`}>
                      <span>{t('split.sumLabel')}: {splitLinesSum.toLocaleString()} {currencyCode}</span>
                      <span>{t('split.totalLabel')}: {(Number(amount) || 0).toLocaleString()} {currencyCode}</span>
                    </div>
                    {splitMismatch && <p className="text-xs text-rose-600">{t('split.sumMismatchHint')}</p>}
                  </div>
                )}
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                <div className="space-y-2 relative">
                  <label className="block text-sm font-medium text-slate-700">{t('fields.amount')}</label>
                  <input
                    type="number"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    onKeyDown={focusNextFormControl}
                    className="w-full p-2.5 pr-12 bg-slate-50 border border-slate-200 rounded-lg font-bold text-rose-600 text-lg"
                  />
                  <span className="absolute right-3 top-9 text-slate-400 text-sm">{currencyCode}</span>
                  <div className="mt-2 grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <label className="block text-xs font-medium text-slate-600">{t('fields.currency')}</label>
                      <input
                        type="text"
                        readOnly
                        value={getCurrencyLabel(currencyCode)}
                        className="w-full p-2.5 bg-slate-100 border border-slate-200 rounded-lg text-slate-700"
                      />
                    </div>
                  </div>
                </div>
                <div className="space-y-2">
                  <label className="block text-sm font-medium text-slate-700">{t('fields.date')}</label>
                  <DateInput
                    value={voucherDate}
                    onChange={(e) => setVoucherDate(e.target.value)}
                    onKeyDown={focusNextFormControl}
                    className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-lg"
                  />
                </div>
              </div>

              <VoucherExtras hint={tv('moreHintPayment')} used={effectiveManualRate || conversion.enabled || (splitMode && !payByCheckOnly) || (Boolean(partyName.trim()) && !partyId && partyKind !== 'OTHER' && partyKind !== 'GL_ACCOUNT')}>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    {branchUnknownBlocksNew ? null : (
                      <ExchangeRateField
                        currencyCode={currencyCode}
                        branchDefaultCurrency={branchDefaultCurrency}
                        storedRate={storedRate}
                        manual={effectiveManualRate}
                        noConversionWhenOff
                        onManualChange={setManualRate}
                        value={exchangeRateToUsd}
                        onValueChange={setExchangeRateToUsd}
                        onKeyDown={focusNextFormControl}
                      />
                    )}
                    {!branchUnknownBlocksNew && effectiveManualRate && currencyCode !== 'USD' && Number(exchangeRateToUsd) > 0 && Number(amount) > 0 && (
                      <p className="text-xs font-bold text-indigo-700" dir="ltr">
                        {Number(amount).toLocaleString('en-US')} {currencyCode} ÷ {Number(exchangeRateToUsd)} = {(Math.round((Number(amount) / Number(exchangeRateToUsd)) * 100) / 100).toLocaleString('en-US')} USD
                      </p>
                    )}
                    <ConvertCurrencyField amount={Number(amount) || 0} currencyCode={currencyCode} rates={exchangeRates} value={conversion} onChange={setConversion} />
                </div>
                <label className="flex items-center gap-2 min-h-11 text-sm font-bold text-[#4C495E] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={splitMode}
                      onChange={(e) => {
                        setSplitMode(e.target.checked);
                        if (e.target.checked && splitLines.length === 0) addSplitLine();
                      }}
                    />
                    {t('split.enableToggle')}
                  </label>
                
                {partyKind !== 'OTHER' && partyKind !== 'GL_ACCOUNT' && !partyId ? (
                  <div className="space-y-2">
                    <label className="block text-sm font-medium text-slate-700">
                      {t('fields.beneficiaryNameWithFallback')}
                    </label>
                    <input
                      ref={manualNameInputRef}
                      value={partyName}
                      onChange={(e) => setPartyName(e.target.value)}
                      onKeyDown={focusNextFormControl}
                      className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-lg"
                    />
                    {manualNoStatementVisible ? (
                      <p data-testid="manual-no-statement-notice" className="text-xs font-medium text-amber-700">
                        {tv('manualNoStatementNotice')}
                      </p>
                    ) : null}
                  </div>
                ) : null}
              </VoucherExtras>

              <div className="flex flex-wrap gap-2 justify-end pt-4 border-t border-slate-100">
                <button
                  type="button"
                  disabled={branchUnknownBlocksNew || saving || attempt.fieldsLocked || splitMismatch || settle.overpaid}
                  onClick={() => void saveDraft()}
                  className="bg-white border border-slate-200 px-4 py-2 rounded-lg disabled:opacity-50"
                >
                  {t('actions.saveDraft')}
                </button>
                <button
                  type="button"
                  disabled={branchUnknownBlocksNew || saving || attempt.fieldsLocked || !cashboxes.length || splitMismatch || settle.overpaid}
                  onClick={() => void saveAndConfirm()}
                  className="bg-rose-600 text-white px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-rose-700 disabled:opacity-50"
                >
                  <Printer className="w-4 h-4" />
                  {t('actions.saveAndRegister')}
                </button>
              </div>
            </fieldset>
          )}
        </div>
      </div>

      <VoucherPrintModal
        isOpen={printModalOpen}
        voucher={currentVoucher}
        onClose={() => setPrintModalOpen(false)}
      />
    </div>
  );
};
