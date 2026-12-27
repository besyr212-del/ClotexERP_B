import { useEffect, useState } from 'react';
import { getExternalSettings, setExternalSettings } from '../../lib/api/externalMfgApi';
import { usePermissions } from '../../hooks/usePermissions';
import { CreateItemLegacyReceipt } from '../inventory/CreateItem';

/**
 * استلام مصنعية من البرنامج القديم: بلا إرسالية سابقة ولا حركة خروج ولا خصم من المخزون الحالي.
 * واجهة إدخال الأتواب هي نفسها شاشة استلام المصنعية الخارجية (شجرة التصنيفات، إضافة إلى القائمة، العيوب والملاحظات)؛
 * هذا الملف يضبط تفعيل المسار لكل فرع (مرحلة الانتقال) فقط.
 */
export const LegacyExternalReceipt = () => {
  const { user } = usePermissions();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const isAdmin = (user as { role?: string } | null)?.role === 'admin';
  useEffect(() => { void getExternalSettings().then((s) => setEnabled(s.legacyReceiptEnabled)).catch(() => setEnabled(false)); }, []);
  if (enabled === null) return <div className="p-8 text-center text-slate-500" dir="rtl">جارٍ التحميل…</div>;
  return (
    <div className="space-y-4" dir="rtl">
      {isAdmin && (
        <label className="mx-auto flex max-w-7xl items-center gap-2 rounded-xl border border-[#E5E3EB] bg-white p-3 text-sm font-bold">
          <input type="checkbox" checked={enabled} onChange={(e) => void setExternalSettings(e.target.checked).then(() => setEnabled(e.target.checked))} />
          تفعيل هذا المسار لهذا الفرع (مرحلة الانتقال) — أوقفه عند انتهاء الترحيل
        </label>
      )}
      {!enabled
        ? <div className="mx-auto max-w-6xl rounded-xl border border-rose-200 bg-rose-50 p-6 text-center font-bold text-rose-800">هذا المسار غير مفعّل لهذا الفرع. اطلب من المدير تفعيله.</div>
        : <CreateItemLegacyReceipt />}
    </div>
  );
};
