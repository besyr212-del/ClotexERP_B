import { apiFetch } from './client';

// ─── Types ───────────────────────────────────────────────────────────────────

export type RollStatus =
  | 'AVAILABLE'
  | 'RESERVED'
  | 'SOLD'
  | 'DAMAGED'
  | 'TRANSFERRED'
  | 'INACTIVE'
  | 'AT_EXTERNAL_JOB';

export interface FabricRollDto {
  id: string;
  company_id: string;
  roll_no: string | null;
  barcode: string;
  item_id: string;
  color_id: string | null;
  variant_id: string | null;
  supplier_id: string | null;
  warehouse_id: string;
  location_id: string | null;
  length_m: string;
  width_cm: string | null;
  gsm: string | null;
  calculated_weight_kg: string | null;
  actual_weight_kg: string | null;
  /** WEIGHT: أُدخل بالوزن (الطول مشتق). */
  entry_basis?: 'LENGTH' | 'WEIGHT';
  /** الوزن الأصلي لتوب الوزن (السجل التاريخي)؛ الوزن الحالي في actual_weight_kg. */
  original_weight_kg?: string | null;
  unit_cost: string | null;
  currency_code: string | null;
  batch_no: string | null;
  /** اللوط (رقم دفعة التصنيع/الصباغة) — null إن لم يُسجَّل. */
  lot_no?: string | null;
  container_no: string | null;
  purchase_invoice_no: string | null;
  supplier_roll_ref: string | null;
  status: RollStatus;
  notes: string | null;
  created_at: string;
  updated_at: string;
  // Joined display fields
  item_name?: string;
  internal_code?: string;
  supplier_code_item?: string;
  item_fabric_stage?: 'RAW' | 'FINISHED' | null;
  /** وحدة بيع الخامة المعرّفة (meter/kg؛ قد تكون بصيغ قديمة كـ«متر») — استعمل normalizeItemUnit. */
  item_unit?: string | null;
  color_name_ar?: string;
  color_name_tr?: string;
  color_code?: string;
  hex_color?: string | null;
  variant_code?: string | null;
  supplier_name?: string | null;
  warehouse_name?: string;
  location_name?: string | null;
  label_print_count?: number;
  last_label_printed_at?: string | null;
  /** مربوط بفاتورة مبيعات مسودة (لم تُؤكَّد بعد). */
  draft_sales_invoice_id?: string | null;
  draft_sales_invoice_no?: string | null;
  /** محجوز ضمن «حجز بضاعة» (إدارة الحجوزات): رقم الحجز والعميل والأوردر. */
  reservation_id?: string | null;
  reservation_no?: string | null;
  /** محجوز للفحص: لا يُباع ولا يُحجز ولا يُنقل. */
  quality_hold?: boolean;
  reservation_customer_name?: string | null;
  reservation_order_no?: string | null;
  /** الكمية المحجوزة فعلياً (م أو كغ بحسب وحدة التوب): كامل التوب أو جزء بند المسودة؛ 0 لغير المحجوز. */
  reserved_qty?: string | number | null;
  /** مرجع تعليق الفحص/الجودة النشط على التوب (إن وُجد يُستبعد من المتوفر للبيع). */
  inspection_hold_ref?: string | null;
  /** هل يوجد حجز نشط على التوب في inventory_roll_reservations. */
  has_active_reservation?: boolean;
}

export interface InventoryMovementDto {
  id: string;
  roll_id: string;
  movement_type: string;
  from_warehouse_id: string | null;
  to_warehouse_id: string | null;
  from_location_id: string | null;
  to_location_id: string | null;
  old_status: string | null;
  new_status: string | null;
  length_delta_m: string | null;
  weight_delta_kg: string | null;
  reference_type: string | null;
  reference_no: string | null;
  notes: string | null;
  created_at: string;
  from_warehouse_name?: string | null;
  to_warehouse_name?: string | null;
  from_location_name?: string | null;
  to_location_name?: string | null;
  created_by_name?: string | null;
}

export interface FabricRollListFilters {
  /** تصنيف داخلي: موسم / نمط القماش (معرّف أو none). */
  season?: string;
  stage?: 'RAW' | 'FINISHED';
  patternId?: string;
  search?: string;
  barcode?: string;
  status?: RollStatus;
  warehouseId?: string;
  locationId?: string;
  itemId?: string;
  colorId?: string;
  variantId?: string;
  supplierId?: string;
  batchNo?: string;
  /** اللوط الفعلي (lot_no المستورد أو batch_no اليدوي) — مطابقة جزئية. */
  lotNo?: string;
  containerNo?: string;
  labelPrinted?: 'true' | 'false' | '';
  purchaseScope?: 'all' | 'purchased' | 'recent';
  recentDays?: number;
  /** When true, server returns only AVAILABLE rolls with length_m > 0 (takes precedence over status). */
  onlyAvailable?: boolean;
  /** المخزون الفعلي: كل توب موجود في المستودع بكمية (متاح، محجوز، تحت الفحص، تالف)، بلا مباع ولا معطل ولا منقول ولا ما هو عند مصنع. */
  inStock?: boolean;
  /** عند true: يعيد الخادم الأتواب بلا تكلفة فقط (unit_cost IS NULL OR unit_cost <= 0) لمن يملك صلاحية التكلفة. */
  missingCost?: boolean;
  sortBy?: 'created_at' | 'item_name' | 'internal_code' | 'barcode';
  sortDir?: 'asc' | 'desc';
  page?: number;
  pageSize?: number;
}

export interface FabricRollListResult {
  data: FabricRollDto[];
  total: number;
  page: number;
  pageSize: number;
  /** عدد الأتواب بلا تكلفة ضمن نطاق الفلاتر الحالية (يعود فقط لمن يملك صلاحية رؤية التكلفة). */
  missingCostCount?: number;
}

export interface FabricPricingGroupDto {
  item_id: string;
  item_name: string;
  internal_code: string;
  roll_count: number;
  color_count: number;
  total_meters: string;
  total_kg: string;
  /** أتواب مُدخلة بالوزن: تُتابَع وتُسعَّر بالكيلو (السعر لكل كجم). */
  weight_roll_count: number;
  weight_kg: string;
  avg_unit_cost: string;
  min_unit_cost: string;
  max_unit_cost: string;
  available_roll_count: number;
  default_selling_price: string | null;
  default_selling_currency_code: string | null;
  last_purchase_invoice_id: string | null;
  last_purchase_invoice_no: string | null;
  last_purchase_invoice_date: string | null;
}

export interface FabricPricingFilters {
  search?: string;
  batchTag?: string;
  supplierId?: string;
  warehouseId?: string;
  /** Force-scope by a specific purchase invoice. */
  purchaseInvoiceId?: string;
  /** When true and no purchaseInvoiceId is set, scope to the most recent purchase invoice. */
  lastInvoice?: boolean;
}

export interface FabricPricingGroupsResult {
  data: FabricPricingGroupDto[];
  resolvedPurchaseInvoiceId: string | null;
}

export interface RecentPurchaseInvoiceDto {
  id: string;
  invoice_no: string;
  supplier_invoice_no: string | null;
  invoice_date: string;
  supplier_id: string;
  warehouse_id: string | null;
  currency_code: string;
  total_amount: string;
  document_status: 'DRAFT' | 'CONFIRMED' | 'VOIDED';
  supplier_name: string | null;
  warehouse_name: string | null;
  roll_count: number;
}

export interface FinalizedBulkPurchaseDto {
  invoiceId: string;
  invoiceNo: string;
  supplierId: string;
  supplierName: string;
  batchTag: string;
  rollCount: number;
  totalAmount: number;
}

export interface FabricRollCreatePayload {
  barcode?: string;
  rollNo?: string;
  itemId: string;
  colorId?: string | null;
  variantId?: string | null;
  supplierId?: string | null;
  warehouseId: string;
  locationId?: string | null;
  lengthM: number;
  widthCm?: number | null;
  gsm?: number | null;
  actualWeightKg?: number | null;
  entryBasis?: 'LENGTH' | 'WEIGHT';
  unitCost?: number | null;
  currencyCode?: string | null;
  batchNo?: string | null;
  lotNo?: string | null;
  containerNo?: string | null;
  purchaseInvoiceNo?: string | null;
  supplierRollRef?: string | null;
  notes?: string | null;
  intakeOperationId?: string | null;
  confirmStageMismatch?: boolean;
}

export interface FabricRollUpdatePayload {
  lotNo?: string | null;
  itemId?: string;
  colorId?: string | null;
  variantId?: string | null;
  rollNo?: string | null;
  supplierId?: string | null;
  locationId?: string | null;
  lengthM?: number;
  widthCm?: number | null;
  gsm?: number | null;
  actualWeightKg?: number | null;
  unitCost?: number | null;
  currencyCode?: string | null;
  batchNo?: string | null;
  containerNo?: string | null;
  purchaseInvoiceNo?: string | null;
  supplierRollRef?: string | null;
  notes?: string | null;
}

// ─── API calls ───────────────────────────────────────────────────────────────

/** بحث جماعي بالباركود (مطابقة تامة، الأصفار البادئة محفوظة) — طلب واحد لكل دفعة (حتى 1500 باركود). */
export async function bulkLookupRolls(barcodes: string[]): Promise<FabricRollDto[]> {
  const out: FabricRollDto[] = [];
  for (let i = 0; i < barcodes.length; i += 1500) {
    const res = await apiFetch<{ ok: boolean; data: FabricRollDto[] }>('/api/inventory/rolls/bulk-lookup', {
      method: 'POST',
      body: JSON.stringify({ barcodes: barcodes.slice(i, i + 1500) }),
    });
    out.push(...res.data);
  }
  return out;
}

export async function listFabricRolls(filters: FabricRollListFilters = {}): Promise<FabricRollListResult> {
  const q = new URLSearchParams();
  if (filters.search)      q.set('search',      filters.search);
  if (filters.barcode)     q.set('barcode',      filters.barcode);
  if (filters.status)      q.set('status',       filters.status);
  if (filters.warehouseId) q.set('warehouseId',  filters.warehouseId);
  if (filters.season)      q.set('season',       filters.season);
  if (filters.stage)       q.set('stage',        filters.stage);
  if (filters.patternId)   q.set('patternId',    filters.patternId);
  if (filters.locationId)  q.set('locationId',   filters.locationId);
  if (filters.itemId)      q.set('itemId',       filters.itemId);
  if (filters.colorId)     q.set('colorId',      filters.colorId);
  if (filters.variantId)   q.set('variantId',    filters.variantId);
  if (filters.supplierId)  q.set('supplierId',   filters.supplierId);
  if (filters.batchNo)     q.set('batchNo',      filters.batchNo);
  if (filters.lotNo)       q.set('lotNo',        filters.lotNo);
  if (filters.containerNo) q.set('containerNo',  filters.containerNo);
  if (filters.labelPrinted) q.set('labelPrinted', filters.labelPrinted);
  if (filters.purchaseScope && filters.purchaseScope !== 'all') q.set('purchaseScope', filters.purchaseScope);
  if (filters.recentDays) q.set('recentDays', String(filters.recentDays));
  if (filters.onlyAvailable) q.set('onlyAvailable', 'true');
  if (filters.inStock) q.set('inStock', 'true');
  if (filters.missingCost) q.set('missingCost', 'true');
  if (filters.sortBy) q.set('sortBy', filters.sortBy);
  if (filters.sortDir) q.set('sortDir', filters.sortDir);
  if (filters.page)        q.set('page',         String(filters.page));
  if (filters.pageSize)    q.set('pageSize',     String(filters.pageSize));
  const qs = q.toString() ? `?${q}` : '';
  const res = await apiFetch<FabricRollListResult & { ok: boolean }>(`/api/inventory/rolls${qs}`);
  return res;
}

export async function listFabricPricingGroups(
  filters: string | FabricPricingFilters = '',
): Promise<FabricPricingGroupsResult> {
  const resolved: FabricPricingFilters = typeof filters === 'string' ? { search: filters } : filters;
  const q = new URLSearchParams();
  if (resolved.search?.trim()) q.set('search', resolved.search.trim());
  if (resolved.batchTag?.trim()) q.set('batchTag', resolved.batchTag.trim());
  if (resolved.supplierId) q.set('supplierId', resolved.supplierId);
  if (resolved.warehouseId) q.set('warehouseId', resolved.warehouseId);
  if (resolved.purchaseInvoiceId) q.set('purchaseInvoiceId', resolved.purchaseInvoiceId);
  if (resolved.lastInvoice) q.set('lastInvoice', 'true');
  const qs = q.toString() ? `?${q}` : '';
  const res = await apiFetch<{
    ok: boolean;
    data: FabricPricingGroupDto[];
    resolvedPurchaseInvoiceId: string | null;
  }>(`/api/inventory/rolls/bulk-pricing/groups${qs}`);
  return { data: res.data, resolvedPurchaseInvoiceId: res.resolvedPurchaseInvoiceId };
}

export async function listRecentPurchaseInvoicesForPricing(limit = 50): Promise<RecentPurchaseInvoiceDto[]> {
  const q = new URLSearchParams();
  q.set('limit', String(Math.max(1, Math.min(200, limit))));
  const res = await apiFetch<{ ok: boolean; data: RecentPurchaseInvoiceDto[] }>(
    `/api/inventory/rolls/bulk-pricing/recent-purchase-invoices?${q.toString()}`,
  );
  return res.data;
}

export interface BulkPricingUpdateResult {
  updatedCount: number;
  updatedSellingPriceOnItem: boolean;
  updatedDraftInvoices: number;
  updatedDraftVouchers: number;
  /** Confirmed purchase invoices whose lines + header totals were auto-updated. */
  updatedConfirmedInvoices: number;
  /** GL journal entries that were reversed and re-posted with the new total. */
  repostedGlEntries: number;
  /** Always 0 with the new auto-cascade behavior; kept for backward compatibility. */
  skippedConfirmedInvoices: number;
}

export async function updateFabricBulkPricing(payload: {
  itemId: string;
  unitCost?: number;
  sellingPrice?: number;
  sellingCurrencyCode?: string;
  onlyAvailable?: boolean;
  batchTag?: string;
  supplierId?: string;
  warehouseId?: string;
  purchaseInvoiceId?: string;
  cascadeToInvoices?: boolean;
}): Promise<BulkPricingUpdateResult> {
  const res = await apiFetch<{ ok: boolean; data: BulkPricingUpdateResult }>(
    '/api/inventory/rolls/bulk-pricing',
    {
      method: 'PATCH',
      body: JSON.stringify(payload),
    },
  );
  return res.data;
}

export async function finalizeBulkPurchaseAfterPricing(payload: {
  batchTag: string;
  supplierId: string;
  warehouseId?: string;
  currencyCode?: string;
}): Promise<FinalizedBulkPurchaseDto> {
  const res = await apiFetch<{ ok: boolean; data: FinalizedBulkPurchaseDto }>(
    '/api/inventory/rolls/bulk-pricing/finalize-purchase',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
  );
  return res.data;
}

export async function getFabricRoll(id: string): Promise<FabricRollDto & { movements: InventoryMovementDto[] }> {
  const res = await apiFetch<{ ok: boolean; data: FabricRollDto & { movements: InventoryMovementDto[] } }>(
    `/api/inventory/rolls/${id}`,
  );
  return res.data;
}

/** معاينة الباركود التسلسلي التالي (يبدأ من 0000001) — نفس التوليد
 * الحقيقي المستخدَم عند الحفظ، بلا حجز. */
export async function getNextRollBarcode(draftId?: string): Promise<string> {
  const res = await apiFetch<{ ok: boolean; data: { barcode: string } }>(`/api/inventory/rolls/next-barcode${draftId ? `?draftId=${encodeURIComponent(draftId)}` : ''}`);
  return res.data.barcode;
}

export async function createFabricRoll(payload: FabricRollCreatePayload): Promise<FabricRollDto> {
  const res = await apiFetch<{ ok: boolean; data: FabricRollDto }>('/api/inventory/rolls', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return res.data;
}

/** إنشاء دفعة أتواب ضمن معاملة ذرية واحدة (إما الكل أو لا شيء). */
export async function createFabricRollsBatch(rolls: FabricRollCreatePayload[]): Promise<FabricRollDto[]> {
  const res = await apiFetch<{ ok: boolean; data: FabricRollDto[]; count?: number }>('/api/inventory/rolls/batch', {
    method: 'POST',
    body: JSON.stringify({ rolls }),
  });
  return res.data;
}

export async function updateFabricRoll(id: string, payload: FabricRollUpdatePayload): Promise<FabricRollDto> {
  const res = await apiFetch<{ ok: boolean; data: FabricRollDto }>(`/api/inventory/rolls/${id}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
  return res.data;
}

export async function updateFabricRollStatus(
  id: string,
  status: RollStatus,
  notes?: string,
): Promise<FabricRollDto> {
  const res = await apiFetch<{ ok: boolean; data: FabricRollDto }>(`/api/inventory/rolls/${id}/status`, {
    method: 'PATCH',
    body: JSON.stringify({ status, notes }),
  });
  return res.data;
}

export async function moveFabricRoll(
  id: string,
  payload: { toWarehouseId: string; toLocationId?: string | null; notes?: string },
): Promise<FabricRollDto> {
  const res = await apiFetch<{ ok: boolean; data: FabricRollDto }>(`/api/inventory/rolls/${id}/move`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return res.data;
}

export async function getFabricRollMovements(id: string): Promise<InventoryMovementDto[]> {
  const res = await apiFetch<{ ok: boolean; data: InventoryMovementDto[] }>(
    `/api/inventory/rolls/${id}/movements`,
  );
  return res.data;
}

/** Fill only missing/zero length_m and actual_weight_kg from sales invoice (server rejects overwrites). */
export async function completeMissingRollFields(
  rollId: string,
  payload: { lengthMeters?: number; weightKg?: number },
): Promise<{ applied: boolean; message: string | null; data: FabricRollDto }> {
  const res = await apiFetch<{
    ok: boolean;
    applied: boolean;
    message: string | null;
    data: FabricRollDto;
  }>(`/api/inventory/rolls/${rollId}/missing-fields`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
  return { applied: res.applied, message: res.message ?? null, data: res.data };
}

export interface RollLotOption { lot: string; rolls: number }
/** اللوطات المتوفرة لبحث/مستودع/خامة (لفلتر اللوط). */
export async function listRollLots(params: { search?: string; warehouseId?: string; itemId?: string; status?: string } = {}): Promise<RollLotOption[]> {
  const q = new URLSearchParams();
  if (params.search) q.set('search', params.search);
  if (params.warehouseId) q.set('warehouseId', params.warehouseId);
  if (params.itemId) q.set('itemId', params.itemId);
  if (params.status) q.set('status', params.status);
  const res = await apiFetch<{ ok: boolean; data: RollLotOption[] }>(`/api/inventory/rolls/lots${q.toString() ? `?${q}` : ''}`);
  return res.data;
}

export type RollTaxonomyItemStatus =
  | 'AVAILABLE'
  | 'FULLY_RESERVED'
  | 'UNAVAILABLE_BALANCE'
  | 'OUT_OF_STOCK'
  | 'DEFINED_NO_HISTORY';

export interface RollTaxonomyColorDetail {
  colorId: string | null;
  name: string;
  code: string;
  hexColor: string | null;
  isActive: boolean;
  rollCount: number;
  availableRolls: number;
  reservedRolls: number;
  meters: number;
  kg: number;
  source: 'VARIANT' | 'ROLL' | 'TREE';
}

export interface RollTaxonomyOtherWarehouse {
  warehouseId: string;
  warehouseName: string;
  rolls: number;
  availableRolls: number;
  reservedRolls: number;
  externalJobRolls: number;
  otherUnavailableRolls: number;
  meters: number;
  kg: number;
}

export interface RollTaxonomyStatusItem {
  key: string;
  source: 'FABRIC_ITEM' | 'CATEGORY_TREE';
  itemId: string | null;
  categoryNodeId: string | null;
  name: string;
  commercialCode: string;
  internalCode: string;
  designCode: string;
  stage: 'RAW' | 'FINISHED' | null;
  season: string | null;
  status: RollTaxonomyItemStatus;
  statusLabel: string;
  message: string;
  balance: {
    availableRolls: number;
    availableMeters: number;
    availableKg: number;
    reservedRolls: number;
    reservedMeters: number;
    reservedKg: number;
    externalJobRolls: number;
    externalJobMeters: number;
    externalJobKg: number;
    otherUnavailableRolls: number;
    otherUnavailableMeters: number;
    otherUnavailableKg: number;
    soldRolls: number;
    inactiveRolls: number;
    totalPhysicalRolls: number;
  };
  visibleUnderFilters: {
    rolls: number;
    availableRolls: number;
    reservedRolls: number;
  };
  hiddenReasons: string[];
  /** رمز كل سبب بترتيب hiddenReasons، لترجمته. */
  hiddenReasonCodes?: Array<'OTHER_WAREHOUSE' | 'STAGE' | 'SEASON' | 'PATTERN' | 'COLOR' | 'LOT' | 'NOT_SELLABLE' | 'SCOPE' | 'STAGE_NOTE'>;
  otherAuthorizedWarehouses: RollTaxonomyOtherWarehouse[];
  history: {
    hasHistory: boolean;
    movementCount: number;
    lastMovementAt: string | null;
    lastMovementType: string | null;
    lastMovementRefNo: string | null;
    lastRollActivityAt: string | null;
  };
  colors: RollTaxonomyColorDetail[];
}

export interface RollTaxonomyStatusResponse {
  query: string;
  totalMatched: number;
  truncated: boolean;
  emptyMessage: string | null;
  items: RollTaxonomyStatusItem[];
}

export interface RollTaxonomyStatusParams {
  search: string;
  warehouseId?: string;
  stage?: 'RAW' | 'FINISHED';
  scope?: 'available' | 'sold' | 'inactive' | 'all';
  colorId?: string;
  lotNo?: string;
  season?: string;
  patternId?: string;
  limit?: number;
}

/** N-0232: بحث موحّد لحالة الخامات عبر المخزون وشجرة التصنيفات وسجل الحركات (قراءة فقط). */
export async function searchRollsTaxonomyStatus(
  params: RollTaxonomyStatusParams,
): Promise<RollTaxonomyStatusResponse> {
  const q = new URLSearchParams();
  q.set('search', params.search);
  if (params.warehouseId) q.set('warehouseId', params.warehouseId);
  if (params.stage) q.set('stage', params.stage);
  if (params.scope) q.set('scope', params.scope);
  if (params.colorId) q.set('colorId', params.colorId);
  if (params.lotNo) q.set('lotNo', params.lotNo);
  if (params.season) q.set('season', params.season);
  if (params.patternId) q.set('patternId', params.patternId);
  if (params.limit) q.set('limit', String(params.limit));
  const res = await apiFetch<{ ok: boolean; data: RollTaxonomyStatusResponse }>(
    `/api/inventory/rolls/taxonomy-search-status?${q.toString()}`,
  );
  return res.data;
}

export type BulkRollStatusAction = 'DEACTIVATE' | 'REACTIVATE';

export interface BulkRollStatusRollReport {
  id: string;
  barcode: string;
  rollNo: string | null;
  itemId: string;
  itemName: string;
  itemCode: string;
  stage: 'RAW' | 'FINISHED' | null;
  colorName: string;
  colorCode: string;
  warehouseId: string;
  warehouseName: string;
  status: RollStatus;
  entryBasis: 'LENGTH' | 'WEIGHT';
  lengthM: number;
  weightKg: number;
  eligible: boolean;
  blockingReasons: string[];
  hasOpeningImportHistory: boolean;
}

export interface BulkRollStatusPreviewResult {
  action: BulkRollStatusAction;
  targetStatus: 'INACTIVE' | 'AVAILABLE';
  canExecuteAll: boolean;
  missingIds: string[];
  unauthorizedCount: number;
  summary: {
    requestedCount: number;
    foundCount: number;
    eligibleCount: number;
    blockedCount: number;
    totalMeters: number;
    totalKg: number;
    eligibleMeters: number;
    eligibleKg: number;
    openingImportCount: number;
  };
  rolls: BulkRollStatusRollReport[];
}

export interface BulkRollStatusApplyResult {
  batchId: string;
  referenceNo: string;
  action: BulkRollStatusAction;
  targetStatus: 'INACTIVE' | 'AVAILABLE';
  updatedCount: number;
  totalMeters: number;
  totalKg: number;
  reason: string;
  executedAt: string;
  barcodes: string[];
}

export interface BulkRollStatusAuditEntry {
  id: string;
  action: string;
  batchId: string | null;
  referenceNo: string | null;
  reason: string;
  username: string;
  fullName: string | null;
  createdAt: string;
  rollCount: number;
  totalMeters: number;
  totalKg: number;
  barcodes: string[];
  itemSummary: string[];
}

/** N-0234: معاينة أهلية وتفاصيل التعطيل أو إعادة التفعيل الجماعية (قراءة فقط). */
export async function previewBulkRollStatus(
  rollIds: string[],
  action: BulkRollStatusAction,
): Promise<BulkRollStatusPreviewResult> {
  const res = await apiFetch<{ ok: boolean; data: BulkRollStatusPreviewResult }>(
    '/api/inventory/rolls/bulk-status/preview',
    {
      method: 'POST',
      body: JSON.stringify({ rollIds, action }),
    },
  );
  return res.data;
}

/** N-0234: تنفيذ التعطيل أو إعادة التفعيل الجماعية ذرياً (الكل أو لا شيء) مع سبب إلزامي وسجل تدقيق. */
export async function applyBulkRollStatus(
  rollIds: string[],
  action: BulkRollStatusAction,
  reason: string,
): Promise<BulkRollStatusApplyResult> {
  const res = await apiFetch<{ ok: boolean; data: BulkRollStatusApplyResult }>(
    '/api/inventory/rolls/bulk-status',
    {
      method: 'POST',
      body: JSON.stringify({ rollIds, action, reason }),
    },
  );
  return res.data;
}

/** N-0234: عرض سجل عمليات التعطيل وإعادة التفعيل الجماعية ضمن نطاق الفرع والمستودعات. */
export async function listBulkRollStatusAudit(limit = 50): Promise<BulkRollStatusAuditEntry[]> {
  const res = await apiFetch<{ ok: boolean; data: BulkRollStatusAuditEntry[] }>(
    `/api/inventory/rolls/bulk-status/audit?limit=${limit}`,
  );
  return res.data;
}



/** C-046: السعر العام للخامة (لكل خامة ووحدة، بعملة الفرع). */
export interface GeneralFabricCostRow {
  item_id: string; basis: 'METER' | 'KG'; item_name: string; internal_code: string | null; fabric_stage: string | null;
  rolls: number; stock_qty: number; uncosted_rolls: number; general_rolls: number; uncosted_sales: number;
  unit_cost: number | null; currency_code: string | null; updated_at: string | null; updated_by: string | null;
}
export interface GeneralFabricCostHistoryRow { basis: 'METER' | 'KG'; unit_cost: number; currency_code: string; notes: string | null; created_at: string; created_by: string | null }

export async function listGeneralFabricCosts(search: string, missingOnly: boolean): Promise<{ currencyCode: string; canEdit: boolean; rows: GeneralFabricCostRow[] }> {
  const q = new URLSearchParams({ search, missing: missingOnly ? '1' : '0' });
  return (await apiFetch<{ ok: boolean; data: { currencyCode: string; canEdit: boolean; rows: GeneralFabricCostRow[] } }>(`/api/inventory/rolls/general-costs?${q}`)).data;
}
export async function setGeneralFabricCost(payload: { itemId: string; basis: 'METER' | 'KG'; unitCost: number }): Promise<{ rolls: number; soldDocuments: number }> {
  return (await apiFetch<{ ok: boolean; data: { rolls: number; soldDocuments: number } }>('/api/inventory/rolls/general-costs/set', { method: 'POST', body: JSON.stringify(payload) })).data;
}
export async function generalFabricCostHistory(itemId: string): Promise<GeneralFabricCostHistoryRow[]> {
  return (await apiFetch<{ ok: boolean; data: GeneralFabricCostHistoryRow[] }>(`/api/inventory/rolls/general-costs/${itemId}/history`)).data;
}
