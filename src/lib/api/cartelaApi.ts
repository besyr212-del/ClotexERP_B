import { apiFetch, ApiRequestError } from './client';
import type { CartelaCareSymbolId, CartelaCompositionLine } from '../cartela/careSymbols';

export interface CartelaFiberType {
  id: string;
  name_en: string;
  sort_order: number;
  created_at: string;
}

export interface CartelaIdentity {
 lifecycle:'active'|'paused'|'replaced'|'cancelled';
 lifecycle_reason?:string;
 replacement_id?:string;
 replacement_serial?:string;
 original_serial?:string;
}
export async function requestCartelaPrint(
  id: string,
  reason = 'طلب طباعة الكارتيلة',
  opts?: { colorIds?: string[]; colorBarcodes?: string[] },
) {
  await apiFetch('/api/cartela/' + id + '/lifecycle/print', {
    method: 'POST',
    body: JSON.stringify({
      reason,
      ...(opts?.colorIds?.length ? { colorIds: opts.colorIds } : {}),
      ...(opts?.colorBarcodes?.length ? { colorBarcodes: opts.colorBarcodes } : {}),
    }),
  });
}
export interface CartelaLabelDto extends CartelaIdentity {
  id: string;
  title: string;
  art_code: string;
  design_no: string;
  colour: string;
  width_value: string;
  width_unit: string;
  width_tolerance_enabled: boolean;
  width_tolerance_percent: number;
  weight_value: string;
  weight_unit: string;
  weight_tolerance_enabled: boolean;
  weight_tolerance_percent: number;
  composition: string;
  composition_lines: CartelaCompositionLine[];
  care_symbols: CartelaCareSymbolId[];
  serial_no: string;
  show_logo: boolean;
  font_size_pt: number;
  fabric_item_id: string | null;
  fabric_variant_id: string | null;
  barcode_code: string | null;
  /** نوع الكارتيلة الخارجية: TREE مرتبطة بالشجرة، STANDALONE مستقلة، null قديمة/مرتبطة بصنف */
  external_kind?: 'TREE' | 'STANDALONE' | null;
  created_at: string;
  updated_at: string;
}

export interface CartelaLabelListItem extends CartelaIdentity {
  id: string;
  title: string;
  art_code: string;
  design_no: string;
  colour: string;
  serial_no: string;
  show_logo: boolean;
  width_value?: string;
  width_unit?: string;
  width_tolerance_enabled?: boolean;
  width_tolerance_percent?: number;
  weight_value?: string;
  weight_unit?: string;
  weight_tolerance_enabled?: boolean;
  weight_tolerance_percent?: number;
  composition_lines?: CartelaCompositionLine[];
  care_symbols?: CartelaCareSymbolId[];
  font_size_pt?: number;
  external_kind?: 'TREE' | 'STANDALONE' | null;
  fabric_item_id?: string | null;
  fabric_variant_id?: string | null;
  barcode_code?: string | null;
  color_count?: number;
  colors_in_stock?: number;
  /** مرتبطة بصنف في شجرة التصنيفات (مستقل عن توفر المخزون) */
  linked?: boolean;
  /** يوجد مخزون متاح/محجوز للصنف المربوط (مستقل عن حالة الربط) */
  has_stock?: boolean;
  stock_rolls?: number;
  stock_meters?: string;
  stock_kg?: string;
  reserved_rolls?: number;
  reserved_meters?: string;
  reserved_kg?: string;
  copies_tracked?: boolean;
  copies_available?: number | null;
  copies_held?: number;
  created_at: string;
  updated_at: string;
}

export type CartelaLabelPayload = {
  externalKind?: 'TREE' | 'STANDALONE' | null;
  treeLevel2Id?: string | null;
  title: string;
  artCode: string;
  designNo: string;
  colour: string;
  widthValue: string;
  widthUnit: string;
  widthToleranceEnabled: boolean;
  widthTolerancePercent: number;
  weightValue: string;
  weightUnit: string;
  weightToleranceEnabled: boolean;
  weightTolerancePercent: number;
  compositionLines: CartelaCompositionLine[];
  careSymbols: CartelaCareSymbolId[];
  serialNo: string;
  showLogo: boolean;
  fontSizePt: number;
  /** ربط فعلي بخامة حقيقية (وفاريانتها/لونها عند وجوده) — اختياري، يُستخدَم
   * فقط عند الإنشاء من خامة موجودة، وليس عند التعديل اليدوي الحر. */
  fabricItemId?: string | null;
  fabricVariantId?: string | null;
  /** لون من الأتواب الفعلية بالمستودع وقد لا يملك فاريانتاً مسجَّلاً بعد —
   * يُنشأ/يُربَط فاريانت حقيقي له تلقائياً عند الإنشاء/الربط الرجعي. */
  fabricColorId?: string | null;
};

export async function listCartelaFiberTypes(): Promise<CartelaFiberType[]> {
  const res = await apiFetch<{ ok: boolean; data: CartelaFiberType[] }>('/api/cartela/fiber-types');
  return res.data;
}

export async function createCartelaFiberType(nameEn: string): Promise<CartelaFiberType> {
  const res = await apiFetch<{ ok: boolean; data: CartelaFiberType }>('/api/cartela/fiber-types', {
    method: 'POST',
    body: JSON.stringify({ nameEn }),
  });
  return res.data;
}

export async function deleteCartelaFiberType(id: string): Promise<void> {
  await apiFetch(`/api/cartela/fiber-types/${id}`, { method: 'DELETE' });
}

export async function listCartelaLabels(search = '', warehouseIds: string[] = [],status='active'): Promise<CartelaLabelListItem[]> {
  const q = new URLSearchParams();
  q.set('status',status);
  if (search.trim()) q.set('search', search.trim());
  if (warehouseIds.length) q.set('warehouseIds', warehouseIds.join(','));
  const qs = q.toString() ? `?${q}` : '';
  const res = await apiFetch<{ ok: boolean; data: CartelaLabelListItem[] }>(`/api/cartela${qs}`);
  return res.data;
}

export interface CartelaLinkSuggestion {
  cartela_id: string; title: string; art_code: string; design_no: string; serial_no: string;
  item_id: string; item_name: string; internal_code: string | null; rolls_in_stock: number;
  /** ألوان الصنف الفعّالة (شجرة + مخزون) وأيّها بالمخزون */
  colors_count?: number; colors_in_stock?: number;
  /** ألوان شجرة التصنيفات الفعالة المطابقة وغير المضافة (حتى بلا مخزون) وأيّها بالمخزون */
  tree_colors_count?: number; tree_colors_in_stock?: number;
}

/** كارتيلات خارجية غير مربوطة لها صنف مطابق في المخزون (للتنبيه بالربط). */
export async function getCartelaLinkSuggestions(): Promise<CartelaLinkSuggestion[]> {
  const res = await apiFetch<{ ok: boolean; data: CartelaLinkSuggestion[] }>('/api/cartela/link-suggestions');
  return res.data;
}

export async function getCartelaLabel(id: string): Promise<CartelaLabelDto> {
  const res = await apiFetch<{ ok: boolean; data: CartelaLabelDto }>(`/api/cartela/${id}`);
  return res.data;
}

export async function generateCartelaLabel(payload: CartelaLabelPayload): Promise<CartelaLabelDto> {
  const res = await apiFetch<{ ok: boolean; data: CartelaLabelDto }>('/api/cartela/generate', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return res.data;
}

export async function createCartelaLabel(payload: CartelaLabelPayload): Promise<CartelaLabelDto> {
  const res = await apiFetch<{ ok: boolean; data: CartelaLabelDto }>('/api/cartela', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return res.data;
}

export async function updateCartelaLabel(id: string, payload: CartelaLabelPayload): Promise<CartelaLabelDto> {
  const res = await apiFetch<{ ok: boolean; data: CartelaLabelDto }>(`/api/cartela/${id}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
  return res.data;
}

export type CartelaOrderLookup = CartelaIdentity & {
  id: string;
  title: string;
  art_code: string;
  design_no: string;
  serial_no: string;
  width_value: string;
  weight_value: string;
  fabric_item_id: string | null;
  fabric_variant_id: string | null;
  match_type?: 'cartela' | 'color';
  color?: {
    id: string;
    color_code: string;
    barcode_code: string;
    name_ar: string;
    name_tr: string;
    image_url: string | null;
  };
};

export async function lookupCartelaByScan(scan: string): Promise<CartelaOrderLookup> {
  const qs = encodeURIComponent(scan.trim());
  const res = await apiFetch<{ ok: boolean; data: CartelaOrderLookup & Record<string, unknown> }>(
    `/api/cartela/lookup?scan=${qs}`,
  );
  const data = res.data;
  return {
    lifecycle:data.lifecycle,lifecycle_reason:data.lifecycle_reason,original_serial:data.original_serial,
    id: String(data.id),
    title: String(data.title ?? ''),
    art_code: String(data.art_code ?? ''),
    design_no: String(data.design_no ?? ''),
    serial_no: String(data.serial_no ?? ''),
    width_value: String(data.width_value ?? ''),
    weight_value: String(data.weight_value ?? ''),
    fabric_item_id: (data.fabric_item_id as string | null) ?? null,
    fabric_variant_id: (data.fabric_variant_id as string | null) ?? null,
    match_type: data.match_type === 'color' ? 'color' : 'cartela',
    color: data.color
      ? {
          id: String((data.color as { id: string }).id),
          color_code: String((data.color as { color_code: string }).color_code ?? ''),
          barcode_code: String((data.color as { barcode_code: string }).barcode_code ?? ''),
          name_ar: String((data.color as { name_ar: string }).name_ar ?? ''),
          name_tr: String((data.color as { name_tr: string }).name_tr ?? ''),
          image_url: (data.color as { image_url: string | null }).image_url ?? null,
        }
      : undefined,
  };
}

export type QuickCartelaDraftPayload = {
  serialNo: string;
  title?: string;
  artCode?: string;
  designNo?: string;
};

/** إنشاء مسودة كارتيلا إذا لم تُوجَد — أو إرجاع الموجودة */
export async function createQuickCartelaDraft(payload: QuickCartelaDraftPayload): Promise<CartelaLabelDto> {
  const res = await apiFetch<{ ok: boolean; data: CartelaLabelDto }>('/api/cartela/quick-draft', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return res.data;
}

/** يضمن وجود كارتيلا لباركود غير مسجّل (مسودة قابلة للتعديل لاحقاً) */
export async function ensureQuickCartelaDraft(payload: QuickCartelaDraftPayload): Promise<CartelaLabelDto | null> {
  const scan = payload.serialNo.trim();
  if (!scan) return null;
  try {
    await lookupCartelaByScan(scan);
    return null;
  } catch (e) {
    if (!(e instanceof ApiRequestError) || e.statusCode !== 404) throw e;
  }
  return createQuickCartelaDraft(payload);
}

export function parseCompositionLines(raw: unknown): CartelaCompositionLine[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((line) => {
      const row = line as Record<string, unknown>;
      return {
        percent: Number(row.percent ?? 0),
        fiberTypeId: typeof row.fiberTypeId === 'string' ? row.fiberTypeId : null,
        fiberName: String(row.fiberName ?? row.fiber_name ?? '').trim(),
      };
    })
    .filter((line) => line.percent > 0 && line.fiberName);
}

export function cartelaDtoToPayload(row: CartelaLabelDto): CartelaLabelPayload {
  const lines = parseCompositionLines(row.composition_lines);
  return {
    title: row.title ?? '',
    artCode: row.art_code ?? '',
    designNo: row.design_no ?? '',
    colour: row.colour ?? '',
    widthValue: row.width_value ?? '',
    widthUnit: row.width_unit ?? 'cm',
    widthToleranceEnabled: Boolean(row.width_tolerance_enabled),
    widthTolerancePercent: Number(row.width_tolerance_percent ?? 3),
    weightValue: row.weight_value ?? '',
    weightUnit: row.weight_unit ?? 'gr/m²',
    weightToleranceEnabled: Boolean(row.weight_tolerance_enabled),
    weightTolerancePercent: Number(row.weight_tolerance_percent ?? 5),
    compositionLines: lines.length ? lines : [{ percent: 0, fiberTypeId: null, fiberName: '' }],
    careSymbols: Array.isArray(row.care_symbols) ? row.care_symbols : [],
    serialNo: row.serial_no ?? '',
    showLogo: Boolean(row.show_logo),
    fontSizePt: Number(row.font_size_pt ?? 6.8),
  };
}

/** الهوية الرسمية الموحّدة للكارتيلة: ART CODE ثم DESIGN NO ثم SERIAL (دون عرض الاسم المختصر التاريخي). */
export function cartelaPrimaryIdentity(row: {
  art_code?: string | null;
  design_no?: string | null;
  serial_no?: string | null;
  artCode?: string | null;
  designNo?: string | null;
  serialNo?: string | null;
}): { artCode: string; designNo: string; serialNo: string; headline: string } {
  const artCode = String(row.art_code ?? row.artCode ?? '').trim();
  const designNo = String(row.design_no ?? row.designNo ?? '').trim();
  const serialNo = String(row.serial_no ?? row.serialNo ?? '').trim();
  const parts = [artCode, designNo].filter(Boolean);
  const headline = parts.length > 0 ? parts.join(' · ') : serialNo ? `#${serialNo}` : 'كارتيلة غير مكتملة الهوية';
  return { artCode, designNo, serialNo, headline };
}

export function cartelaListLabel(row: CartelaLabelListItem): string {
  return cartelaPrimaryIdentity(row).headline;
}

export interface CartelaSpecsCandidate {
  cartelaId: string;
  serialNo: string;
  artCode: string;
  designNo: string;
  widthCm: number | null;
  gsm: number | null;
  linked: boolean;
}

export interface CartelaSpecsMatchResult {
  status: 'NONE' | 'UNIQUE' | 'MULTIPLE';
  match: CartelaSpecsCandidate | null;
  candidates: CartelaSpecsCandidate[];
}

export async function fetchCartelaSpecsMatch(params: {
  artCode?: string | null;
  designNo?: string | null;
  itemId?: string | null;
}): Promise<CartelaSpecsMatchResult> {
  const q = new URLSearchParams();
  if (params.artCode?.trim()) q.set('artCode', params.artCode.trim());
  if (params.designNo?.trim()) q.set('designNo', params.designNo.trim());
  if (params.itemId?.trim()) q.set('itemId', params.itemId.trim());
  const qs = q.toString();
  if (!qs) return { status: 'NONE', match: null, candidates: [] };
  const res = await apiFetch<{ ok: boolean; data: CartelaSpecsMatchResult }>(`/api/fabric/items/cartela-specs-match?${qs}`);
  return res.data;
}

export interface QuickInquiryWarehouseLot {
  warehouseId: string;
  warehouseName: string;
  lotNo: string;
  availableRolls: number;
  reservedRolls: number;
  availableMeters: number;
  reservedMeters: number;
  availableKg: number;
  reservedKg: number;
}

export interface QuickInquiryColorRow {
  key: string;
  cartelaColorId: string | null;
  fabricColorId: string | null;
  colorCode: string;
  colorName: string;
  barcodeCode: string | null;
  inCartela: boolean;
  availableRolls: number;
  reservedRolls: number;
  availableMeters: number;
  reservedMeters: number;
  availableKg: number;
  reservedKg: number;
  exhausted: boolean;
  warehousesLots: QuickInquiryWarehouseLot[];
}

export interface CartelaQuickInquiryResult {
  cartela: {
    id: string;
    serialNo: string;
    artCode: string;
    designNo: string;
    widthValue: string;
    widthUnit: string;
    weightValue: string;
    weightUnit: string;
    lifecycle: string;
    lifecycleReason: string | null;
    externalKind: string | null;
    fabricItemId: string | null;
    fabricItemName: string | null;
    linked: boolean;
  };
  linked: boolean;
  summary: {
    availableRolls: number;
    reservedRolls: number;
    availableMeters: number;
    reservedMeters: number;
    availableKg: number;
    reservedKg: number;
    totalColors: number;
    inStockColors: number;
  } | null;
  custody: {
    tracked: boolean;
    available: number | null;
    held: number;
    late: number;
  };
  colors: QuickInquiryColorRow[];
}

export async function fetchCartelaQuickInquiry(id: string, warehouseIds: string[] = []): Promise<CartelaQuickInquiryResult> {
  const qs = warehouseIds.length ? `?warehouseIds=${encodeURIComponent(warehouseIds.join(','))}` : '';
  const res = await apiFetch<{ ok: boolean; data: CartelaQuickInquiryResult }>(`/api/cartela/${id}/quick-inquiry${qs}`);
  return res.data;
}

export interface CartelaPerformanceRow {
  cartelaId: string;
  serialNo: string;
  artCode: string;
  designNo: string;
  linked: boolean;
  deliveriesTotal: number;
  activeHeld: number;
  lateHeld: number;
  uniqueCustomers: number;
  linkedActiveReservations: number;
  linkedConfirmedSalesLines: number;
}

export interface CartelaPerformanceSummary {
  indicatorSourceAr: string;
  custodyKpis: {
    availableCopies: number;
    heldCopies: number;
    lateCopies: number;
    noDueCopies: number;
  };
  rows: CartelaPerformanceRow[];
}

export async function fetchCartelaPerformance(): Promise<CartelaPerformanceSummary> {
  const res = await apiFetch<{ ok: boolean; data: CartelaPerformanceSummary }>('/api/cartela/performance');
  return res.data;
}

export const CARTELA_PERCENT_OPTIONS = Array.from({ length: 100 }, (_, index) => index + 1);

export interface SiblingColor {
  itemId: string;
  itemName: string;
  colorId: string;
  colorCode: string | null;
  colorName: string | null;
  /** STOCK = لون بأتواب متاحة بالمخزون؛ TREE = لون فعّال بشجرة التصنيف فقط */
  source?: 'STOCK' | 'TREE';
  stockRolls?: number;
}
export interface SiblingColorsResult {
  linked: boolean;
  designCode: string;
  candidates: SiblingColor[];
}
export interface CloneSiblingsResult {
  created: { id: string; colorCode: string | null; colorName: string | null; barcodeCode: string }[];
  failed: { colorCode: string | null; colorName: string | null; message: string }[];
}

/** ألوان الخامة الأخرى بنفس كود الدسان التي بلا كارتيلة (ملاحظة بشير). */
export async function listSiblingColors(cartelaId: string): Promise<SiblingColorsResult> {
  const res = await apiFetch<{ ok: boolean; data: SiblingColorsResult }>(`/api/cartela/${cartelaId}/sibling-colors`);
  return res.data;
}

export async function cloneCartelaSiblings(cartelaId: string, colors: { itemId: string; colorId: string }[]): Promise<CloneSiblingsResult> {
  const res = await apiFetch<{ ok: boolean; data: CloneSiblingsResult }>(`/api/cartela/${cartelaId}/clone-siblings`, {
    method: 'POST',
    body: JSON.stringify({ colors }),
  });
  return res.data;
}

// ───── المرحلة 2: اقتراح/إضافة الألوان الفرعية من شجرة التصنيفات ─────
export interface TreeColorCandidate { categoryId: string; codeCategoryId: string; colorName: string; colorCode: string; source: 'STOCK' | 'TREE'; stockRolls: number; stockMeters: number }
export interface StockUnmappedColor { colorName: string; colorCode: string; reason: 'CODE_DIFFERS' | 'NAME_DIFFERS' | 'NOT_IN_TREE'; treeCodes: string[]; treeNames: string[]; stockRolls: number; stockMeters: number }
export interface TreeColorBlocked { categoryId: string; colorName: string; reason: 'NO_CODE' | 'MULTIPLE_CODES' | 'INVALID_CODE'; codes: string[] }
export interface TreeColorSuggestions { cartelaId: string; linked: boolean; treeMatched: boolean; material: string; dsan: string; level1Id: string | null; level2Id: string | null; candidates: TreeColorCandidate[]; blocked: TreeColorBlocked[]; alreadyAdded: number; /** ألوان بالمخزون غير معرّفة بالشجرة (للمراجعة) */ stockUnmapped?: StockUnmappedColor[]; ambiguousMatches: { level1Id: string; level2Id: string; material: string; dsan: string; stage: string | null }[]; /** كود دسان الكارتيلة يخالف صنفها المرتبط: لا اقتراحات */ identityMismatch?: string | null }
export interface TreeColorSummaryRow { cartelaId: string; serialNo: string; title: string; material: string; dsan: string; linked: boolean; available: number; inStock: number; blocked: number }
export async function fetchTreeColorSuggestions(cartelaId: string, level2Id?: string | null): Promise<TreeColorSuggestions> {
  return (await apiFetch<{ ok: boolean; data: TreeColorSuggestions }>(`/api/cartela/${cartelaId}/color-suggestions${level2Id ? `?level2Id=${level2Id}` : ''}`)).data;
}
export async function addTreeColorsToCartela(cartelaId: string, categoryIds: string[], level2Id?: string | null): Promise<{ created: { id: string; colorCode: string; colorName: string; barcodeCode: string }[]; skipped: { colorCode: string; colorName: string; message: string }[] }> {
  return (await apiFetch<{ ok: boolean; data: never }>(`/api/cartela/${cartelaId}/color-suggestions`, { method: 'POST', body: JSON.stringify({ categoryIds, ...(level2Id ? { level2Id } : {}) }) })).data;
}
export interface ConvertToTreePreview {
  alreadyLinked: boolean; treeMatched: boolean; material: string; dsan: string; level2Id: string | null; serialNo: string;
  ambiguousMatches: { level2Id: string; materialName?: string; dsan?: string }[];
  colours: { cartelaColorId: string; colorNo: number; colorCode: string; name: string; status: 'MATCHED' | 'NAME_DIFFERS' | 'NOT_IN_TREE'; treeName?: string }[];
  summary: { matched: number; nameDiffers: number; notInTree: number; treeOnly: number };
}
export async function previewConvertCartelaToTree(cartelaId: string, level2Id?: string | null): Promise<ConvertToTreePreview> {
  return (await apiFetch<{ ok: boolean; data: ConvertToTreePreview }>(`/api/cartela/${cartelaId}/convert-to-tree/preview${level2Id ? `?level2Id=${level2Id}` : ''}`)).data;
}
export async function convertCartelaToTree(cartelaId: string, level2Id?: string | null): Promise<{ linkedColours: number }> {
  return (await apiFetch<{ ok: boolean; data: { linkedColours: number } }>(`/api/cartela/${cartelaId}/convert-to-tree`, { method: 'POST', body: JSON.stringify({ confirm: true, ...(level2Id ? { level2Id } : {}) }) })).data;
}
export async function linkCartelaToTree(cartelaId: string, level2Id?: string | null): Promise<{ itemId: string; alreadyLinked: boolean }> {
  return (await apiFetch<{ ok: boolean; data: { itemId: string; alreadyLinked: boolean } }>(`/api/cartela/${cartelaId}/link-tree`, { method: 'POST', body: JSON.stringify(level2Id ? { level2Id } : {}) })).data;
}
/** إضافة لون وكوده إلى شجرة التصنيفات من داخل الكارتيلة (ثم إضافته للكارتيلة افتراضياً). */
export async function addColorToTreeFromCartela(cartelaId: string, input: { name: string; code: string; level2Id?: string | null; addToCartela?: boolean }): Promise<{ categoryId: string; codeCategoryId: string; createdColour: boolean; createdCode: boolean }> {
  return (await apiFetch<{ ok: boolean; data: { categoryId: string; codeCategoryId: string; createdColour: boolean; createdCode: boolean } }>(`/api/cartela/${cartelaId}/tree-colors`, { method: 'POST', body: JSON.stringify({ ...input, level2Id: input.level2Id ?? undefined }) })).data;
}
export async function fetchTreeColorSummary(): Promise<TreeColorSummaryRow[]> {
  return (await apiFetch<{ ok: boolean; data: TreeColorSummaryRow[] }>('/api/cartela/color-suggestions-summary')).data;
}

export interface CartelaWarehouse { id: string; name: string; linked: boolean }
export async function listCartelaWarehouses(): Promise<CartelaWarehouse[]> {
  const res = await apiFetch<{ ok: boolean; data: CartelaWarehouse[] }>('/api/cartela/warehouses');
  return res.data;
}
export async function saveCartelaWarehouses(warehouseIds: string[]): Promise<void> {
  await apiFetch('/api/cartela/warehouses', { method: 'PUT', body: JSON.stringify({ warehouseIds }) });
}

// ───── «مطابقة مع المخزون»: شجرة ⟷ مخزون ⟷ كارتيلة ─────
export type ReconcileStatus = 'MATCHED' | 'TREE_STOCK_NOT_IN_CARTELA' | 'STOCK_NOT_IN_TREE' | 'DIFFERS' | 'TREE_NO_STOCK' | 'CARTELA_NOT_IN_TREE';
export type ReviewState = 'NOT_REVIEWED' | 'NEEDS_RECONCILE' | 'PARTIAL' | 'APPROVED' | 'NEW_DIFFERENCES';
export type ReconcileAction = 'ADOPT_TREE' | 'ADOPT_STOCK' | 'ADOPT_CARTELA' | 'MANUAL_EDIT' | 'ADD_SHADE' | 'CARTELA_ONLY' | 'MERGE_INTO' | 'SWAP_CODES' | 'DEFER';
export interface ReconcileQty { rolls: number; meters: number; kg: number; availableRolls: number; reservedRolls: number; availableMeters: number; reservedMeters: number; availableKg: number; reservedKg: number }
export interface ReconcileBreakdown { available: number; reserved: number; sold: number; externalMfg: number }
export interface LinkedCartelaInfo { id: string; serialNo: string; title: string; colorCount: number; approved: boolean }
export interface AffectedCartelaPreview {
  id: string; serialNo: string; title: string; hasColor: boolean;
  currentName: string | null; currentCode: string | null; barcodeCode: string | null;
  willUpdate: boolean; willConflict: boolean;
}
export interface UnifiedReconcilePreview {
  previewToken: string;
  item: { id: string | null; name: string; dsan: string; stage: 'FINISHED'; branchName: string };
  before: { name: string | null; code: string | null };
  after: { name: string | null; code: string | null };
  rolls: { count: number; barcodes: string[]; totalBarcodes: number };
  totals: { meters: number; kg: number };
  breakdown: ReconcileBreakdown;
  affectedCartelas: AffectedCartelaPreview[];
  changes: { create: string[]; update: string[]; deactivate: string[] };
  conflicts: { resolved: string[]; remaining: string[] };
  warnings: string[];
  blockers: string[];
}
export interface ReconcileRow {
  key: string; colorName: string;
  treeName: string | null; treeCode: string | null; treeCategoryId: string | null; treeCodeCategoryId: string | null;
  stockName: string | null; stockCode: string | null; stockColorIds: string[];
  cartelaName: string | null; cartelaCode: string | null; cartelaColorId: string | null;
  qty: ReconcileQty; status: ReconcileStatus; related: { source: 'TREE' | 'STOCK' | 'CARTELA'; name: string; code: string }[];
  suggestedAction: string; deferredNote: string | null; allowedActions: ReconcileAction[];
  blockedReason: string | null;
  suggestedTargetCodeCategoryId: string | null;
}
export interface ReconcileResult {
  cartelaId: string; serialNo: string; material: string; dsan: string; treeMatched: boolean; level1Id: string | null; level2Id: string | null;
  branchName?: string; fabricItemId?: string | null; matchedItemIds?: string[]; stage?: 'FINISHED';
  ambiguousItems?: Array<{ id: string; name: string; code: string; stage: string | null; rolls: number }>;
  linkedCartelas?: LinkedCartelaInfo[];
  previewToken?: string;
  rows: ReconcileRow[]; counts: Record<ReconcileStatus, number>; remaining: number; totals: { rolls: number; meters: number; kg: number };
  review: { state: ReviewState; approved: boolean; reviewedAt: string | null; reviewedBy: string | null; approvedAt: string | null; approvedBy: string | null; newKeys: string[] };
}
export interface ReconcilePermissions { move: boolean; edit: boolean; undo: boolean; merge: boolean; audit?: boolean; delete?: boolean; approveBulk?: boolean }
export interface ReconcileRoll { id: string; barcode: string; qty: number; entry_basis: string | null; status: string; warehouse: string | null; lot_no: string | null }
export interface ReconcileResolveResult { action: ReconcileAction; preview: boolean; applied: boolean; summary: Record<string, any>; warnings: string[]; unifiedPreview?: UnifiedReconcilePreview; actionId?: string; operationId?: string | null }
export interface ReconcileActionLog { id: string; action: string; color_key: string | null; note: string | null; reason: string | null; status: string; created_at: string; user_name: string | null }
export async function fetchStockReconcile(cartelaId: string, opts?: { itemId?: string | null; level2Id?: string | null }): Promise<{ data: ReconcileResult; permissions: ReconcilePermissions }> {
  const sp = new URLSearchParams();
  if (opts?.itemId) sp.set('itemId', opts.itemId);
  if (opts?.level2Id) sp.set('level2Id', opts.level2Id);
  const qs = sp.toString();
  return await apiFetch(`/api/cartela/${cartelaId}/stock-reconcile${qs ? '?' + qs : ''}`);
}
export async function fetchReconcileRolls(cartelaId: string, rowKey: string, itemId?: string | null): Promise<ReconcileRoll[]> {
  const qs = itemId ? `&itemId=${encodeURIComponent(itemId)}` : '';
  return (await apiFetch<{ ok: boolean; data: { rolls: ReconcileRoll[] } }>(`/api/cartela/${cartelaId}/stock-reconcile/rolls?rowKey=${encodeURIComponent(rowKey)}${qs}`)).data.rolls;
}
export async function fetchReconcileActions(cartelaId: string): Promise<ReconcileActionLog[]> {
  return (await apiFetch<{ ok: boolean; data: ReconcileActionLog[] }>(`/api/cartela/${cartelaId}/stock-reconcile/actions`)).data;
}
export async function resolveStockReconcile(cartelaId: string, body: {
  action: ReconcileAction; rowKey: string; targetCodeCategoryId?: string | null;
  swapWithRowKey?: string | null; manualName?: string | null; manualCode?: string | null;
  rollIds?: string[]; updateTree?: boolean; updateStock?: boolean; selectedCartelaIds?: string[];
  chosenItemId?: string | null; regenerateBarcode?: boolean; previewToken?: string | null;
  reason: string; note?: string | null; requestKey: string; preview: boolean;
}): Promise<ReconcileResolveResult> {
  return (await apiFetch<{ ok: boolean; data: ReconcileResolveResult }>(`/api/cartela/${cartelaId}/stock-reconcile/resolve`, { method: 'POST', body: JSON.stringify(body) })).data;
}
export async function undoStockReconcile(cartelaId: string, actionId: string): Promise<void> {
  await apiFetch(`/api/cartela/${cartelaId}/stock-reconcile/undo`, { method: 'POST', body: JSON.stringify({ actionId }) });
}
export async function approveStockReconcile(cartelaId: string, chosenItemId?: string | null): Promise<ReconcileResult> {
  return (await apiFetch<{ ok: boolean; data: ReconcileResult }>(`/api/cartela/${cartelaId}/stock-reconcile/approve`, { method: 'POST', body: JSON.stringify(chosenItemId ? { chosenItemId } : {}) })).data;
}
export interface ReconcileSummaryRow { serialNo?: string; cartelaId: string; state: ReviewState; remaining: number; reviewedBy: string | null; reviewedAt: string | null; newKeys: number }
export async function fetchReconcileSummary(): Promise<ReconcileSummaryRow[]> {
  return (await apiFetch<{ ok: boolean; data: ReconcileSummaryRow[] }>('/api/cartela/stock-reconcile-summary')).data;
}

// ───── N-0231: التصحيح الجماعي للألوان والأكواد داخل نافذة المطابقة ─────
export type BulkRowSourceKind = 'STOCK' | 'EMPTY_VARIANT' | 'TREE_ONLY' | 'CARTELA_ONLY';
export type BulkRowStatus = 'MATCHED' | 'DIFFERS' | 'MISSING_IN_CARTELA' | 'STOCK_NOT_IN_TREE' | 'EMPTY_DEF' | 'CARTELA_ONLY';
export interface BulkOriginalEntry { name: string; code: string; rolls: number; files: string[] }
export interface BulkColorSharing {
  isShared: boolean; isGlobal: boolean; unlinkedCartelas: number; otherCompany: boolean;
  otherItems: Array<{ itemId: string; name: string; code: string; rolls: number; variants: number; cartelaColors: number; otherCompany: boolean }>;
}
export interface BulkItemOriginals {
  hasSource: boolean;
  hasConflictingSources: boolean;
  names: string[];
  codes: string[];
  entries: BulkOriginalEntry[];
}
export interface BulkItemPatchInput { name?: string | null; code?: string | null; designNo?: string | null }
export interface BulkApprovedDecision {
  operationId: string; itemId: string; approvedFingerprint: string;
  approvedRollIds: string[]; decidedAt: string; decidedByUserId: string | null;
  reason: string; resolvedConflictKinds: string[]; differsFromImportOriginal: boolean;
}
export interface BulkColorRow {
  rowKey: string;
  sourceKind: BulkRowSourceKind;
  colorId: string | null;
  variantIds: string[];
  variantActive: boolean | null;
  originalImport: { hasSource: boolean; hasConflictingSources?: boolean; label: string; entries: BulkOriginalEntry[]; noSourceRolls: number };
  tree: { l3Id: string; l4Id: string; name: string; code: string; isActive: boolean } | null;
  stock: {
    colorId: string | null; name: string; code: string;
    rolls: number; meters: number; kg: number; reserved: number; available: number; sold: number; externalMfg: number;
    colorActive: boolean | null;
  } | null;
  cartela: { id: string; cartelaId?: string; colorNo: number; name: string; code: string; barcodeCode: string; fabricColorId: string | null; serialNo?: string } | null;
  isEmpty: boolean;
  isShared: boolean;
  sharing: BulkColorSharing;
  status: BulkRowStatus;
  statusLabel: string;
  conflicts: string[];
  defaultTargetName: string;
  defaultTargetCode: string;
  canAddToCartela: boolean;
  canDeactivateEmpty: boolean;
  manualCorrection?: { opId: string; opType: string; at: string; userName: string; reason: string; displayOnly?: boolean } | null;
}
export interface BulkColorTableResult {
  cartela: { id: string; serialNo: string; title: string };
  item: { id: string | null; name: string; dsan: string; designNo?: string; stage: 'RAW' | 'FINISHED' | null; branchName: string };
  treeMatched: boolean;
  level1Id: string | null;
  level2Id: string | null;
  ambiguousItems: Array<{ id: string; name: string; code: string; stage: string | null; rolls: number }>;
  linkedCartelas: LinkedCartelaInfo[];
  rows: BulkColorRow[];
  totals: { rows: number; emptyRows: number; sharedRows: number; rolls: number; meters: number; kg: number; reserved: number; conflicts: number };
  previewToken: string;
  itemOriginals?: BulkItemOriginals;
  approvedDecision?: BulkApprovedDecision | null;
  auditFingerprint?: string;
}
export interface BulkRollDetail {
  id: string; barcode: string; rollNo: string | null; lotNo: string | null;
  quantity: number; unit: 'm' | 'kg'; actualWeightKg: number | null;
  status: string; warehouse: string | null;
  origName: string | null; origCode: string | null;
  origItemName?: string | null; origItemCode?: string | null;
  hasConflictingSources?: boolean;
  sourceFile: string | null;
}
export interface BulkEditRowInput {
  rowKey: string;
  rollIds?: string[];
  targetName: string;
  targetCode: string;
  addToCartela?: boolean;
  deactivateEmpty?: boolean;
  isolateShared?: boolean;
}
export interface BulkCartelaHeaderUpdate {
  cartelaId: string;
  serialNo: string;
  oldTitle: string;
  oldArtCode: string;
  oldDesignNo: string;
  newTitle: string;
  newArtCode: string;
  newDesignNo: string;
}
export interface BulkPreviewResult {
  ok: boolean;
  previewToken: string;
  item: BulkColorTableResult['item'];
  cartela: BulkColorTableResult['cartela'];
  itemPatch?: { oldName: string; oldCode: string; oldDesignNo?: string; newName: string; newCode: string; newDesignNo?: string; designNoChanged?: boolean; changed: boolean } | null;
  cartelaHeaderUpdates?: BulkCartelaHeaderUpdate[];
  needsTreeChainCreate?: boolean;
  preserveBarcodes: boolean;
  totals: { changedRolls: number; meters: number; kg: number };
  breakdown: ReconcileBreakdown;
  barcodes: string[];
  totalBarcodes: number;
  sharedIsolations: Array<{ rowKey: string; label: string; targetName: string; targetCode: string; otherItems: string[]; isGlobal: boolean; unlinkedCartelas: number }>;
  treeMoves: Array<{ l3Id: string; l4Id: string; oldName: string; oldCode: string; newName: string; newCode: string }>;
  treeDeactivations: Array<{ l3Id: string; l4Id: string; oldName: string; oldCode: string }>;
  treeCreates: Array<{ name: string; code: string }>;
  variantDeactivations: Array<{ id: string; colorId: string; label: string }>;
  cartelaUpdates: Array<{ cartelaColorId: string; cartelaId: string; serialNo: string; title: string; oldName: string; oldCode: string; oldBarcode: string; newName: string; newCode: string; newBarcode: string }>;
  cartelaAdditions: Array<{ cartelaId: string; serialNo: string; title: string; nameAr: string; colorCode: string; previewBarcode: string }>;
  cartelaDeletions?: Array<{ cartelaColorId: string; cartelaId: string; serialNo: string; title: string; nameAr: string; colorCode: string; barcodeCode: string }>;
  cartelaRelinks?: Array<{ cartelaColorId: string; cartelaId: string; serialNo: string; title: string; nameAr: string; colorCode: string; barcodeCode: string; oldFabricColorId: string | null }>;
  excludedCartelas: Array<{ id: string; serialNo: string; title: string; approved: boolean }>;
  conflicts: string[];
  remainingConflicts: string[];
  blockers: string[];
  warnings: string[];
  hasAnyChange: boolean;
}
export async function fetchBulkColorTable(
  cartelaId: string,
  itemId?: string | null,
): Promise<{ data: BulkColorTableResult; permissions: ReconcilePermissions }> {
  const qs = itemId ? `?itemId=${encodeURIComponent(itemId)}` : '';
  return await apiFetch(`/api/cartela/${cartelaId}/stock-reconcile/bulk-table${qs}`);
}
export async function fetchBulkRowRolls(cartelaId: string, rowKey: string, itemId?: string | null): Promise<BulkRollDetail[]> {
  const qs = itemId ? `&itemId=${encodeURIComponent(itemId)}` : '';
  return (await apiFetch<{ ok: boolean; data: { rolls: BulkRollDetail[] } }>(
    `/api/cartela/${cartelaId}/stock-reconcile/bulk-rolls?rowKey=${encodeURIComponent(rowKey)}${qs}`,
  )).data.rolls;
}
export async function previewBulkColors(
  cartelaId: string,
  body: { chosenItemId?: string | null; rows: BulkEditRowInput[]; targets?: { stock?: boolean; tree?: boolean; cartelaIds?: string[]; preserveBarcodes?: boolean } },
): Promise<BulkPreviewResult> {
  return (await apiFetch<{ ok: boolean; data: BulkPreviewResult }>(
    `/api/cartela/${cartelaId}/stock-reconcile/bulk-preview`,
    { method: 'POST', body: JSON.stringify(body) },
  )).data;
}
export async function applyBulkColors(
  cartelaId: string,
  body: { chosenItemId?: string | null; rows: BulkEditRowInput[]; targets?: { stock?: boolean; tree?: boolean; cartelaIds?: string[]; preserveBarcodes?: boolean }; previewToken?: string | null; reason: string; requestKey: string },
): Promise<{ operationId: string; duplicate: boolean; summary: Record<string, any> }> {
  return (await apiFetch<{ ok: boolean; data: { operationId: string; duplicate: boolean; summary: Record<string, any> } }>(
    `/api/cartela/${cartelaId}/stock-reconcile/bulk-apply`,
    { method: 'POST', body: JSON.stringify(body) },
  )).data;
}

