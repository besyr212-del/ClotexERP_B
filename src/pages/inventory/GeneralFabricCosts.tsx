import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { History, Loader2, Save, Search } from 'lucide-react';
import { displayItemCode } from '../../lib/importDisplay';
import { fmtDateTime } from '../../lib/dateFormat';
import {
  generalFabricCostHistory,
  listGeneralFabricCosts,
  setGeneralFabricCost,
  type GeneralFabricCostHistoryRow,
  type GeneralFabricCostRow,
} from '../../lib/api/fabricRollsApi';

const keyOf = (r: GeneralFabricCostRow) => `${r.item_id}:${r.basis}`;
const qty = (n: number) => Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 2 });

/** C-046: سعر عام لكل خامة. كل سطر يُحفظ وحده لأن التعديل يصل إلى ما بيع أيضاً. */
export const GeneralFabricCosts = () => {
  const { t } = useTranslation('bulkPricing');
  const [search, setSearch] = useState('');
  const [missingOnly, setMissingOnly] = useState(false);
  const [rows, setRows] = useState<GeneralFabricCostRow[]>([]);
  const [currency, setCurrency] = useState('');
  const [canEdit, setCanEdit] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [savingKey, setSavingKey] = useState('');
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const [history, setHistory] = useState<{ itemId: string; rows: GeneralFabricCostHistoryRow[] } | null>(null);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setLoading(true);
      listGeneralFabricCosts(search, missingOnly)
        .then((d) => { if (!cancelled) { setRows(d.rows); setCurrency(d.currencyCode); setCanEdit(d.canEdit); } })
        .catch((e) => { if (!cancelled) setMessage({ text: e instanceof Error ? e.message : t('general.loadError'), error: true }); })
        .finally(() => { if (!cancelled) setLoading(false); });
    }, 250);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [search, missingOnly, version, t]);

  const save = async (row: GeneralFabricCostRow) => {
    const key = keyOf(row), value = Number(drafts[key]);
    if (!(value > 0)) { setMessage({ text: t('general.invalidPrice'), error: true }); return; }
    setSavingKey(key);
    setMessage(null);
    try {
      const r = await setGeneralFabricCost({ itemId: row.item_id, basis: row.basis, unitCost: value });
      setMessage({ text: t('general.saved', { name: row.item_name, rolls: r.rolls, sold: r.soldDocuments }), error: false });
      setDrafts((d) => { const next = { ...d }; delete next[key]; return next; });
      setHistory(null);
      setVersion((v) => v + 1);
    } catch (e) {
      setMessage({ text: e instanceof Error ? e.message : t('general.saveFailed'), error: true });
    } finally {
      setSavingKey('');
    }
  };

  const toggleHistory = async (itemId: string) => {
    if (history?.itemId === itemId) { setHistory(null); return; }
    try {
      setHistory({ itemId, rows: await generalFabricCostHistory(itemId) });
    } catch (e) {
      setMessage({ text: e instanceof Error ? e.message : t('general.loadError'), error: true });
    }
  };

  return (
    <section className="bg-white rounded-xl border border-slate-200 shadow-sm p-4 sm:p-6 space-y-4" data-testid="general-costs">
      <div className="rounded-lg bg-slate-50 border border-slate-200 p-3 text-sm text-slate-700 space-y-1">
        <p className="font-bold">{t('general.help1')}</p>
        <p>{t('general.help2')}</p>
      </div>
      <div className="flex flex-col sm:flex-row gap-3 sm:items-center">
        <div className="relative flex-1">
          <Search className="w-5 h-5 text-slate-400 absolute start-3 top-2.5" />
          <input
            type="text" value={search} onChange={(e) => setSearch(e.target.value)} placeholder={t('general.search')}
            className="w-full ps-10 pe-4 py-2 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500"
          />
        </div>
        <label className="inline-flex items-center gap-2 text-sm font-bold text-slate-700">
          <input type="checkbox" checked={missingOnly} onChange={(e) => setMissingOnly(e.target.checked)} className="w-4 h-4 rounded" />
          {t('general.missingOnly')}
        </label>
      </div>
      {message && (
        <div role="status" className={`rounded-lg p-3 text-sm font-bold border ${message.error ? 'bg-rose-50 border-rose-200 text-rose-700' : 'bg-emerald-50 border-emerald-200 text-emerald-700'}`}>
          {message.text}
        </div>
      )}
      {loading && rows.length === 0 && <div className="p-8 text-center text-slate-500"><Loader2 className="w-5 h-5 animate-spin inline-block" /></div>}
      {!loading && rows.length === 0 && !message?.error && <div className="p-8 text-center text-slate-500">{t('general.empty')}</div>}
      <ul className={rows.length ? 'divide-y divide-slate-100 border border-slate-200 rounded-xl' : 'hidden'}>
        {rows.map((row) => {
          const key = keyOf(row), unit = t(row.basis === 'KG' ? 'general.kg' : 'general.meter');
          return (
            <li key={key} className="p-3 space-y-2" data-testid="general-cost-row">
              <div className="flex flex-col sm:flex-row sm:items-center gap-3">
                <div className="flex-1 min-w-0">
                  <div className="font-bold text-slate-900">{row.item_name} <span className="font-mono text-xs text-slate-500" dir="ltr">{displayItemCode(row.internal_code)}</span></div>
                  <div className="text-xs text-slate-600 mt-1 flex flex-wrap gap-x-3 gap-y-1">
                    <span>{t('general.stock', { rolls: row.rolls, qty: qty(row.stock_qty), unit })}</span>
                    {row.uncosted_rolls > 0 && <span className="font-bold text-amber-700">{t('general.uncostedRolls', { count: row.uncosted_rolls })}</span>}
                    {row.uncosted_sales > 0 && <span className="font-bold text-rose-700">{t('general.uncostedSales', { count: row.uncosted_sales })}</span>}
                    {row.general_rolls > 0 && <span>{t('general.generalRolls', { count: row.general_rolls })}</span>}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  {!canEdit && <span className="font-mono font-bold" dir="ltr">{row.unit_cost ?? '—'}</span>}
                  {canEdit && <input
                    type="number" inputMode="decimal" min="0" step="0.0001" dir="ltr"
                    aria-label={t('general.priceFor', { name: row.item_name, unit })}
                    value={drafts[key] ?? (row.unit_cost == null ? '' : String(row.unit_cost))}
                    onChange={(e) => setDrafts((d) => ({ ...d, [key]: e.target.value }))}
                    placeholder="0.00"
                    className="w-28 bg-white border border-slate-300 rounded-lg px-2 py-2 font-mono text-left focus:outline-none focus:border-indigo-500"
                  />}
                  <span className="text-xs text-slate-600 whitespace-nowrap">{currency} / {unit}</span>
                  {canEdit && <button
                    type="button" onClick={() => save(row)} disabled={savingKey !== '' || drafts[key] === undefined || Number(drafts[key]) === row.unit_cost}
                    className="inline-flex items-center gap-1 bg-indigo-600 text-white px-3 py-2 rounded-lg text-sm font-bold hover:bg-indigo-700 disabled:opacity-40"
                  >
                    {savingKey === key ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}{t('general.save')}
                  </button>}
                  {row.unit_cost != null && (
                    <button type="button" onClick={() => toggleHistory(row.item_id)} aria-label={t('general.history')} title={t('general.history')} className="p-2 text-slate-500 hover:text-indigo-600">
                      <History className="w-4 h-4" />
                    </button>
                  )}
                </div>
              </div>
              {history?.itemId === row.item_id && (
                <ul className="text-xs text-slate-600 bg-slate-50 rounded-lg p-2 space-y-1">
                  {history.rows.filter((h) => h.basis === row.basis).map((h) => (
                    <li key={h.created_at}><span className="font-mono font-bold" dir="ltr">{h.unit_cost} {h.currency_code}</span> · {fmtDateTime(h.created_at)} · {h.created_by ?? '—'}</li>
                  ))}
                </ul>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
};
