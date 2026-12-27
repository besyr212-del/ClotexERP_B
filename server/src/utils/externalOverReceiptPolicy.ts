/**
 * السياسة المشتركة (واجهة + خادم) لاستلام المصنعية الخارجية بكمية أكبر من المرسلة:
 * - حتى 10% (شاملة) مسموح لمن يملك صلاحية الاستلام (inventory.manage).
 * - فوق 10% حصراً للمدير (admin) أو المحاسب (accountant)، والتحقق إلزامي على الخادم.
 */
export const EXTERNAL_OVER_RECEIPT_WAREHOUSE_MAX_PCT = 10;

export const OVER_RECEIPT_REASON_CODES = ['STRETCH', 'MEASURE', 'SENT_DIFF', 'OTHER'] as const;
export type OverReceiptReasonCode = (typeof OVER_RECEIPT_REASON_CODES)[number];

export const OVER_RECEIPT_REASON_LABELS: Record<OverReceiptReasonCode, string> = {
  STRETCH: 'تمطّط / استطالة قماش',
  MEASURE: 'فرق قياس / وزن',
  SENT_DIFF: 'فرق كمية الإرسال',
  OTHER: 'أخرى',
};

export const AUTO_RECEIPT_EXCESS_PREFIX = 'زيادة عند الاستلام:';

export function formatReceiptExcessReason(
  reasonCode: OverReceiptReasonCode,
  note?: string | null,
): string {
  const label = OVER_RECEIPT_REASON_LABELS[reasonCode];
  const cleanNote = String(note ?? '').trim();
  return cleanNote ? `${AUTO_RECEIPT_EXCESS_PREFIX} ${label} — ${cleanNote}` : `${AUTO_RECEIPT_EXCESS_PREFIX} ${label}`;
}

export function isAutoReceiptExcessReason(reason: string | null | undefined): boolean {
  return String(reason ?? '').trim().startsWith(AUTO_RECEIPT_EXCESS_PREFIX);
}

/**
 * نسبة الزيادة المئوية = (كل الزيادة على المهمة ÷ كل المرسل لنفس الخامة) × 100.
 */
export function computeOverReceiptPct(totalExcessM: number, totalSentM: number): number {
  if (!(totalExcessM > 0)) return 0;
  if (!(totalSentM > 0)) return 100;
  return Math.round((totalExcessM / totalSentM) * 10000) / 100;
}

export function requiresPrivilegedOverReceiptRole(pct: number): boolean {
  return pct > EXTERNAL_OVER_RECEIPT_WAREHOUSE_MAX_PCT + 1e-9;
}

export interface OverReceiptConfirmation {
  confirmed: true;
  amountM: number;
  reasonCode: OverReceiptReasonCode;
  note?: string | null;
}

export interface OverReceiptDetails {
  sentM: number;
  previouslyReceivedM: number;
  batchM: number;
  excessM: number;
  totalExcessM: number;
  excessPct: number;
  maxWarehousePct: number;
  requiresPrivilegedApproval: boolean;
  unit: 'METER' | 'KG';
}
