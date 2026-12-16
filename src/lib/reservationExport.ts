import * as XLSX from 'xlsx';
import { STATUS_LABEL, type ReservationDetail, type ReservationRow } from './api/stockReservationsApi';
import { cellValue, groupRollRows, rollDisplayRowsFromReservation, ROLL_COLUMNS } from './rolls/rollDisplay';

const dt = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString('en-GB', { hour12: false }).replace(',', '') : '');

function save(wb: XLSX.WorkBook, name: string) {
  XLSX.writeFile(wb, `${name.replace(/[\\/:*?"<>|]+/g, '_')}.xlsx`);
}

/** قائمة الحجوزات (كل النتائج المطابقة أو المحدد) — بلا أسعار. */
export function exportReservationsListExcel(items: ReservationRow[], fileName = 'حجوزات_البضاعة') {
  const rows = items.map((r) => ({
    'رقم الحجز': r.no, 'النوع': r.kind === 'RESERVATION' ? 'حجز' : r.kind === 'DRAFT_SALE' ? 'مسودة بيع (قديم)' : 'حجز أوردر (قديم)', 'العميل': r.customerName,
    'الأوردر': r.orderNo ?? '', 'المرجع الخارجي': r.externalRef ?? '', 'التاريخ': dt(r.createdAt), 'الموظف': r.userName ?? '', 'المستودع': r.warehouseNames ?? '',
    'عدد الخامات': r.materials, 'عدد الأتواب': r.rolls, 'الأمتار': Number(r.meters.toFixed(2)), 'الكيلو': Number(r.kg.toFixed(2)), 'العمر (يوم)': r.ageDays,
    'ينتهي': r.expiresOn ?? '', 'متأخر': r.overdue ? 'نعم' : '', 'الحالة': STATUS_LABEL[r.status] ?? r.status, 'فاتورة البيع': r.invoiceNo ?? '', 'آخر تحديث': dt(r.updatedAt), 'ملاحظات': r.notes ?? '',
  }));
  rows.push({
    'رقم الحجز': 'الإجمالي', 'النوع': '', 'العميل': '', 'الأوردر': '', 'المرجع الخارجي': '', 'التاريخ': '', 'الموظف': '', 'المستودع': '', 'عدد الخامات': 0,
    'عدد الأتواب': items.reduce((a, r) => a + r.rolls, 0), 'الأمتار': Number(items.reduce((a, r) => a + r.meters, 0).toFixed(2)), 'الكيلو': Number(items.reduce((a, r) => a + r.kg, 0).toFixed(2)),
    'العمر (يوم)': 0, 'ينتهي': '', 'متأخر': '', 'الحالة': '', 'فاتورة البيع': '', 'آخر تحديث': '', 'ملاحظات': '',
  });
  const ws = XLSX.utils.json_to_sheet(rows);
  const wb = XLSX.utils.book_new();
  wb.Workbook = { Views: [{ RTL: true }] };
  XLSX.utils.book_append_sheet(wb, ws, 'الحجوزات');
  save(wb, fileName);
}

/** حجز واحد: ورقة الأتواب التفصيلية + ورقة الإجمالي حسب الخامة واللون. */
export function exportReservationExcel(d: ReservationDetail) {
  const rows = rollDisplayRowsFromReservation(d.rolls);
  const { materials, grand } = groupRollRows(rows);
  // نفس أعمدة الشاشة والمطبوع وبنفس الترتيب (التعريف الموحّد للتوب)
  const detail = rows.map((r) => Object.fromEntries(ROLL_COLUMNS.map((c) => [c.label, cellValue(r, c.key)])));
  const agg: Array<Record<string, string | number>> = [];
  for (const m of materials) {
    for (const c of m.colors) {
      agg.push({ 'اسم الخامة': m.materialName, 'كود الدسان': m.dsan, 'كود اللون': c.row.colorCode, 'اسم اللون': c.row.colorName, 'عدد الأتواب': c.totals.rolls, 'المتر': Number(c.totals.meters.toFixed(2)), 'الكيلو': Number(c.totals.kg.toFixed(2)) });
    }
    agg.push({ 'اسم الخامة': `إجمالي ${m.materialName}`, 'كود الدسان': m.dsan, 'كود اللون': '', 'اسم اللون': '', 'عدد الأتواب': m.totals.rolls, 'المتر': Number(m.totals.meters.toFixed(2)), 'الكيلو': Number(m.totals.kg.toFixed(2)) });
  }
  agg.push({ 'اسم الخامة': 'الإجمالي العام', 'كود الدسان': '', 'كود اللون': '', 'اسم اللون': '', 'عدد الأتواب': grand.rolls, 'المتر': Number(grand.meters.toFixed(2)), 'الكيلو': Number(grand.kg.toFixed(2)) });
  const head = [
    ['رقم الحجز', d.header.reservationNo], ['العميل', d.header.customerName], ['الأوردر', d.header.orderNo ?? ''], ['الحالة', STATUS_LABEL[d.header.status]], ...(d.header.status === 'CANCELLED' ? [['سبب الإلغاء', d.header.cancelReason ?? ''], ['تاريخ الإلغاء', dt(d.header.cancelledAt ?? '')], ['ألغاه', d.header.cancelledByName ?? '']] : []), ['فاتورة البيع', d.header.invoiceNo ?? ''],
    ['التاريخ', dt(d.header.createdAt)], ['الموظف', d.header.userName ?? ''], ['ملاحظات', d.header.notes ?? ''], [],
    ['إجمالي الأتواب', grand.rolls], ['إجمالي الأمتار', Number(grand.meters.toFixed(2))], ['إجمالي الوزن الفعلي (كجم)', Number(grand.kg.toFixed(2))], ['منها كمية معتمدة بالكيلو (أتواب الوزن)', Number(grand.kgUnit.toFixed(2))],
  ];
  const wb = XLSX.utils.book_new();
  wb.Workbook = { Views: [{ RTL: true }] };
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(head), 'الحجز');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(detail), 'الأتواب');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(agg), 'الإجمالي');
  save(wb, `حجز_${d.header.reservationNo}`);
}
