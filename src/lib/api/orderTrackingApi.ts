import { tx } from '../orders/orderI18n';
import { apiFetch } from './client';

export const TRACKING_STAGES = ['NONE', 'AWAIT_WEAVING', 'WEAVING', 'AWAIT_FINISHING', 'FINISHING', 'INSPECTION', 'READY_IN_STOCK'] as const;
export type TrackingStage = (typeof TRACKING_STAGES)[number];
export const TRACKING_PRIORITIES = ['LOW', 'NORMAL', 'HIGH', 'URGENT'] as const;
export type TrackingPriority = (typeof TRACKING_PRIORITIES)[number];

const STAGE_AR: Record<TrackingStage, string> = {
  NONE: 'غير محدد', AWAIT_WEAVING: 'بانتظار النسيج', WEAVING: 'قيد النسيج', AWAIT_FINISHING: 'بانتظار التجهيز',
  FINISHING: 'قيد التجهيز', INSPECTION: 'قيد الفحص', READY_IN_STOCK: 'جاهز بالمخزون',
};
const PRIORITY_AR: Record<TrackingPriority, string> = { LOW: 'منخفضة', NORMAL: 'عادية', HIGH: 'مرتفعة', URGENT: 'عاجلة' };
export const STAGE_LABELS = new Proxy(STAGE_AR, { get: (t, k) => tx(t[k as TrackingStage]) });
export const PRIORITY_LABELS = new Proxy(PRIORITY_AR, { get: (t, k) => tx(t[k as TrackingPriority]) });

export interface TrackingRow {
  orderId: string; orderNo: string; orderDate: string; orderStatus: string;
  customerId: string; customerName: string; salesName: string | null;
  lineId: string; lineNo: number; materialName: string; designCode: string; colorCode: string; colorName: string;
  referenceBarcode: string | null; unit: 'meter' | 'kg';
  ordered: number; stockQty: number; manufactureQty: number; cancelledQty: number; unassigned: number; sourcingMethods?: string[];
  reserved: number; rawLinked: number; invoiced: number; delivered: number; deliveredBasis: string; deliveredConfirmed: number; deliveredNotInvoiced: number;
  remainingDelivery: number; remainingSupply: number;
  stage: TrackingStage; stageConfirmed: boolean; priority: TrackingPriority;
  agreedDeliveryDate: string | null; expectedReadyDate: string | null; actualReadyDate: string | null;
  overdue: boolean; atRisk: boolean; followUpUserId: string | null; followUpName: string | null;
  sampleRef: string | null; awaitingSample: { sampleNo: string; status: string } | null;
  tolerancePct: number; toleranceOwn: boolean; closedRemainderReason: string | null; reservedDiff: number; outOfTolerance: boolean;
  note: string | null; updatedAt: string | null; updatedBy: string | null; price?: number; currency?: string;
}

export interface TrackingFilters {
  q?: string; stage?: string; priority?: string; overdue?: boolean; needsManufacture?: boolean;
  awaitingReservation?: boolean; partlyReady?: boolean; includeClosed?: boolean; dueFrom?: string; dueTo?: string;
  limit?: number; offset?: number;
}

export interface TrackingUpdate {
  stockQty?: number; manufactureQty?: number; stage?: TrackingStage; priority?: TrackingPriority;
  agreedDeliveryDate?: string | null; expectedReadyDate?: string | null; note?: string | null; reason?: string; tolerancePct?: number | null;
}

export function fetchOrderTracking(f: TrackingFilters) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(f)) if (v !== undefined && v !== '' && v !== false) p.set(k, String(v));
  return apiFetch<{ ok: boolean; data: { rows: TrackingRow[]; total: number } }>(`/api/customer-orders/tracking?${p}`).then((r) => r.data);
}
export function updateOrderLineTracking(lineId: string, body: TrackingUpdate) {
  return apiFetch<{ ok: boolean }>(`/api/customer-orders/tracking/lines/${lineId}`, {
    method: 'PUT', body: JSON.stringify(body),
  });
}
export function fetchOrderLineTrackingLog(lineId: string) {
  return apiFetch<{ ok: boolean; data: Array<{ field: string; old_value: string | null; new_value: string | null; reason: string | null; created_at: string; user_name: string | null }> }>(
    `/api/customer-orders/tracking/lines/${lineId}/log`).then((r) => r.data);
}
export function closeLineRemainder(lineId: string, reason: string) {
  return apiFetch<{ ok: boolean; data: { closed: number } }>(`/api/customer-orders/tracking/lines/${lineId}/close-remainder`, {
    method: 'POST', body: JSON.stringify({ reason }),
  }).then((r) => r.data);
}

export interface ArrivalLine { lineId: string; orderId: string; orderNo: string; customerName: string; orderDate: string; agreedDeliveryDate: string | null; priority: string; remainingSupply: number; suggested: number }
export interface ArrivalGroup { key: string; materialName: string; designCode: string; colorCode: string; colorName: string; unit: 'meter' | 'kg'; availableQty: number; availableRolls: number; newRolls: number; newQty: number; needQty: number; lines: ArrivalLine[] }
export function fetchOrderArrivals(sinceDays = 7) {
  return apiFetch<{ ok: boolean; data: ArrivalGroup[] }>(`/api/customer-orders/arrivals?sinceDays=${sinceDays}`).then((r) => r.data);
}

export interface ReservationRequestRow { id: string; qty: number; note: string | null; status: string; reject_reason: string | null; requested_at: string; order_id: string; order_no: string; customer_name: string; material_name: string; roll_no: string; dsam_number: string; color_name: string; color_code: string; unit_type: string; requested_by_name: string | null }
export const fetchReservationRequests = (status: 'PENDING' | 'ALL' = 'PENDING') => apiFetch<{ ok: boolean; data: ReservationRequestRow[] }>(`/api/customer-orders/reservation-requests?status=${status}`).then((r) => r.data);
export const createReservationRequest = (lineId: string, qty: number, note?: string) => apiFetch<{ ok: boolean }>('/api/customer-orders/reservation-requests', { method: 'POST', body: JSON.stringify({ lineId, qty, note }) });
export const closeReservationRequest = (id: string, action: 'REJECT' | 'CANCEL' | 'DONE', reason?: string) => apiFetch<{ ok: boolean }>(`/api/customer-orders/reservation-requests/${id}/close`, { method: 'POST', body: JSON.stringify({ action, reason }) });

export interface ImportRowIn { externalNo?: string; customer: string; date?: string; material: string; design?: string; colorName?: string; colorCode?: string; qty: number; stage?: string; deliveryDate?: string; readyDate?: string; followUp?: string; note?: string; cartela?: string }
export interface ImportPreview { rows: Array<{ index: number; status: 'OK' | 'ERROR' | 'DUPLICATE'; errors: string[]; warnings: string[] }>; summary: { rows: number; ok: number; errors: number; duplicates: number; ordersToCreate: number } }
export const previewOrderImport = (rows: ImportRowIn[]) => apiFetch<{ ok: boolean; data: ImportPreview }>('/api/customer-orders/import/preview', { method: 'POST', body: JSON.stringify({ rows }) }).then((r) => r.data);
export const commitOrderImport = (rows: ImportRowIn[]) => apiFetch<{ ok: boolean; data: { created: Array<{ orderNo: string; lines: number }>; summary: ImportPreview['summary'] } }>('/api/customer-orders/import/commit', { method: 'POST', body: JSON.stringify({ rows }) }).then((r) => r.data);

export interface OrderReportSummary {
  lines: number; orderStatuses: Record<string, number>;
  quantities: Record<'ordered' | 'reserved' | 'delivered' | 'remainingDelivery' | 'toManufacture' | 'remainingSupply', { meter: number; kg: number }>;
  counts: { overdue: number; atRisk: number; needsManufacture: number; outOfTolerance: number; awaitingSample: number; partlyReady: number };
  byStage: Record<string, number>; topFollowUp: Array<{ name: string; lines: number }>; topCustomers: Array<{ name: string; lines: number }>;
  samples: { byStatus: Record<string, number>; approvalRatePct: number | null; convertedRatePct: number | null; avgVersions: number; maxVersions: number; rejectReasons: Array<{ reason: string; n: number }> };
  note: string;
}
export const fetchOrderReport = () => apiFetch<{ ok: boolean; data: OrderReportSummary }>('/api/customer-orders/reports/summary').then((r) => r.data);

export type MurashState = 'AWAITING_REVIEW' | 'IN_FOLLOWUP' | 'ON_HOLD' | 'CLOSED_AGREED';
export interface MurashOrderRow { id: string; order_no: string; order_date: string; status: string; murash_state: MurashState | null; murash_reason: string | null; delivery_mode: string; order_priority: string; customer_name: string; follow_up_name: string | null; lines: number }
export const fetchMurashOrders = (state?: MurashState) => apiFetch<{ ok: boolean; data: MurashOrderRow[] }>(`/api/customer-orders/murash-orders${state ? `?state=${state}` : ''}`).then((r) => r.data);
export const murashOrderAction = (id: string, body: { action: 'accept' | 'hold' | 'resume' | 'close_agreed' | 'meta'; reason?: string; deliveryMode?: string; priority?: string; tolerancePct?: number | null }) =>
  apiFetch<{ ok: boolean }>(`/api/customer-orders/${id}/murash`, { method: 'POST', body: JSON.stringify(body) });

export interface RawCandidate { id: string; barcode: string; length_m: number; warehouse_name: string; color_code: string | null; color_name: string | null; created_at: string; linked_line_id: string | null; linked_order_no: string | null; linked_here: boolean | null }
export const fetchRawCandidates = (lineId: string) => apiFetch<{ ok: boolean; data: { rolls: RawCandidate[]; sameCodeLines: Array<{ line_id: string; order_no: string; customer_name: string; color_name: string }> } }>(`/api/customer-orders/tracking/lines/${lineId}/raw-candidates`).then((r) => r.data);
export const linkRawRolls = (lineId: string, rollIds: string[]) => apiFetch<{ ok: boolean }>(`/api/customer-orders/tracking/lines/${lineId}/raw-links`, { method: 'POST', body: JSON.stringify({ rollIds }) });
export const unlinkRawRoll = (lineId: string, rollId: string) => apiFetch<{ ok: boolean }>(`/api/customer-orders/tracking/lines/${lineId}/raw-links/remove`, { method: 'POST', body: JSON.stringify({ rollId }) });

export const cancelLineQty = (lineId: string, qty: number, reason: string, restore = false) => apiFetch<{ ok: boolean }>(`/api/customer-orders/tracking/lines/${lineId}/cancel-qty`, { method: 'POST', body: JSON.stringify({ qty, reason, restore }) });
export const setCustomerOrderTolerance = (customerId: string, pct: number | null) => apiFetch<{ ok: boolean }>(`/api/customer-orders/customer-tolerance/${customerId}`, { method: 'POST', body: JSON.stringify({ pct }) });
export const fetchCustomerOrderTolerance = (customerId: string) => apiFetch<{ ok: boolean; data: { pct: number | null } }>(`/api/customer-orders/customer-tolerance/${customerId}`).then((r) => r.data.pct);
export interface LineExternalJob { jobId: string; jobNo: string; jobStatus: string; sentDate: string; supplierName: string | null; lineStatus: 'SENT' | 'RECEIVED' | 'CANCELLED'; sentBarcode: string | null; sentM: number | null; receivedM: number | null; receivedAt: string | null }
export const fetchLineExternalJobs = (lineId: string) => apiFetch<{ ok: boolean; data: { rows: LineExternalJob[]; sentM: number; receivedM: number } }>(`/api/customer-orders/tracking/lines/${lineId}/external-jobs`).then((r) => r.data);
export interface LineDelivery { id: string; qty: number; deliveredOn: string; note: string | null; createdAt: string; by: string | null; voided: boolean; voidReason: string | null }
export const fetchLineDeliveries = (lineId: string) => apiFetch<{ ok: boolean; data: LineDelivery[] }>(`/api/customer-orders/tracking/lines/${lineId}/deliveries`).then((r) => r.data);
export const confirmLineDelivery = (lineId: string, qty: number, date?: string, note?: string) => apiFetch<{ ok: boolean }>(`/api/customer-orders/tracking/lines/${lineId}/deliveries`, { method: 'POST', body: JSON.stringify({ qty, date: date || undefined, note: note || undefined }) });
export const voidLineDelivery = (id: string, reason: string) => apiFetch<{ ok: boolean }>(`/api/customer-orders/tracking/deliveries/${id}/void`, { method: 'POST', body: JSON.stringify({ reason }) });
export interface ShareLinkRow { id: string; createdAt: string; expiresAt: string; revoked: boolean; expired: boolean; viewCount: number; lastViewedAt: string | null; fields?: Partial<ShareFields> }
export interface ShareFields { customerName: boolean; orderNo: boolean; items: boolean; quantities: boolean; status: boolean; expectedDate: boolean; prices: boolean }
export const fetchShareLinks = (orderId: string) => apiFetch<{ ok: boolean; data: ShareLinkRow[] }>(`/api/customer-orders/tracking/orders/${orderId}/share-links`).then((r) => r.data);
export const createShareLink = (orderId: string, days: number, fields?: Partial<ShareFields>) => apiFetch<{ ok: boolean; data: { id: string; token: string; expiresAt: string } }>(`/api/customer-orders/tracking/orders/${orderId}/share-links`, { method: 'POST', body: JSON.stringify({ days, fields }) }).then((r) => r.data);
export const revokeShareLink = (id: string) => apiFetch<{ ok: boolean }>(`/api/customer-orders/tracking/share-links/${id}/revoke`, { method: 'POST', body: '{}' });

export type SourceMethod = 'READY_STOCK' | 'RAW_STOCK' | 'MANUFACTURE' | 'EXTERNAL_PURCHASE';
export const SOURCE_METHOD_LABELS: Record<SourceMethod, string> = {
  READY_STOCK: 'من المخزون الجاهز', RAW_STOCK: 'من المخزون الخام (يحتاج تجهيزاً)', MANUFACTURE: 'تصنيع جديد', EXTERNAL_PURCHASE: 'شراء خارجي',
};
export interface SourcePlanItem { method: SourceMethod; qty: number; expectedDate?: string | null; arrivalForm?: 'RAW' | 'READY' | null; note?: string | null }
export interface SourcingPlan { lineId: string; orderedM: number; cancelledM: number; planned: { total: number; items: SourcePlanItem[] }; unplannedM: number; note: string }
export const fetchSourcingPlan = (lineId: string) => apiFetch<{ ok: boolean; data: SourcingPlan }>(`/api/customer-orders/tracking/lines/${lineId}/sourcing`).then((r) => r.data);
export const saveSourcingPlan = (lineId: string, items: SourcePlanItem[], reason?: string) =>
  apiFetch<{ ok: boolean; data: SourcingPlan }>(`/api/customer-orders/tracking/lines/${lineId}/sourcing`, { method: 'PUT', body: JSON.stringify({ items, reason }) }).then((r) => r.data);

export interface LineRequest { id: string; orderId: string; lineId: string; kind: 'MANUFACTURE' | 'FINISHING'; qtyM: number; state: 'PENDING_TECH' | 'SPEC_READY' | 'IN_PROGRESS' | 'DONE' | 'CANCELLED'; note: string | null; techNote: string | null; createdAt: string; orderNo: string; materialName: string | null; colorName: string | null; customerName: string; requestedBy: string | null }
export const REQUEST_STATE_AR: Record<LineRequest['state'], string> = { PENDING_TECH: 'بانتظار المكتب الفني', SPEC_READY: 'المواصفات جاهزة', IN_PROGRESS: 'قيد التنفيذ', DONE: 'منجز', CANCELLED: 'ملغى' };
export const fetchLineRequests = (lineId: string) => apiFetch<{ ok: boolean; data: LineRequest[] }>(`/api/customer-orders/tracking/lines/${lineId}/requests`).then((r) => r.data);
export const createLineRequestApi = (lineId: string, b: { kind: 'MANUFACTURE' | 'FINISHING'; qtyM: number; note?: string | null }) =>
  apiFetch<{ ok: boolean; data: { id: string; duplicate: boolean } }>(`/api/customer-orders/tracking/lines/${lineId}/requests`, { method: 'POST', body: JSON.stringify(b) }).then((r) => r.data);
export const setLineRequestState = (id: string, state: 'IN_PROGRESS' | 'DONE' | 'CANCELLED', reason?: string) =>
  apiFetch<{ ok: boolean }>(`/api/customer-orders/tracking/requests/${id}/state`, { method: 'POST', body: JSON.stringify({ state, reason: reason ?? null }) });
export const fetchTechOrderRequests = () => apiFetch<{ ok: boolean; data: LineRequest[] }>('/api/sample-work/order-requests').then((r) => r.data);
export const setTechOrderRequestSpec = (id: string, techNote: string) =>
  apiFetch<{ ok: boolean }>(`/api/sample-work/order-requests/${id}/spec`, { method: 'POST', body: JSON.stringify({ techNote }) });

export interface FinishingSummary { sentM: number; receivedM: number; inTransitM: number; closedSentM: number; lossM: number; lossPct: number | null; plannedRawM: number; notYetSentM: number; targetM: number; securedM: number; needsToSecureM: number; expectedFromFinishingM: number | null; shortfallAfterFinishingM: number | null; yieldPct: number | null }
export const fetchLineFinishing = (lineId: string) => apiFetch<{ ok: boolean; data: { lineId: string; summary: FinishingSummary } }>(`/api/customer-orders/tracking/lines/${lineId}/finishing`).then((r) => r.data.summary);
