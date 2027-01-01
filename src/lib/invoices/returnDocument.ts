import i18n from '../../i18n/config';
import type { Invoice } from '../../types';
import type { ReturnInvoice, ReturnInvoiceDetail, ReturnType } from '../api/returnsApi';
import { displayImportedColorCode, displayImportedColorName, displayItemCode } from '../importDisplay';

/** المرتجع كمستند: تسمياته، وتحويله إلى صيغة الفاتورة التي يفهمها قالب الطباعة وعرض الكشف. */

export function labelReturnType(type: string) {
  if (type === 'SALES_RETURN') return i18n.t('returns:labels.salesReturn');
  if (type === 'PURCHASE_RETURN') return i18n.t('returns:labels.purchaseReturn');
  return type;
}

export function labelSettlement(s: string) {
  if (s === 'CREDIT_BALANCE') return i18n.t('returns:labels.settlementCreditBalance');
  if (s === 'NO_FINANCIAL_EFFECT') return i18n.t('returns:labels.settlementNoEffect');
  if (s === 'CASH_REFUND') return i18n.t('returns:labels.settlementCashRefund');
  if (s === 'MIXED') return i18n.t('returns:labels.settlementMixed');
  return s;
}

export function originalInvoiceLabel(r: ReturnInvoice): string {
  return (
    r.original_sales_invoice_no ||
    r.original_purchase_invoice_no ||
    r.original_invoice_no ||
    '—'
  );
}

export function returnDocumentTitle(returnType: ReturnType): string {
  return returnType === 'SALES_RETURN'
    ? i18n.t('returns:labels.salesReturnInvoiceTitle')
    : i18n.t('returns:labels.purchaseReturnInvoiceTitle');
}

export function mapReturnToPrintableInvoice(detail: ReturnInvoiceDetail): Invoice {
  const status: Invoice['documentStatus'] = detail.status === 'DRAFT'
    ? 'DRAFT'
    : detail.status === 'CANCELLED'
      ? 'VOIDED'
      : 'CONFIRMED';
  const total = Number(detail.total_amount) || 0;
  const subtotal = Number(detail.subtotal) || detail.lines.reduce((sum, line) => sum + (Number(line.line_total) || 0), 0);

  return {
    id: detail.id,
    date: detail.return_date,
    type: detail.return_type === 'SALES_RETURN' ? 'sale' : 'purchase',
    partyId: detail.customer_id || detail.supplier_id || '',
    partyDisplayName: detail.customer_name || detail.supplier_name || undefined,
    invoiceNumber: detail.return_no,
    currency: detail.currency_code || 'USD',
    exchangeRateToUsd: Number(detail.exchange_rate_to_usd) || 1,
    warehouse: '—',
    notes: detail.notes || detail.reason || undefined,
    subtotal,
    discountTotal: Number(detail.discount_total) || 0,
    taxTotal: Number(detail.tax_total) || 0,
    totalAmount: total,
    paidAmount: 0,
    remainingAmount: total,
    items: detail.lines.map((line) => {
      const hasKnownWeight = Number(line.roll_weight_kg) > 0;
      return {
        fabricId: line.fabric_item_id || line.id,
        quantity: Number(line.quantity) || 0,
        unitType: line.unit === 'yard' ? 'yard' : line.unit === 'kg' ? 'kg' : 'meter',
        unitPrice: Number(line.unit_price) || 0,
        total: Number(line.line_total) || 0,
        fabricName: line.item_name || line.description,
        materialName: line.item_name || line.description,
        designCode: displayItemCode(line.item_internal_code, line.item_supplier_code) || undefined,
        colorName: displayImportedColorName(line.color_name) || undefined,
        colorCode: displayImportedColorCode(line.color_code) || undefined,
        barcode: line.roll_barcode || undefined,
        lotNumber: line.roll_lot_no || undefined,
        widthCm: Number(line.roll_width_cm) > 0 ? Number(line.roll_width_cm) : undefined,
        gsm: Number(line.roll_gsm) > 0 ? Number(line.roll_gsm) : undefined,
        weightKg: hasKnownWeight ? Number(line.roll_weight_kg) : undefined,
        ...(line.unit !== 'kg' && !hasKnownWeight ? { weightDashWhenUnknown: true } : {}),
        rollNumber: line.roll_barcode || line.fabric_roll_id || undefined,
        note: line.return_reason || line.notes || undefined,
      };
    }),
    status: 'unpaid',
    documentStatus: status,
    paymentStatus: 'unpaid',
  };
}
