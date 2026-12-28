import { mergePages, SERVER_MAX_PAGE } from './pagedAll';
import { apiFetch } from './client';

export interface ApiFabricItem {
  id: string;
  internal_code: string;
  supplier_code: string;
  name: string;
  fabric_type: string;
  unit: string;
  notes: string;
  is_active: boolean;
  category_id: string | null;
  supplier_id: string | null;
  category_name?: string;
  supplier_name?: string;
  /** كود التصميم ورقم التصميم الحقيقيان — مستقلان عن internal_code، مصدر
   * ART CODE / DESIGN NO بالكارتيله المرتبطة بهذه الخامة. */
  design_code?: string;
  design_no?: string;
  /** الموسم ونمط القماش (داخليان فقط). */
  season?: 'SUMMER' | 'WINTER' | 'UNCLASSIFIED';
  pattern_id?: string | null;
  pattern_name?: string | null;
  /** مواصفات الكارتيله المحفوظة على الخامة نفسها — تُسحَب تلقائياً عند إنشاء
   * كارتيله لنفس الخامة بدل تكرار إدخالها يدوياً. موجودة فقط باستجابة GET /:id. */
  composition_lines?: unknown[];
  care_symbols?: string[];
  width_value?: string;
  width_unit?: string;
  width_tolerance_enabled?: boolean;
  width_tolerance_percent?: number;
  weight_value?: string;
  weight_unit?: string;
  weight_tolerance_enabled?: boolean;
  weight_tolerance_percent?: number;
  created_at: string;
  updated_at: string;
}

export interface FabricItemPayload {
  name: string;
  internal_code: string;
  supplier_code?: string;
  fabric_type?: string;
  fabric_stage?: 'RAW' | 'FINISHED' | null;
  unit?: string;
  notes?: string;
  category_id?: string | null;
  supplier_id?: string | null;
  design_code?: string;
  design_no?: string;
  /** الموسم (داخلي): غير المُرسَل = لا تغيير عند التعديل، وغير مصنف عند الإنشاء. */
  season?: 'SUMMER' | 'WINTER' | 'UNCLASSIFIED';
  /** نمط القماش (داخلي): غير المُرسَل = لا تغيير، null = غير مصنف. */
  pattern_id?: string | null;
  /** اختياري بالكامل — بدون هذا الحقل لا تتغيّر التركيبة الحالية المحفوظة. */
  composition_lines?: Array<{ percent: number; fiberTypeId: string | null; fiberName: string }>;
}

export interface ApiFabricItemColorOption {
  color_id: string;
  name_ar: string;
  name_tr: string;
  color_code: string;
  hex_color: string | null;
  roll_count: number;
  total_meters: string;
  variant_id: string | null;
  variant_code: string | null;
}

export interface FabricItemsListParams {
  search?: string;
  /** فقط الخامات التي لها أتواب متوفرة بالمخزون */
  inStock?: boolean;
  /** شاشة الكارتيلات: مخزون مستودعات الكارتيلات المربوطة فقط (استبعاد الخام) */
  cartelaWh?: boolean;
  status?: 'active' | 'inactive';
  categoryId?: string;
  supplierId?: string;
  fabricType?: string;
  unit?: string;
  season?: 'SUMMER' | 'WINTER' | 'UNCLASSIFIED';
  /** فصل المرحلة: خام أو جاهز فقط. */
  stage?: 'RAW' | 'FINISHED';
  /** معرّف النمط أو none لغير المصنف. */
  patternId?: string;
  page?: number;
  pageSize?: number;
}

export interface FabricItemsListResult {
  data: ApiFabricItem[];
  total: number;
  page: number;
  pageSize: number;
}

export async function listFabricItems(params: FabricItemsListParams = {}): Promise<FabricItemsListResult> {
  if ((params.pageSize ?? 0) > SERVER_MAX_PAGE && (params.page ?? 1) === 1) {
    return mergePages((page, pageSize) => listFabricItems({ ...params, page, pageSize }), params.pageSize!);
  }
  const q = new URLSearchParams();
  if (params.search) q.set('search', params.search);
  if (params.inStock) q.set('inStock', '1');
  if (params.cartelaWh) q.set('cartelaWh', '1');
  if (params.status) q.set('status', params.status);
  if (params.categoryId) q.set('categoryId', params.categoryId);
  if (params.supplierId) q.set('supplierId', params.supplierId);
  if (params.fabricType) q.set('fabricType', params.fabricType);
  if (params.unit) q.set('unit', params.unit);
  if (params.season) q.set('season', params.season);
  if (params.stage) q.set('stage', params.stage);
  if (params.patternId) q.set('patternId', params.patternId);
  if (params.page) q.set('page', String(params.page));
  if (params.pageSize) q.set('pageSize', String(params.pageSize));
  const qs = q.toString() ? `?${q}` : '';
  const res = await apiFetch<FabricItemsListResult & { ok: boolean }>(`/api/fabric/items${qs}`);
  return res;
}

export async function getFabricItem(id: string): Promise<ApiFabricItem> {
  const res = await apiFetch<{ ok: boolean; data: ApiFabricItem }>(`/api/fabric/items/${id}`);
  return res.data;
}

/** ألوان الخامة الفعلية — اتحاد الفاريانتات المسجّلة مع الألوان الموجودة على
 * أتواب المستودع فعلياً، حتى لو لم تُسجَّل بعد كفاريانت. */
export async function getFabricItemColors(id: string): Promise<ApiFabricItemColorOption[]> {
  const res = await apiFetch<{ ok: boolean; data: ApiFabricItemColorOption[] }>(`/api/fabric/items/${id}/colors`);
  return res.data;
}

/** لون عُرف للخامة ولو نفدت أتوابه، مع أتوابه الموقوفة بالفحص. */
export interface InquiryColor {
  color_id: string | null;
  name_ar: string;
  name_tr: string;
  color_code: string;
  held_rolls: number;
  held_meters: number;
  held_kg: number;
}

export async function getInquiryColors(id: string): Promise<InquiryColor[]> {
  const res = await apiFetch<{ ok: boolean; data: InquiryColor[] }>(`/api/fabric/items/${id}/inquiry-colors`);
  return res.data;
}

export async function createFabricItem(payload: FabricItemPayload): Promise<ApiFabricItem> {
  const res = await apiFetch<{ ok: boolean; data: ApiFabricItem }>('/api/fabric/items', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return res.data;
}

export async function updateFabricItem(id: string, payload: FabricItemPayload): Promise<ApiFabricItem> {
  const res = await apiFetch<{ ok: boolean; data: ApiFabricItem }>(`/api/fabric/items/${id}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
  return res.data;
}

export async function toggleFabricItemStatus(id: string): Promise<{ id: string; is_active: boolean }> {
  const res = await apiFetch<{ ok: boolean; data: { id: string; is_active: boolean } }>(
    `/api/fabric/items/${id}/toggle-status`,
    { method: 'PATCH' },
  );
  return res.data;
}
