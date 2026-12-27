import { useWorkspaceTabActive } from '../../lib/workspace/tabContext';
import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';

/** درج جانبي فوق الشاشة. التركيز الأول على `[data-autofocus]` إن وُجد (بالفأرة فقط، كي لا تنفتح لوحة المفاتيح باللمس). */
export const SideDrawer = ({ title, closeLabel, testId, widthClass = 'max-w-md', dismissOnBackdrop = true, footer, onClose, children }: {
  title: React.ReactNode;
  closeLabel: string;
  testId?: string;
  widthClass?: string;
  dismissOnBackdrop?: boolean;
  footer?: React.ReactNode;
  onClose: () => void;
  children: React.ReactNode;
}) => {
  const panelRef = useRef<HTMLDivElement>(null);
  const openedAt = useRef(Date.now());
  useEffect(() => {
    const target = window.matchMedia('(pointer: fine)').matches ? panelRef.current?.querySelector<HTMLElement>('[data-autofocus]') : null;
    (target ?? panelRef.current)?.focus();
  }, []);
  // على مستوى المستند لا الدرج: زر اختفى بعد ضغطه يُسقط التركيز خارج الدرج، فيبقى Escape يعمل
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const tabActive = useWorkspaceTabActive();
  useEffect(() => {
    if (!tabActive) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      closeRef.current();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [tabActive]);
  return createPortal(
    <div className="fixed inset-0 z-[1200] flex bg-slate-950/45" onMouseDown={(e) => {
      // النقرة الثانية من نقر مزدوج فتح الدرج تقع على الخلفية، فلا تغلقه
      if (dismissOnBackdrop && e.target === e.currentTarget && Date.now() - openedAt.current > 500) onClose();
    }}>
      <div
        ref={panelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={typeof title === 'string' ? title : undefined}
        data-testid={testId}
        className={`flex h-dvh w-full flex-col bg-white shadow-2xl outline-none ${widthClass}`}
      >
        <div className="flex items-center justify-between gap-3 border-b border-[#E5E3EB] px-4 py-2.5">
          <h3 className="min-w-0 break-words text-[17px] font-bold text-[#242333]">{title}</h3>
          <button type="button" onClick={onClose} aria-label={closeLabel} className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-[#68657A] hover:bg-[#F8F8FA]"><X className="h-5 w-5" /></button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-4">{children}</div>
        {footer && <div className="flex gap-2 border-t border-[#E5E3EB] px-4 pb-[calc(12px+env(safe-area-inset-bottom))] pt-3">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
};
