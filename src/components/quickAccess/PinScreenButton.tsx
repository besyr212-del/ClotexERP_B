import React, { useState } from 'react';
import { useLocation } from 'react-router-dom';
import { Star } from 'lucide-react';
import { useToast } from '../NonBlockingToast';
import { getQuickAccess, saveQuickAccess } from '../../lib/api/quickAccessApi';
import { defaultItems } from '../../lib/quickAccessCatalog';

/** يضيف الشاشة الحالية (بما فيها فلاترها في الرابط) إلى الوصول السريع الشخصي. */
export const PinScreenButton: React.FC = () => {
  const { pathname, search } = useLocation();
  const { showToast } = useToast();
  const [busy, setBusy] = useState(false);
  if (pathname === '/') return null;
  const add = async () => {
    const path = `${pathname}${search}`;
    const suggested = (document.querySelector('main h1, main h2') as HTMLElement | null)?.innerText?.trim().slice(0, 60) || pathname;
    const label = window.prompt('اسم الاختصار', suggested)?.trim();
    if (!label) return;
    setBusy(true);
    try {
      const s = await getQuickAccess();
      const base = s.initialized ? s.items : defaultItems();
      if (base.some((i) => i.path === path)) { showToast({ type: 'info', message: 'الشاشة مضافة مسبقاً إلى الوصول السريع' }); return; }
      await saveQuickAccess([...base, { label, path, icon: 'star', pinned: false }]);
      showToast({ type: 'success', message: 'أُضيفت إلى الوصول السريع' });
    } catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّرت الإضافة' }); } finally { setBusy(false); }
  };
  return (
    <button type="button" disabled={busy} onClick={() => void add()} data-testid="pin-screen" title="إضافة هذه الشاشة إلى الوصول السريع"
      className="mb-3 me-2 inline-flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-sm font-bold text-amber-800 shadow-sm hover:bg-amber-100 print:hidden">
      <Star className="h-4 w-4" />إضافة للوصول السريع
    </button>
  );
};
