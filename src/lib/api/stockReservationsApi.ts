import { apiFetch } from './client';

export type ReservationStatus = 'DRAFT' | 'RESERVED' | 'PENDING_PRICING' | 'IN_PROCESS' | 'RETURNED' | 'PARTIALLY_SOLD' | 'SOLD' | 'CANCELLED';
export const STATUS_LABEL: Record<ReservationStatus, string> = {
  DRAFT: 'مسودة', RESERVED: 'محجوز', PENDING_PRICING: 'بانتظار التسعير', IN_PROCESS: 'قيد المعالجة', RETURNED: 'معاد للمخزن',
  PARTIALLY_SOLD: 'محول جزئياً إلى بيع', SOLD: 'محول بالكامل إلى بيع', CANCELLED: 'ملغى',
};
export const STATUS_COLOR: Record<ReservationStatus, string> = {
  DRAFT: 'bg-slate-100 text-slate-700', RESERVED: 'bg-violet-100 text-violet-800', PENDING_PRICING: 'bg-amber-100 text-amber-800',
  IN_PROCESS: 'bg-sky-100 text-sky-800', RETURNED: 'bg-rose-100 text-rose-800', PARTIALLY_SOLD: 'bg-teal-100 text-teal-800',
  SOLD: 'bg-emerald-100 text-emerald-800', CANCELLED: 'bg-slate-200 text-slate-500',
};

export interface ReservationRow {
  kind: 'RESERVATION' | 'DRAFT_SALE' | 'ORDER'; id: string; no: string; status: ReservationStatus;
  customerId: string; customerName: string; orderId: string | null; orderNo: string | null; externalRef: string | null;
  createdAt: string; updatedAt: string; userId: string | null; userName: string | null; expiresOn: string | null; notes: string | null;
  invoiceId: string | null; invoiceNo: string | null; sentToAccountingAt: string | null;
  materials: number; rolls: number; meters: number; kg: number; warehouseNames: string | null; ageDays: number; overdue: boolean;
}
export interface ReservationSummary {
  activeCount: number; customers: number; rolls: number; meters: number; kg: number; linkedToOrder: number; notLinked: number;
  pendingPricing: number; inProcess: number; overdue: number;
}
export interface ReservationFilters {
  search?: string; customerId?: string; warehouseId?: string; userId?: string; status?: string[]; dateFrom?: string; dateTo?: string;
  minAgeDays?: number; overdue?: boolean; orderLinked?: boolean; pendingAccounting?: boolean; materialId?: string; colorId?: string;
  sort?: 'asc' | 'desc'; ids?: string[]; kind?: string;
}
export interface ReservationRoll {
  seq: number; rollId: string; barcode: string; rollNo: string | null; lot: string | null; entryBasis: string | null; soldByKg?: boolean; lengthM: number; weightKg: number | null;
  itemId: string; materialName: string | null; dsam: string | null; colorId: string | null; colorName: string | null; colorCode: string | null;
  sold: boolean; removed: boolean; cancelledWithDoc?: boolean; orderLineId: string | null;
}
export interface ReservationDetail {
  header: {
    id: string; reservationNo: string; status: ReservationStatus; customerId: string; customerName: string; orderId: string | null; orderNo: string | null;
    externalRef: string | null; warehouseId: string | null; warehouseName: string | null; expiresOn: string | null; notes: string | null; invoiceId: string | null;
    invoiceNo: string | null; sentToAccountingAt: string | null; sentByName?: string | null; cancelReason: string | null; cancelledAt?: string | null; cancelledByName?: string | null;
    createdAt: string; updatedAt: string; userName: string | null;
    deliveryLocationId?: string | null; deliveryLocationName?: string | null; deliveryLocationUrl?: string | null;
  };
  rolls: ReservationRoll[]; totals: { rolls: number; meters: number; kg: number };
  notes: Array<{ id: string; body: string; created_at: string; user_name: string | null }>;
  events?: Array<{ id: string; event_type: string; details: Record<string, unknown>; created_at: string; user_name: string | null }>;
  finance?: { id: string; invoiceNo: string; status: string; total: number; currency: string } | null;
}
export interface OrderSummary {
  order: { id: string; order_no: string; status: string; customer_id: string; customer_name: string };
  lines: Array<{ id: string; line_no: number; material_name: string; dsam_number: string; color_code: string; color_name: string; qty: number; unit_type: string }>;
  ordered: { meters: number; kg: number }; reserved: { meters: number; kg: number }; sold: { meters: number; kg: number }; remaining: { meters: number; kg: number };
  over: { meters: boolean; kg: boolean };
  /** المطلوب مع هامش التجاوز المسموح. */
  allowed: { meters: number; kg: number };
  reservations: Array<{ id: string; reservationNo: string; status: ReservationStatus; salesInvoiceId: string | null; invoiceNo: string | null }>;
  perLine: Array<{ id: string; lineNo: number; materialName: string; dsam: string; colorCode: string; colorName: string; unit: 'meter' | 'kg'; ordered: number; reserved: number; reservedRolls: number; sold: number; remaining: number }>;
  unassigned: { rolls: number; meters: number; kg: number };
}
export interface AvailabilityTotals {
  rolls: { physical: number; reserved: number; available: number }; meters: { physical: number; reserved: number; available: number };
  kg: { physical: number; reserved: number; available: number }; reservedBy: { reservation: number; draftSale: number; order: number };
}
export interface ReservationNotice { id: string; reservationId: string; invoiceId?: string | null; kind: string; audience: string; title: string; detail: string | null; createdAt: string; read: boolean }

const B = '/api/stock-reservations';
const json = (body: unknown) => ({ method: 'POST', body: JSON.stringify(body) });
const patch = (body: unknown) => ({ method: 'PATCH', body: JSON.stringify(body) });

export function listReservations(f: ReservationFilters = {}) {
  const p = new URLSearchParams();
  const set = (k: string, v: unknown) => { if (v !== undefined && v !== null && v !== '') p.set(k, String(v)); };
  set('search', f.search); set('customerId', f.customerId); set('warehouseId', f.warehouseId); set('userId', f.userId);
  if (f.status?.length) p.set('status', f.status.join(','));
  set('dateFrom', f.dateFrom); set('dateTo', f.dateTo); set('minAgeDays', f.minAgeDays);
  if (f.overdue) p.set('overdue', 'true');
  if (f.orderLinked !== undefined) p.set('orderLinked', String(f.orderLinked));
  if (f.pendingAccounting) p.set('pendingAccounting', 'true');
  set('materialId', f.materialId); set('colorId', f.colorId); set('sort', f.sort); set('kind', f.kind);
  if (f.ids?.length) p.set('ids', f.ids.join(','));
  return apiFetch<{ ok: boolean; data: { items: ReservationRow[]; summary: ReservationSummary } }>(`${B}?${p}`).then((r) => r.data);
}
export const getReservation = (id: string, accounting = false) =>
  apiFetch<{ ok: boolean; data: ReservationDetail }>(`${B}${accounting ? '/accounting' : ''}/${id}`).then((r) => r.data);
export const createReservation = (body: {
  customerId: string; customerOrderId?: string | null; externalRef?: string | null; warehouseId?: string | null; expiresOn?: string | null;
  notes?: string | null; rollIds: string[]; confirm: boolean; allowOverOrder?: boolean; deliveryLocationId?: string | null;
}) => apiFetch<{ ok: boolean; data: { id: string; reservationNo: string; status: string; overOrder: boolean } }>(B, json(body)).then((r) => r.data);
export const updateReservation = (id: string, body: Record<string, unknown>) => apiFetch<{ ok: boolean }>(`${B}/${id}`, patch(body));
export const changeRolls = (id: string, body: { add?: string[]; remove?: string[]; orderLineId?: string | null; allowOverOrder?: boolean }) =>
  apiFetch<{ ok: boolean; data: { overOrder: boolean } }>(`${B}/rolls/${id}`, patch(body)).then((r) => r.data);
export const linkOrder = (id: string, orderId: string | null, allowOverOrder = false) =>
  apiFetch<{ ok: boolean; data: { overOrder: boolean } }>(`${B}/order-link/${id}`, patch({ orderId, allowOverOrder })).then((r) => r.data);
export const extendReservation = (id: string, expiresOn: string, reason?: string) => apiFetch<{ ok: boolean }>(`${B}/extend/${id}`, patch({ expiresOn, reason }));
export const cancelReservation = (id: string, reason: string, cancelDraftInvoice = false) =>
  apiFetch<{ ok: boolean; data: { released: number; cancelledDraftInvoice: string | null } }>(`${B}/${id}/cancel`, json({ reason, ...(cancelDraftInvoice ? { cancelDraftInvoice: true } : {}) }));
export const requestCancellation = (id: string, reason: string) => apiFetch<{ ok: boolean }>(`${B}/${id}/cancel-request`, json({ reason }));
export const getLegacyReservation = (kind: 'DRAFT_SALE' | 'ORDER', id: string) => apiFetch<{ ok: boolean; data: ReservationDetail }>(`${B}/legacy/${kind}/${id}`).then((r) => r.data);
export const adoptDraftSale = (invoiceId: string, send = false) => apiFetch<{ ok: boolean; data: { id: string; reservationNo: string; invoiceNo: string; sent?: boolean; unlinkedRollBarcodes?: string[]; warning?: string | null } }>(`${B}/adopt/${invoiceId}`, json(send ? { send: true } : {})).then((r) => r.data);
/** استرجاع للحجز: مباشر قبل بدء المعالجة (DIRECT) وإلا طلب موافقة للمحاسب (REQUESTED). */
export const recallReservation = (id: string, reason?: string) => apiFetch<{ ok: boolean; data: { mode: 'DIRECT' | 'REQUESTED' | 'ALREADY' } }>(`${B}/${id}/recall`, json(reason ? { reason } : {})).then((r) => r.data);
export const adoptOrderHolds = (orderId: string) => apiFetch<{ ok: boolean; data: { id: string; reservationNo: string; orderNo: string } }>(`${B}/adopt-order/${orderId}`, json({})).then((r) => r.data);
export const assignRollLine = (id: string, rollId: string, orderLineId: string | null) => apiFetch<{ ok: boolean }>(`${B}/order-link/${id}/roll`, patch({ rollId, orderLineId }));
export const getAvailability = (q: { itemId?: string; colorId?: string; warehouseId?: string; barcode?: string; lot?: string } = {}) => {
  const p = new URLSearchParams(); Object.entries(q).forEach(([k, v]) => { if (v) p.set(k, v); });
  return apiFetch<{ ok: boolean; data: AvailabilityTotals }>(`${B}/availability?${p}`).then((r) => r.data);
};
export const sendToAccounting = (id: string) => apiFetch<{ ok: boolean; data: { invoiceId: string | null; invoiceNo: string | null; unlinkedRollBarcodes?: string[]; warning?: string | null } }>(`${B}/send/${id}`, json({})).then((r) => r.data);
export const addReservationNote = (id: string, body: string, accounting = false) => apiFetch<{ ok: boolean }>(`${B}${accounting ? '/accounting' : ''}/${id}/notes`, json({ body }));
export const startProcessing = (id: string) => apiFetch<{ ok: boolean }>(`${B}/accounting/${id}/start`, json({}));
export const sendBack = (id: string, reason: string) => apiFetch<{ ok: boolean }>(`${B}/accounting/${id}/send-back`, json({ reason }));
export const accountingQueue = () => apiFetch<{ ok: boolean; data: { items: ReservationRow[]; summary: ReservationSummary } }>(`${B}/accounting/queue`).then((r) => r.data);
export const orderSummary = (orderId: string) => apiFetch<{ ok: boolean; data: OrderSummary }>(`${B}/orders/${orderId}/summary`).then((r) => r.data);
export const searchOrders = (q: string, customerId?: string) =>
  apiFetch<{ ok: boolean; data: Array<{ id: string; orderNo: string; status: string; orderDate: string; customerId: string; customerName: string }> }>(
    `${B}/order-search?q=${encodeURIComponent(q)}${customerId ? `&customerId=${customerId}` : ''}`).then((r) => r.data);
export const listReservationNotices = () => apiFetch<{ ok: boolean; data: { items: ReservationNotice[]; unread: number } }>(`${B}/notifications`).then((r) => r.data);
export const markNoticeSeen = (id: string) => apiFetch<{ ok: boolean }>(`${B}/notifications/${id}/resolve`, json({}));
