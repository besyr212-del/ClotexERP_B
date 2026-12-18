import { apiFetch } from './client';
import type { WidgetPref } from '../dashboardWidgets';

export const getDashboardLayout = async () =>
  (await apiFetch<{ ok: boolean; data: { customized: boolean; widgets: WidgetPref[] } }>('/api/dashboard-layout')).data;
export const saveDashboardLayout = (widgets: WidgetPref[]) =>
  apiFetch<{ ok: boolean }>('/api/dashboard-layout', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ widgets }) });
export const resetDashboardLayout = () =>
  apiFetch<{ ok: boolean }>('/api/dashboard-layout/reset', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
