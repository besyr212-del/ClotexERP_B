import { apiFetch } from './client';
import { tx } from '../orders/orderI18n';

export interface ResolveClassificationResponse {
  itemId: string;
  colorId: string | null;
  variantId: string | null;
  articleCode: string;
  fabricColorName: string;
  colorCode: string;
  designNr: string | null;
  created: { item: boolean; color: boolean; variant: boolean };
}

export async function resolveFabricClassification(body: {
  level1CategoryId: string;
  level2CategoryId: string;
  level3CategoryId?: string;
  level4CategoryId?: string;
  widthCm?: number | null;
  gsm?: number | null;
  /** نوع القماش (خام/جاهز) — فارغ = حسب نوع المستودع */
  fabricStage?: 'RAW' | 'FINISHED' | null;
  warehouseId?: string | null;
}): Promise<ResolveClassificationResponse> {
  return withStageConfirm(async (confirmStageMismatch) => {
    const res = await apiFetch<{ ok: boolean; data: ResolveClassificationResponse }>(
      '/api/inventory/fabric-classification/resolve',
      { method: 'POST', body: JSON.stringify({ ...body, confirmStageMismatch }) },
    );
    return res.data;
  });
}

/** دفعة واحدة لكل الأتواب (بدل طلب لكل توب): تركيبات مكررة تُحلّ مرة، والنتيجة بترتيب المدخلات. */
export async function resolveFabricClassificationBatch(items: Array<{
  level1CategoryId: string; level2CategoryId: string; level3CategoryId?: string; level4CategoryId?: string; widthCm?: number | null; gsm?: number | null;
}>, common: { fabricStage?: 'RAW' | 'FINISHED' | null; warehouseId?: string | null }): Promise<ResolveClassificationResponse[]> {
  const clean = items.map((i) => ({ ...i, level3CategoryId: i.level3CategoryId || undefined, level4CategoryId: i.level4CategoryId || undefined }));
  return withStageConfirm(async (confirmStageMismatch) => {
    const res = await apiFetch<{ ok: boolean; data: ResolveClassificationResponse[] }>(
      '/api/inventory/fabric-classification/resolve-batch',
      { method: 'POST', body: JSON.stringify({ items: clean, ...common, confirmStageMismatch }) },
    );
    return res.data;
  });
}

/**
 * عند اختلاف نوع القماش المختار عن نوع المستودع يرفض الخادم (409 STAGE_MISMATCH):
 * نعرض التنبيه ونعيد المحاولة بتأكيد صريح (الخادم يتحقق من صلاحية التأكيد).
 */
export async function withStageConfirm<T>(run: (confirmStageMismatch: boolean) => Promise<T>): Promise<T> {
  try {
    return await run(false);
  } catch (e) {
    const err = e as { statusCode?: number; body?: { code?: string }; message?: string };
    if (err.statusCode === 409 && err.body?.code === 'STAGE_MISMATCH' && typeof window !== 'undefined' && window.confirm(`${err.message ?? ''}\n\n${tx('هل تريد المتابعة؟')}`)) {
      return run(true);
    }
    throw e;
  }
}
