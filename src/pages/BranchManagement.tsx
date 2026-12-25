import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2, RefreshCw, SlidersHorizontal } from 'lucide-react';
import { fetchOverview } from '../lib/api/managementApi';
import type { Overview, PeriodQuery } from '../lib/api/managementApi';
import { MetricsDashboard, useDashExtras } from './management/Dashboard';
import { ClassificationFilter, classFilterParams, EMPTY_CLASS_FILTER, type ClassFilter } from '../components/inventory/ClassificationFilter';
import { CustomizeDialog, useDashPrefs } from './management/Customize';
import { AlertsPanel, DecisionsPanel, LiquidityPanel, OversightPanel, SummaryPanel } from './management/Panels';
import { ErrorLine, PeriodBar, errMsg, when } from './management/kit';
import './management/dash.css';

type Tab = 'overview' | 'alerts' | 'decisions' | 'liquidity' | 'summary' | 'users';
const TABS_AR: Array<[Tab, string]> = [['overview', 'نظرة عامة'], ['alerts', 'التنبيهات'], ['decisions', 'القرارات'], ['liquidity', 'السيولة'], ['summary', 'ملخصات'], ['users', 'المستخدمون والرقابة']];
const TABS_TR: Array<[Tab, string]> = [['overview', 'Genel Bakış'], ['alerts', 'Uyarılar'], ['decisions', 'Kararlar'], ['liquidity', 'Likidite'], ['summary', 'Özetler'], ['users', 'Kullanıcılar ve Denetim']];

/** لوحة إدارة الفرع: مستقلة لهذا الفرع فقط، وبحسب صلاحيات المستخدم (يفرضها الخادم). نفس مكوّنات لوحة المالك. */
export function BranchManagement() {
  const { i18n } = useTranslation();
  const isTr = (i18n?.language || '').startsWith('tr');
  const L = (ar: string, tr: string) => (isTr ? tr : ar);
  const TABS = isTr ? TABS_TR : TABS_AR;
  const { prefs, loaded, update, reset } = useDashPrefs('branch');
  const [data, setData] = useState<Overview | null>(null), [error, setError] = useState(''), [loading, setLoading] = useState(true), [custom, setCustom] = useState(false);
  const [period, setPeriod] = useState<PeriodQuery | null>(null), [tab, setTab] = useState<Tab | null>(null);
  const [classFilter, setClassFilter] = useState<ClassFilter>(EMPTY_CLASS_FILTER);
  useEffect(() => { if (loaded && !period) { setPeriod({ period: prefs?.defaultPeriod ?? 'month' }); setTab((prefs?.defaultTab as Tab) && TABS_AR.some(([k]) => k === prefs?.defaultTab) ? (prefs!.defaultTab as Tab) : 'overview'); } }, [loaded, period, prefs]);
  const load = useCallback(async () => {
    if (!period || (period.period === 'custom' && !(period.from && period.to))) return;
    setLoading(true); setError('');
    try { setData(await fetchOverview('branch', period, classFilterParams(classFilter))); } catch (e) { setError(errMsg(e)); } finally { setLoading(false); }
  }, [period, classFilter]);
  useEffect(() => { void load(); }, [load]);
  const b = data?.branches[0];
  const extras = useDashExtras('branch', period ?? { period: 'month' }, undefined, !!b && tab === 'overview');
  if (!period || !tab) return <div className="cx-dash p-10 text-center"><Loader2 className="inline h-6 w-6 animate-spin" /></div>;
  return <div className="cx-dash space-y-3" dir={isTr ? 'ltr' : 'rtl'}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div><h1 className="cx-title text-xl">{L('لوحة إدارة الفرع', 'Şube Yönetim Paneli')}{b ? ` — ${b.name}` : ''}</h1><p className="cx-muted text-xs">{L('بيانات هذا الفرع فقط · المبالغ لكل عملة على حدة · آخر تحديث', 'Yalnızca bu şube verileri · Tutarlar para birimine göre ayrı · Son güncelleme')} {when(data?.generatedAt)}</p></div>
      <div className="cx-noprint flex gap-1.5"><button type="button" className="cx-btn" onClick={() => setCustom(true)}><SlidersHorizontal className="inline h-4 w-4" /> {L('تخصيص', 'Özelleştir')}</button><button type="button" onClick={() => void load()} disabled={loading} className="cx-btn"><RefreshCw className={`inline h-4 w-4 ${loading ? 'animate-spin' : ''}`} /></button></div>
    </div>
    <div className="cx-tabs cx-noprint space-y-2"><div className="cx-hscroll">{TABS.map(([k, l]) => <button key={k} type="button" aria-pressed={tab === k} className="cx-chip" onClick={() => setTab(k)}>{l}</button>)}</div><PeriodBar value={period} onChange={setPeriod} /></div>
    {tab === 'overview' && <div className="cx-noprint space-y-1"><ClassificationFilter value={classFilter} onChange={setClassFilter} compact /><p className="cx-muted cx-noprint text-xs">{L('فلتر التصنيف الداخلي يؤثر على مؤشرات الأقمشة فقط (الكميات المباعة، أفضل الأصناف والألوان، المخزون) ولا يمسّ الأرصدة المالية أو الصناديق أو الرواتب أو المصروفات.', 'İç sınıflandırma filtresi yalnızca kumaş göstergelerini (satılan miktarlar, en iyi ürünler ve renkler, stok) etkiler; finansal bakiyeleri, kasaları, maaşları veya giderleri etkilemez.')}</p></div>}
    <ErrorLine msg={error} />
    {tab === 'overview' && (loading && !b ? <div className="p-10 text-center"><Loader2 className="inline h-6 w-6 animate-spin" /></div> : b && <MetricsDashboard m={b.metrics} linked prefs={prefs} analytics={extras.analytics} liquidity={extras.liquidity} attention={extras.attention} onTab={(t) => setTab(t as Tab)} scope="branch" />)}
    {tab === 'alerts' && <AlertsPanel scope="branch" />}
    {tab === 'decisions' && <DecisionsPanel scope="branch" />}
    {tab === 'liquidity' && <LiquidityPanel scope="branch" />}
    {tab === 'summary' && <SummaryPanel scope="branch" />}
    {tab === 'users' && <OversightPanel scope="branch" />}
    {custom && <CustomizeDialog prefs={prefs} tabs={TABS} onChange={update} onReset={() => void reset()} onClose={() => setCustom(false)} />}
  </div>;
}
