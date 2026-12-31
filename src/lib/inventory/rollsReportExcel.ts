import * as XLSX from 'xlsx';
import { reportText as t } from '../printing/renderInventoryRollsReport';
import { linesOfItem, netAvailable, type QtyUnit, type RollsReportKind, type RollsReportModel, type UnitTotals } from './rollsReportModel';

/**
 * Excel كشف الجرد من النموذج مباشرة (لا من HTML الطباعة): ورقة «البيانات» جدول واحد بلا صفوف مجاميع فيصح جمع أي عمود،
 * وورقة «الملخص» للفلاتر والمجاميع. كل كمية رقم في عمود وحدتها، والباركود والأكواد نصوص بأصفارها.
 */
type Cell = string | number | null;

const amounts = (unit: QtyUnit, qty: number, reserved: number, net: number): Cell[] => (unit === 'm'
  ? [qty, null, reserved, null, net, null]
  : [null, qty, null, reserved, null, net]);

export function rollsReportDataRows(model: RollsReportModel, kind: RollsReportKind): Cell[][] {
  const keys = ['item', 'itemCode', ...(kind === 'item' ? [] : ['color', 'colorCode']), ...(kind === 'colorLot' || kind === 'detail' ? ['lot'] : []), ...(kind === 'detail' ? ['barcode'] : [])];
  const head = [...keys.map((k) => t(`col.${k}`)), t('col.rolls'), t('x.meters'), t('x.kilos'), t('x.reservedM'), t('x.reservedKg'), t('x.netM'), t('x.netKg')];
  const rows = model.items.flatMap((item): Cell[][] => {
    if (kind === 'detail') {
      return item.colors.flatMap((color) => color.rolls.map((p) => [
        item.name, item.code, color.name, color.code, p.lot, p.barcode, 1, ...amounts(p.unit, p.qty, p.reserved, netAvailable(p)),
      ]));
    }
    return linesOfItem(item, kind).map((l) => [
      l.itemName, l.itemCode, ...(kind === 'item' ? [] : [l.colorName, l.colorCode]), ...(kind === 'colorLot' ? [l.lot] : []),
      l.rolls, ...amounts(l.unit, l.qty, l.reserved, l.net),
    ]);
  });
  return [head, ...rows];
}

export function rollsReportSummaryRows(model: RollsReportModel, title: string, meta: Array<[string, string]>): Cell[][] {
  const line = (label: string, pick: (u: UnitTotals) => number): Cell[] => [label, pick(model.grand.m), pick(model.grand.kg)];
  return [
    [title], ...meta, [],
    [t('rolls'), model.rollsCount],
    [null, t('meters'), t('kilos')],
    line(t('col.rolls'), (u) => u.rolls),
    line(t('col.qty'), (u) => u.qty),
    line(t('col.reserved'), (u) => u.reserved),
    line(t('ofUnavailable'), (u) => u.unavailable),
    line(t('col.net'), netAvailable),
  ];
}

export function rollsReportWorkbook(model: RollsReportModel, kind: RollsReportKind, title: string, meta: Array<[string, string]>, rtl: boolean): XLSX.WorkBook {
  const wb = XLSX.utils.book_new();
  wb.Workbook = { Views: [{ RTL: rtl }] };
  const rows = rollsReportDataRows(model, kind);
  const data = XLSX.utils.aoa_to_sheet(rows);
  data['!cols'] = rows[0].map((head, i) => ({ wch: i === 0 ? 30 : Math.max(12, String(head).length + 2) }));
  data['!autofilter'] = { ref: data['!ref'] ?? 'A1' };
  const summary = XLSX.utils.aoa_to_sheet(rollsReportSummaryRows(model, title, meta));
  summary['!cols'] = [{ wch: 30 }, { wch: 30 }, { wch: 16 }];
  XLSX.utils.book_append_sheet(wb, data, t('x.data'));
  XLSX.utils.book_append_sheet(wb, summary, t('x.summary'));
  return wb;
}

export function downloadRollsReportExcel(fileName: string, ...args: Parameters<typeof rollsReportWorkbook>): void {
  XLSX.writeFile(rollsReportWorkbook(...args), `${fileName}.xlsx`);
}
