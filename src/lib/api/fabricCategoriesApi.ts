import { apiFetch } from './client';

export interface ApiCategory {
  id: string;
  parent_id: string | null;
  code: string;
  name: string;
  is_active: boolean;
  fabric_stage?: 'RAW' | 'FINISHED' | null;
  children?: ApiCategory[];
  sync?: {
    itemsUpdated: number;
    colorsUpdated: number;
    cartelaColorsUpdated?: number;
  };
}

export interface CategoryPayload {
  code: string;
  name: string;
  parent_id?: string | null;
  /** مرحلة شجرة الجذر الجديد (الفروع ترث من أصلها) */
  fabric_stage?: 'RAW' | 'FINISHED' | null;
}

export async function listCategories(
  params: { search?: string; parentId?: string | null; stage?: 'RAW' | 'FINISHED' | '' | null; includeInactive?: boolean } = {},
): Promise<ApiCategory[]> {
  const q = new URLSearchParams();
  if (params.search) q.set('search', params.search);
  if (params.stage) q.set('stage', params.stage);
  if (params.includeInactive) q.set('includeInactive', '1');
  if (params.parentId !== undefined) {
    q.set('parentId', params.parentId === null ? 'root' : params.parentId);
  }
  const qs = q.toString() ? `?${q}` : '';
  const res = await apiFetch<{ ok: boolean; data: ApiCategory[] }>(`/api/fabric/categories${qs}`);
  return res.data;
}

export async function getCategoryPath(id: string): Promise<ApiCategory[]> {
  const res = await apiFetch<{ ok: boolean; data: ApiCategory[] }>(`/api/fabric/categories/path/${id}`);
  return res.data;
}

export async function getCategoryTree(stage?: 'RAW' | 'FINISHED' | '' | null): Promise<ApiCategory[]> {
  const res = await apiFetch<{ ok: boolean; data: ApiCategory[] }>(`/api/fabric/categories/tree${stage ? `?stage=${stage}` : ''}`);
  return res.data;
}

/** حدث عام: أي إضافة/تعديل/تفعيل لتصنيف تُعلِم الشاشات المفتوحة (الكارتيلات…) لتحديث ألوانها فوراً دون إعادة تحميل. */
export const TAXONOMY_CHANGED_EVENT = 'clotex:taxonomy-changed';
export const notifyTaxonomyChanged = () => { try { window.dispatchEvent(new Event(TAXONOMY_CHANGED_EVENT)); } catch { /* بلا نافذة */ } };

export async function createCategory(payload: CategoryPayload): Promise<ApiCategory> {
  const res = await apiFetch<{ ok: boolean; data: ApiCategory }>('/api/fabric/categories', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  notifyTaxonomyChanged();
  return res.data;
}

export async function updateCategory(id: string, payload: CategoryPayload): Promise<ApiCategory> {
  const res = await apiFetch<{ ok: boolean; data: ApiCategory }>(`/api/fabric/categories/${id}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
  notifyTaxonomyChanged();
  return res.data;
}

export async function toggleCategoryStatus(id: string): Promise<{ id: string; is_active: boolean }> {
  const res = await apiFetch<{ ok: boolean; data: { id: string; is_active: boolean } }>(
    `/api/fabric/categories/${id}/toggle-status`,
    { method: 'PATCH' },
  );
  notifyTaxonomyChanged();
  return res.data;
}

export interface CategorySyncResult {
  scannedMaterials: number;
  scannedColors: number;
  createdLevel1: number;
  createdLevel2: number;
  createdLevel3: number;
  createdLevel4: number;
  totalCreated: number;
  skippedNoCommercialCode?: number;
  skippedUnderArchived?: number;
  skippedConflicts?: number;
}

export async function syncCategoriesFromMaterials(): Promise<CategorySyncResult> {
  const res = await apiFetch<{ ok: boolean; data: CategorySyncResult }>(
    '/api/fabric/categories/sync-from-materials',
    { method: 'POST' },
  );
  return res.data;
}

/** إزالة عقدة بلا ارتباطات (لقطة قابلة للاستعادة + سجل تدقيق). يرفض الخادم إن وُجد ارتباط. */
export async function removeCategoryNode(id: string, reason: string, confirmSubtree = false): Promise<{ removed: number }> {
  const qs = new URLSearchParams({ reason, ...(confirmSubtree ? { confirmSubtree: '1' } : {}) });
  const res = await apiFetch<{ ok: boolean; data: { removed: number } }>(`/api/fabric/categories/${id}?${qs.toString()}`, { method: 'DELETE' });
  notifyTaxonomyChanged();
  return res.data;
}
