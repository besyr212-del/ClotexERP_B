import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { DefectType, InspLine, ResultInput } from '../../lib/api/stockCutInspectionApi';
import { Qty } from '../inventory/Qty';
import { useUnitLabels } from '../inventory/RollEntry';
import { entryFieldClass, entryLabelClass, SalesLineSheet } from '../invoices/SalesEntryLayout';
import { LineTitle } from './inspectionUi';

const RESULTS = ['OK', 'OK_TRIMMED', 'SPLIT', 'SECOND_GRADE', 'DEFECTIVE', 'REWORK', 'PENDING_DECISION'];
/** توب الوزن لا يُقصّ ولا يُقسَّم بالفحص (قاعدة الخادم). */
const CUTTING = ['OK_TRIMMED', 'SPLIT'];
const RESPONSIBLE = ['UNSPECIFIED', 'SUPPLIER', 'DYEHOUSE', 'FACTORY', 'STOCK', 'CUSTOMER', 'OTHER'];
export const FATES = ['PENDING_DECISION', 'REMNANT', 'SECOND_GRADE', 'SCRAP_PENDING', 'REWORK'];
const num = (s: string) => (s.trim() === '' ? undefined : Number(s));

/** نتيجة فحص توب: تظهر الحقول التي تحتاجها النتيجة المختارة فقط. */
export const ResultSheet = ({ line, types, busy, onSave, onClose }: {
  line: InspLine;
  types: DefectType[];
  busy: boolean;
  onSave: (body: ResultInput) => void;
  onClose: () => void;
}) => {
  const { t } = useTranslation('inspection');
  const units = useUnitLabels();
  const kg = line.unit === 'kg';
  const [result, setResult] = useState(kg ? 'SECOND_GRADE' : 'OK_TRIMMED');
  const [lengthAfter, setLengthAfter] = useState('');
  const [goodPieces, setGoodPieces] = useState('');
  const [defectLen, setDefectLen] = useState('');
  const [weightAfter, setWeightAfter] = useState('');
  const [defectTypeId, setDefectTypeId] = useState('');
  const [responsible, setResponsible] = useState('UNSPECIFIED');
  const [fate, setFate] = useState('PENDING_DECISION');
  const [notes, setNotes] = useState('');

  const tokens = goodPieces.split(/[,\s،+]+/).filter(Boolean);
  const pieces = tokens.map(Number).filter((x) => x > 0);
  const trimmed = result === 'OK_TRIMMED', split = result === 'SPLIT';
  const hasDefect = result === 'DEFECTIVE' || trimmed || (split && Number(defectLen) > 0);
  const after = Number(lengthAfter);
  const problem = trimmed && (!lengthAfter.trim() || !(after >= 0 && after < line.length_sent_m)) ? 'result.needLength'
    : split && (tokens.length !== pieces.length || pieces.length < 2) ? 'result.needPieces'
      : hasDefect && !defectTypeId ? 'result.needType' : '';
  // ما بقي من التوب بعد السليم هو المعيب ما لم يُكتب غيره
  const rest = trimmed && lengthAfter.trim() && after < line.length_sent_m ? Math.round((line.length_sent_m - after) * 1000) / 1000 : null;

  const save = () => onSave({
    resultCode: result,
    ...(trimmed ? { lengthAfterM: num(lengthAfter) } : {}),
    ...(split ? { goodPieces: pieces } : {}),
    ...(trimmed || split ? { defectLengthM: num(defectLen) } : {}),
    ...(!kg && !split ? { weightAfterKg: num(weightAfter) } : {}),
    ...(result !== 'OK' ? { defectTypeId: defectTypeId || null, responsible } : {}),
    ...(hasDefect ? { defectFate: fate } : {}),
    notes: notes.trim() || undefined,
  });
  const select = (label: string, value: string, set: (v: string) => void, options: Array<[string, string]>) => (
    <label className="block min-w-0"><span className={entryLabelClass}>{label}</span><select value={value} onChange={(e) => set(e.target.value)} className={entryFieldClass()}>{options.map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
  );
  const number = (label: string, value: string, set: (v: string) => void, testId?: string, placeholder = '') => (
    <label className="block min-w-0"><span className={entryLabelClass}>{label}</span><input data-testid={testId} type="number" inputMode="decimal" min={0} step="any" dir="ltr" placeholder={placeholder} value={value} onChange={(e) => set(e.target.value)} className={entryFieldClass()} /></label>
  );
  return (
    <SalesLineSheet title={t('result.title')} testId="inspection-result" doneLabel={t('result.save')} doneDisabled={busy || Boolean(problem)} onDone={save} onClose={onClose}>
      <div className="space-y-3.5">
        <div className="flex items-start gap-3"><LineTitle line={line} /><strong className="shrink-0 text-lg text-[#54349A]"><Qty value={line.length_sent_m} unit={line.unit} /></strong></div>
        <div role="radiogroup" aria-label={t('result.title')} className="grid grid-cols-2 gap-2">
          {RESULTS.filter((r) => !kg || !CUTTING.includes(r)).map((r) => (
            <button key={r} type="button" role="radio" aria-checked={result === r} data-testid={`result-${r}`} onClick={() => setResult(r)} className={`min-h-11 rounded-[9px] border px-2 py-1.5 text-sm font-bold ${result === r ? 'border-[#54349A] bg-[#F1EDFA] text-[#54349A]' : 'border-[#E5E3EB] bg-white text-[#242333]'}`}>{t(`result_${r}`)}</button>
          ))}
        </div>
        <div className="grid grid-cols-2 gap-3.5">
          {trimmed && number(t('result.lengthAfter', { unit: units[0] }), lengthAfter, setLengthAfter, 'result-length-after')}
          {split && (
            <label className="col-span-2 block"><span className={entryLabelClass}>{t('result.goodPieces', { unit: units[0] })}</span><input data-testid="result-pieces" dir="ltr" autoComplete="off" placeholder="40 + 53" value={goodPieces} onChange={(e) => setGoodPieces(e.target.value)} className={entryFieldClass()} /></label>
          )}
          {(trimmed || split) && number(t('result.defectLength', { unit: units[0] }), defectLen, setDefectLen, 'result-defect', rest === null ? '' : String(rest))}
          {result !== 'OK' && select(t('result.defectType'), defectTypeId, setDefectTypeId, [['', '—'], ...types.map((x): [string, string] => [x.id, x.name_ar])])}
          {result !== 'OK' && select(t('result.responsible'), responsible, setResponsible, RESPONSIBLE.map((r): [string, string] => [r, t(`responsible_${r}`)]))}
          {hasDefect && select(t('result.fate'), fate, setFate, FATES.map((f): [string, string] => [f, t(`fate_${f}`)]))}
          {!kg && !split && number(t('result.weightAfter', { unit: units[1] }), weightAfter, setWeightAfter)}
        </div>
        <label className="block"><span className={entryLabelClass}>{t('notes')}</span><input value={notes} maxLength={500} onChange={(e) => setNotes(e.target.value)} className={entryFieldClass()} /></label>
        {problem && <p className="text-sm font-semibold text-[#68657A]">{t(problem)}</p>}
      </div>
    </SalesLineSheet>
  );
};
