import { apiFetch } from './client';
import type { CartelaLabelDto } from './cartelaApi';
import type { ApiFabricColor } from './fabricColorsApi';

export interface CartelaColorSwatchDto {
  id: string;
  cartela_label_id: string;
  color_no: number;
  color_code: string;
  barcode_code: string;
  name_ar: string;
  name_tr: string;
  notes: string | null;
  image_url: string | null;
  /** ربط اختياري بلون حقيقي من كتالوج fabric_colors — بدل رابط الصورة الحر. */
  fabric_color_id: string | null;
  sort_order: number;
  created_at: string;
  updated_at: string;
  /** كود الخامة (كود الدسان) للكارتيلة الأم — يُطبع على ملصق اللون. */
  material_code?: string;
  /** DESIGN NO المحفوظ بالكارتيلة الرئيسية — يُعرض في عمود كود الدسان */
  dsan_code?: string;
}

/** صف فهرس كل ألوان الكارتيلات (جدول البحث/الشجرة). */
export interface CartelaColorIndexRow extends CartelaColorSwatchDto {
  cartela_title: string;
  cartela_serial: string;
  fabric_name: string;
  cartela_lifecycle?: string;
}

export type CartelaColorSwatchPayload = {
  colorCode: string;
  nameAr?: string;
  nameTr?: string;
  notes?: string | null;
  /** تُرسَل فقط من شاشات/نماذج قديمة — نموذج الإضافة الحالي لا يرسلها إطلاقاً،
   * فتبقى قيمة image_url القديمة بالسجل محفوظة دون تغيير عند التعديل. */
  imageUrl?: string | null;
  fabricColorId?: string | null;
  colorNo?: number;
};

export interface CartelaAmbiguousCandidate {
  id?: string;
  serial_no: string;
  title?: string;
  art_code?: string;
  design_no?: string;
  lifecycle?: string;
  lifecycle_reason?: string;
  barcode?: string;
  recovered?: string;
  color_count?: number;
  created_at?: string | null;
  linked?: boolean;
  fabric_item_id?: string | null;
  linked_item_name?: string | null;
  linked_item_code?: string | null;
  linked_item_stage?: string | null;
}

export type CartelaColorLookupResult = CartelaLabelDto & {
  recovered_token?: string;
  match_type: 'cartela' | 'color';
  color?: CartelaColorSwatchDto;
  color_archived?: boolean;
  color_archive_reason?: string;
};

export async function listCartelaColorsIndex(search = ''): Promise<CartelaColorIndexRow[]> {
  const qs = search.trim() ? `?search=${encodeURIComponent(search.trim())}` : '';
  const res = await apiFetch<{ ok: boolean; data: CartelaColorIndexRow[] }>(`/api/cartela/colors-index${qs}`);
  return res.data;
}

export async function listCartelaColors(cartelaId: string): Promise<CartelaColorSwatchDto[]> {
  const res = await apiFetch<{ ok: boolean; data: CartelaColorSwatchDto[] }>(
    `/api/cartela/${encodeURIComponent(cartelaId)}/colors`,
  );
  return res.data;
}

export async function createCartelaColor(
  cartelaId: string,
  payload: CartelaColorSwatchPayload,
): Promise<CartelaColorSwatchDto> {
  const res = await apiFetch<{ ok: boolean; data: CartelaColorSwatchDto }>(
    `/api/cartela/${encodeURIComponent(cartelaId)}/colors`,
    { method: 'POST', body: JSON.stringify(payload) },
  );
  return res.data;
}

export async function updateCartelaColor(
  colorId: string,
  payload: CartelaColorSwatchPayload,
): Promise<CartelaColorSwatchDto> {
  const res = await apiFetch<{ ok: boolean; data: CartelaColorSwatchDto }>(
    `/api/cartela/color-swatches/${encodeURIComponent(colorId)}`,
    { method: 'PUT', body: JSON.stringify(payload) },
  );
  return res.data;
}

/** اقتراحات ربط لون مقيّدة بنفس كود الدسان (art_code) لهذه الكارتيلة فقط —
 * ألوان مرتبطة فعلاً بكارتيلات أخرى من نفس التصميم، لا كامل كتالوج الشركة. */
export async function listCartelaColorCatalogOptions(
  cartelaId: string,
  search?: string,
): Promise<ApiFabricColor[]> {
  const qs = search ? `?search=${encodeURIComponent(search)}` : '';
  const res = await apiFetch<{ ok: boolean; data: ApiFabricColor[] }>(
    `/api/cartela/${encodeURIComponent(cartelaId)}/colors/catalog-options${qs}`,
  );
  return res.data;
}

export async function lookupCartelaScan(scan: string): Promise<CartelaColorLookupResult> {
  const qs = encodeURIComponent(scan.trim());
  const res = await apiFetch<{ ok: boolean; data: CartelaColorLookupResult }>(`/api/cartela/lookup?scan=${qs}`);
  return res.data;
}

export function cartelaColorDisplayName(color: CartelaColorSwatchDto): string {
  const parts = [color.name_ar, color.name_tr].map((v) => v.trim()).filter(Boolean);
  return parts.join(' / ') || color.color_code;
}
