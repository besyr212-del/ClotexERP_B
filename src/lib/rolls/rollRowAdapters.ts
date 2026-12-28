/**
 * محوّلات من نماذج بيانات المستندات المختلفة إلى تعريف التوب الموحّد (RollDisplayRow).
 * أي مستند جديد يمرّ هنا بدل كتابة منطق مستقل لاسم الخامة/الدسان/اللون/الوزن/الباركود.
 */
import type { CutDispatchLine } from '../api/rollCutApi';
import type { ApiIntakeDispatchSlipLine } from '../api/intakeDispatchSlipsApi';
import type { ExternalJobDetail } from '../api/externalJobsApi';
import { commercialDsan, commercialDsanFrom, numberRollRows, type RollDisplayRow } from './rollDisplay';

const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
type Base = Omit<RollDisplayRow, 'seq'>;
const base = (o: Partial<Base> & Pick<Base, 'rollId'>): Base => ({
  materialName: '', dsan: '', colorCode: '', colorName: '', meters: 0, kg: 0, barcode: '', lot: '', rollNo: '', sold: false, basis: 'LENGTH', ...o,
});

/** إرسالية قص: كل صف = قطعة مقصوصة (باركودها هو باركود التوب). قطعة توب الوزن بالكيلو، وقطعة المتر بلا وزن معروف. */
export function rollRowsFromCutDispatch(lines: CutDispatchLine[]): RollDisplayRow[] {
  return numberRollRows(lines.map((l) => base({
    rollId: l.cutPieceRollId || l.cutId, materialName: l.itemName ?? '', dsan: commercialDsan(l.materialCode), colorCode: l.colorCode ?? '', colorName: l.colorName ?? '',
    meters: l.unit === 'kg' ? 0 : num(l.cutLengthM), ...(l.unit === 'kg' ? { kg: num(l.cutLengthM), basis: 'WEIGHT' as const } : {}), barcode: l.cutBarcode, lot: l.lotNo ?? '',
  })));
}

/** إرسالية إدخال/استلام: توب الوزن يُعرض بالكيلو (بلا أمتار)، وتوب المتر بطوله ووزنه الفعلي إن عُرف. */
export function rollRowsFromIntakeSlip(lines: ApiIntakeDispatchSlipLine[]): RollDisplayRow[] {
  return numberRollRows(lines.map((l) => {
    const weight = l.entry_basis === 'WEIGHT';
    return base({
      rollId: l.fabric_roll_id, materialName: l.item_name, dsan: commercialDsan(l.item_code), colorCode: l.color_code ?? '', colorName: l.color_name_ar ?? '',
      meters: weight ? 0 : num(l.length_m), kg: num(l.weight_kg), barcode: l.barcode, lot: l.lot_no ?? '', basis: weight ? 'WEIGHT' : 'LENGTH',
    });
  }));
}

/** مصنعية خارجية (إرسال/استلام): الباركود المرسَل، واللون المرسَل، وطول/وزن التوب. */
export function rollRowsFromExternalJob(job: Pick<ExternalJobDetail, 'lines'>): RollDisplayRow[] {
  const lines = (job.lines ?? []).filter((l) => l.line_status !== 'CANCELLED');
  return numberRollRows(lines.map((l) => ({
    ...base({
      rollId: l.roll_id, materialName: l.item_name ?? '',
      dsan: commercialDsanFrom(l.item_internal_code, l.item_supplier_code),
      colorCode: l.sent_color_code ?? '', colorName: l.sent_color_name_ar ?? '',
      meters: num(l.sent_length_m), kg: num(l.roll_weight_kg), barcode: l.sent_barcode || l.current_barcode || '', lot: l.roll_lot_no ?? '',
    }),
  })));
}
