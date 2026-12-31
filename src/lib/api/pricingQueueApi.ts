import { apiFetch } from './client';

export interface PricingQueueItem {
  kind: 'SALES' | 'PURCHASE' | 'EXTERNAL' | 'RETURN' | 'CUT' | 'CUT_DISPATCH';
  id: string;
  invoiceNo: string;
  invoiceDate: string;
  partyName: string;
  /** مصنعية: رابط مستند الاستلام ضمن شاشة التسعير والفوترة + نوع الإشعار وعدد البنود */
  href?: string;
  label?: string;
  count?: number;
  docKey?: string;
  pendingCount?: number;
  pricedCount?: number;
  /** القص بلا سعر: الكمية المقصوصة، والأمتار والكيلو منفصلان. */
  meters?: number;
  kg?: number;
}

interface Queue { total: number; items: PricingQueueItem[] }

/** مسودات بيع وشراء بحاجة إلى تسعير (للمحاسب/المدير فقط؛ غيرهما يستلم قائمة فارغة من الخادم). */
export async function fetchPricingQueue(): Promise<Queue> {
  const [s, p] = await Promise.allSettled([
    apiFetch<{ ok: boolean; data: Queue }>('/api/sales-invoices/pricing-queue'),
    apiFetch<{ ok: boolean; data: Queue }>('/api/purchase-invoices/pricing-queue'),
  ]);
  // كلا المسارين يعيدان القائمة المجمّعة نفسها (بيع + شراء + مصنعية)؛ ندمج بلا تكرار حتى لا يظهر البند مرتين
  const seen = new Set<string>();
  const items = [
    ...(s.status === 'fulfilled' ? s.value.data.items : []),
    ...(p.status === 'fulfilled' ? p.value.data.items : []),
  ].filter((it) => { const k = `${it.kind}:${it.docKey ?? it.id}`; if (seen.has(k)) return false; seen.add(k); return true; });
  return { total: items.length, items };
}

/** ما يظهر ضمن «مطلوب تسعيرها» في فواتير البيع: الفواتير والقص بلا سعر. */
export const isSalePricing = (item: Pick<PricingQueueItem, 'kind'>): boolean => item.kind === 'SALES' || item.kind === 'CUT' || item.kind === 'CUT_DISPATCH';
