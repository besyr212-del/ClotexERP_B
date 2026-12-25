import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { listPatterns, SEASON_LABELS, SEASON_ORDER, type FabricPattern, type FabricSeason } from '../../lib/api/seasonApi';

const SEASON_LABELS_TR: Record<FabricSeason, string> = {
  SUMMER: 'Yazlık',
  WINTER: 'Kışlık',
  UNCLASSIFIED: 'Sınıflandırılmamış',
};

const PATTERN_LABELS_TR: Record<string, string> = {
  'سادة': 'Düz',
  'مقلم': 'Çizgili',
  'كارو': 'Ekose / Kareli',
  'منقوش': 'Desenli',
};

/** فلتر التصنيف الداخلي (موسم / نمط القماش) — يُستخدم منفرداً أو مشتركاً، مع «عرض الجميع». داخلي فقط. */
export interface ClassFilter { season: FabricSeason | ''; patternId: string }
export const EMPTY_CLASS_FILTER: ClassFilter = { season: '', patternId: '' };

/** معاملات الاستعلام للخادم (تؤثر على النتائج والإجماليات فعلياً من الخادم). */
export function classFilterParams(f: ClassFilter): Record<string, string> {
  const p: Record<string, string> = {};
  if (f.season) p.season = f.season;
  if (f.patternId) p.patternId = f.patternId;
  return p;
}
export const classFilterActive = (f: ClassFilter) => Boolean(f.season || f.patternId);

export const ClassificationFilter: React.FC<{ value: ClassFilter; onChange: (v: ClassFilter) => void; compact?: boolean }> = ({ value, onChange, compact }) => {
  const { i18n } = useTranslation();
  const isTr = (i18n?.language || '').startsWith('tr');
  const L = (ar: string, tr: string) => (isTr ? tr : ar);
  const [patterns, setPatterns] = useState<FabricPattern[]>([]);
  useEffect(() => { void listPatterns().then(setPatterns).catch(() => setPatterns([])); }, []);
  const sel = 'rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-sm focus:outline-none focus:ring-1 focus:ring-indigo-500';
  return (
    <div className={`flex flex-wrap items-end gap-2 ${compact ? '' : 'rounded-lg bg-slate-50 p-2'}`} data-testid="classification-filter">
      <label className="flex flex-col gap-1 text-xs font-bold text-slate-600">
        {L('الموسم', 'Sezon')}
        <select value={value.season} onChange={(e) => onChange({ ...value, season: e.target.value as FabricSeason | '' })} aria-label={L('الموسم', 'Sezon')} className={sel}>
          <option value="">{L('الكل', 'Tümü')}</option>
          {SEASON_ORDER.map((s) => <option key={s} value={s}>{isTr ? (SEASON_LABELS_TR[s] ?? SEASON_LABELS[s]) : SEASON_LABELS[s]}</option>)}
        </select>
      </label>
      <label className="flex flex-col gap-1 text-xs font-bold text-slate-600">
        {L('نمط القماش', 'Kumaş Deseni')}
        <select value={value.patternId} onChange={(e) => onChange({ ...value, patternId: e.target.value })} aria-label={L('نمط القماش', 'Kumaş Deseni')} className={sel}>
          <option value="">{L('الكل', 'Tümü')}</option>
          <option value="none">{L('غير مصنف', 'Sınıflandırılmamış')}</option>
          {patterns.map((p) => <option key={p.id} value={p.id}>{isTr ? (PATTERN_LABELS_TR[p.name.trim()] ?? p.name) : p.name}</option>)}
        </select>
      </label>
      {classFilterActive(value) && (
        <button type="button" onClick={() => onChange(EMPTY_CLASS_FILTER)} className="rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-bold text-white">{L('عرض الجميع', 'Tümünü Göster')}</button>
      )}
    </div>
  );
};
