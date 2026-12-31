import { DateInput } from '../../components/common/DateInput';
import { SmartPartySearch } from '../../components/SmartPartySearch';
import React, { useEffect, useMemo, useState } from 'react';
import { fmtDate } from '../../lib/dateFormat';
import { todayYmd } from '../../lib/businessDate';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  ClipboardList,
  Factory,
  Loader2,
  PackagePlus,
  RotateCcw,
  Settings,
  ShoppingBag,
} from 'lucide-react';
import { pickList, useFreshPickLists } from '../../lib/pickLists';
import { listSuppliers, type ApiSupplier } from '../../lib/api/suppliersApi';
import { listWarehouses, type ApiWarehouse } from '../../lib/api/warehousesApi';
import { listCustomers, type ApiCustomer } from '../../lib/api/customersApi';
import { listEligibleSalesInvoices, type EligibleSalesInvoice } from '../../lib/api/returnsApi';
import { listPreparationTypes, type PreparationType } from '../../lib/api/externalJobsApi';
import { createIntakeOperation, type IntakeActionType } from '../../lib/api/intakeOperationsApi';
import { ApiRequestError } from '../../lib/api/client';
import { useToast } from '../../components/NonBlockingToast';
import { PreparationTypesModal } from '../../components/purchases/PreparationTypesModal';
import { ExternalManufacturingLookup } from '../../components/purchases/ExternalManufacturingLookup';

type PortalCardKey = 'STOCK' | 'PURCHASE' | 'RETURN' | 'MFG';

const PORTAL_CARDS: {
  key: PortalCardKey;
  title: string;
  subtitle: string;
  icon: React.FC<{ className?: string }>;
  testId: string;
}[] = [
  {
    key: 'STOCK',
    title: 'مخزون',
    subtitle: 'رصيد أول مدة أو إدخال مباشر إلى المستودع',
    icon: PackagePlus,
    testId: 'intake-card-stock',
  },
  {
    key: 'PURCHASE',
    title: 'شراء',
    subtitle: 'استلام قماش من مورد مع تثبيت مسودة فاتورة',
    icon: ShoppingBag,
    testId: 'intake-card-purchase',
  },
  {
    key: 'RETURN',
    title: 'مرتجع',
    subtitle: 'إرجاع أتواب من عميل وربطها بالفاتورة الأصلية',
    icon: RotateCcw,
    testId: 'intake-card-return',
  },
  {
    key: 'MFG',
    title: 'مصنعية',
    subtitle: 'استلام دفعة مصنعية خارجية (EJ أو قديم)',
    icon: Factory,
    testId: 'intake-card-mfg',
  },
];

export const IntakeOperationNew: React.FC = () => {
  const { t: lifecycleT, i18n: lifecycleI18n } = useTranslation('externalJobs');
  const { t } = useTranslation('intakeOperations');
  const { showToast } = useToast();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const initialMode = searchParams.get('mode');
  const forwardedJobId = searchParams.get('externalJobId');
  useEffect(() => {
    if (forwardedJobId) {
      navigate(`/inventory/create?externalJobId=${encodeURIComponent(forwardedJobId)}`, { replace: true });
    }
  }, [forwardedJobId, navigate]);

  const [suppliers, setSuppliers] = useState<ApiSupplier[]>([]);
  const [warehouses, setWarehouses] = useState<ApiWarehouse[]>([]);
  const [customers, setCustomers] = useState<ApiCustomer[]>([]);
  const [prepTypes, setPrepTypes] = useState<PreparationType[]>([]);
  const [prepManageOpen, setPrepManageOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [receivingManufacturing, setReceivingManufacturing] = useState(
    initialMode === 'external' || initialMode === 'external-legacy',
  );

  const [supplierId, setSupplierId] = useState('');
  const [supplierSearch] = useState('');
  const [warehouseId, setWarehouseId] = useState('');
  const [actionType, setActionType] = useState<IntakeActionType>('STOCK');
  const [customerId, setCustomerId] = useState('');
  const [customerSearch] = useState('');
  const [returnSource, setReturnSource] = useState<'invoice' | 'external'>('invoice');
  const [salesInvoiceId, setSalesInvoiceId] = useState('');
  const [externalInvoiceNo, setExternalInvoiceNo] = useState('');
  const [movementDate, setMovementDate] = useState(() => todayYmd());
  const [dateError, setDateError] = useState('');
  const [eligibleInvoices, setEligibleInvoices] = useState<EligibleSalesInvoice[]>([]);
  useEffect(() => {
    setSalesInvoiceId('');
    setEligibleInvoices([]);
    if (actionType !== 'RETURN' || !customerId) return;
    let live = true;
    void listEligibleSalesInvoices({ customerId, pageSize: 200 })
      .then((r) => {
        if (live) setEligibleInvoices(r.data.filter((x) => x.eligible));
      })
      .catch(() => {
        if (live) setEligibleInvoices([]);
      });
    return () => {
      live = false;
    };
  }, [actionType, customerId]);
  const [fabricStage, setFabricStage] = useState<'RAW' | 'FINISHED' | ''>('');
  const [preparationTypeId, setPreparationTypeId] = useState('');

  const loadPrepTypes = async () => {
    try {
      const prepRes = await listPreparationTypes();
      setPrepTypes(prepRes.data);
    } catch {
      setPrepTypes([]);
    }
  };

  const load = async () => {
    setLoading(true);
    const results = await Promise.allSettled([
      listSuppliers({ status: 'active', pageSize: 500 }),
      listWarehouses({ status: 'active' }),
      listCustomers({ status: 'active', pageSize: 500 }),
      listPreparationTypes(),
    ]);
    const [supRes, whRes, custRes, prepRes] = results;
    if (supRes.status === 'fulfilled') setSuppliers(supRes.value.data);
    if (whRes.status === 'fulfilled') setWarehouses(whRes.value);
    if (custRes.status === 'fulfilled') setCustomers(custRes.value.data);
    if (prepRes.status === 'fulfilled') setPrepTypes(prepRes.value.data);
    const firstFailure = results.find((r) => r.status === 'rejected') as PromiseRejectedResult | undefined;
    if (firstFailure) {
      const e = firstFailure.reason;
      showToast({ type: 'error', message: e instanceof ApiRequestError ? e.message : t('loadFailed') });
    }
    setLoading(false);
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useFreshPickLists(['inventory', 'customers', 'suppliers'], [
    pickList({ rows: suppliers, load: async () => (await listSuppliers({ status: 'active', pageSize: 500 })).data, apply: setSuppliers, selected: [supplierId] }),
    pickList({ rows: warehouses, load: () => listWarehouses({ status: 'active' }), apply: setWarehouses, selected: [warehouseId] }),
    pickList({ rows: customers, load: async () => (await listCustomers({ status: 'active', pageSize: 500 })).data, apply: setCustomers, selected: [customerId] }),
  ]);

  const filteredCustomers = useMemo(() => {
    const q = customerSearch.trim().toLocaleLowerCase();
    return !q
      ? customers
      : customers.filter(
          (c) =>
            c.id === customerId ||
            c.name.toLocaleLowerCase().includes(q) ||
            String((c as { phone?: string | null }).phone ?? '').includes(q),
        );
  }, [customers, customerSearch, customerId]);

  const filteredSuppliers = useMemo(() => {
    const q = supplierSearch.trim().toLocaleLowerCase();
    if (!q) return suppliers;
    return suppliers.filter((s) => s.name.toLocaleLowerCase().includes(q));
  }, [suppliers, supplierSearch]);

  const submit = async () => {
    const missing = [
      ...(actionType !== 'RETURN' && !supplierId ? [t('supplierLabel')] : []),
      ...(!warehouseId ? [t('warehouseLabel')] : []),
    ];
    if (missing.length) {
      showToast({ type: 'warning', message: t('requiredFields', { fields: new Intl.ListFormat(lifecycleI18n.language).format(missing) }) });
      return;
    }
    if (actionType === 'RETURN' && !customerId) {
      showToast({ type: 'warning', message: t('customerRequiredForReturn') });
      return;
    }
    if (actionType === 'RETURN' && returnSource === 'invoice' && !salesInvoiceId) {
      showToast({ type: 'warning', message: t('returnInvoiceRequired') });
      return;
    }
    if (actionType === 'PROCESSING' && (!fabricStage || !preparationTypeId)) {
      showToast({ type: 'warning', message: t('processingFieldsRequired') });
      return;
    }
    if (dateError || (movementDate && movementDate > todayYmd())) {
      showToast({ type: 'error', message: dateError || 'لا يمكن اختيار تاريخ مستقبلي' });
      return;
    }
    setSaving(true);
    try {
      const op = await createIntakeOperation({
        supplierId: actionType === 'RETURN' ? null : supplierId,
        warehouseId,
        actionType,
        customerId: actionType === 'RETURN' ? customerId : null,
        fabricStage: actionType === 'PROCESSING' ? (fabricStage as 'RAW' | 'FINISHED') : null,
        preparationTypeId: actionType === 'PROCESSING' ? preparationTypeId : null,
        originalSalesInvoiceId: actionType === 'RETURN' && returnSource === 'invoice' ? salesInvoiceId : null,
        externalInvoiceNo: actionType === 'RETURN' && returnSource === 'external' ? externalInvoiceNo.trim() || null : null,
        movementDate: movementDate || null,
      });
      showToast({ type: 'success', message: t('createdSuccess', { orderNo: op.order_no }) });
      navigate(`/inventory/create?intakeOperationId=${op.id}`);
    } catch (e) {
      showToast({ type: 'error', message: e instanceof ApiRequestError ? e.message : t('createFailed') });
    } finally {
      setSaving(false);
    }
  };

  if (receivingManufacturing) {
    return (
      <div className="mx-auto max-w-4xl space-y-4 p-4" dir={lifecycleI18n.dir()} data-testid="intake-mfg-panel">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <span className="inline-flex items-center rounded-md border border-[#E5E3EB] bg-white px-2 py-0.5 font-mono text-[11px] font-bold text-[#54349A]">
                IN
              </span>
              <h2 className="text-lg font-black text-[#242333]">استلام من مصنعية خارجية — البوابة الموحدة</h2>
            </div>
            <p className="mt-1 text-xs text-slate-500">
              اختر نوع الاستلام: على مهمة مرسلة مسجّلة بالنظام (<bdi dir="ltr">EJ...</bdi>) أو دفعة من البرنامج القديم بدون إرسال مسجل.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Link
              to="/purchases/intake-operations"
              data-testid="intake-log-link"
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#E5E3EB] bg-white px-3 py-1.5 text-xs font-bold text-[#242333] hover:bg-[#F8F8FA] transition"
            >
              <ClipboardList className="h-3.5 w-3.5 text-[#54349A]" />
              <span>سجل عمليات IN</span>
            </Link>
            <button
              type="button"
              onClick={() => setReceivingManufacturing(false)}
              className="rounded-lg border border-[#E5E3EB] bg-white px-3 py-1.5 text-xs font-bold text-[#242333] hover:bg-[#F8F8FA] transition"
            >
              {lifecycleT('lifecycle.backToAction')}
            </button>
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <div
            className={`rounded-xl border p-4 space-y-1.5 transition ${
              initialMode !== 'external-legacy'
                ? 'border-[#54349A] bg-[#54349A]/[0.04] ring-1 ring-[#54349A]/20'
                : 'border-[#E5E3EB] bg-white'
            }`}
          >
            <div className="flex items-center gap-2 font-black text-[#242333] text-sm">
              <Factory className="h-4 w-4 text-[#54349A]" />
              <span>أ) استلام على مهمة مرسلة (<bdi dir="ltr">EJ...</bdi>)</span>
            </div>
            <p className="text-xs text-slate-600 leading-relaxed">
              للمهام المسجلة والمؤكدة داخل النظام — بالطول (م) أو بالوزن (كغ) مع إبقاء الوزن الفعلي وGSM مستقلين.
            </p>
          </div>
          <button
            type="button"
            data-testid="intake-legacy-mfg-option"
            onClick={() => navigate('/purchases/external-legacy-receipt')}
            className={`text-right rounded-xl border p-4 space-y-1.5 transition hover:border-[#54349A] hover:bg-[#54349A]/[0.03] ${
              initialMode === 'external-legacy'
                ? 'border-[#54349A] bg-[#54349A]/[0.05] ring-1 ring-[#54349A]/20'
                : 'border-[#E5E3EB] bg-white'
            }`}
          >
            <div className="font-black text-[#242333] text-sm">
              ب) استلام مصنعية من البرنامج القديم (بدون إرسال مسجل)
            </div>
            <p className="text-xs text-slate-600 leading-relaxed">
              تدخل الأتواب للمخزون كأتواب مملوكة وتُجهَّز لتسعير الأجرة فقط في مركز الفوترة الموحد (<bdi dir="ltr">XI...</bdi>) دون احتساب ثمن قماش كشراء.
            </p>
            <span className="inline-flex items-center gap-1 pt-1 text-xs font-bold text-[#54349A]">
              <span>فتح شاشة الاستلام القديم</span>
              <ArrowLeft className="h-3.5 w-3.5" />
            </span>
          </button>
        </div>

        <ExternalManufacturingLookup />
      </div>
    );
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center p-10 text-sm text-slate-500">
        <Loader2 className="ml-2 h-5 w-5 animate-spin text-[#54349A]" />
        {t('loading')}
      </div>
    );
  }

  return (
    <div
      className="mx-auto max-w-4xl space-y-5 p-3 sm:p-5"
      dir={lifecycleI18n.dir()}
      data-testid="intake-portal-page"
    >
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-xl font-black text-[#242333]">{t('title')}</h1>
            <span className="inline-flex items-center gap-1 rounded-md border border-[#E5E3EB] bg-white px-2.5 py-0.5 text-[11px] font-bold text-[#54349A] tabular-nums">
              <span>رقم العملية: يُولَّد تلقائياً</span>
              <span dir="ltr" className="font-mono">IN…</span>
            </span>
          </div>
          <p className="mt-1 text-xs sm:text-sm text-slate-500">
            البوابة الرسمية الوحيدة لإدخال الأتواب — ثبّت نوع العملية والجهة والمستودع قبل الدخول لشاشة الإدخال.
          </p>
        </div>

        <Link
          to="/purchases/intake-operations"
          data-testid="intake-log-link"
          className="inline-flex items-center gap-1.5 rounded-lg border border-[#E5E3EB] bg-white px-3.5 py-2 text-xs sm:text-sm font-bold text-[#242333] hover:bg-[#F8F8FA] transition shadow-xs"
        >
          <ClipboardList className="h-4 w-4 text-[#54349A]" />
          <span>سجل عمليات IN</span>
        </Link>
      </div>

      {/* 4 Clear Portal Cards */}
      <div
        className="grid grid-cols-2 lg:grid-cols-4 gap-3"
        role="radiogroup"
        aria-label={t('actionTypeLabel')}
        data-testid="intake-portal-cards"
      >
        {PORTAL_CARDS.map((card) => {
          const Icon = card.icon;
          const isSelected = card.key !== 'MFG' && actionType === card.key;
          return (
            <button
              key={card.key}
              type="button"
              data-testid={card.testId}
              role={card.key === 'MFG' ? 'button' : 'radio'}
              aria-checked={card.key === 'MFG' ? undefined : isSelected}
              onClick={() => {
                if (card.key === 'MFG') {
                  setReceivingManufacturing(true);
                } else {
                  setActionType(card.key);
                }
              }}
              className={`group flex flex-col items-start rounded-xl border p-4 text-right transition ${
                isSelected
                  ? 'border-[#54349A] bg-[#54349A]/[0.05] ring-1 ring-[#54349A]/25 shadow-xs'
                  : 'border-[#E5E3EB] bg-white hover:border-[#54349A]/50 hover:bg-[#F8F8FA]'
              }`}
            >
              <div className="flex w-full items-center justify-between gap-2 mb-2.5">
                <span
                  className={`inline-flex h-9 w-9 items-center justify-center rounded-lg border transition ${
                    isSelected
                      ? 'border-[#54349A] bg-[#54349A] text-white'
                      : 'border-[#E5E3EB] bg-[#F8F8FA] text-[#54349A] group-hover:border-[#54349A]/30'
                  }`}
                >
                  <Icon className="h-4.5 w-4.5" />
                </span>
                {isSelected && (
                  <span className="rounded-md bg-[#54349A]/10 px-2 py-0.5 text-[10px] font-bold text-[#54349A]">
                    مختار
                  </span>
                )}
                {card.key === 'MFG' && (
                  <ArrowLeft className="h-4 w-4 text-slate-400 group-hover:text-[#54349A] transition" />
                )}
              </div>
              <span className="text-sm font-black text-[#242333]">{card.title}</span>
              <span className="mt-1 text-[11px] leading-relaxed text-slate-500">{card.subtitle}</span>
            </button>
          );
        })}
      </div>

      {/* Pinned Context Form */}
      <div className="rounded-xl border border-[#E5E3EB] bg-white p-4 sm:p-6 shadow-xs space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E5E3EB] pb-3">
          <div>
            <h2 className="text-sm font-black text-[#242333]">
              تثبيت بيانات عملية الإدخال ({PORTAL_CARDS.find((c) => c.key === actionType)?.title ?? t('actionStock')})
            </h2>
            <p className="text-[11px] text-slate-500">
              تُثبَّت الجهة والمستودع ونوع العملية وتاريخ الحركة أعلى شاشة إدخال الأتواب ولا تتغير أثناء الإدخال.
            </p>
          </div>
          <span className="text-[11px] font-medium text-slate-500">
            وحدة البيع (م أو كغ) مستقلة عن الوزن الفعلي وGSM
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <label className="block space-y-1.5">
            <span className="text-xs font-bold text-[#242333]">تاريخ الحركة</span>
            <DateInput
              value={movementDate}
              max={todayYmd()}
              onChange={(e) => setMovementDate(e.target.value)}
              onValidityChange={(info) => {
                if (info.reason === 'above_max') setDateError('لا يمكن اختيار تاريخ مستقبلي');
                else if (info.invalid) setDateError('تاريخ غير صالح');
                else setDateError('');
              }}
              className="w-full rounded-lg border border-[#E5E3EB] bg-white px-3 py-2 text-sm text-[#242333] focus:border-[#54349A] focus:outline-none focus:ring-2 focus:ring-[#54349A]/15"
            />
            {dateError && (
              <p className="text-xs font-bold text-rose-600" role="alert" data-testid="intake-date-error">
                {dateError}
              </p>
            )}
          </label>

          <label className="block space-y-1.5">
            <span className="text-xs font-bold text-[#242333]">{t('warehouseLabel')}</span>
            <select
              value={warehouseId}
              onChange={(e) => setWarehouseId(e.target.value)}
              className="w-full rounded-lg border border-[#E5E3EB] bg-white px-3 py-2 text-sm text-[#242333] focus:border-[#54349A] focus:outline-none focus:ring-2 focus:ring-[#54349A]/15"
            >
              <option value="">{t('chooseWarehouse')}</option>
              {warehouses.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
          </label>
        </div>

        {actionType === 'RETURN' ? (
          <div className="space-y-3">
            <label className="block space-y-1.5">
              <span className="text-xs font-bold text-[#242333]">{t('customerLabel')}</span>
              <SmartPartySearch
                options={filteredCustomers}
                selectedId={customerId}
                onSelect={(id: string) => {
                  setCustomerId(id);
                }}
                placeholder={t('chooseCustomer')}
                className="min-w-[180px]"
              />
            </label>
            <p className="rounded-lg border border-[#E5E3EB] bg-[#F8F8FA] px-3 py-2 text-xs text-slate-600">
              {t('supplierNotApplicableForReturn')}
            </p>
          </div>
        ) : (
          <label className="block space-y-1.5">
            <span className="text-xs font-bold text-[#242333]">{t('supplierLabel')}</span>
            <SmartPartySearch
              options={filteredSuppliers}
              selectedId={supplierId}
              onSelect={(id: string) => {
                setSupplierId(id);
              }}
              placeholder={t('chooseSupplier')}
              className="min-w-[180px]"
            />
            {suppliers.length === 0 && (
              <p className="text-xs text-amber-700">{t('noSuppliersAtAll')}</p>
            )}
          </label>
        )}

        {actionType === 'RETURN' && customerId && (
          <div className="space-y-2.5 rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] p-3.5">
            <span className="text-xs font-bold text-[#242333]">{t('returnSourceLabel')}</span>
            <div className="grid grid-cols-2 gap-2">
              {(['invoice', 'external'] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setReturnSource(k)}
                  className={`rounded-lg border px-3 py-2 text-xs sm:text-sm font-bold transition ${
                    returnSource === k
                      ? 'border-[#54349A] bg-white text-[#54349A] ring-1 ring-[#54349A]/20'
                      : 'border-[#E5E3EB] bg-white text-slate-600 hover:bg-slate-50'
                  }`}
                >
                  {t(k === 'invoice' ? 'returnSourceInvoice' : 'returnSourceExternal')}
                </button>
              ))}
            </div>
            {returnSource === 'invoice' ? (
              <>
                <select
                  value={salesInvoiceId}
                  onChange={(e) => setSalesInvoiceId(e.target.value)}
                  className="w-full rounded-lg border border-[#E5E3EB] bg-white px-3 py-2 text-sm font-mono tabular-nums focus:border-[#54349A] focus:outline-none focus:ring-2 focus:ring-[#54349A]/15"
                >
                  <option value="">{t('chooseOriginalInvoice')}</option>
                  {eligibleInvoices.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.invoice_no} — {fmtDate(o.invoice_date)}{o.money_hidden ? '' : ` — ${o.total_amount} ${o.currency_code}`}
                    </option>
                  ))}
                </select>
                {!eligibleInvoices.length && <p className="text-xs text-slate-500">{t('noEligibleInvoices')}</p>}
                <p className="text-xs text-slate-500">{t('returnSourceInvoiceHint')}</p>
              </>
            ) : (
              <>
                <input
                  value={externalInvoiceNo}
                  onChange={(e) => setExternalInvoiceNo(e.target.value)}
                  placeholder={t('externalInvoicePlaceholder')}
                  className="w-full rounded-lg border border-[#E5E3EB] bg-white px-3 py-2 text-sm focus:border-[#54349A] focus:outline-none focus:ring-2 focus:ring-[#54349A]/15"
                />
                <p className="text-xs text-slate-500">{t('returnSourceExternalHint')}</p>
              </>
            )}
          </div>
        )}

        {actionType === 'PROCESSING' && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <label className="block space-y-1.5">
              <span className="text-xs font-bold text-[#242333]">{t('fabricStageLabel')}</span>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setFabricStage('RAW')}
                  className={`flex-1 rounded-lg border px-3 py-2 text-sm font-bold ${
                    fabricStage === 'RAW'
                      ? 'border-[#54349A] bg-[#54349A]/[0.06] text-[#54349A]'
                      : 'border-[#E5E3EB] text-slate-600'
                  }`}
                >
                  {t('stageRaw')}
                </button>
                <button
                  type="button"
                  onClick={() => setFabricStage('FINISHED')}
                  className={`flex-1 rounded-lg border px-3 py-2 text-sm font-bold ${
                    fabricStage === 'FINISHED'
                      ? 'border-[#54349A] bg-[#54349A]/[0.06] text-[#54349A]'
                      : 'border-[#E5E3EB] text-slate-600'
                  }`}
                >
                  {t('stageFinished')}
                </button>
              </div>
            </label>
            <label className="block space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-[#242333]">{t('preparationTypeLabel')}</span>
                <button
                  type="button"
                  onClick={() => setPrepManageOpen(true)}
                  className="text-slate-400 hover:text-[#54349A]"
                  title={t('managePrepTypes')}
                >
                  <Settings className="h-4 w-4" />
                </button>
              </div>
              <select
                value={preparationTypeId}
                onChange={(e) => setPreparationTypeId(e.target.value)}
                className="w-full rounded-lg border border-[#E5E3EB] bg-white px-3 py-2 text-sm focus:border-[#54349A] focus:outline-none focus:ring-2 focus:ring-[#54349A]/15"
              >
                <option value="">{t('choosePrepType')}</option>
                {prepTypes
                  .filter((p) => p.is_active)
                  .map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
              </select>
            </label>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#E5E3EB] pt-4">
          <p className="text-[11px] text-slate-500">
            يتم حفظ جميع العمليات غير المنتهية تلقائياً في{' '}
            <Link to="/purchases/intake-operations" className="font-bold text-[#54349A] hover:underline">
              سجل عمليات IN
            </Link>{' '}
            بدلاً من مسودات المتصفح.
          </p>
          <button
            type="button"
            disabled={saving || Boolean(dateError)}
            onClick={() => void submit()}
            data-testid="intake-submit-btn"
            className="inline-flex w-full sm:w-auto items-center justify-center gap-2 rounded-lg bg-[#54349A] px-6 py-2.5 text-sm font-bold text-white shadow-xs transition hover:bg-[#462983] disabled:opacity-50"
          >
            {saving && <Loader2 className="h-4 w-4 animate-spin" />}
            <span>{saving ? t('saving') : 'متابعة إلى إدخال الأتواب'}</span>
          </button>
        </div>
      </div>

      {prepManageOpen && (
        <PreparationTypesModal
          types={prepTypes}
          onClose={() => setPrepManageOpen(false)}
          onChanged={() => void loadPrepTypes()}
        />
      )}
    </div>
  );
};

export default IntakeOperationNew;
