import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';

/**
 * رأس الجدول يبقى ظاهراً عند النزول. إن اتسع الجدول للشاشة يثبت الرأس تحت الشريط العلوي مع تمرير الصفحة نفسها،
 * وإن كان أعرض منها يصير له تمريره الخاص (أفقي وعمودي) والرأس ثابت بأعلاه؛ وإن نزلت الصفحة نفسها ودخل أعلى
 * الجدول تحت الشريط العلوي ينزل الرأس بقدر ما اختفى (--head-shift) فيبقى ظاهراً.
 * البطاقة الحاوية يجب ألا تكون overflow-hidden وإلا تعطّل التثبيت (وoverflow-clip يقص القوائم المنسدلة فيها).
 */
export const StickyTable = ({ className = '', children }: { className?: string; children: ReactNode }) => {
  const ref = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(false);
  useLayoutEffect(() => {
    const box = ref.current;
    const table = box?.querySelector('table');
    if (!box || !table) return;
    const measure = () => { if (box.clientWidth) setWide(table.scrollWidth > box.clientWidth + 1); };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    observer.observe(table);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const box = ref.current;
    if (!box || !wide) return;
    const place = () => {
      const bar = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--topbar-h')) || 0;
      const head = box.querySelector('thead')?.offsetHeight ?? 0;
      const hiddenPart = Math.min(bar - box.getBoundingClientRect().top - box.clientTop, box.clientHeight - head);
      box.style.setProperty('--head-shift', `${Math.max(0, Math.round(hiddenPart))}px`);
    };
    place();
    // capture: تمرير الصفحة أو تمرير نصف الشاشة (splitView)، أيهما كان
    document.addEventListener('scroll', place, { capture: true, passive: true });
    window.addEventListener('resize', place);
    return () => {
      document.removeEventListener('scroll', place, { capture: true });
      window.removeEventListener('resize', place);
      box.style.removeProperty('--head-shift');
    };
  }, [wide]);
  return (
    <div
      ref={ref}
      data-sticky-table={wide ? 'scroll' : 'page'}
      className={`${className} [&>table>thead]:sticky [&>table>thead]:z-20 print:[&>table>thead]:static [&>table>thead]:bg-[#F8F8FA] [&>table>thead]:shadow-[0_1px_0_#E5E3EB] ${wide
        ? 'max-h-[calc(100dvh-var(--topbar-h,0px)-1rem)] overflow-auto [&>table>thead]:top-[var(--head-shift,0px)]'
        : '[&>table>thead]:top-[calc(var(--topbar-h,0px)-1px)]'}`}
    >
      {children}
    </div>
  );
};
