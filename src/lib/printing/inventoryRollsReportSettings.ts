import { inventoryPrintDeviceKey } from './inventoryPrintSettings';
import { ROLLS_REPORT_KINDS, type RollsReportKind } from '../inventory/rollsReportModel';
import type { RollsReportOrientation } from './renderInventoryRollsReport';

/**
 * آخر إعدادات اختارها المستخدم لكشف جرد الأتواب (نوع الكشف + اتجاه الورقة).
 * تُحفظ بمتصفح الجهاز (لا تُمسح بتسجيل الخروج) فيفتح الزر المعاينة مباشرة بها دون سؤال.
 */
export interface RollsReportSettings {
  kind: RollsReportKind;
  orientation: RollsReportOrientation;
}

export const DEFAULT_ROLLS_REPORT_SETTINGS: RollsReportSettings = { kind: 'detail', orientation: 'landscape' };

const storageKey = () => `clotex.invRollsReport.${inventoryPrintDeviceKey()}`;

export function loadRollsReportSettings(): RollsReportSettings {
  try {
    const raw = localStorage.getItem(storageKey());
    const saved = raw ? (JSON.parse(raw) as Partial<RollsReportSettings>) : {};
    return {
      kind: saved.kind && ROLLS_REPORT_KINDS.includes(saved.kind) ? saved.kind : 'detail',
      orientation: saved.orientation === 'portrait' ? 'portrait' : 'landscape',
    };
  } catch {
    return { ...DEFAULT_ROLLS_REPORT_SETTINGS };
  }
}

export function saveRollsReportSettings(s: RollsReportSettings): void {
  try { localStorage.setItem(storageKey(), JSON.stringify(s)); } catch { /* التخزين غير متاح: تبقى للجلسة */ }
}
