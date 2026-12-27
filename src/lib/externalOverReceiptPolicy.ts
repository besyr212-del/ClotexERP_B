export {
  AUTO_RECEIPT_EXCESS_PREFIX,
  EXTERNAL_OVER_RECEIPT_WAREHOUSE_MAX_PCT,
  OVER_RECEIPT_REASON_CODES,
  OVER_RECEIPT_REASON_LABELS,
  computeOverReceiptPct,
  formatReceiptExcessReason,
  isAutoReceiptExcessReason,
  requiresPrivilegedOverReceiptRole,
  type OverReceiptConfirmation,
  type OverReceiptDetails,
  type OverReceiptReasonCode,
} from '../../server/src/utils/externalOverReceiptPolicy';
