import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';

/**
 * رأس الجدول يبقى ظاهراً عند النزول. إن اتسع الجدول للشاشة يثبت الرأس تحت الشريط العلوي مع تمرير الصفحة نفسها،
 * وإن كان أعرض منها يصير له تمريره الخاص (أفقي وعمودي) والرأس ثابت بأعلاه.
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
  return (
    <div
      ref={ref}
      data-sticky-table={wide ? 'scroll' : 'page'}
      className={`${className} cx-table-wrap [&>table>thead]:sticky [&>table>thead]:z-20 [&>table>thead]:bg-[#F8F8FA] [&>table>thead]:shadow-[0_1px_0_#E5E3EB] ${wide
        ? 'max-h-[calc(100dvh-var(--topbar-h,0px)-1rem)] overflow-auto [&>table>thead]:top-0'
        : '[&>table>thead]:top-[calc(var(--topbar-h,0px)-1px)]'}`}
    >
      {children}
    </div>
  );
};
