import { useMemo } from 'react';
import { calculateFabricInvoiceSummary, type FabricInvoiceSummaryLine } from '../fabricInvoiceSummary';
import { cutWeightUnknown, statementQuantity } from '../invoiceKgLine';
import type { Invoice } from '../../types';

const roundMoney = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;

/** أرقام كشف الفاتورة وتجميع أسطرها، لشاشة الكشف ولمعاينة القائمة معاً. */
export const useStatementView = (invoice: Invoice | null) => {
  const summaryLines = useMemo<FabricInvoiceSummaryLine[]>(
    () =>
      invoice?.items.map((item) => ({
        materialName: item.materialName ?? item.fabricName,
        fabricName: item.fabricName,
        designCode: item.designCode,
        colorCode: item.colorCode,
        colorName: item.colorName,
        rollNo: item.rollNo ?? item.rollNumber,
        rollNumber: item.rollNumber,
        barcode: item.barcode,
        unit: item.unitType === 'kg' ? 'kg' : 'meter',
        // سطر الكيلو: الكمية = الوزن (الملخص يعدّها كيلوغرامات لا أمتاراً)
        lengthMeters: item.unitType === 'kg' ? item.quantity : statementQuantity(item).meters,
        weightKg: statementQuantity(item).kg,
        weightUnknown: cutWeightUnknown(item) || Boolean(item.weightDashWhenUnknown),
        pricePerMeter: item.unitPrice,
        lineTotal: item.total,
        returnedQuantity: item.returnedQuantity,
      })) ?? [],
    [invoice],
  );

  const summary = useMemo(() => calculateFabricInvoiceSummary(summaryLines), [summaryLines]);

  const financialTotals = useMemo(() => {
    if (!invoice) return null;
    const grossFromLines = roundMoney(
      invoice.items.reduce((sum, item) => {
        const gross = item.lineDiscount != null && item.lineDiscount > 0
          ? item.total + item.lineDiscount
          : item.quantity * item.unitPrice;
        return sum + gross;
      }, 0),
    );
    const subtotal = invoice.subtotal != null && invoice.subtotal > 0 ? invoice.subtotal : grossFromLines;
    const discount = Math.max(0, invoice.discountTotal ?? 0);
    const tax = Math.max(0, invoice.taxTotal ?? 0);
    const total = invoice.totalAmount;
    return { subtotal, discount, tax, total, grossFromLines };
  }, [invoice]);

  const rowsByGroup = useMemo(() => {
    if (!invoice) return [];
    return summary.groups.map((group) => ({
      group,
      rows: invoice.items.filter((item) => {
        const materialName = (item.materialName || item.fabricName || 'غير محدد').trim() || 'غير محدد';
        const designCode = (item.designCode || 'غير محدد').trim() || 'غير محدد';
        return materialName === group.materialName && designCode === group.designCode && (item.unitType === 'kg') === (group.unit === 'kg') && Number(item.unitPrice || 0) === group.pricePerMeter;
      }),
    }));
  }, [invoice, summary.groups]);

  return { summary, financialTotals, rowsByGroup };
};
