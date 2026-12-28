import { apiFetch } from './client';

export type PricingUnit = 'METER' | 'KG' | 'ROLL' | 'FIXED';
export type BillingBasis = 'SENT' | 'RECEIVED' | 'ACCEPTED' | 'AGREED';
export const UNIT_LABEL: Record<PricingUnit, string> = { METER: 'متر', KG: 'كيلو', ROLL: 'توب', FIXED: 'مبلغ ثابت' };
/** وحدات سعر المورد: «السن» = سعر السن × عدد السن (يُحدَّد لكل إرسالية وخامة) = مصنعية المتر. */
export type PriceUnit = PricingUnit | 'TOOTH';
export const PRICE_UNIT_LABEL: Record<PriceUnit, string> = { ...UNIT_LABEL, TOOTH: 'سن (سعر السن × عدد السن)' };
export const BASIS_LABEL: Record<BillingBasis, string> = { SENT: 'الكمية المرسلة', RECEIVED: 'الكمية المستلمة', ACCEPTED: 'الكمية المقبولة', AGREED: 'الكمية المتفق عليها' };

export type MaterialDomain = 'FABRIC' | 'YARN' | 'BOTH';
export const DOMAIN_LABEL: Record<MaterialDomain, string> = { FABRIC: 'أقمشة', YARN: 'خيوط', BOTH: 'أقمشة وخيوط' };
export interface SupplierCategory { id: string; name: string; is_active: boolean; sort_order: number; domain: MaterialDomain }
export interface SupplierServiceLink { service_id: string; name: string; code: string | null; domain: MaterialDomain; catalog_active: boolean; linked_active: boolean }
export interface SupplierFile {
  supplier: { id: string; name: string; is_processing_party: boolean }; categoryIds: string[]; categories: SupplierCategory[]; services: SupplierServiceLink[]; canManage: boolean; canPrice: boolean;
}
export interface PriceRow { id: string; service_id: string; service_name: string; fabric_item_id: string | null; item_name: string | null; item_code: string | null; unit_price: number; currency_code: string; pricing_unit: PricingUnit; billing_basis: BillingBasis; effective_from: string; notes: string | null; by: string | null }
export interface CatalogService { id: string; name: string; code: string | null; description: string | null; is_active: boolean; sort_order: number; default_waste_pct: string | null; domain: MaterialDomain }

export interface BillingLine {
  id: string; status: 'PENDING' | 'PRICED' | 'INVOICED' | 'EXCLUDED'; supplier_id: string; supplier_name: string; job_id: string; job_no: string; job_kind: string; legacy_dispatch_no: string | null; legacy_billing_status: string | null; legacy_billing_note: string | null;
  supplier_paper_no: string | null; received_at: string | null; /** تاريخ مستند الاستلام: المقترح لفاتورة المورد. */ receipt_date?: string | null; service_name: string; item_name: string | null; item_code: string | null; pricing_unit: PricingUnit; billing_basis: BillingBasis; rolls: number;
  sent_qty: number | null; received_qty: number; accepted_qty: number; defective_qty: number; billable_qty: number; override_reason: string | null; suggested_price: number | null; last_price?: { price: number; currency: string; unit: string; date: string; invoiceNo: string | null; itemName: string | null; sameItem: boolean } | null; suggested_currency: string | null; fabric_item_id?: string | null; tooth_count?: number | null; tooth_unit_price?: number | null;
  unit_price: number | null; currency_code: string | null; total: number | null; exclude_note: string | null; invoice_id: string | null; invoice_no: string | null; supplier_invoice_no: string | null;
  sent_date?: string | null; item_design_code?: string | null; receipt_no?: string | null; batch_id?: string | null;
  /** الخدمة عند الإرسال (null = غير معروفة — برنامج قديم أو أُضيفت عند الاستلام)، عند الاستلام، والمعتمدة محاسبياً عند الفوترة */
  sent_service_name?: string | null; sent_unknown_legacy?: boolean; received_service_name?: string; approved_service_id?: string | null; approved_service_name?: string | null;
  billed_service_catalog_id?: string | null; billed_service_name?: string; service_changed_at?: string | null; service_change_reason?: string | null; service_changed_by_name?: string | null;
  origin?: 'RECEIPT' | 'BILLING_ADDED'; scope_type?: 'DOC' | 'ITEM' | 'COLOR' | 'ROLLS'; added_reason?: string | null; added_at?: string | null;
  is_manual_service?: boolean; duplicate_confirmed?: boolean; roll_count_selected?: number | null; sold_cost_policy?: SoldCostPolicy | null;
  qty_unit?: 'M' | 'KG'; parent_invoice_id?: string | null; parent_invoice_no?: string | null;
  selected_roll_ids?: string[] | null; selected_barcodes?: string | null; selected_colors?: string | null;
}
export type SoldCostPolicy = 'EXPENSE' | 'COGS';
export type ServiceScopeType = 'DOC' | 'ITEM' | 'COLOR' | 'ROLLS';
export interface ServiceChangeLog { id: string; from_service_name: string; to_service_name: string; reason: string; changed_at: string; by: string | null }
export interface ServiceInvoiceDetail {
  invoice: ServiceInvoice & { subtotal?: number; discount_type?: 'FIXED' | 'PERCENT' | null; discount_value?: number | null; discount_amount?: number; tax_type?: 'FIXED' | 'PERCENT' | null; tax_value?: number | null; tax_amount?: number; attachments?: unknown; notes?: string | null; unlinked_reason?: string | null; revision_no?: number; parent_invoice_id?: string | null; parent_invoice_no?: string | null };
  lines: Array<{ id: string; job_id: string; job_no: string; job_kind: string; batch_id: string | null; supplier_paper_no: string | null; received_at: string | null; receipt_no: string | null; received_service_name: string | null; billed_service_name: string; service_changed: boolean; service_change_reason: string | null;
    item_name: string | null; item_design_code: string | null; pricing_unit: PricingUnit; billable_qty: number; unit_price: number; currency_code: string; total: number;
    origin?: 'RECEIPT' | 'BILLING_ADDED'; scope_type?: ServiceScopeType; added_reason?: string | null; roll_count_selected?: number | null; is_manual_service?: boolean; duplicate_confirmed?: boolean; selected_barcodes?: string | null; selected_colors?: string | null }>;
  direct: Array<{ id: string; service_name: string; description: string | null; quantity: number; pricing_unit: PricingUnit; unit_price: number; total: number }>;
}
export interface ServiceInvoice { id: string; invoice_no: string; source?: 'BILLING' | 'DIRECT'; unlinked_reason?: string | null; supplier_id: string; supplier_name: string; supplier_invoice_no: string; supplier_invoice_date: string; currency_code: string; total: number; status: 'POSTED' | 'VOIDED'; revision_no?: number; parent_invoice_id?: string | null; parent_invoice_no?: string | null; supplemental_for_job_id?: string | null; supplemental_for_batch_id?: string | null; lines: number; created_at: string }

const send = (method: 'POST' | 'PUT', body: unknown) => ({ method, body: JSON.stringify(body) });
const P = '/api/supplier-external', B = '/api/external-billing';
export const listCategories = async () => (await apiFetch<{ ok: boolean; data: SupplierCategory[] }>(`${P}/categories`)).data;
export const saveCategory = (b: { id?: string; name: string; isActive?: boolean; domain?: MaterialDomain }) => apiFetch<{ ok: boolean }>(`${P}/categories`, send('POST', b));
export const getExternalSettings = async () => (await apiFetch<{ ok: boolean; data: { legacyReceiptEnabled: boolean } }>(`${P}/settings`)).data;
export const setExternalSettings = (legacyReceiptEnabled: boolean) => apiFetch<{ ok: boolean }>(`${P}/settings`, send('PUT', { legacyReceiptEnabled }));
export const listSupplierServicesApi = async (supplierId: string, active = true) => (await apiFetch<{ ok: boolean; data: SupplierServiceLink[] }>(`${P}/suppliers/${supplierId}/services?active=${active}`)).data;
export const getSupplierFile = async (supplierId: string) => (await apiFetch<{ ok: boolean; data: SupplierFile }>(`${P}/suppliers/${supplierId}/file`)).data;
export const putSupplierCategories = (supplierId: string, categoryIds: string[]) => apiFetch<{ ok: boolean }>(`${P}/suppliers/${supplierId}/categories`, send('PUT', { categoryIds }));
export const putSupplierServices = (supplierId: string, items: Array<{ serviceId: string; isActive: boolean }>) => apiFetch<{ ok: boolean }>(`${P}/suppliers/${supplierId}/services`, send('PUT', { items }));
export const getSupplierPrices = async (supplierId: string) => (await apiFetch<{ ok: boolean; data: { current: PriceRow[]; history: PriceRow[] } }>(`${P}/suppliers/${supplierId}/prices`)).data;
export const addSupplierPriceApi = (supplierId: string, b: { serviceId: string; fabricItemId?: string | null; unitPrice: number; currencyCode: string; pricingUnit: PriceUnit; billingBasis: BillingBasis; effectiveFrom?: string; notes?: string }) => apiFetch<{ ok: boolean }>(`${P}/suppliers/${supplierId}/prices`, send('POST', b));
export const getSupplierSummary = async (supplierId: string, from?: string, to?: string) =>
  apiFetch<{ ok: boolean; data: Record<string, any>; canPrice: boolean }>(`${P}/suppliers/${supplierId}/summary?${from ? `from=${from}&` : ''}${to ? `to=${to}` : ''}`);
export const createLegacyReceiptApi = (b: unknown) => apiFetch<{ ok: boolean; data: { jobId: string; jobNo: string; batchId: string; duplicate: boolean; rollIds?: string[] } }>(`${P}/legacy-receipt`, send('POST', b));
export const listCatalogServices = async () => (await apiFetch<{ ok: boolean; data: CatalogService[] }>('/api/external-jobs/preparation-types?includeInactive=true')).data;
export const saveCatalogService = (b: { id?: string; name?: string; code?: string | null; description?: string | null; isActive?: boolean; sortOrder?: number; domain?: MaterialDomain }) =>
  b.id ? apiFetch<{ ok: boolean }>(`/api/external-jobs/preparation-types/${b.id}`, { method: 'PATCH', body: JSON.stringify({ ...b, id: undefined }) }) : apiFetch<{ ok: boolean }>('/api/external-jobs/preparation-types', send('POST', b));

export const listBilling = async (q: { supplierId?: string; status?: string; search?: string; jobId?: string }) =>
  (await apiFetch<{ ok: boolean; data: BillingLine[] }>(`${B}/lines?${new URLSearchParams(Object.entries(q).filter(([, v]) => v) as [string, string][])}`)).data;
export const priceBilling = (lines: Array<{ id: string; unitPrice: number; currencyCode: string; billableQty?: number; overrideReason?: string; saveAsSupplierPrice?: boolean }>) => apiFetch<{ ok: boolean }>(`${B}/lines/price`, send('POST', { lines }));
export const changeBillingService = (b: { lineId: string; serviceId: string; reason: string }) => apiFetch<{ ok: boolean }>(`${B}/lines/service`, send('POST', b));
export const listBillingServiceChanges = async (lineId: string) => (await apiFetch<{ ok: boolean; data: ServiceChangeLog[] }>(`${B}/lines/${lineId}/service-changes`)).data;
export const getServiceInvoiceDetail = async (id: string) => (await apiFetch<{ ok: boolean; data: ServiceInvoiceDetail }>(`${B}/invoices/${id}`)).data;
export interface BillingRoll { id: string; batch_id: string; item_id: string | null; barcode: string; original_barcode: string; length_m: number; weight_kg: number | null; defective: boolean; color_name: string | null; color_code: string | null }
/** أتواب مستند استلام (أو المصنعية كلها) للعرض التفصيلي والتصدير — للقراءة فقط */
export const listBillingRolls = async (jobId: string, batchId?: string | null) =>
  (await apiFetch<{ ok: boolean; data: BillingRoll[] }>(`${B}/rolls?${new URLSearchParams({ jobId, ...(batchId ? { batchId } : {}) })}`)).data;
export const excludeBilling = (ids: string[], exclude: boolean, note: string) => apiFetch<{ ok: boolean }>(`${B}/lines/exclude`, send('POST', { ids, exclude, note }));
export const createInvoices = async (b: { supplierId: string; supplierInvoiceNo: string; supplierInvoiceDate: string; lineIds: string[]; attachments?: string[]; notes?: string; discount?: { type: 'FIXED' | 'PERCENT'; value: number }; tax?: { type: 'FIXED' | 'PERCENT'; value: number }; acknowledgeUnknownBilling?: boolean; acknowledgeOpeningBalance?: boolean; soldPolicy?: SoldCostPolicy; parentInvoiceId?: string | null; supplementalForJobId?: string | null; supplementalForBatchId?: string | null }) =>
  (await apiFetch<{ ok: boolean; data: Array<{ id: string; invoiceNo: string; currency: string; total: number; capitalized: number; cogs?: number; expensed: number; parentInvoiceId?: string | null }> }>(`${B}/invoices`, send('POST', b))).data;
export const listInvoices = async (supplierId?: string) => (await apiFetch<{ ok: boolean; data: ServiceInvoice[] }>(`${B}/invoices${supplierId ? `?supplierId=${supplierId}` : ''}`)).data;
export const voidInvoice = (id: string) => apiFetch<{ ok: boolean }>(`${B}/invoices/${id}/void`, send('POST', {}));
export type InvoiceLineKind = 'BILLING' | 'DIRECT' | 'EXTRA';
export interface InvoiceEditLine {
  id: string; kind: InvoiceLineKind; job_no?: string | null; dye_paper_no?: string | null; fabric_name?: string | null; design_code?: string | null; internal_code?: string | null;
  colors?: string | null; color_codes?: string | null; physical_rolls?: number; physical_meters?: number; physical_kg?: number;
  service_id: string; service_name: string; received_service_name?: string | null; description?: string | null; pricing_unit: PricingUnit;
  received_qty?: number; accepted_qty?: number; billable_qty: number; unit_price: number; total: number; active: boolean; cancel_reason: string | null;
  origin?: 'RECEIPT' | 'BILLING_ADDED'; scope_type?: ServiceScopeType; added_reason?: string | null; roll_count_selected?: number | null; selected_barcodes?: string | null; selected_colors?: string | null;
}
export interface InvoiceEditContext {
  invoice: { id: string; invoice_no: string; source: string; status: string; revision_no: number; supplier_name: string; supplier_invoice_no: string; supplier_invoice_date: string; currency_code: string;
    subtotal: number; discount_type: 'FIXED' | 'PERCENT' | null; discount_value: number | null; discount_amount: number; tax_type: 'FIXED' | 'PERCENT' | null; tax_value: number | null; tax_amount: number; total: number; notes: string | null };
  lines: InvoiceEditLine[]; services: Array<{ id: string; name: string }>; canRevise?: boolean; canCancelService?: boolean;
}
export interface ReviseInvoiceBody {
  requestId?: string; expectedRevision: number; reason: string; supplierInvoiceNo?: string; notes?: string;
  discount?: { type: 'FIXED' | 'PERCENT'; value: number } | null; tax?: { type: 'FIXED' | 'PERCENT'; value: number } | null;
  lines: Array<{ kind: InvoiceLineKind; id: string; unitPrice?: number; qty?: number; pricingUnit?: PricingUnit; serviceId?: string; cancel?: boolean; restore?: boolean; lineReason?: string }>;
  addServices?: Array<{ serviceId: string; quantity: number; pricingUnit: PricingUnit; unitPrice: number; description?: string }>;
}
export interface ReviseInvoiceResult {
  invoiceId: string; invoiceNo: string; revisionNo: number; currency: string; duplicate?: boolean; preview?: boolean;
  before: { subtotal: number; discount: number; tax: number; total: number }; after: { subtotal: number; discount: number; tax: number; total: number };
  delta: number; entryNo: string | null; balance: { before: number; after: number; side: 'CREDIT_TO_SUPPLIER' | 'DEBIT_TO_US' | 'ZERO' };
  gl: { inventory: number; cogs: number; expense: number; ap: number };
  rolls: Array<{ rollId: string; deltaStock: number; deltaCogs: number; deltaExpense: number; unitCostBefore: number | null; unitCostAfter: number | null }>;
  lines: Array<{ kind: string; id: string; service: string; totalBefore: number; totalAfter: number; activeBefore: boolean; activeAfter: boolean }>;
}
export interface InvoiceRevisionRow { id: string; revision_no: number; reason: string; created_at: string; by_user: string | null; total_before: number; total_after: number; entry_no: string | null; entry_date: string | null; effects: ReviseInvoiceResult | null }
export const getInvoiceEditContext = async (id: string) => (await apiFetch<{ ok: boolean; data: InvoiceEditContext }>(`${B}/invoices/${id}/edit-context`)).data;
/** معاينة (dryRun) أو تنفيذ تعديل فاتورة معتمدة بقيد تسوية مع بقاء رقمها. */
export const reviseServiceInvoiceApi = async (id: string, b: ReviseInvoiceBody, dryRun: boolean) =>
  (await apiFetch<{ ok: boolean; data: ReviseInvoiceResult }>(`/api/external-invoice-revisions/${id}/revise`, send('POST', dryRun ? { ...b, dryRun: true } : b))).data;
export const listInvoiceRevisionsApi = async (id: string) =>
  (await apiFetch<{ ok: boolean; data: { revisions: InvoiceRevisionRow[]; entries: Array<{ entry_no: string; entry_date: string; source_type: string; description: string | null; supplier_credit: number }> } }>(`${B}/invoices/${id}/revisions`)).data;
export const getExternalIndicators = async () => (await apiFetch<{ ok: boolean; data: Record<string, any> }>('/api/management/external-mfg')).data;

export interface UnlinkedSupplier { id: string; name: string; code: string; open_jobs: number }
export const listUnlinkedSuppliers = async () => (await apiFetch<{ ok: boolean; data: UnlinkedSupplier[] }>(`${P}/unlinked-suppliers`)).data;
export const bulkLinkServices = (supplierIds: string[], serviceIds: string[]) => apiFetch<{ ok: boolean }>(`${P}/bulk-services`, send('PUT', { supplierIds, serviceIds }));
export const getOpeningBalance = async (supplierId: string) => (await apiFetch<{ ok: boolean; data: Array<{ currency: string; balance: number }> }>(`${P}/suppliers/${supplierId}/opening-balance`)).data;
export const createDirectInvoice = async (b: { supplierId: string; supplierInvoiceNo: string; supplierInvoiceDate: string; currencyCode: string; unlinkedReason: string; notes?: string; attachments?: string[]; lines: Array<{ serviceId: string; description?: string; quantity: number; pricingUnit: PricingUnit; unitPrice: number }> }) =>
  (await apiFetch<{ ok: boolean; data: { id: string; invoiceNo: string; currency: string; total: number } }>(`${B}/direct-invoices`, send('POST', b))).data;

// ───── إضافة خدمة ناقصة بعد الاستلام (مستند غير مفوتر / فاتورة تكميلية / تعديل فاتورة معتمدة) ─────
export interface DocContextRoll {
  id: string; return_line_id: string; batch_id: string; barcode: string; original_barcode: string | null;
  item_id: string; item_name: string; design_code: string | null; internal_code: string | null;
  color_id: string | null; color_name: string | null; color_code: string | null;
  original_len_m: number; weight_kg: number | null; current_len_m: number; status: string;
  unit_cost: number | null; currency_code: string | null; defective: boolean; lot_no: string | null;
}
export interface DuplicateMatch {
  id: string; serviceName: string; status: string; origin: string; scopeType: string;
  pricingUnit: PricingUnit; billableQty: number; unitPrice: number | null; currencyCode: string | null;
  total: number | null; invoiceId: string | null; invoiceNo: string | null; excludeNote: string | null;
  addedReason: string | null; overlapRollCount: number; overlapBarcodes: string[];
}
export interface BillingDocumentContext {
  document: {
    jobId: string; jobNo: string; jobKind: string; qtyUnit: 'M' | 'KG';
    supplierId: string; supplierName: string; batchId: string | null; receiptNo: string | null;
    supplierPaperNo: string | null; receivedAt: string | null;
    legacyBillingStatus: string | null; legacyBillingNote: string | null;
    postedInvoices: Array<{ id: string; invoice_no: string; supplier_invoice_no: string; supplier_invoice_date: string; currency_code: string; total: number; revision_no: number; status: string; parent_invoice_id: string | null; parent_invoice_no: string | null }>;
  };
  rolls: DocContextRoll[];
  items: Array<{ itemId: string; itemName: string; designCode: string | null; internalCode: string | null; rollCount: number; totalQty: number; totalWeightKg: number }>;
  colors: Array<{ colorId: string | null; colorName: string; colorCode: string | null; itemIds: string[]; rollCount: number; totalQty: number; totalWeightKg: number }>;
  existingLines: Array<{ id: string; status: string; origin: string; scopeType: string; serviceName: string; serviceCatalogId: string | null; pricingUnit: PricingUnit; billableQty: number; unitPrice: number | null; currencyCode: string | null; total: number | null; invoiceId: string | null; invoiceNo: string | null; excludeNote: string | null; addedReason: string | null; isManualService: boolean; duplicateConfirmed: boolean; rollIds: string[]; rollCount: number }>;
  supplierServices: Array<{ id: string; name: string; domain: MaterialDomain }>;
  catalogServices: Array<{ id: string; name: string; code: string | null; domain: MaterialDomain }>;
  openingBalances: Array<{ currency: string; balance: number }>;
  permissions: { canAddService: boolean; canCreateInvoice: boolean; canManageCatalog: boolean; canReviseInvoice: boolean; canCancelService: boolean };
}
export interface AddBillingServicePayload {
  requestId?: string;
  jobId: string;
  batchId?: string | null;
  serviceId?: string | null;
  manualServiceName?: string | null;
  saveToCatalog?: boolean;
  scope: { type: ServiceScopeType; itemIds?: string[]; colorIds?: string[]; includeNoColor?: boolean; rollIds?: string[]; barcodes?: string[] };
  pricingUnit: PricingUnit;
  billableQty?: number | null;
  overrideReason?: string | null;
  unitPrice?: number | null;
  currencyCode?: string | null;
  saveAsSupplierPrice?: boolean;
  reason: string;
  confirmDuplicate?: boolean;
  soldPolicy?: SoldCostPolicy;
  mode: 'PENDING_LINE' | 'SUPPLEMENTAL_INVOICE' | 'REVISE_INVOICE';
  parentInvoiceId?: string | null;
  supplierInvoiceNo?: string | null;
  supplierInvoiceDate?: string | null;
  invoiceNotes?: string | null;
  discount?: { type: 'FIXED' | 'PERCENT'; value: number } | null;
  tax?: { type: 'FIXED' | 'PERCENT'; value: number } | null;
  acknowledgeUnknownBilling?: boolean;
  acknowledgeOpeningBalance?: boolean;
  targetInvoiceId?: string | null;
  expectedRevision?: number | null;
}
export interface AddServiceGlSummary { inventory: number; cogs: number; expense: number; ap: number }
export interface AddServicePreviewResult {
  okToProceed: boolean;
  qtyWarning: string | null;
  service: { serviceId: string | null; name: string; isManual: boolean };
  qtyUnit?: 'M' | 'KG';
  targetRollCount: number;
  computedQty: number | null;
  billableQty?: number;
  currency?: string;
  unitPrice?: number;
  subtotal?: number;
  total?: number;
  soldPolicy?: SoldCostPolicy;
  duplicates: DuplicateMatch[];
  suggestedPrice: { unitPrice: number; currencyCode: string; pricingUnit: string; billingBasis: string } | null;
  glExpensePolicy: AddServiceGlSummary | null;
  glCogsPolicy: AddServiceGlSummary | null;
  gl?: AddServiceGlSummary;
  rollsPreview: Array<{ rollId: string; barcode: string; itemName: string | null; colorName: string | null; originalQty: number; remainingLenM: number | null; soldPct: number; share: number; capInv: number; cogsInv: number; expInv: number; reason: string | null; rollCurrency: string | null; rateUsed: number | null; unitCostBefore: number | null; unitCostAfter: number | null; deltaPerM: number }>;
  revisionPreview?: ReviseInvoiceResult | null;
}
export const getBillingDocumentContextApi = async (jobId: string, batchId?: string | null) =>
  (await apiFetch<{ ok: boolean; data: BillingDocumentContext }>(`${B}/documents/context?${new URLSearchParams({ jobId, ...(batchId ? { batchId } : {}) })}`)).data;
export const previewAddedBillingServiceApi = async (b: AddBillingServicePayload) =>
  (await apiFetch<{ ok: boolean; data: AddServicePreviewResult }>(`${B}/documents/services/preview`, send('POST', b))).data;
export const addBillingServiceApi = async (b: AddBillingServicePayload) =>
  (await apiFetch<{ ok: boolean; data: { mode: string; duplicate: boolean; billingLineId?: string; serviceName?: string; rollCount?: number; billableQty?: number; total?: number | null; currencyCode?: string | null; status?: string; invoice?: { id: string; invoiceNo: string; currency: string; total: number; capitalized: number; cogs?: number; expensed: number } | null; revision?: ReviseInvoiceResult } }>(`${B}/documents/services`, send('POST', b))).data;

export interface SupplierOverviewService { service_id: string; name: string; code: string | null; linked_active: boolean; price?: SupplierOverviewPrice | null; item_prices?: Array<SupplierOverviewPrice & { fabric_item_id: string; item_name: string }> }
export interface SupplierOverviewPrice { unit_price: number; currency_code: string; pricing_unit: PriceUnit; billing_basis: BillingBasis; effective_from: string }
export interface SupplierOverview { id: string; name: string; code: string; is_active: boolean; services: SupplierOverviewService[] }
export const listSuppliersOverview = async () => (await apiFetch<{ ok: boolean; data: SupplierOverview[] }>(`${P}/suppliers-overview`)).data;

// ───── مصنعية النسيج/الدائري (خيوط → قماش) ─────
export type YarnProcessKind = 'WEAVING' | 'CIRCULAR' | 'OTHER';
export const PROCESS_LABEL: Record<YarnProcessKind, string> = { WEAVING: 'نسيج', CIRCULAR: 'دائري', OTHER: 'أخرى' };
export interface YarnJobRow { id: string; job_no: string; supplier_name: string; process_kind: YarnProcessKind | null; qty_unit: 'M' | 'KG'; sent_date: string; remaining_kg: number }
export interface YarnJobDispatch { id: string; barcode: string; lot_no: string | null; item_name: string; owner_type: string; dispatched_kg: number; consumed_kg: number; returned_kg: number; waste_kg: number; remaining_kg: number }
export interface YarnJobBatch { id: string; dye_paper_no: string | null; received_at: string; rolls: number; qty: number; yarn_cost: number | null; cost_currency: string | null }
export interface YarnJobDetail { job: { id: string; job_no: string; supplier_id: string; supplier_name: string; process_kind: YarnProcessKind | null; qty_unit: 'M' | 'KG'; sent_date: string; notes: string | null }; dispatches: YarnJobDispatch[]; batches: YarnJobBatch[] }
export const createYarnJobApi = (b: { requestKey: string; supplierId: string; processKind: YarnProcessKind; qtyUnit: 'M' | 'KG'; serviceIds: string[]; notes?: string; issues: Array<{ lotId: string; weightKg: number }> }) =>
  apiFetch<{ ok: boolean; data: { jobId: string; jobNo: string; duplicate: boolean } }>(`${P}/yarn-jobs`, send('POST', b)).then((r) => r.data);
export const listYarnJobsApi = async () => (await apiFetch<{ ok: boolean; data: YarnJobRow[] }>(`${P}/yarn-jobs`)).data;
export const getYarnJobApi = async (id: string) => (await apiFetch<{ ok: boolean; data: YarnJobDetail }>(`${P}/yarn-jobs/${id}`)).data;
export interface YarnReceiveLine { itemId: string; lengthM: number; weightKg?: number | null; entryBasis: 'LENGTH' | 'WEIGHT'; colorName?: string; colorCode?: string; widthCm?: number | null; gsm?: number | null; barcode?: string; defective?: boolean; notes?: string }
export const receiveYarnJobApi = (id: string, b: { requestId: string; supplierReceiptNo: string; destinationWarehouseId: string; notes?: string; yarn: Array<{ dispatchId: string; consumedKg: number; returnedKg: number; wasteKg: number }>; lines: YarnReceiveLine[] }) =>
  apiFetch<{ ok: boolean; data: { batchId: string; duplicate: boolean; rollIds: string[]; yarnCost: number | null; unitCost: number | null; costCurrency: string | null } }>(`${P}/yarn-jobs/${id}/receive`, send('POST', b)).then((r) => r.data);
export const getToothCounts = async (jobId: string) => (await apiFetch<{ ok: boolean; data: Array<{ fabric_item_id: string; item_name: string; tooth_count: number }> }>(`${P}/jobs/${jobId}/tooth-counts`)).data;
export const putToothCounts = (jobId: string, items: Array<{ fabricItemId: string; toothCount: number | null }>) => apiFetch<{ ok: boolean }>(`${P}/jobs/${jobId}/tooth-counts`, send('PUT', { items }));

// ───── بيع المواد لجهة التصنيع ثم شراء الناتج ─────
export interface SellBuyRow { id: string; order_no: string; status: 'OPEN' | 'CLOSED'; process_kind: string | null; supplier_name: string; created_at: string; sales_docs: number; purchase_docs: number }
export interface SellBuyDetail {
  order: { id: string; order_no: string; status: 'OPEN' | 'CLOSED'; process_kind: string | null; notes: string | null; supplier_id: string; supplier_name: string };
  docs: Array<{ id: string; doc_type: 'SALES' | 'PURCHASE'; invoice_id: string; invoice_no: string; invoice_date: string; currency_code: string; total_amount: number; document_status: string; customer_name: string | null }>;
  sold: Array<{ name: string; is_yarn: boolean; qty: number; unit: string; amount: number }>; bought: Array<{ name: string; qty: number; unit: string; amount: number }>;
  totals: { soldQty: number; soldAmount: number; boughtQty: number; boughtAmount: number };
}
export const listSellBuy = async () => (await apiFetch<{ ok: boolean; data: SellBuyRow[] }>(`${P}/sell-buy`)).data;
export const createSellBuy = (b: { supplierId: string; processKind: string; notes?: string }) => apiFetch<{ ok: boolean; data: { id: string; orderNo: string } }>(`${P}/sell-buy`, send('POST', b)).then((r) => r.data);
export const getSellBuy = async (id: string) => (await apiFetch<{ ok: boolean; data: SellBuyDetail }>(`${P}/sell-buy/${id}`)).data;
export const linkSellBuyDocApi = (id: string, b: { docType: 'SALES' | 'PURCHASE'; invoiceNo: string }) => apiFetch<{ ok: boolean }>(`${P}/sell-buy/${id}/docs`, send('POST', b));
export const unlinkSellBuyDocApi = (id: string, docId: string) => apiFetch<{ ok: boolean }>(`${P}/sell-buy/${id}/docs/${docId}`, { method: 'DELETE' });
export const closeSellBuyApi = (id: string) => apiFetch<{ ok: boolean }>(`${P}/sell-buy/${id}/close`, { method: 'POST', body: '{}' });

// ───── إعادة الإرسال والتعويضات ─────
export type ReworkKind = 'FREE_REDO' | 'REPLACEMENT' | 'PAID_REDO';
export const REWORK_LABEL: Record<ReworkKind, string> = { FREE_REDO: 'إعادة تحضير مجانية (خطأ المصبغة)', REPLACEMENT: 'تبديل بسبب عيب المصبغة', PAID_REDO: 'إعادة تحضير بمصنعية إضافية (بطلب منا)' };
export interface JobRoll { id: string; barcode: string; length_m: number; unit_cost: number | null; currency_code: string | null; status: string; item_name: string; color_name: string | null; origin: 'SENT' | 'RETURNED' }
export interface JobMeta { id: string; job_no: string; supplier_id: string; supplier_name: string; fabric_stage: 'RAW' | 'FINISHED' | null; source_warehouse_id: string | null }
export const getJobRollsApi = async (jobId: string) => { const r = await apiFetch<{ ok: boolean; data: JobRoll[]; job: JobMeta | null }>(`${P}/jobs/${jobId}/rolls`); return { rolls: r.data, job: r.job }; };
export const lookupJobApi = async (jobNo: string) => (await apiFetch<{ ok: boolean; data: { id: string; job_no: string; supplier_id: string; supplier_name: string; job_kind: string; rework_kind: ReworkKind | null } }>(`${P}/jobs/lookup?jobNo=${encodeURIComponent(jobNo)}`)).data;
export interface CompensationRow { id: string; comp_no: string; status: 'PROPOSED' | 'APPROVED' | 'REJECTED' | 'CANCELLED'; basis: 'COST' | 'AGREED'; coverage: 'FULL' | 'PARTIAL'; amount: number; currency_code: string; reason: string; created_at: string; decided_at: string | null; decision_note: string | null; supplier_name: string; job_no: string; created_by_name: string | null; rolls: number; barcodes: string | null }
export const listCompensationsApi = async (f: { supplierId?: string; status?: string } = {}) => (await apiFetch<{ ok: boolean; data: CompensationRow[] }>(`${P}/compensations?${new URLSearchParams(Object.entries(f).filter(([, v]) => v) as Array<[string, string]>)}`)).data;
export const suggestCompensationApi = async (jobId: string, rollIds: string[]) => (await apiFetch<{ ok: boolean; data: { byCurrency: Array<{ currency: string; amount: number }>; rollsWithoutCost: number } }>(`${P}/compensations/suggest`, send('POST', { jobId, rollIds }))).data;
export const proposeCompensationApi = (b: { jobId: string; rollIds: string[]; basis: 'COST' | 'AGREED'; coverage: 'FULL' | 'PARTIAL'; amount: number; currencyCode: string; reason: string }) => apiFetch<{ ok: boolean; data: { id: string; compNo: string } }>(`${P}/compensations`, send('POST', b)).then((r) => r.data);
export type Disposition = 'KEEP' | 'QUALITY_HOLD' | 'REWORK' | 'SCRAP';
export const DISPOSITION_LABEL: Record<Disposition, string> = { KEEP: 'إبقاء التوب كما هو', QUALITY_HOLD: 'حجز للفحص (يمنع البيع والصرف)', REWORK: 'إعادة تصنيع (يبقى متاحاً للإرسال)', SCRAP: 'إتلاف (يخرج من المتاح)' };
export interface CompensationRoll { id: string; barcode: string; status: string; inspection_hold_ref: string | null; disposition: Disposition; cost: number | null; cost_currency: string | null }
export const listCompensationRollsApi = async (id: string) => (await apiFetch<{ ok: boolean; data: CompensationRoll[] }>(`${P}/compensations/${id}/rolls`)).data;
export const decideCompensationApi = (id: string, action: 'approve' | 'reject' | 'cancel', note: string, dispositions?: Record<string, Disposition>) => apiFetch<{ ok: boolean }>(`${P}/compensations/${id}/${action}`, send('POST', action === 'approve' ? { note: note || undefined, dispositions } : { note }));
export const releaseCompensationHoldApi = (id: string, note: string) => apiFetch<{ ok: boolean; released: number }>(`${P}/compensations/${id}/release-hold`, send('POST', { note }));
