import React, { useCallback, useEffect, useState } from 'react';
import { useLiveRefresh } from '../../lib/liveSync';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Loader2, Save } from 'lucide-react';
import {
  listCartelaStock,
  listCartelaStockColors,
  setCartelaStock,
  type StockRow,
} from '../../lib/api/cartelaCustodyApi';
import { useToast } from '../../components/NonBlockingToast';

const rowKey = (r: StockRow) => `${r.cartelaId}|${r.colorId ?? ''}`;
const baseValue = (r: StockRow) => (r.quantity === null ? '' : String(r.quantity));
const parseQty = (v: string) => (v.trim() === '' ? null : Math.max(0, Math.floor(Number(v))));

/** حقل عدد: المسودة محفوظة في الصفحة الأم فلا تضيع عند حفظ صف آخر أو إعادة التحميل. فارغ = بلا تتبع عددي. */
function QtyEditor({ row, value, onChange, onSave, busy }: {
  row: StockRow; value: string; onChange: (v: string) => void; onSave: () => void; busy: boolean;
}) {
  const { t } = useTranslation('cartelaCustody');
  const dirty = value !== baseValue(row);
  return (
    <div className="flex items-center gap-2">
      <input
        type="number"
        min={0}
        value={value}
        placeholder={t('stock.untracked')}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && dirty && onSave()}
        className="w-28 rounded-lg border border-slate-300 px-2 py-1.5 text-sm"
        dir="ltr"
      />
      <button
        type="button"
        onClick={onSave}
        disabled={!dirty || busy}
        className="inline-flex items-center gap-1 rounded-lg bg-violet-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-violet-700 disabled:opacity-40"
      >
        {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
        {value.trim() === '' && row.quantity !== null ? t('stock.stopTracking') : t('stock.save')}
      </button>
    </div>
  );
}

const availableCls = (r: StockRow) =>
  r.available === null ? 'text-slate-400' : r.available === 0 ? 'font-bold text-rose-600' : 'font-bold text-emerald-700';

export const CartelaStock: React.FC<{
  embedded?: boolean;
  onOpenCartela?: (cartelaId: string) => void;
}> = ({ embedded = false, onOpenCartela }) => {
  const { t } = useTranslation('cartelaCustody');
  const { showToast } = useToast();
  const [search, setSearch] = useState('');
  const [rows, setRows] = useState<StockRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [openId, setOpenId] = useState<string | null>(null);
  const [colors, setColors] = useState<StockRow[]>([]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busyKeys, setBusyKeys] = useState<Set<string>>(new Set());
  const [savingAll, setSavingAll] = useState(false);
  const loadedOnce = React.useRef(false);

  const load = useCallback(async () => {
    if (!loadedOnce.current) setLoading(true);
    try {
      setRows(await listCartelaStock(search.trim()));
      loadedOnce.current = true;
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : t('stock.loadFailed') });
    } finally {
      setLoading(false);
    }
  }, [search, showToast, t]);
  useLiveRefresh(['inventory'], () => void load());

  const valueOf = (r: StockRow) => drafts[rowKey(r)] ?? baseValue(r);
  const setDraft = (r: StockRow, v: string) => setDrafts((d) => ({ ...d, [rowKey(r)]: v }));
  const allRows = [...rows, ...(openId ? colors : [])];
  const dirtyRows = allRows.filter((r) => valueOf(r) !== baseValue(r));

  const saveRows = async (list: StockRow[]) => {
    const failed: string[] = [];
    for (const r of list) {
      const n = parseQty(valueOf(r));
      const k = rowKey(r);
      if (n !== null && !Number.isFinite(n)) { failed.push(r.artCode || r.serialNo); continue; }
      setBusyKeys((b) => new Set(b).add(k));
      try {
        await setCartelaStock({ cartelaId: r.cartelaId, colorId: r.colorId, quantity: n });
        setDrafts((d) => { const next = { ...d }; delete next[k]; return next; });
      } catch (e) {
        failed.push(e instanceof Error ? e.message : (r.artCode || r.serialNo));
      } finally {
        setBusyKeys((b) => { const next = new Set(b); next.delete(k); return next; });
      }
    }
    if (failed.length) showToast({ type: 'error', message: failed[0] });
    else showToast({ type: 'success', message: t('stock.saved') });
    await load();
    if (openId) await loadColors(openId);
  };
  const saveAll = async () => { setSavingAll(true); try { await saveRows(dirtyRows); } finally { setSavingAll(false); } };

  useEffect(() => {
    const id = setTimeout(() => void load(), 250);
    return () => clearTimeout(id);
  }, [load]);

  const loadColors = useCallback(
    async (cartelaId: string) => {
      try {
        setColors(await listCartelaStockColors(cartelaId));
      } catch (e) {
        showToast({ type: 'error', message: e instanceof Error ? e.message : t('stock.loadFailed') });
      }
    },
    [showToast, t],
  );

  const toggleColors = (cartelaId: string) => {
    if (openId === cartelaId) {
      setOpenId(null);
      return;
    }
    setOpenId(cartelaId);
    setColors([]);
    void loadColors(cartelaId);
  };

  return (
    <div className={embedded ? 'space-y-4' : 'space-y-5 p-4 md:p-6 pb-28'} dir="rtl">
      {!embedded && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold text-[#242333]">{t('stock.title')}</h1>
            <p className="max-w-2xl text-sm text-[#68657A]">{t('stock.subtitle')}</p>
          </div>
          <Link to="/cartela/delivery" className="rounded-lg border border-[#E5E3EB] bg-white px-4 py-2 text-sm font-bold text-[#242333] hover:bg-[#F8F8FA]">
            {t('stock.goDelivery')}
          </Link>
        </div>
      )}

      {dirtyRows.length > 0 && (
        <div className="sticky top-2 z-10 flex items-center justify-between gap-3 rounded-xl border border-[#D9CEF0] bg-[#F4F1FA] px-4 py-2 shadow-xs">
          <span className="text-sm font-bold text-[#54349A]">{t('stock.pendingChanges', { count: dirtyRows.length })}</span>
          <button type="button" onClick={() => void saveAll()} disabled={savingAll}
            className="inline-flex items-center gap-1 rounded-lg bg-[#54349A] px-4 py-2 text-sm font-bold text-white hover:bg-[#462984] disabled:opacity-40">
            {savingAll ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            {t('stock.saveAll')}
          </button>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="بحث باسم الخامة (ART CODE)، كود الدسان (DESIGN NO)، أو السيريال…"
          className="w-full max-w-md rounded-lg border border-[#E5E3EB] bg-white px-3 py-2 text-sm text-[#242333] focus:border-[#54349A] focus:outline-none"
        />
        <span className="text-xs font-medium text-[#68657A]">
          يحدّد هذا الجدول عدد النسخ المادية (KC) المتاحة للتسليم ولا يمس مخزون الأقمشة إطلاقاً.
        </span>
      </div>

      <div className="overflow-x-auto rounded-xl border border-[#E5E3EB] bg-white">
        <table className="w-full min-w-[720px] text-sm">
          <thead className="bg-[#F4F3F8] text-xs font-bold text-[#68657A]">
            <tr>
              <th className="p-3 text-right">ART CODE — الخامة</th>
              <th className="p-3 text-right">DESIGN NO — الدسان</th>
              <th className="p-3 text-right">SERIAL</th>
              <th className="p-3 text-right">{t('stock.colQty')}</th>
              <th className="p-3 text-right">{t('stock.colHeld')}</th>
              <th className="p-3 text-right">{t('stock.colAvailable')}</th>
              <th className="p-3 text-right" />
            </tr>
          </thead>
          <tbody>
            {loading && (
              <tr>
                <td colSpan={7} className="p-6 text-center text-[#68657A]">
                  <Loader2 className="mx-auto h-5 w-5 animate-spin text-[#54349A]" />
                </td>
              </tr>
            )}
            {!loading && rows.length === 0 && (
              <tr>
                <td colSpan={7} className="p-6 text-center text-[#68657A]">
                  {t('stock.empty')}
                </td>
              </tr>
            )}
            {!loading &&
              rows.map((r) => (
                <React.Fragment key={r.cartelaId}>
                  <tr className="border-t border-[#EFEDF4] align-middle hover:bg-[#F8F8FA]/60">
                    <td className="p-3 font-bold text-[#242333]">
                      {onOpenCartela ? (
                        <button
                          type="button"
                          onClick={() => onOpenCartela(r.cartelaId)}
                          className="text-right font-bold text-[#242333] hover:text-[#54349A] hover:underline"
                        >
                          {r.artCode || '—'}
                        </button>
                      ) : (
                        r.artCode || '—'
                      )}
                    </td>
                    <td className="p-3 font-mono text-xs text-[#4C495E]" dir="ltr">{r.designNo || '—'}</td>
                    <td className="p-3 font-mono text-xs font-bold text-[#54349A] tabular-nums" dir="ltr">#{r.serialNo || '—'}</td>
                    <td className="p-3">
                      <QtyEditor row={r} value={valueOf(r)} onChange={(v) => setDraft(r, v)} onSave={() => void saveRows([r])} busy={busyKeys.has(rowKey(r)) || savingAll} />
                    </td>
                    <td className="p-3 tabular-nums">{r.quantity === null ? '—' : r.held}</td>
                    <td className={`p-3 tabular-nums ${availableCls(r)}`}>{r.available === null ? '—' : r.available}</td>
                    <td className="p-3">
                      {r.colorCount > 0 && (
                        <button type="button" onClick={() => toggleColors(r.cartelaId)} className="text-xs font-bold text-[#54349A] hover:underline">
                          {openId === r.cartelaId ? t('stock.hideColors') : t('stock.colors', { count: r.colorCount })}
                        </button>
                      )}
                    </td>
                  </tr>
                  {openId === r.cartelaId && (
                    <tr className="bg-[#F8F8FA]">
                      <td colSpan={7} className="p-3">
                        <p className="mb-2 text-xs text-[#68657A]">{t('stock.colorHint')}</p>
                        <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
                          {colors.map((c) => (
                            <div key={c.colorId} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#E5E3EB] bg-white px-3 py-2">
                              <span className="text-sm font-bold text-[#242333]">
                                {c.colorName || c.colorCode} <span className="font-mono text-xs font-normal text-[#68657A]" dir="ltr">{c.colorCode}</span>
                              </span>
                              <QtyEditor row={c} value={valueOf(c)} onChange={(v) => setDraft(c, v)} onSave={() => void saveRows([c])} busy={busyKeys.has(rowKey(c)) || savingAll} />
                              <span className="text-xs text-[#68657A] tabular-nums">
                                {t('stock.colHeld')}: {c.quantity === null ? '—' : c.held} · {t('stock.colAvailable')}:{' '}
                                <b className={availableCls(c)}>{c.available === null ? '—' : c.available}</b>
                              </span>
                            </div>
                          ))}
                        </div>
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};
