import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { usePermissions } from '../../hooks/usePermissions';
import { allDefectTypes, saveDefectType, type DefectType } from '../../lib/api/stockCutInspectionApi';
import { CARD, H3, messageOf, PRIMARY, SECONDARY } from '../inventory/screenUi';
import { entryFieldClass } from '../invoices/SalesEntryLayout';
import { useToast } from '../NonBlockingToast';
import { ListState } from './inspectionUi';

/** أنواع العيوب: إضافة وتفعيل وإيقاف. */
export const SettingsTab = () => {
  const { t } = useTranslation('inspection');
  const { showToast } = useToast();
  const { has } = usePermissions();
  const [list, setList] = useState<DefectType[] | null>(null);
  const [error, setError] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try { setList(await allDefectTypes()); setError(''); } catch (e) { setError(messageOf(e, t('loadFailed'))); }
  }, [t]);
  useEffect(() => { void load(); }, [load]);
  const save = async (body: Parameters<typeof saveDefectType>[0]) => {
    if (busy) return;
    setBusy(true);
    try { await saveDefectType(body); if (!body.id) setName(''); await load(); } catch (e) { showToast({ type: 'error', message: messageOf(e, t('failed')) }); } finally { setBusy(false); }
  };
  return (
    <section className={`${CARD} space-y-3`} data-testid="inspection-settings">
      <h3 className={H3}>{t('tab_settings')}</h3>
      {has('inspection.settings.create') && (
        <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); if (name.trim()) void save({ nameAr: name.trim() }); }}>
          <input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} aria-label={t('settings.new')} placeholder={t('settings.new')} className={`${entryFieldClass()} sm:!w-80`} /><button type="submit" className={PRIMARY} disabled={busy || name.trim().length < 2}>{t('settings.add')}</button>
        </form>
      )}
      <ListState rows={list} error={error} empty={t('settings.empty')}>
        <ul className="divide-y divide-[#E5E3EB]">
          {list?.map((d) => (
            <li key={d.id} className="flex items-center gap-3 py-2"><span className={`min-w-0 flex-1 break-words font-bold ${d.is_active ? 'text-[#242333]' : 'text-[#68657A] line-through'}`}><bdi>{d.name_ar}</bdi></span>
              {has('inspection.settings.edit') ? <button type="button" disabled={busy} onClick={() => void save({ id: d.id, nameAr: d.name_ar, isActive: !d.is_active, sortOrder: d.sort_order })} className={SECONDARY}>{t(d.is_active ? 'settings.stop' : 'settings.start')}</button> : <span className="text-sm text-[#68657A]">{t(d.is_active ? 'settings.active' : 'settings.stopped')}</span>}
            </li>
          ))}
        </ul>
      </ListState>
    </section>
  );
};
