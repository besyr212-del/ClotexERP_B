import { apiFetch } from './client';
import type { QuickItem } from '../quickAccessCatalog';

export interface QuickAccessState { initialized: boolean; items: QuickItem[] }

export const getQuickAccess = async (): Promise<QuickAccessState> => {
  const r = await apiFetch<{ ok: boolean; data: { initialized: boolean; items: Array<QuickItem & { id: string }> } }>('/api/quick-access');
  return r.data;
};
export const saveQuickAccess = (items: QuickItem[], source: 'USER' | 'LOCAL_MIGRATION' = 'USER') =>
  apiFetch<{ ok: boolean }>('/api/quick-access', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source, items: items.map((i) => ({ labelKey: i.labelKey || undefined, label: i.label || undefined, path: i.path, icon: i.icon || undefined, group: i.group || undefined, pinned: !!i.pinned })) }),
  });
export const resetQuickAccess = () => apiFetch<{ ok: boolean }>('/api/quick-access/reset', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
