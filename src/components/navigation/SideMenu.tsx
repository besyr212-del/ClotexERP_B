import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation } from 'react-router-dom';
import { ChevronDown, LayoutGrid, PanelRightClose, PanelRightOpen, Star } from 'lucide-react';
import { create } from 'zustand';
import type { AuthUser } from '../../lib/api/authApi';
import { useQuickAccess } from '../../hooks/useQuickAccess';
import { activeNavPath, workMenuFor } from '../../lib/navigation/operations';
import { canAccessRoute } from '../../lib/permissionNav';
import { iconOf, pathOnly, type QuickItem } from '../../lib/quickAccessCatalog';
import { useUiPreferences } from '../../theme/uiPreferencesStore';
import { filterNavGroupsForUser, navIconOf } from './navCatalogGroups';
import { navText } from './navText';

/** عدد فواتير البيع بانتظار التسعير: يجلبه رأس البرنامج مع الإشعارات وتعرضه القائمة. */
export const usePricingCount = create<{ count: number }>(() => ({ count: 0 }));

export function quickLabel(t: (key: string, opts?: Record<string, unknown>) => string, item: QuickItem, lang: string): string {
  if (item.label?.trim()) return navText(item.label.trim(), lang);
  if (item.labelKey) {
    const [ns, ...rest] = item.labelKey.split(':');
    const key = rest.join(':');
    if (ns && key) return t(key, { ns, defaultValue: item.path });
    return t(item.labelKey, { defaultValue: item.path });
  }
  return item.path;
}

const row = 'flex min-w-0 flex-1 items-center gap-2.5 rounded-[9px] px-2.5 text-start transition';
const tone = (on: boolean) => (on ? 'bg-[#EAE3F6] font-bold text-[#54349A]' : 'font-semibold text-[#242333] hover:bg-[#F4F1FA]');
const Badge = ({ count }: { count: number }) => <span className="shrink-0 rounded-full bg-[#54349A] px-2 text-xs font-bold leading-5 text-white cx-tabular">{count > 99 ? '99+' : count}</span>;

interface SideMenuProps {
  user: AuthUser | null;
  /** على الهاتف: أسطر أعلى للمس. */
  touch?: boolean;
  /** أيقونة واسمها تحتها. */
  compact?: boolean;
  /** شكل القائمة القديم: الأقسام فقط ومفتوحة. */
  sectionsOnly?: boolean;
  onNavigate?: () => void;
  onExpand?: () => void;
}

/** عمل الموظف اليومي أولاً (من صلاحياته)، ثم مفضلته، ثم كل الأقسام. */
export const SideMenu: React.FC<SideMenuProps> = ({ user, touch, compact, sectionsOnly, onNavigate, onExpand }) => {
  const { t, i18n } = useTranslation(['nav', 'common', 'dashboard']);
  const lang = i18n.language;
  const { pathname, search } = useLocation();
  const qa = useQuickAccess();
  const pricing = usePricingCount((s) => s.count);
  const work = useMemo(() => (sectionsOnly ? [] : workMenuFor(user)), [sectionsOnly, user]);
  const groups = useMemo(() => filterNavGroupsForUser(user), [user]);
  const favourites = useMemo(() => {
    const allowed = qa.barItems.filter((i) => canAccessRoute(user, pathOnly(i.path)));
    // من لم يختر مفضلته بعد: لا نكرر له ما هو في عمله اليومي
    return qa.initialized ? allowed : allowed.filter((i) => !work.some((op) => op.path === i.path));
  }, [qa.barItems, qa.initialized, user, work]);
  const current = useMemo(
    () => activeNavPath([...work.map((op) => op.path), ...favourites.map((i) => i.path), ...groups.flatMap((g) => g.items.map((i) => i.to))], pathname, search),
    [work, favourites, groups, pathname, search]
  );
  const [favOpen, setFavOpen] = useState(true);
  const [allOpen, setAllOpen] = useState(Boolean(sectionsOnly));
  const [groupKey, setGroupKey] = useState<string | null>(null);
  const height = touch ? 'min-h-11' : 'min-h-9';

  const star = (path: string, label: string, icon: string) => {
    const on = qa.isBarPinned(path);
    const hint = t(on ? 'shell.unpin' : 'shell.pin');
    return (
      <button type="button" data-testid={`fav-toggle-${path}`} title={hint} aria-label={`${hint}: ${label}`} onClick={() => void qa.toggleBarPin({ path, label, icon, group: null })}
        className={`inline-flex shrink-0 items-center justify-center rounded-lg ${touch ? 'h-11 w-11' : 'h-8 w-8'} ${on ? 'text-[#B48B43]' : 'text-[#B1ACC2] hover:text-[#B48B43]'}`}>
        <Star className={`h-3.5 w-3.5 ${on ? 'fill-current' : ''}`} />
      </button>
    );
  };

  if (compact) {
    const cell = 'relative flex w-full flex-col items-center gap-1 rounded-[9px] px-1 py-2 text-center text-xs leading-tight transition';
    return (
      <nav aria-label={t('shell.mainNav')} data-testid="side-menu" className="space-y-0.5">
        {work.map((op) => {
          const Icon = navIconOf(op.icon);
          return (
            <Link key={op.key} to={op.path} aria-current={current === op.path ? 'page' : undefined} className={`${cell} ${tone(current === op.path)}`}>
              <Icon className="h-5 w-5 shrink-0" strokeWidth={1.9} />
              <span className="max-w-full break-words">{navText(op.label, lang)}</span>
              {op.key === 'pricing' && pricing > 0 && <span className="absolute end-1 top-1"><Badge count={pricing} /></span>}
            </Link>
          );
        })}
        <div className="border-t border-[#EFEDF4] pt-1">
          <button type="button" onClick={onExpand} className={`${cell} ${tone(false)}`}><Star className="h-5 w-5" strokeWidth={1.9} /><span>{t('shell.pins')}</span></button>
          <button type="button" onClick={onExpand} className={`${cell} ${tone(false)}`}><LayoutGrid className="h-5 w-5" strokeWidth={1.9} /><span>{t('shell.allSections')}</span></button>
        </div>
      </nav>
    );
  }

  const heading = (label: string, open: boolean, toggle: () => void, id: string) => (
    <button type="button" data-testid={id} aria-expanded={open} onClick={toggle} className={`mt-2 flex w-full items-center justify-between border-t border-[#EFEDF4] px-2.5 pt-2 text-sm font-bold text-[#4C495E] ${height}`}>
      {label}<ChevronDown className={`h-4 w-4 shrink-0 text-[#68657A] transition-transform ${open ? 'rotate-180' : ''}`} />
    </button>
  );

  return (
    <nav aria-label={t('shell.mainNav')} data-testid="side-menu">
      {work.length > 0 && (
        <div data-testid="side-menu-work">
          <p className="px-2.5 pb-1 text-xs font-semibold text-[#68657A]">{t('shell.dailyWork')}</p>
          {work.map((op) => {
            const Icon = navIconOf(op.icon);
            return (
              <Link key={op.key} to={op.path} onClick={onNavigate} aria-current={current === op.path ? 'page' : undefined} className={`mb-0.5 ${row} ${touch ? 'min-h-12 text-[15px]' : 'min-h-10 text-sm'} ${tone(current === op.path)}`}>
                <Icon className="h-[1.15rem] w-[1.15rem] shrink-0" strokeWidth={1.9} />
                <span className="min-w-0 flex-1 truncate">{navText(op.label, lang)}</span>
                {op.key === 'pricing' && pricing > 0 && <Badge count={pricing} />}
              </Link>
            );
          })}
        </div>
      )}

      {heading(t('shell.pins'), favOpen, () => setFavOpen((v) => !v), 'side-menu-favourites')}
      {favOpen && (favourites.length ? favourites.map((item) => {
        const Icon = iconOf(item.icon);
        const label = quickLabel(t as never, item, lang);
        return (
          <div key={item.path} className="flex items-center gap-0.5">
            <Link to={item.path} onClick={onNavigate} className={`${row} ${height} text-[13px] ${tone(current === item.path)}`}><Icon className="h-4 w-4 shrink-0" strokeWidth={1.9} /><span className="truncate">{label}</span></Link>
            {star(item.path, label, item.icon ?? 'star')}
          </div>
        );
      }) : <p className="px-2.5 py-2 text-xs text-[#68657A]">{t('shell.pinsEmpty')}</p>)}

      {heading(t('shell.allSections'), allOpen, () => setAllOpen((v) => !v), 'side-menu-all')}
      {allOpen && groups.map((group) => {
        const Icon = group.icon;
        const open = groupKey === group.key;
        return (
          <div key={group.key}>
            <button type="button" data-testid={`side-group-${group.key}`} aria-expanded={open} onClick={() => setGroupKey(open ? null : group.key)} className={`w-full ${row} ${height} text-[13px] ${tone(false)}`}>
              <Icon className="h-4 w-4 shrink-0" strokeWidth={1.9} />
              <span className="min-w-0 flex-1 truncate">{navText(group.labelAr, lang)}</span>
              <ChevronDown className={`h-3.5 w-3.5 shrink-0 text-[#68657A] transition-transform ${open ? 'rotate-180' : ''}`} />
            </button>
            {open && (
              <div className="ms-4 border-s border-[#E5E3EB] ps-1.5">
                {group.items.map((item) => {
                  const label = navText(item.labelAr, lang);
                  return (
                    <div key={item.to} className="flex items-center gap-0.5">
                      <Link to={item.to} onClick={onNavigate} className={`${row} ${height} text-[13px] ${current === item.to ? tone(true) : 'font-medium text-[#4C495E] hover:bg-[#F4F1FA]'}`}><span className="truncate">{label}</span></Link>
                      {star(item.to, label, item.iconKey)}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        );
      })}
    </nav>
  );
};

/** القائمة الجانبية على الكمبيوتر. مطوية: أيقونة واسمها تحتها، لا أيقونات صامتة. */
export const DesktopSidebar: React.FC<{ user: AuthUser | null; userLoaded: boolean }> = ({ user, userLoaded }) => {
  const { t } = useTranslation('nav');
  const navMode = useUiPreferences((s) => s.navMode);
  const collapsed = useUiPreferences((s) => s.sidebarCollapsed);
  const setCollapsed = useUiPreferences((s) => s.setSidebarCollapsed);
  if (navMode !== 'side') return null;
  const Toggle = collapsed ? PanelRightOpen : PanelRightClose;
  const label = t(collapsed ? 'shell.expandSidebar' : 'shell.collapseSidebar');
  return (
    <aside
      data-testid="desktop-sidebar"
      className={`sticky top-[var(--topbar-h,0px)] z-30 hidden h-[calc(100vh-var(--topbar-h,0px))] shrink-0 flex-col border-e border-[#E5E3EB] bg-white lg:flex print:hidden ${collapsed ? 'w-[5.75rem]' : 'w-[15rem]'}`}
    >
      <div className={`flex-1 overflow-y-auto py-3 custom-scrollbar ${collapsed ? 'px-1.5' : 'px-2.5'}`}>
        {userLoaded && <SideMenu user={user} compact={collapsed} onExpand={() => setCollapsed(false)} />}
      </div>
      <button type="button" data-testid="sidebar-collapse-toggle" title={label} aria-label={label} onClick={() => setCollapsed(!collapsed)}
        className="flex min-h-11 items-center justify-center gap-2 border-t border-[#EFEDF4] px-2 text-xs font-semibold text-[#4C495E] hover:bg-[#F4F1FA] hover:text-[#54349A]">
        <Toggle className="h-4 w-4 ltr:-scale-x-100" />{!collapsed && label}
      </button>
    </aside>
  );
};
