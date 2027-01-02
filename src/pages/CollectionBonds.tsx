import { pickList, useFreshPickLists } from '../lib/pickLists';
import { listPartnerAccounts } from '../lib/api/partnerAccountsApi';
import { usePartnerPickList } from '../lib/usePartnerPickList';
import { fmtDate } from '../lib/dateFormat';
import { DateInput } from '../components/common/DateInput';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useCurrencyWithBranchDefault, useDefaultCurrency } from '../hooks/useDefaultCurrency';
import { isNativeEgpRateIgnored } from '../lib/nativeLedgerUi';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Printer, FileText, Search, CreditCard, Loader2, Plus, Trash2 } from 'lucide-react';
import { createVoucher, updateVoucher, confirmVoucherForAttempt, getVoucher, type VoucherLineInput, type VoucherLinePaymentMethod, type VoucherRow } from '../lib/api/vouchersApi';
import { listCashboxes, type CashboxAccountKind, type CashboxDto } from '../lib/api/cashboxesApi';
import { listCustomers, type ApiCustomer } from '../lib/api/customersApi';
import { listSuppliers, type ApiSupplier } from '../lib/api/suppliersApi';
import { ApiRequestError } from '../lib/api/client';
import { sendTelegramVoucherFromRow } from '../lib/telegramVoucher';
import { focusNextFormControl } from '../lib/forms/enterNavigation';
import { listExchangeRates, type ExchangeRateDto } from '../lib/api/exchangeRatesApi';
import { convertToUsd, getCurrencyLabel, normalizeExchangeRate, round2 } from '../lib/currency';
import { useToast } from '../components/NonBlockingToast';
import { VoucherPrintModal } from '../components/VoucherPrintModal';
import { ExchangeRateField, resolveExchangeRate } from '../components/ExchangeRateField';
import { ConvertCurrencyField, NO_CONVERSION, conversionPayload, type CurrencyConversion } from '../components/ConvertCurrencyField';
import { CheckEntryFields, emptyCheckDraft, isCheckDraftComplete, type CheckDraft } from '../components/treasury/CheckEntryFields';
import {
  getReceiptPurposeOptions,
  type VoucherPurpose,
} from '../lib/voucherPurpose';
import { todayYmd } from '../lib/businessDate';
import { GlAccountPicker } from '../components/accounts/GlAccountPicker';
import { SearchPicker } from '../components/accounts/SearchPicker';
import { SmartPartySearch } from '../components/SmartPartySearch';
import { VoucherExtras, VoucherSavedBar, VoucherSettlement, useInvoicePreset, usePresetCashbox, useVoucherSettlement } from '../components/vouchers/VoucherSettlement';
import { PartyStatementButton } from '../components/workspace/PartyStatementPanel';
import { GlVoucherPanel } from '../components/accounts/GlVoucherPanel';
import { findMatchingRegisteredParty, resolveVoucherParty, type VoucherPartyFocusTarget } from '../lib/vouchers/resolveVoucherParty';
import { useIdempotentAttempt } from '../hooks/useIdempotentAttempt';
import { UnknownOutcomeBanner } from '../components/common/UnknownOutcomeBanner';
import { BranchCurrencyUnknownNotice } from '../components/common/BranchCurrencyUnknownNotice';

type PartyKind = 'CUSTOMER' | 'SUPPLIER' | 'PARTNER' | 'GL_ACCOUNT' | 'OTHER';

type SplitLine = { localId: string; cashboxId: string; amount: string; transactionRef: string; transactionDate: string; check: CheckDraft };

/** قيمة خاصة في قائمة صندوق البند: «شيك» بلا اختيار خزينة (تُحدَّد تلقائياً بعملة السند). */
const CHECK_SENTINEL = '__CHECK__';

let splitLineSeq = 0;
const nextSplitLineId = () => `sl-${++splitLineSeq}`;

const accountKindToPaymentMethod = (kind: CashboxAccountKind): VoucherLinePaymentMethod => {
  if (kind === 'BANK') return 'BANK';
  if (kind === 'WALLET') return 'WALLET';
  if (kind === 'CHECKS') return 'CHECK';
  return 'CASH';
};

export const CollectionBonds = () => {
  const { t, i18n } = useTranslation('collectionBonds');
  const { t: tv } = useTranslation('voucherForm');
  const navigate = useNavigate();
  const { showToast } = useToast();
  const [cashboxes, setCashboxes] = useState<CashboxDto[]>([]);
  const [customers, setCustomers] = useState<ApiCustomer[]>([]);
  const [suppliers, setSuppliers] = useState<ApiSupplier[]>([]);
  const [loadingMeta, setLoadingMeta] = useState(true);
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
  const [partyKind, setPartyKind] = useState<PartyKind>('CUSTOMER');
  const [searchParams] = useSearchParams();
  /** سند لعميل بعينه: ‎?customerId= */
  const presetCustomerId = searchParams.get('customerId') ?? '';
  const invoicePreset = useInvoicePreset();
  usePresetCashbox(invoicePreset, cashboxes, setCashboxId);
  /** النوع الذي يخصّه الطرف المختار: يُفرَّغ الطرف فقط حين يتغيّر النوع. */
  const partyKindRef = useRef<PartyKind>('CUSTOMER');
  const [partyId, setPartyId] = useState(presetCustomerId);
  const [partnerAccounts, setPartnerAccounts] = usePartnerPickList(partyKind === 'PARTNER' ? partyId : '');
  const [glName, setGlName] = useState('');
  const [glType, setGlType] = useState('');
  const [glOp, setGlOp] = useState('');
  const [glWho, setGlWho] = useState('');
  const [customerOrderNo,setCustomerOrderNo]=useState('');
  useEffect(()=>setCustomerOrderNo(''),[partyId,partyKind]);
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
  /** طريقة القبض بالسند الأحادي: صندوق/بنك أو شيك (من زر «استلام شيك» بخزينة الشيكات تُفتح على شيك). */
  const [singleMethod, setSingleMethod] = useState<'CASHBOX' | 'CHECK'>(() => (searchParams.get('method') === 'check' ? 'CHECK' : 'CASHBOX'));
  const [splitMode, setSplitMode] = useState(false);
  const [splitLines, setSplitLines] = useState<SplitLine[]>([]);
  /** بيانات الشيك عند اختيار خزينة الشيكات بالسند الأحادي. */
  const [singleCheck, setSingleCheck] = useState<CheckDraft>(emptyCheckDraft());

  /** حسابات غير خزينة الشيكات فقط — ربط الشيكات يتم من خزينة الشيكات مباشرة. */
  const splittableCashboxes = useMemo(() => cashboxes.filter((c) => c.account_kind !== 'CHECKS'), [cashboxes]);

  const splitLinesSum = useMemo(
    () => round2(splitLines.reduce((sum, l) => sum + (Number(l.amount) || 0), 0)),
    [splitLines],
  );
  const splitMismatch = splitMode && splitLines.length > 0 && Math.abs(splitLinesSum - (Number(amount) || 0)) > 0.01;

  const addSplitLine = () => {
    setSplitLines((prev) => [
      ...prev,
      { localId: nextSplitLineId(), cashboxId: splittableCashboxes[0]?.id || '', amount: '', transactionRef: '', transactionDate: '', check: emptyCheckDraft() },
    ]);
  };
  const removeSplitLine = (localId: string) => {
    setSplitLines((prev) => prev.filter((l) => l.localId !== localId));
  };
  const updateSplitLine = (localId: string, patch: Partial<SplitLine>) => {
    setSplitLines((prev) => prev.map((l) => (l.localId === localId ? { ...l, ...patch } : l)));
  };

  const selectedCashbox = useMemo(
    () => cashboxes.find((c) => c.id === cashboxId) ?? null,
    [cashboxes, cashboxId],
  );

  /** السند الأحادي على خزينة الشيكات ⇒ شيك جديد يُستلَم (يُنشأ سجله عند الحفظ). */
  const singleIsCheck = !splitMode && (singleMethod === 'CHECK' || selectedCashbox?.account_kind === 'CHECKS');
  const isCheckLine = (l: SplitLine) => l.cashboxId === CHECK_SENTINEL || cashboxes.find((c) => c.id === l.cashboxId)?.account_kind === 'CHECKS';
  /** العملة تُختار يدوياً عند القبض بشيك لعدم وجود صندوق يحددها. */
  const currencyEditable = (!splitMode && singleMethod === 'CHECK') || (splitMode && splitLines.some((l) => l.cashboxId === CHECK_SENTINEL));

  const settle = useVoucherSettlement({ voucherType: 'RECEIPT', partyKind, partyId, currency: currencyCode, amount, hasCheck: singleIsCheck || (splitMode && splitLines.some(isCheckLine)) });

  const purposeHint = useMemo(
    () => getReceiptPurposeOptions().find((o) => o.value === purpose)?.hint ?? '',
    [purpose, i18n.language],
  );

  useEffect(() => {
    void (async () => {
      setLoadingMeta(true);
      try {
        const [c, cust, sup, r] = await Promise.all([
          listCashboxes({ active: true }),
          listCustomers({ pageSize: 500 }),
          listSuppliers({ pageSize: 500 }),
          listExchangeRates(),
        ]);
        setCashboxes(c.data);
        setCustomers(cust.data);
        setSuppliers(sup.data);
        setExchangeRates(r.data);
        if (c.data.length) setCashboxId((cur) => cur || c.data[0].id);
      } catch {
        showToast({ type: 'error', message: t('errors.loadMetaFailed') });
      } finally {
        setLoadingMeta(false);
      }
    })();
  }, []);
  // صندوق أو طرف أُضيف من تبويب أو جهاز آخر: تتجدد القوائم وحدها، وأسعار الصرف تبقى كما فُتح بها السند
  useFreshPickLists(['treasury', 'accounts', 'customers', 'suppliers'], [
    pickList({ rows: cashboxes, load: async () => (await listCashboxes({ active: true })).data, apply: setCashboxes, selected: [cashboxId, ...splitLines.map((l) => l.cashboxId)] }),
    pickList({ rows: customers, load: async () => (await listCustomers({ pageSize: 500 })).data, apply: setCustomers, selected: [partyId] }),
    pickList({ rows: suppliers, load: async () => (await listSuppliers({ pageSize: 500 })).data, apply: setSuppliers, selected: [partyId] }),
    pickList({ rows: partnerAccounts, load: async () => (await listPartnerAccounts({ active: 'true' })).data, apply: setPartnerAccounts, selected: partyKind === 'PARTNER' ? [partyId] : [] }),
  ]);

  useEffect(() => {
    if (partyKindRef.current === partyKind) return;
    partyKindRef.current = partyKind;
    setPartyId('');
    setPartyName('');
    setGlName(''); setGlType(''); setGlOp(''); setGlWho('');
  }, [partyKind]);

  // عملة الصندوق لا القائمة نفسها: تجديد القائمة لا يعيد كتابة سعر صرف أدخله الموظف
  const cashboxCurrency = selectedCashbox ? selectedCashbox.currency_code || 'USD' : null;
  useEffect(() => {
    if (singleMethod === 'CHECK') return;
    if (!cashboxCurrency) return;
    const code = String(cashboxCurrency).trim().toUpperCase() as any;
    if (code === 'USD' || code === 'SYP' || code === 'TRY' || code === 'EGP') {
      setCurrencyCode(code);
      const rateRow = exchangeRates.find((r) => r.currency_code === code);
      setExchangeRateToUsd(code === 'USD' ? '1' : String(rateRow?.exchange_rate_to_usd ?? '1'));
    }
  }, [cashboxId, cashboxCurrency, exchangeRates, singleMethod]);

  useEffect(() => {
    if (currencyCode === 'USD') {
      setExchangeRateToUsd('1');
      return;
    }
    const rateRow = exchangeRates.find((r) => r.currency_code === currencyCode);
    setExchangeRateToUsd(String(rateRow?.exchange_rate_to_usd ?? exchangeRateToUsd));
  }, [currencyCode, exchangeRates]);

  // ───── تعديل سند مسودة: /bonds/...?edit=<id> (لا تُعدَّل السندات المعتمدة مباشرة) ─────
  const [editParams] = useSearchParams();
  const editId = editParams.get('edit');
  const [editingId, setEditingId] = useState<string | null>(null);
  const editingSavedPartyRef = useRef<{ id: string; name: string } | null>(null);
  const partySearchBoxRef = useRef<HTMLDivElement | null>(null);
  const otherNameInputRef = useRef<HTMLInputElement | null>(null);
  const manualNameInputRef = useRef<HTMLInputElement | null>(null);
  const [partyError, setPartyError] = useState<string | null>(null);
  useEffect(() => {
    setPartyError(null);
  }, [partyKind, partyId, partyName]);
  useEffect(() => {
    if (!editId || loadingMeta) return;
    void (async () => {
      try {
        const v = (await getVoucher(editId)).data;
        if (v.status !== 'DRAFT') { showToast({ type: 'warning', message: 'لا يُعدَّل إلا السند المحفوظ كمسودة. السند المعتمد يُلغى ثم يُنشأ سند جديد.' }); return; }
        if (v.voucher_type !== 'RECEIPT') { showToast({ type: 'warning', message: 'هذا السند من نوع آخر: افتحه من شاشته.' }); return; }
        if (v.lines?.some((l) => l.payment_method === 'CHECK')) { showToast({ type: 'warning', message: 'سند القبض بشيك لا يُعدَّل من هنا: ألغِ المسودة وأنشئ سنداً جديداً.' }); return; }
      const kind: PartyKind = v.party_type === 'CUSTOMER' || v.party_type === 'SUPPLIER' || v.party_type === 'PARTNER' || v.party_type === 'GL_ACCOUNT' ? v.party_type : 'OTHER';
        partyKindRef.current = kind;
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
        if (v.reference_document_type === 'CUSTOMER_ORDER') setCustomerOrderNo(v.reference_document_no || '');
        if (v.reference_document_type === 'SALE_INVOICE') settle.choose(v.reference_document_no || '', v.party_id || '');
        setCurrencyCode(String(v.currency_code).toUpperCase() as typeof currencyCode);
        if (v.lines && v.lines.length > 0) {
          setSplitMode(true);
        setSplitLines(v.lines.map((l) => ({ localId: nextSplitLineId(), cashboxId: l.cashbox_id, amount: String(Number(l.amount)), transactionRef: l.transaction_ref || '', transactionDate: String(l.transaction_date || '').slice(0, 10), check: emptyCheckDraft() })));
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
  /** حفظ: تعديل المسودة إن كنا في وضع التعديل وإلا إنشاء جديد */
  const persistVoucher = (p: Parameters<typeof createVoucher>[0]) => (editingId ? updateVoucher(editingId, p) : createVoucher(p));

  const composeDescription = () => {
    if (partyKind !== 'GL_ACCOUNT') return description;
    return [glOp, glWho.trim() ? `الدافع: ${glWho.trim()}` : '', description].filter(Boolean).join(' — ');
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
      partyKind === 'SUPPLIER' ? 'SUPPLIER' : 'CUSTOMER',
    );
  }, [partyName, partyKind, partyId, customers, suppliers]);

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
        customerOrderNo: customerOrderNo.trim(),
        settleRef: settle.reference ?? null,
        purpose,
        description: description.trim(),
        cashboxId,
        singleMethod,
        singleCheck: { ...singleCheck, imageData: Boolean(singleCheck.imageData) },
        splitMode,
        splitLines: splitLines.map(({ localId: _id, check, ...rest }) => ({
          ...rest,
          check: { ...check, imageData: Boolean(check.imageData) },
        })),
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
      customerOrderNo,
      settle.reference,
      purpose,
      description,
      cashboxId,
      singleMethod,
      singleCheck,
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
  const branchUnknownBlocksNew = !editId && !editingId && !branchCurrencyLoaded;

  const saveAndConfirm = async () => {
    if (branchUnknownBlocksNew) return;
    const partyCheck = resolveVoucherParty({
      voucherKind: 'RECEIPT',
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
      setPartyError(partyCheck.message);
      showToast({ type: 'warning', message: partyCheck.message });
      focusPartyField(partyCheck.focusTarget);
      return;
    }
    setPartyError(null);
    const party = partyCheck.party;

    if (settle.overpaid && settle.invoice) {
      showToast({ type: 'warning', message: tv('over', { no: settle.invoice.invoiceNo, remaining: settle.invoice.remaining.toLocaleString('en-US'), currency: currencyCode }) });
      return;
    }
    if (!splitMode && !singleIsCheck && !cashboxId) {
      showToast({ type: 'warning', message: t('errors.chooseCashbox') });
      return;
    }
    if (singleIsCheck && !isCheckDraftComplete(singleCheck)) {
      showToast({ type: 'warning', message: t('check.incomplete') });
      return;
    }
    if (splitMode) {
      if (splitLines.some((l) => isCheckLine(l) && !isCheckDraftComplete(l.check))) {
        showToast({ type: 'warning', message: t('check.incomplete') });
        return;
      }
      if (splitLines.length === 0) {
        showToast({ type: 'warning', message: t('split.noLinesWarning') });
        return;
      }
      if (splitLines.some((l) => !l.cashboxId || !(Number(l.amount) > 0))) {
        showToast({ type: 'warning', message: t('split.incompleteLineWarning') });
        return;
      }
      if (splitMismatch) {
        showToast({ type: 'warning', message: t('split.sumMismatchWarning', { sum: splitLinesSum, total: Number(amount) || 0 }) });
        return;
      }
    }
    if (!splitMode && !singleIsCheck) {
      const boxCurrency = cashboxes.find((c) => c.id === (cashboxId || ''))?.currency_code;
      if (boxCurrency && String(boxCurrency).trim().toUpperCase() !== String(currencyCode).trim().toUpperCase()) {
        showToast({ type: 'error', message: t('errors.currencyMismatch') });
        return;
      }
    } else if (splitMode) {
      const mismatchedLine = splitLines.find((l) => {
        const box = cashboxes.find((c) => c.id === l.cashboxId);
        return box && String(box.currency_code).trim().toUpperCase() !== String(currencyCode).trim().toUpperCase();
      });
      if (mismatchedLine) {
        showToast({ type: 'error', message: t('errors.currencyMismatch') });
        return;
      }
    }
    const rate = (currencyCode !== 'USD' && !effectiveManualRate ? 1 : resolveExchangeRate({ currencyCode, manual: effectiveManualRate, manualValue: exchangeRateToUsd, storedRate, normalize: normalizeExchangeRate }));
    if (!rate) {
      showToast({ type: 'error', message: t('errors.invalidExchangeRate') });
      return;
    }

    const snap = attempt.beginSubmit(formSignature);
    if (!snap) return;
    setSaving(true);
    try {
      const amountOriginal = Number(amount) || 0;
      const amountUsd = currencyCode !== 'USD' && !effectiveManualRate ? 0 : round2(convertToUsd(amountOriginal, rate));
      const checkPayload = (d: CheckDraft) => ({
        checkNo: d.checkNo.trim(),
        bankName: d.bankName.trim(),
        accountHolderName: d.accountHolderName.trim() || null,
        beneficiaryName: d.beneficiaryName?.trim() || null,
        dueDate: d.dueDate,
        imageData: d.imageData,
      });
      const lines: VoucherLineInput[] | undefined = splitMode
        ? splitLines.map((l) => {
            const box = cashboxes.find((c) => c.id === l.cashboxId);
            const chk = isCheckLine(l);
            return {
              cashboxId: l.cashboxId === CHECK_SENTINEL ? null : l.cashboxId,
              paymentMethod: chk ? ('CHECK' as VoucherLinePaymentMethod) : accountKindToPaymentMethod(box?.account_kind ?? 'CASH'),
              amount: Number(l.amount) || 0,
              transactionRef: l.transactionRef.trim() || null,
              transactionDate: l.transactionDate || null,
              ...(chk ? { checkDetails: checkPayload(l.check) } : {}),
            };
          })
        : singleIsCheck
          ? [{ cashboxId: selectedCashbox?.account_kind === 'CHECKS' ? cashboxId : null, paymentMethod: 'CHECK' as VoucherLinePaymentMethod, amount: amountOriginal, checkDetails: checkPayload(singleCheck) }]
          : undefined;

      let savedRow: VoucherRow;
      if (snap.createdDocId) {
        attempt.recordConfirmDispatched();
        savedRow = await confirmVoucherForAttempt(snap.createdDocId, {
          confirmAlreadySentInThisAttempt: snap.confirmDispatched,
        });
      } else {
        const created = await persistVoucher({
          ...(editingId ? {} : { clientRequestId: snap.clientRequestId }),
          voucherType: 'RECEIPT',
          voucherDate,
          cashboxId: splitMode || singleIsCheck ? null : cashboxId,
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
          ...(settle.reference ?? { referenceDocumentType: customerOrderNo.trim() ? 'CUSTOMER_ORDER' : null, referenceDocumentNo: customerOrderNo.trim() || null }),
          lines,
        });
        attempt.recordCreatedDoc(created.data.id, created.data.voucher_no);
        // رقم المسودة محفوظ قبل التثبيت: إعادة المحاولة بعد فشله تعدّل المسودة نفسها. سند الشيك لا يُعدَّل كمسودة
        setVoucherNo(created.data.voucher_no);
        if (!lines?.some((l) => l.paymentMethod === 'CHECK')) setEditingId(created.data.id);
        attempt.recordConfirmDispatched();
        savedRow = await confirmVoucherForAttempt(created.data.id, {
          confirmAlreadySentInThisAttempt: snap.confirmDispatched,
          knownStatus: created.data.status,
        });
      }

      const voucherSnapshot: VoucherRow = {
        ...savedRow,
        cashbox_name:
          savedRow.cashbox_name || selectedCashbox?.name || cashboxes.find((cashbox) => cashbox.id === cashboxId)?.name || null,
      };
      attempt.finishSuccess('');
      setCurrentVoucher(voucherSnapshot);
      setSavedVoucher(voucherSnapshot);
      setPrintModalOpen(true);
      setVoucherNo(null);
      settle.choose('');
      showToast({ type: 'success', message: t('success.saved', { voucherNo: savedRow.voucher_no }) });

      setAmount('');
      setSingleCheck(emptyCheckDraft());
      setDescription('');
      setPartyId('');
      setPartyName('');
      setPurpose('INVOICE_PAYMENT');
      setSplitMode(false);
      setSplitLines([]);
      setEditingId(null);
      editingSavedPartyRef.current = null;

      try {
        await sendTelegramVoucherFromRow(voucherSnapshot);
      } catch (error) {
        console.warn('Telegram receipt voucher failed', error);
      }
    } catch (e) {
      const { unknownOutcome } = attempt.finishError(e);
      showToast({
        type: unknownOutcome ? 'warning' : 'error',
        message: unknownOutcome
          ? i18n.t('unknownOutcome.message', { ns: 'common' })
          : e instanceof ApiRequestError
            ? e.message
            : t('errors.saveFailed'),
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="max-w-4xl mx-auto space-y-6">
      <div className="flex justify-between items-end">
        <div>
          <h2 className="text-2xl font-bold text-slate-900">{t('pageTitle')}</h2>
          <p className="text-slate-500 mt-1">
            {t('pageSubtitle')}
          </p>
        </div>
        <div className="flex gap-2">
          <button type="button" data-testid="voucher-search" onClick={() => navigate('/bonds/records?type=RECEIPT')} className="inline-flex min-h-11 shrink-0 whitespace-nowrap items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 text-sm font-bold text-slate-700 hover:bg-slate-50">
            <Search className="h-4 w-4" />
            {t('searchButton')}
          </button>
        </div>
      </div>

      {savedVoucher && <VoucherSavedBar voucher={savedVoucher} onOpen={() => navigate(`/bonds/records/${savedVoucher.id}`)} onPrint={() => { setCurrentVoucher(savedVoucher); setPrintModalOpen(true); }} onDismiss={() => setSavedVoucher(null)} />}

      <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="p-4 border-b border-slate-200 bg-slate-50 flex justify-between items-center">
          <h3 className="font-bold text-slate-900 flex items-center gap-2">
            <FileText className="w-5 h-5 text-emerald-500" />
            {t('voucherDataLabel')}{' '}
            <span className="text-emerald-600 font-mono">{voucherNo || (loadingMeta ? '...' : t('voucherNoPending'))}</span>
          </h3>
          <div className="text-sm text-slate-500">{t('dateLabel')} {fmtDate(new Date())}</div>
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
            onVerify={() => void saveAndConfirm()}
          />
          {loadingMeta ? (
            <div className="flex text-slate-500 items-center">
              <Loader2 className="w-5 h-5 animate-spin ml-2" />
              {t('loading')}
            </div>
          ) : (
            <fieldset disabled={saving || attempt.fieldsLocked} className="space-y-6 border-0 p-0 m-0 min-w-0">
              <div className="space-y-4">
                <h4 className="text-sm font-bold text-slate-900 border-b pb-2">{t('partySectionTitle')}</h4>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <label className="block text-sm font-medium text-slate-700">{t('partyTypeLabel')}</label>
                    <select
                      value={partyKind}
                      onChange={(e) => setPartyKind(e.target.value as PartyKind)}
                      onKeyDown={focusNextFormControl}
                      className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-lg"
                    >
                      <option value="CUSTOMER">{t('partyTypeCustomer')}</option>
                      <option value="SUPPLIER">{t('partyTypeSupplier')}</option>
                      <option value="PARTNER">{tv('partyKindPartner')}</option>
                      <option value="GL_ACCOUNT">{tv('partyKindGlAccount')}</option>
                      <option value="OTHER">{t('partyTypeOther')}</option>
                    </select>
                  </div>
                  {partyKind !== 'GL_ACCOUNT' ? (
<div className="space-y-2">
                    <label className="block text-sm font-medium text-slate-700">{t('purposeLabel')}</label>
                    <select
                      value={purpose}
                      onChange={(e) => setPurpose(e.target.value as VoucherPurpose)}
                      onKeyDown={focusNextFormControl}
                      className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-lg"
                    >
                      {getReceiptPurposeOptions().map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                    {purposeHint ? <p className="text-xs text-slate-500">{purposeHint}</p> : null}
                  </div>
) : null}
                </div>

                
                {partyKind === 'GL_ACCOUNT' ? (
                  <div className="space-y-2 md:col-span-2">
                    <label className="block text-sm font-medium text-slate-700">{tv('glAccountLabel')}</label>
                    <GlAccountPicker value={partyId} onChange={(id, acc) => { setPartyId(id); setGlName(acc ? `${acc.code} — ${acc.name}` : ''); setGlType(acc?.type ?? ''); }} />
                  </div>
                ) : null}
                {partyKind === 'GL_ACCOUNT' ? (
                  <GlVoucherPanel kind="RECEIPT" accountType={glType} accountLabel={glName} cashboxName={cashboxes.find((c) => c.id === cashboxId)?.name ?? ''} amount={Number(amount) || 0} currency={currencyCode} op={glOp} onOp={setGlOp} who={glWho} onWho={setGlWho} />
                ) : null}


                {partyError ? (
                  <div role="alert" data-testid="voucher-party-error" className="rounded-lg border border-rose-200 bg-rose-50 text-rose-800 px-3 py-2 text-sm">
                    {partyError}
                  </div>
                ) : null}

                {partyKind === 'CUSTOMER' ? (
                  <div ref={partySearchBoxRef} className="space-y-2">
                    <SmartPartySearch options={customers} selectedId={partyId} onSelect={(id: string) => { setPartyId(id); if (id) setPartyName(''); }} placeholder={tv('searchCustomerPlaceholder')} />
                    <PartyStatementButton side="customer" partyId={partyId} name={customers.find((x) => x.id === partyId)?.name} />
                  </div>
                ) : null}

                {partyKind === 'PARTNER' ? (
                  <div ref={partySearchBoxRef}>
                    <SearchPicker value={partyId} onChange={(id) => { setPartyId(id); if (id) setPartyName(''); }} items={partnerAccounts.map((x) => ({ id: x.id, title: x.name, subtitle: x.code }))} placeholder={tv('searchPartnerPlaceholder')} testId="party-search" />
                  </div>
                ) : null}

                {partyKind === 'SUPPLIER' ? (
                  <div ref={partySearchBoxRef} className="space-y-2">
                    <SmartPartySearch options={suppliers} selectedId={partyId} onSelect={(id: string) => { setPartyId(id); if (id) setPartyName(''); }} placeholder={tv('searchSupplierPlaceholder')} />
                    <PartyStatementButton side="supplier" partyId={partyId} name={suppliers.find((x) => x.id === partyId)?.name} />
                  </div>
                ) : null}

                {partyKind === 'OTHER' && (
                  <div className="space-y-1">
                    <input
                      ref={otherNameInputRef}
                      value={partyName}
                      onChange={(e) => setPartyName(e.target.value)}
                      onKeyDown={focusNextFormControl}
                      placeholder={t('payerNamePlaceholder')}
                      className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-lg"
                    />
                    {manualNoStatementVisible ? (
                      <p data-testid="manual-no-statement-notice" className="text-xs font-medium text-amber-700">
                        {tv('manualNoStatementNotice')}
                      </p>
                    ) : null}
                  </div>
                )}
                <VoucherSettlement s={settle} amount={amount} onAmount={setAmount} preset={invoicePreset} cashboxes={cashboxes} />
                <input
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  onKeyDown={focusNextFormControl}
                  placeholder={t('descriptionPlaceholder')}
                  className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-lg"
                />
                {purpose === 'ADVANCE' ? (
                  <p className="text-xs text-emerald-700 bg-emerald-50 border border-emerald-100 rounded-lg px-3 py-2">
                    {t('advanceHint')}
                  </p>
                ) : null}
              </div>

              <div className="space-y-4">
                <div className="flex items-center justify-between border-b pb-2">
                  <h4 className="text-sm font-bold text-slate-900">{t('cashboxSectionTitle')}</h4>
                </div>

                {!splitMode ? (
                  <div className="space-y-2">
                    <div className="inline-flex overflow-hidden rounded-lg border border-slate-200 text-sm">
                      <button type="button" onClick={() => setSingleMethod('CASHBOX')} className={`px-4 py-2 font-bold ${singleMethod === 'CASHBOX' ? 'bg-slate-900 text-white' : 'bg-white text-slate-600'}`}>
                        {t('check.methodCashbox')}
                      </button>
                      <button type="button" onClick={() => setSingleMethod('CHECK')} className={`px-4 py-2 font-bold ${singleMethod === 'CHECK' ? 'bg-indigo-600 text-white' : 'bg-white text-slate-600'}`}>
                        {t('check.methodCheck')}
                      </button>
                    </div>
                    {singleMethod === 'CASHBOX' && (
                    <>
                    <label className="block text-sm font-medium text-slate-700">{t('cashboxLabel')}</label>
                    <div className="relative">
                      <CreditCard className="w-5 h-5 text-slate-400 absolute right-3 top-2.5" />
                      <select
                        value={cashboxId}
                        onChange={(e) => setCashboxId(e.target.value)}
                        onKeyDown={focusNextFormControl}
                        className="w-full p-2.5 pr-10 bg-slate-50 border border-slate-200 rounded-lg"
                      >
                        <option value="">{t('chooseOption')}</option>
                        {cashboxes.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name} ({String(c.currency_code || 'USD').toUpperCase()})
                          </option>
                        ))}
                      </select>
                    </div>
                    </>
                    )}
                    {singleIsCheck && (
                      <div className="space-y-2 pt-1">
                        <h5 className="text-sm font-bold text-slate-800">{t('check.sectionTitle')}</h5>
                        <CheckEntryFields value={singleCheck} onChange={setSingleCheck} />
                        <p className="text-xs text-slate-500">{t('check.singleHint')}</p>
                        {singleMethod === 'CHECK' && <p className="text-xs text-indigo-700">{t('check.autoBoxHint')}</p>}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="space-y-3">
                    {splitLines.map((line) => (
                      <div key={line.localId} className="space-y-2">
                      <div className="grid grid-cols-1 md:grid-cols-[2fr_1fr_1fr_1fr_auto] gap-2 items-center bg-slate-50 border border-slate-200 rounded-lg p-2">
                        <select
                          value={line.cashboxId}
                          onChange={(e) => updateSplitLine(line.localId, { cashboxId: e.target.value })}
                          className="w-full p-2 bg-white border border-slate-200 rounded-lg text-sm"
                        >
                          <option value="">{t('chooseOption')}</option>
                          <option value={CHECK_SENTINEL}>{t('check.lineLabel')}</option>
                          {cashboxes.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name} ({t(`split.kind.${c.account_kind}`)})
                            </option>
                          ))}
                        </select>
                        <input
                          type="number"
                          value={line.amount}
                          onChange={(e) => updateSplitLine(line.localId, { amount: e.target.value })}
                          placeholder={t('amountLabel')}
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
                      {isCheckLine(line) && (
                        <CheckEntryFields value={line.check} onChange={(check) => updateSplitLine(line.localId, { check })} />
                      )}
                      </div>
                    ))}
                    <button
                      type="button"
                      onClick={addSplitLine}
                      className="flex items-center gap-1 text-sm font-bold text-emerald-700 hover:text-emerald-800"
                    >
                      <Plus className="w-4 h-4" /> {t('split.addLineButton')}
                    </button>
                    <div className={`text-sm font-bold flex justify-between px-1 ${splitMismatch ? 'text-rose-600' : 'text-slate-600'}`}>
                      <span>{t('split.sumLabel')}: {splitLinesSum.toLocaleString()} {currencyCode}</span>
                      <span>{t('split.totalLabel')}: {(Number(amount) || 0).toLocaleString()} {currencyCode}</span>
                    </div>
                    {splitMismatch && (
                      <p className="text-xs text-rose-600">{t('split.sumMismatchHint')}</p>
                    )}
                  </div>
                )}
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                <div className="space-y-2 relative">
                  <label className="block text-sm font-medium text-slate-700">{t('amountLabel')}</label>
                  <input
                    type="number"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    onKeyDown={focusNextFormControl}
                    className="w-full p-2.5 pr-12 bg-slate-50 border border-slate-200 rounded-lg font-bold text-emerald-600 text-lg"
                  />
                  <span className="absolute right-3 top-9 text-slate-400 text-sm">{currencyCode}</span>
                  <div className="mt-2 grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <label className="block text-xs font-medium text-slate-600">{t('currencyLabel')}</label>
                      {currencyEditable ? (
                        <select
                          value={currencyCode}
                          disabled={branchUnknownBlocksNew}
                          onChange={(e) => setCurrencyCode(e.target.value as 'USD' | 'SYP' | 'TRY' | 'EGP')}
                          className="w-full p-2.5 bg-white border border-slate-200 rounded-lg text-slate-700 disabled:bg-slate-100"
                        >
                          {(['EGP', 'USD', 'SYP', 'TRY'] as const).map((c) => (
                            <option key={c} value={c}>{getCurrencyLabel(c)}</option>
                          ))}
                        </select>
                      ) : (
                        <input
                          type="text"
                          readOnly
                          value={getCurrencyLabel(currencyCode)}
                          className="w-full p-2.5 bg-slate-100 border border-slate-200 rounded-lg text-slate-700"
                        />
                      )}
                    </div>
                  </div>
                </div>
                <div className="space-y-2">
                  <label className="block text-sm font-medium text-slate-700">{t('dateFieldLabel')}</label>
                  <DateInput
                    value={voucherDate}
                    onChange={(e) => setVoucherDate(e.target.value)}
                    onKeyDown={focusNextFormControl}
                    className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-lg"
                  />
                </div>
              </div>

              <VoucherExtras hint={tv('moreHintReceipt')} used={effectiveManualRate || conversion.enabled || (splitMode) || (Boolean(partyName.trim()) && !partyId && partyKind !== 'OTHER' && partyKind !== 'GL_ACCOUNT') || Boolean(customerOrderNo.trim())}>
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
                {partyKind === 'CUSTOMER' && partyId && !settle.invoiceNo && <label className="block text-sm">{tv('order')}<input aria-label={tv('orderAriaReceipt')} value={customerOrderNo} onChange={e=>setCustomerOrderNo(e.target.value)} className="mt-1 w-full rounded-lg border p-2.5"/></label>}
                {partyKind !== 'OTHER' && partyKind !== 'GL_ACCOUNT' && !partyId && (
                  <div className="space-y-1">
                    <input
                      ref={manualNameInputRef}
                      value={partyName}
                      onChange={(e) => setPartyName(e.target.value)}
                      onKeyDown={focusNextFormControl}
                      placeholder={t('manualNamePlaceholder')}
                      className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-lg"
                    />
                    {manualNoStatementVisible ? (
                      <p data-testid="manual-no-statement-notice" className="text-xs font-medium text-amber-700">
                        {tv('manualNoStatementNotice')}
                      </p>
                    ) : null}
                  </div>
                )}
              </VoucherExtras>

              <div className="flex justify-end pt-4 border-t">
                <button
                  type="button"
                  disabled={branchUnknownBlocksNew || saving || attempt.fieldsLocked || !cashboxes.length || splitMismatch || settle.overpaid}
                  onClick={() => void saveAndConfirm()}
                  className="bg-emerald-600 text-white px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-emerald-700 disabled:opacity-50"
                >
                  <Printer className="w-4 h-4" />
                  {t('saveButton')}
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
