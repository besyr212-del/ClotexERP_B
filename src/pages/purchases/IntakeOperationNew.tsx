import { DateInput } from '../../components/common/DateInput';
import { SmartPartySearch } from '../../components/SmartPartySearch';
import React, { useEffect, useMemo, useState } from 'react';
import { fmtDate } from '../../lib/dateFormat';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Loader2, Settings } from 'lucide-react';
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

const ACTION_TYPES: { value: IntakeActionType; labelKey: string }[] = [
  // «مصنعية» مخفي من هنا: يتشابه مع «استلام من مصنعية خارجية» (نفس المهام)، وبقي الخادم يدعمه.
  { value: 'STOCK', labelKey: 'actionStock' },
  { value: 'RETURN', labelKey: 'actionReturn' },
  { value: 'PURCHASE', labelKey: 'actionPurchase' },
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
  const [receivingManufacturing, setReceivingManufacturing] = useState(initialMode === 'external' || initialMode === 'external-legacy');

  const [supplierId, setSupplierId] = useState('');
  const [supplierSearch, setSupplierSearch] = useState('');
  const [warehouseId, setWarehouseId] = useState('');
  const [actionType, setActionType] = useState<IntakeActionType>('STOCK');
  const [customerId, setCustomerId] = useState('');
  const [customerSearch, setCustomerSearch] = useState('');
  const [returnSource, setReturnSource] = useState<'invoice' | 'external'>('invoice');
  const [salesInvoiceId, setSalesInvoiceId] = useState('');
  const [externalInvoiceNo, setExternalInvoiceNo] = useState('');
  const [movementDate, setMovementDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [eligibleInvoices, setEligibleInvoices] = useState<EligibleSalesInvoice[]>([]);
  useEffect(() => {
    setSalesInvoiceId('');
    setEligibleInvoices([]);
    if (actionType !== 'RETURN' || !customerId) return;
    let live = true;
    void listEligibleSalesInvoices({ customerId, pageSize: 200 })
      .then((r) => { if (live) setEligibleInvoices(r.data.filter((x) => x.eligible)); })
      .catch(() => { if (live) setEligibleInvoices([]); });
    return () => { live = false; };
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
    // كل نداء معزول بمحاولته الخاصة — فشل أحدها (مثال: المستودعات) لم يعد
    // يُفرغ قائمة "نوع التجهيز" الأخرى معه بسبب Promise.all المشترك سابقاً.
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

  // عام لكل الموردين — الفحص الدقيق (هل هو جهة تجهيز فعلاً عند اختيار
  // مصنعية) يبقى على الخادم عند الحفظ.
  const filteredCustomers = useMemo(() => {
    const q = customerSearch.trim().toLocaleLowerCase();
    // يبقى العميل المختار ظاهراً دائماً حتى لا يختفي أثناء الكتابة
    return !q ? customers : customers.filter((c) => c.id === customerId || c.name.toLocaleLowerCase().includes(q) || String((c as { phone?: string | null }).phone ?? '').includes(q));
  }, [customers, customerSearch, customerId]);
  const filteredSuppliers = useMemo(() => {
    const q = supplierSearch.trim().toLocaleLowerCase();
    if (!q) return suppliers;
    return suppliers.filter((s) => s.name.toLocaleLowerCase().includes(q));
  }, [suppliers, supplierSearch]);

  const submit = async () => {
    // "مرتجع": الجهة الفعلية عميل لا مورّد — المورّد غير مطلوب بهذه الحالة.
    if (actionType !== 'RETURN' && !supplierId) {
      showToast({ type: 'warning', message: t('requiredFields') });
      return;
    }
    if (!warehouseId) {
      showToast({ type: 'warning', message: t('requiredFields') });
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
      <div className="p-4 max-w-4xl mx-auto space-y-4" dir={lifecycleI18n.dir()}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-lg font-black text-slate-900">استلام من مصنعية خارجية — البوابة الموحدة</h2>
            <p className="text-xs text-slate-500">اختر نوع الاستلام: على مهمة مرسلة مسجّلة بالنظام (EJ...) أو دفعة من البرنامج القديم بدون إرسال مسجل.</p>
          </div>
          <button type="button" onClick={() => setReceivingManufacturing(false)} className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-bold text-slate-700 hover:bg-slate-50">{lifecycleT('lifecycle.backToAction')}</button>
        </div>
        <div className="grid sm:grid-cols-2 gap-3">
          <div className={`rounded-xl border-2 p-4 space-y-1 ${initialMode !== 'external-legacy' ? 'border-emerald-500 bg-emerald-50/40' : 'border-slate-200 bg-white'}`}>
            <div className="font-black text-slate-900">أ) استلام على مهمة مرسلة (EJ...)</div>
            <p className="text-xs text-slate-600">للمهام المسجلة والمؤكدة داخل النظام — بالطول (م) أو بالوزن (كغ).</p>
          </div>
          <button
            type="button"
            data-testid="intake-legacy-mfg-option"
            onClick={() => navigate('/purchases/external-legacy-receipt')}
            className={`text-right rounded-xl border-2 p-4 space-y-1 transition hover:border-indigo-500 hover:bg-indigo-50/40 ${initialMode === 'external-legacy' ? 'border-indigo-600 bg-indigo-50' : 'border-slate-200 bg-white'}`}
          >
            <div className="font-black text-indigo-900">ب) استلام مصنعية من البرنامج القديم (بدون إرسال مسجل)</div>
            <p className="text-xs text-slate-600">تدخل الأتواب للمخزون كأتواب مملوكة وتُجهَّز لتسعير الأجرة فقط في مركز الفوترة الموحد (XI...) دون احتساب ثمن قماش كشراء.</p>
            <span className="inline-block pt-1 text-xs font-bold text-indigo-700">فتح شاشة الاستلام القديم ←</span>
          </button>
        </div>
        <ExternalManufacturingLookup />
      </div>
    );
  }

  if (loading) {
    return (
      <div className="p-8 flex items-center justify-center text-slate-500">
        <Loader2 className="w-5 h-5 animate-spin ml-2" />
        {t('loading')}
      </div>
    );
  }

  return (
    <div className="p-4 max-w-2xl mx-auto space-y-4" dir={lifecycleI18n.dir()}>
      <div>
        <h2 className="text-lg font-black text-slate-900">{t('title')}</h2>
        <p className="text-sm text-slate-500">{t('subtitle')}</p>
      </div>

      <div className="bg-white rounded-xl border border-slate-200 p-5 space-y-4">
        <label className="space-y-1 block">
          <span className="text-xs font-bold text-slate-600">تاريخ الحركة</span>
          <DateInput value={movementDate} max={new Date().toISOString().slice(0, 10)} onChange={(e) => setMovementDate(e.target.value)} className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm" />
        </label>
        {actionType === 'RETURN' ? (
          <p className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-500">
            {t('supplierNotApplicableForReturn')}
          </p>
        ) : (
          <label className="space-y-1 block">
            <span className="text-xs font-bold text-slate-600">{t('supplierLabel')}</span>
            <SmartPartySearch options={filteredSuppliers} selectedId={supplierId} onSelect={(id: string) => { setSupplierId(id); }} placeholder={t('chooseSupplier')} className="min-w-[180px]" />
            {suppliers.length === 0 && (
              <p className="text-xs text-amber-700">{t('noSuppliersAtAll')}</p>
            )}
          </label>
        )}

        <label className="space-y-1 block">
          <span className="text-xs font-bold text-slate-600">{t('warehouseLabel')}</span>
          <select
            value={warehouseId}
            onChange={(e) => setWarehouseId(e.target.value)}
            className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm"
          >
            <option value="">{t('chooseWarehouse')}</option>
            {warehouses.map((w) => (
              <option key={w.id} value={w.id}>{w.name}</option>
            ))}
          </select>
        </label>

        <label className="space-y-1 block">
          <span className="text-xs font-bold text-slate-600">{t('orderNoLabel')}</span>
          <input
            value={t('orderNoAutoHint')}
            disabled
            className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-500"
          />
        </label>

        <label className="space-y-1 block">
          <span className="text-xs font-bold text-slate-600">{t('actionTypeLabel')}</span>
          <div className="grid grid-cols-2 gap-2">
            <button type="button" onClick={() => setReceivingManufacturing(true)} className="rounded-lg border px-3 py-2 text-sm font-bold border-emerald-500 text-emerald-800">{lifecycleT('lifecycle.receive')}</button>
            {ACTION_TYPES.map((opt) => (
              <button
                key={opt.value}
                type="button"
                onClick={() => setActionType(opt.value)}
                className={`rounded-lg border px-3 py-2 text-sm font-bold ${
                  actionType === opt.value
                    ? 'border-indigo-500 bg-indigo-50 text-indigo-700'
                    : 'border-slate-200 text-slate-600 hover:bg-slate-50'
                }`}
              >
                {t(opt.labelKey)}
              </button>
            ))}
          </div>
        </label>

        {actionType === 'RETURN' && (
          <label className="space-y-1 block">
            <span className="text-xs font-bold text-slate-600">{t('customerLabel')}</span>
            <SmartPartySearch options={filteredCustomers} selectedId={customerId} onSelect={(id: string) => { setCustomerId(id); }} placeholder={t('chooseCustomer')} className="min-w-[180px]" />
          </label>
        )}

        {actionType === 'RETURN' && customerId && (
          <div className="space-y-2 rounded-lg border border-slate-200 p-3">
            <span className="text-xs font-bold text-slate-600">{t('returnSourceLabel')}</span>
            <div className="flex gap-2">
              {(['invoice', 'external'] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setReturnSource(k)}
                  className={`flex-1 rounded-lg border px-3 py-2 text-sm font-bold ${returnSource === k ? 'border-indigo-500 bg-indigo-50 text-indigo-700' : 'border-slate-200 text-slate-600'}`}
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
                  className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm font-mono"
                >
                  <option value="">{t('chooseOriginalInvoice')}</option>
                  {eligibleInvoices.map((o) => (
                    <option key={o.id} value={o.id}>{o.invoice_no} — {fmtDate(o.invoice_date)} — {o.total_amount} {o.currency_code}</option>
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
                  className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm"
                />
                <p className="text-xs text-slate-500">{t('returnSourceExternalHint')}</p>
              </>
            )}
          </div>
        )}

        {actionType === 'PROCESSING' && (
          <>
            <label className="space-y-1 block">
              <span className="text-xs font-bold text-slate-600">{t('fabricStageLabel')}</span>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setFabricStage('RAW')}
                  className={`flex-1 rounded-lg border px-3 py-2 text-sm font-bold ${
                    fabricStage === 'RAW' ? 'border-indigo-500 bg-indigo-50 text-indigo-700' : 'border-slate-200 text-slate-600'
                  }`}
                >
                  {t('stageRaw')}
                </button>
                <button
                  type="button"
                  onClick={() => setFabricStage('FINISHED')}
                  className={`flex-1 rounded-lg border px-3 py-2 text-sm font-bold ${
                    fabricStage === 'FINISHED' ? 'border-indigo-500 bg-indigo-50 text-indigo-700' : 'border-slate-200 text-slate-600'
                  }`}
                >
                  {t('stageFinished')}
                </button>
              </div>
            </label>
            <label className="space-y-1 block">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-slate-600">{t('preparationTypeLabel')}</span>
                <button
                  type="button"
                  onClick={() => setPrepManageOpen(true)}
                  className="text-slate-400 hover:text-emerald-600"
                  title={t('managePrepTypes')}
                >
                  <Settings className="w-4 h-4" />
                </button>
              </div>
              <select
                value={preparationTypeId}
                onChange={(e) => setPreparationTypeId(e.target.value)}
                className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm"
              >
                <option value="">{t('choosePrepType')}</option>
                {prepTypes.filter((p) => p.is_active).map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            </label>
          </>
        )}

        <div className="flex justify-end gap-2 pt-2 border-t border-slate-200">
          <button
            type="button"
            disabled={saving}
            onClick={() => void submit()}
            className="rounded-lg bg-indigo-600 px-5 py-2.5 text-sm font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
          >
            {saving ? t('saving') : t('continueButton')}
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
