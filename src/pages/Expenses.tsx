import { DateInput } from '../components/common/DateInput';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useCurrencyWithBranchDefault, useDefaultCurrency } from '../hooks/useDefaultCurrency';
import { isNativeEgpRateIgnored } from '../lib/nativeLedgerUi';
import { Plus, Search, Loader2, CreditCard, Ban } from 'lucide-react';
import { format } from 'date-fns';
import { ar, tr } from 'date-fns/locale';
import { useTranslation } from 'react-i18next';
import { pickList, useFreshPickLists } from '../lib/pickLists';
import {
  cancelOperatingExpense,
  createOperatingExpense,
  listExpenseCategories,
  createExpenseCategory,
  listOperatingExpenses,
  type ExpenseCategoryDto,
  type OperatingExpenseDto,
} from '../lib/api/expensesApi';
import { listCashboxes, type CashboxDto } from '../lib/api/cashboxesApi';
import { payableExpenseCashboxes } from '../lib/payableExpenseCashboxes';
import { listExchangeRates, type ExchangeRateDto } from '../lib/api/exchangeRatesApi';
import { ApiRequestError } from '../lib/api/client';
import { convertToUsd, getCurrencyName, normalizeExchangeRate, round2, SUPPORTED_CURRENCIES } from '../lib/currency';
import { useToast } from '../components/NonBlockingToast';
import { ExchangeRateField, resolveExchangeRate } from '../components/ExchangeRateField';
import { todayYmd } from '../lib/businessDate';
import { useIdempotentAttempt } from '../hooks/useIdempotentAttempt';
import { UnknownOutcomeBanner } from '../components/common/UnknownOutcomeBanner';
import { BranchCurrencyUnknownNotice } from '../components/common/BranchCurrencyUnknownNotice';

export const Expenses = () => {
  const { t, i18n } = useTranslation('expenses');
  const dateLocale = i18n.language === 'ar' ? ar : tr;
  const { showToast } = useToast();
  const [expenses, setExpenses] = useState<OperatingExpenseDto[]>([]);
  const [categories, setCategories] = useState<ExpenseCategoryDto[]>([]);
  const [cashboxes, setCashboxes] = useState<CashboxDto[]>([]);
  const [exchangeRates, setExchangeRates] = useState<ExchangeRateDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [err, setErr] = useState('');

  const [expenseDate, setExpenseDate] = useState(() => todayYmd());
  const [categoryId, setCategoryId] = useState('');
  const [cashboxId, setCashboxId] = useState('');
  const [beneficiaryName, setBeneficiaryName] = useState('');
  const [amount, setAmount] = useState('');
  const [description, setDescription] = useState('');
  const [notes, setNotes] = useState('');
  const NEW_CATEGORY = '__NEW__';
  const [newCategoryName, setNewCategoryName] = useState('');
  const [addingCategory, setAddingCategory] = useState(false);
  const [filterFrom, setFilterFrom] = useState('');
  const [filterTo, setFilterTo] = useState('');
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
  const storedRate = useMemo(() => {
    const row = exchangeRates.find((r) => r.currency_code === currencyCode);
    const n = row ? Number(row.exchange_rate_to_usd) : NaN;
    return Number.isFinite(n) && n > 0 ? n : null;
  }, [exchangeRates, currencyCode]);

  const loadExpenses = useCallback(async (search?: string, from?: string, to?: string) => {
    const res = await listOperatingExpenses({
      search: search?.trim() || undefined,
      dateFrom: from || undefined,
      dateTo: to || undefined,
      pageSize: 100,
    });
    setExpenses(res.data);
  }, []);

  useEffect(() => {
    void (async () => {
      setLoading(true);
      try {
        const [catRes, boxRes, rateRes] = await Promise.all([
          listExpenseCategories(),
          listCashboxes({ active: true }),
          listExchangeRates(),
        ]);
        const payableBoxes = payableExpenseCashboxes(boxRes.data);
        setCategories(catRes.data);
        setCashboxes(payableBoxes);
        setExchangeRates(rateRes.data);
        if (catRes.data.length) setCategoryId(catRes.data[0].id);
        if (payableBoxes.length) setCashboxId(payableBoxes[0].id);
        await loadExpenses();
      } catch {
        showToast({ type: 'error', message: t('loadError') });
      } finally {
        setLoading(false);
      }
    })();
  }, [loadExpenses, showToast]);
  const payableBoxes = useMemo(() => payableExpenseCashboxes(cashboxes), [cashboxes]);
  useFreshPickLists(['treasury'], [
    pickList({
      rows: payableBoxes,
      load: async () => payableExpenseCashboxes((await listCashboxes({ active: true })).data),
      apply: setCashboxes,
      selected: [cashboxId],
    }),
    pickList({ rows: categories, load: async () => (await listExpenseCategories()).data, apply: setCategories, selected: [categoryId] }),
  ]);
  useEffect(() => {
    if (cashboxId && !payableBoxes.some((c) => c.id === cashboxId)) {
      setCashboxId(payableBoxes[0]?.id ?? '');
    }
  }, [cashboxId, payableBoxes]);

  // عملة الصندوق لا القائمة نفسها: تجديد القائمة لا يعيد كتابة سعر صرف أدخله الموظف
  const selectedBox = payableBoxes.find((c) => c.id === cashboxId);
  const cashboxCurrency = selectedBox ? selectedBox.currency_code || 'USD' : null;
  useEffect(() => {
    if (!cashboxCurrency) return;
    const code = String(cashboxCurrency).trim().toUpperCase() as typeof currencyCode;
    if (code === 'USD' || code === 'SYP' || code === 'TRY' || code === 'EGP') {
      setCurrencyCode(code);
      const rateRow = exchangeRates.find((r) => r.currency_code === code);
      setExchangeRateToUsd(code === 'USD' ? '1' : String(rateRow?.exchange_rate_to_usd ?? '1'));
    }
  }, [cashboxId, cashboxCurrency, exchangeRates]);

  const handleSearch = () => {
    void loadExpenses(searchTerm, filterFrom, filterTo).catch(() => {
      showToast({ type: 'error', message: t('searchError') });
    });
  };

  const expenseSig = useMemo(
    () =>
      JSON.stringify({
        expenseDate,
        categoryId,
        cashboxId,
        beneficiaryName: beneficiaryName.trim(),
        amount,
        currencyCode,
        effectiveManualRate,
        exchangeRateToUsd,
        description: description.trim(),
        notes: notes.trim(),
      }),
    [
      expenseDate,
      categoryId,
      cashboxId,
      beneficiaryName,
      amount,
      currencyCode,
      effectiveManualRate,
      exchangeRateToUsd,
      description,
      notes,
    ],
  );
  const expenseAttempt = useIdempotentAttempt(expenseSig);

  const closeModal = () => {
    if (expenseAttempt.closeBlocked()) {
      showToast({ type: 'warning', message: i18n.t('unknownOutcome.closeBlocked', { ns: 'common' }) });
      return;
    }
    setIsModalOpen(false);
  };

  const resetForm = () => {
    expenseAttempt.resetAttempt('');
    setExpenseDate(todayYmd());
    setBeneficiaryName('');
    setNewCategoryName('');
    setAmount('');
    setDescription('');
    setNotes('');
    setErr('');
    if (categories.length) setCategoryId(categories[0].id);
  };

  /** يضيف التصنيف إلى القائمة الموحّدة ويختاره (أو يختار المطابق إملائياً إن وُجد). */
  const addCategory = async () => {
    const name = newCategoryName.trim();
    if (!name) return;
    setAddingCategory(true);
    setErr('');
    try {
      const res = await createExpenseCategory(name);
      const fresh = await listExpenseCategories();
      setCategories(fresh.data);
      setCategoryId(res.data.id);
      setNewCategoryName('');
      showToast({ type: 'success', message: res.data.existing ? t('newCategoryExisting') : t('newCategoryAdded') });
    } catch (e) {
      setErr(e instanceof ApiRequestError ? e.message : t('newCategoryFailed'));
    } finally {
      setAddingCategory(false);
    }
  };

  const runSaveExpense = async () => {
    if (!branchCurrencyLoaded) return;
    if (!categoryId || categoryId === NEW_CATEGORY || !cashboxId) {
      setErr(t('chooseCategoryAndCashbox'));
      return;
    }
    // سعر الصرف مطفأ (غير الدولار) أو فرع مصر بالجنيه (C-058): يُسجَّل المصروف بعملته بلا معادل دولار.
    const noConversion = nativeEgpRateIgnored || (currencyCode !== 'USD' && !effectiveManualRate);
    const rate = noConversion ? 1 : resolveExchangeRate({ currencyCode, manual: effectiveManualRate, manualValue: exchangeRateToUsd, storedRate, normalize: normalizeExchangeRate });
    if (!rate) {
      setErr(t('invalidExchangeRate'));
      return;
    }
    const amountOriginal = Number(amount) || 0;
    if (amountOriginal <= 0) {
      setErr(t('amountMustBePositive'));
      return;
    }
    const snap = expenseAttempt.beginSubmit(expenseSig);
    if (!snap) return;
    setSaving(true);
    setErr('');
    try {
      const res = await createOperatingExpense({
        clientRequestId: snap.clientRequestId,
        expenseDate,
        categoryId,
        cashboxId,
        beneficiaryName: beneficiaryName.trim() || null,
        amount: amountOriginal,
        currencyCode,
        exchangeRateToUsd: rate,
        convertToUsd: !noConversion,
        description: description.trim(),
        notes: notes.trim() || null,
      });
      expenseAttempt.finishSuccess('');
      showToast({
        type: 'success',
        message: res.message ?? t('createSuccess', { expenseNo: res.data.expense_no }),
      });
      setIsModalOpen(false);
      resetForm();
      await loadExpenses(searchTerm, filterFrom, filterTo);
    } catch (error) {
      const { unknownOutcome } = expenseAttempt.finishError(error);
      if (unknownOutcome) {
        setErr('');
        showToast({ type: 'warning', message: i18n.t('unknownOutcome.message', { ns: 'common' }) });
      } else {
        setErr(error instanceof ApiRequestError ? error.message : t('saveError'));
      }
    } finally {
      setSaving(false);
    }
  };

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    await runSaveExpense();
  };

  const handleCancel = async (row: OperatingExpenseDto) => {
    const reason = window.prompt(t('cancelPrompt', { expenseNo: row.expense_no }));
    if (!reason?.trim()) return;
    try {
      const res = await cancelOperatingExpense(row.id, reason.trim());
      showToast({ type: 'success', message: res.message ?? t('cancelSuccess') });
      await loadExpenses(searchTerm, filterFrom, filterTo);
    } catch (error) {
      showToast({
        type: 'error',
        message: error instanceof ApiRequestError ? error.message : t('cancelError'),
      });
    }
  };

  return (
    <div className="max-w-7xl mx-auto space-y-6">
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <div>
          <h2 className="text-2xl font-bold text-slate-900">{t('pageTitle')}</h2>
          <p className="text-slate-500 mt-1">
            {t('pageSubtitle')}
          </p>
        </div>
        <button
          type="button"
          onClick={() => { resetForm(); setIsModalOpen(true); }}
          className="bg-indigo-600 text-white px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-indigo-700 transition"
        >
          <Plus className="w-4 h-4" />
          <span>{t('addExpense')}</span>
        </button>
      </div>

      <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="p-4 border-b border-slate-200 flex items-center gap-4 flex-wrap">
          <div className="relative flex-1 min-w-[220px] max-w-md">
            <Search className="w-5 h-5 text-slate-400 absolute right-3 top-2.5" />
            <input
              type="text"
              placeholder={t('searchPlaceholder')}
              className="w-full pr-10 pl-4 py-2 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') handleSearch(); }}
            />
          </div>
          <button
            type="button"
            onClick={handleSearch}
            className="px-4 py-2 border border-slate-200 rounded-lg text-sm hover:bg-slate-50"
          >
            {t('search')}
          </button>
          <label className="cx-field-date flex flex-wrap items-center gap-2 text-sm text-slate-600">
            <span>{t('filterFrom')}</span>
            <DateInput value={filterFrom} onChange={(e) => setFilterFrom(e.target.value)} className="min-w-0 flex-1 px-2 py-1.5 border border-slate-200 rounded-lg" />
          </label>
          <label className="cx-field-date flex flex-wrap items-center gap-2 text-sm text-slate-600">
            <span>{t('filterTo')}</span>
            <DateInput value={filterTo} onChange={(e) => setFilterTo(e.target.value)} className="min-w-0 flex-1 px-2 py-1.5 border border-slate-200 rounded-lg" />
          </label>
          {(filterFrom || filterTo) && (
            <button
              type="button"
              onClick={() => {
                setFilterFrom('');
                setFilterTo('');
                void loadExpenses(searchTerm, '', '').catch(() => showToast({ type: 'error', message: t('searchError') }));
              }}
              className="px-3 py-2 text-sm text-slate-500 hover:text-slate-800"
            >
              {t('clearFilter')}
            </button>
          )}
        </div>

        {loading ? (
          <div className="p-10 flex items-center justify-center text-slate-500">
            <Loader2 className="w-5 h-5 animate-spin ml-2" />
            {t('loading')}
          </div>
        ) : (
          <div className="cx-table-wrap">
            <table className="w-full text-right text-sm">
              <thead className="bg-slate-50 text-slate-600 font-medium border-b border-slate-200">
                <tr>
                  <th className="px-6 py-4">{t('colNumber')}</th>
                  <th className="px-6 py-4">{t('colDate')}</th>
                  <th className="px-6 py-4">{t('colCategory')}</th>
                  <th className="px-6 py-4">{t('colCashbox')}</th>
                  <th className="px-6 py-4">{t('colDescription')}</th>
                  <th className="px-6 py-4">{t('colAmount')}</th>
                  <th className="px-6 py-4">{t('colStatus')}</th>
                  <th className="px-6 py-4">{t('colAction')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {expenses.map((expense) => (
                  <tr key={expense.id} className="hover:bg-slate-50/50 transition-colors">
                    <td className="px-6 py-4 font-mono text-xs font-medium text-slate-900">{expense.expense_no}</td>
                    <td className="px-6 py-4 text-slate-500">
                      {format(new Date(expense.expense_date), 'PP', { locale: dateLocale })}
                    </td>
                    <td className="px-6 py-4">
                      <span className="px-2 py-1 bg-slate-100 rounded text-slate-700 text-xs">
                        {expense.category_name ?? '—'}
                      </span>
                      {expense.custom_label && (
                        <div className="mt-1 text-xs font-bold text-indigo-700">{expense.custom_label}</div>
                      )}
                    </td>
                    <td className="px-6 py-4 text-slate-700">{expense.cashbox_name ?? '—'}</td>
                    <td className="px-6 py-4 text-slate-700">
                      <div>{expense.description}</div>
                      {expense.beneficiary_name && (
                        <div className="text-xs text-slate-400 mt-0.5">{t('beneficiaryPrefix', { name: expense.beneficiary_name })}</div>
                      )}
                    </td>
                    <td className="px-6 py-4 font-bold text-rose-600 whitespace-nowrap">
                      {Number(expense.amount).toFixed(2)} {expense.currency_code}
                    </td>
                    <td className="px-6 py-4">
                      <span className={`text-xs font-bold px-2 py-1 rounded ${
                        expense.status === 'CONFIRMED'
                          ? 'bg-emerald-50 text-emerald-700'
                          : 'bg-slate-100 text-slate-500'
                      }`}
                      >
                        {expense.status === 'CONFIRMED' ? t('statusConfirmed') : t('statusCancelled')}
                      </span>
                    </td>
                    <td className="px-6 py-4">
                      {expense.status === 'CONFIRMED' && (
                        <button
                          type="button"
                          title={t('cancelExpenseTitle')}
                          onClick={() => void handleCancel(expense)}
                          className="p-1.5 rounded-lg text-slate-500 hover:text-rose-600 hover:bg-rose-50"
                        >
                          <Ban className="w-4 h-4" />
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
                {expenses.length === 0 && (
                  <tr>
                    <td colSpan={8} className="px-6 py-8 text-center text-slate-500">
                      {t('noExpensesYet')}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {isModalOpen && (
        <div className="fixed inset-0 bg-slate-900/50 flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-lg overflow-hidden max-h-[90vh] overflow-y-auto">
            <div className="px-6 py-4 border-b border-slate-200 flex justify-between items-center">
              <h3 className="font-bold text-lg text-slate-900">{t('modalTitle')}</h3>
              <button
                type="button"
                disabled={saving || expenseAttempt.submitting}
                onClick={closeModal}
                className="text-slate-400 hover:text-slate-600 disabled:opacity-40"
              >
                &times;
              </button>
            </div>
            <form onSubmit={(e) => void handleAdd(e)} className="p-6 space-y-4">
              <BranchCurrencyUnknownNotice
                visible={!branchCurrencyLoaded}
                loading={branchCurrencyLoading}
                onRetry={retryBranchCurrency}
              />
              <UnknownOutcomeBanner
                visible={expenseAttempt.unknownOutcome}
                verifying={saving || expenseAttempt.submitting}
                onVerify={() => void runSaveExpense()}
                testId="expense-unknown-outcome"
              />
              {err && <p className="text-sm text-rose-600 bg-rose-50 border border-rose-100 rounded-lg px-3 py-2">{err}</p>}

              <fieldset disabled={saving || expenseAttempt.fieldsLocked} className="space-y-4 border-0 p-0 m-0 min-w-0">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">{t('dateLabel')}</label>
                  <DateInput
                    required
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                    value={expenseDate}
                    onChange={(e) => setExpenseDate(e.target.value)}
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">{t('categoryLabel')}</label>
                  <select
                    required
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                    value={categoryId}
                    onChange={(e) => setCategoryId(e.target.value)}
                  >
                    <option value="">{t('chooseCategoryOption')}</option>
                    {categories.map((cat) => (
                      <option key={cat.id} value={cat.id}>{cat.name}</option>
                    ))}
                    <option value={NEW_CATEGORY}>{t('newCategoryOption')}</option>
                  </select>
                  {categoryId === NEW_CATEGORY && (
                    <div className="mt-2 flex gap-2">
                      <input
                        type="text"
                        maxLength={80}
                        autoFocus
                        placeholder={t('newCategoryPlaceholder')}
                        className="min-w-0 flex-1 px-3 py-2 border border-slate-300 rounded-lg"
                        value={newCategoryName}
                        onChange={(e) => setNewCategoryName(e.target.value)}
                      />
                      <button
                        type="button"
                        disabled={addingCategory || !newCategoryName.trim()}
                        onClick={() => void addCategory()}
                        className="px-3 py-2 bg-slate-900 text-white rounded-lg text-sm font-bold disabled:opacity-50"
                      >
                        {t('newCategoryAdd')}
                      </button>
                    </div>
                  )}
                </div>
              </div>

              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">{t('cashboxLabel')}</label>
                <div className="relative">
                  <CreditCard className="w-5 h-5 text-slate-400 absolute right-3 top-2.5" />
                  <select
                    required
                    className="w-full px-3 py-2 pr-10 border border-slate-300 rounded-lg"
                    value={cashboxId}
                    onChange={(e) => setCashboxId(e.target.value)}
                  >
                    <option value="">{t('chooseCashboxOption')}</option>
                    {payableBoxes.map((box) => (
                      <option key={box.id} value={box.id}>
                        {box.name} ({box.currency_code}) — {Number(box.current_balance).toFixed(2)}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">{t('amountLabel')}</label>
                  <input
                    required
                    type="number"
                    min="0.01"
                    step="0.01"
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg font-bold text-rose-600"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">{t('currencyLabel')}</label>
                  <select
                    value={currencyCode}
                    disabled
                    className="w-full px-3 py-2 border border-slate-200 rounded-lg bg-slate-50 text-slate-600"
                  >
                    {SUPPORTED_CURRENCIES.map((c) => (
                      <option key={c.code} value={c.code}>{getCurrencyName(c.code)} ({c.code})</option>
                    ))}
                  </select>
                </div>
              </div>

              {branchCurrencyLoaded && currencyCode !== 'USD' && (
                <div>
                  <ExchangeRateField
                    currencyCode={currencyCode}
                    branchDefaultCurrency={branchDefaultCurrency}
                    storedRate={storedRate}
                    manual={effectiveManualRate}
                    noConversionWhenOff
                    onManualChange={setManualRate}
                    value={exchangeRateToUsd}
                    onValueChange={setExchangeRateToUsd}
                    inputClassName="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono"
                  />
                  {amount && effectiveManualRate && (
                    <p className="text-xs text-slate-500 mt-1">
                      {t('approxUsd', { value: round2(convertToUsd(Number(amount) || 0, resolveExchangeRate({ currencyCode, manual: effectiveManualRate, manualValue: exchangeRateToUsd, storedRate, normalize: normalizeExchangeRate }) || 1)).toFixed(2) })}
                    </p>
                  )}
                </div>
              )}

              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">{t('beneficiaryLabel')}</label>
                <input
                  type="text"
                  placeholder={t('beneficiaryPlaceholder')}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  value={beneficiaryName}
                  onChange={(e) => setBeneficiaryName(e.target.value)}
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">{t('descriptionLabel')}</label>
                <input
                  required
                  type="text"
                  placeholder={t('descriptionPlaceholder')}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">{t('notesLabel')}</label>
                <input
                  type="text"
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                />
              </div>

              <p className="text-xs text-slate-500 bg-slate-50 border border-slate-100 rounded-lg px-3 py-2">
                {t('saveNotice')}
              </p>
              </fieldset>

              <div className="pt-2 flex justify-end gap-3">
                <button
                  type="button"
                  disabled={saving || expenseAttempt.submitting}
                  onClick={closeModal}
                  className="px-4 py-2 border border-slate-300 text-slate-700 rounded-lg hover:bg-slate-50 disabled:opacity-50"
                >
                  {t('cancel')}
                </button>
                <button
                  type="submit"
                  disabled={!branchCurrencyLoaded || saving || expenseAttempt.fieldsLocked}
                  className="px-4 py-2 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 disabled:opacity-60 flex items-center gap-2"
                >
                  {saving && <Loader2 className="w-4 h-4 animate-spin" />}
                  {t('saveAndDeduct')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
