import { EntryConflictDialog } from '../components/common/EntryConflictDialog';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { startLiveSync, useLiveRefresh } from '../lib/liveSync';
import { ChatWidget } from '../components/ChatWidget';
import { AiAssistantLauncher } from '../components/ai/AiAssistantLauncher';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import {
  ArrowRight,
  Bell,
  ChevronDown,
  LayoutGrid,
  Menu,
  PanelRightClose,
  PanelRightOpen,
  Pin,
  RotateCcw,
  Search,
  Settings,
  SlidersHorizontal,
  UserCheck,
  X,
} from 'lucide-react';
import { format } from 'date-fns';
import { ar, tr } from 'date-fns/locale';
import { useStore } from '../store/useStore';
import type { CustomerOrder } from '../types';
import { ORDER_STATUS_LABELS } from '../pages/orders/orderStatusUi';
import { useTranslation } from 'react-i18next';
import { BackendConnectionBadge } from '../components/BackendConnectionBadge';
import { LanguageSwitcher } from '../components/LanguageSwitcher';
import { ToastProvider } from '../components/NonBlockingToast';
import { SessionPresenceTracker } from '../components/SessionPresenceTracker';
import { CompanySwitcher } from '../components/companies/CompanySwitcher';
import { ActiveCompanyBanner } from '../components/companies/ActiveCompanyBanner';
import { OrderNotificationInbox } from '../components/orders/OrderNotificationInbox';
import { ReservationNoticeInbox } from '../components/orders/ReservationNoticeInbox';
import { listReservationNotices } from '../lib/api/stockReservationsApi';
import { BRAND } from '../branding';
import { fetchMe, type AuthUser } from '../lib/api/authApi';
import { canAccessRoute } from '../lib/permissionNav';
import { getCheckDueSummary, type CheckDueItem } from '../lib/api/checksApi';
import { fetchPricingQueue, type PricingQueueItem } from '../lib/api/pricingQueueApi';
import { pendingEditRequests, decideEditRequestApi, entityPath, type EditRequestDto } from '../lib/api/editRequestsApi';
import { canPriceUser, canApproveUser } from '../lib/priceAccess';
import { listInventoryWaste } from '../lib/api/inventoryWasteApi';
import { useSmartBack } from '../lib/smartBack';
import { PinScreenButton } from '../components/quickAccess/PinScreenButton';
import { applyCompanyDefaultLanguage } from '../i18n/applyCompanyLanguage';
import { useUiPreferences } from '../theme/uiPreferencesStore';
import { useQuickAccess } from '../hooks/useQuickAccess';
import { iconOf, pathOnly, type QuickItem } from '../lib/quickAccessCatalog';
import {
  filterNavGroupsForUser,
  getBranchCurrencyBadge,
  navIconOf,
  type NavCatalogGroup,
} from '../components/navigation/navCatalogGroups';
import { navText } from '../components/navigation/navText';
import { WorkspacePanes } from '../components/workspace/WorkspacePanes';
import { WorkspaceMenuScope } from '../components/workspace/WorkspaceRouter';
import { InquiryTrigger, SideWindows } from '../components/workspace/SideWindows';
import { SplitButton, SplitView } from '../components/workspace/SplitView';
import { IS_SIDE } from '../lib/workspace/sideHalf';
import { WorkspaceSwitcher, WorkspaceTabStrip } from '../components/workspace/WorkspaceTabs';
import { GlobalQuickSearchModal } from '../components/navigation/GlobalQuickSearchModal';

/** أيام حتى موعد التوريد المتوقع (تاريخ محلي) */
function daysUntilSupply(expectedDate: string): number {
  const target = new Date(`${expectedDate}T12:00:00`);
  const today = new Date();
  today.setHours(12, 0, 0, 0);
  return Math.ceil((target.getTime() - today.getTime()) / 86400000);
}

function selectNearPickupOrders(orders: CustomerOrder[]): CustomerOrder[] {
  return orders.filter((o) => {
    if (o.status === 'ready_pickup') return true;
    if (!o.expectedDate) return false;
    const days = daysUntilSupply(o.expectedDate);
    if (days < 0 || days > 7) return false;
    return o.status === 'pending_supply' || o.status === 'partial_ready';
  });
}

function resolveQuickLabel(t: (key: string, opts?: Record<string, unknown>) => string, item: QuickItem, lang: string): string {
  if (item.label?.trim()) return navText(item.label.trim(), lang);
  if (item.labelKey) {
    const [ns, ...rest] = item.labelKey.split(':');
    const key = rest.join(':');
    if (ns && key) return t(key, { ns, defaultValue: item.path });
    return t(item.labelKey, { defaultValue: item.path });
  }
  return item.path;
}

/** سهم رجوع موحّد أعلى كل صفحة داخلية */
const BackButton: React.FC = () => {
  const { pathname } = useLocation();
  const { i18n } = useTranslation();
  const smartBack = useSmartBack();
  if (pathname === '/') return null;
  const rtl = i18n.dir() === 'rtl';
  return (
    <button
      type="button"
      data-testid="smart-back"
      onClick={smartBack}
      className="mb-3 me-2 inline-flex items-center gap-1.5 rounded-[9px] border border-[#E5E3EB] bg-white px-3 py-1.5 text-xs font-semibold text-[#242333] shadow-xs transition hover:bg-[#F4F3F8] print:hidden"
    >
      <ArrowRight className={`h-3.5 w-3.5 ${rtl ? '' : 'rotate-180'}`} />
      {rtl ? 'رجوع' : 'Geri'}
    </button>
  );
};

interface ShellNavProps {
  user: AuthUser | null;
  userLoaded: boolean;
}

const ShellHeaderAndNav: React.FC<ShellNavProps> = ({ user, userLoaded }) => {
  const { t, i18n } = useTranslation(['nav', 'common', 'dashboard']);
  const dateFnsLocale = i18n.language === 'ar' ? ar : tr;
  const location = useLocation();
  const navigate = useNavigate();

  const navMode = useUiPreferences((s) => s.navMode);
  const setNavMode = useUiPreferences((s) => s.setNavMode);
  const sidebarCollapsed = useUiPreferences((s) => s.sidebarCollapsed);
  const toggleSidebarCollapsed = useUiPreferences((s) => s.toggleSidebarCollapsed);
  const showQuickBar = useUiPreferences((s) => s.showQuickBar);

  const qa = useQuickAccess();
  const groups = useMemo(() => (userLoaded ? filterNavGroupsForUser(user) : []), [userLoaded, user]);
  const branchBadge = useMemo(() => getBranchCurrencyBadge(user, i18n.language), [user, i18n.language]);

  /** القوائم في الشريط العلوي تحتاج مساحة، فتُختصر الأدوات بجانبها على الشاشات المتوسطة. */
  const topNav = navMode === 'top';

  const [openMegaKey, setOpenMegaKey] = useState<string | null>(null);
  const [accountOpen, setAccountOpen] = useState(false);
  const [notifyOpen, setNotifyOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [mobileExpandedKey, setMobileExpandedKey] = useState<string | null>(null);

  const megaRef = useRef<HTMLDivElement>(null);
  const accountRef = useRef<HTMLDivElement>(null);

  // إغلاق القوائم عند تغيير الصفحة
  useEffect(() => {
    setOpenMegaKey(null);
    setAccountOpen(false);
    setMobileMenuOpen(false);
  }, [location.pathname, location.search]);

  // Ctrl+K / Cmd+K للبحث السريع
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // إغلاق القوائم المنسدلة أو الأدراج بـ Escape (مع إيقاف انتشار الحدث حتى لا يعمل BackButton)
  useEffect(() => {
    if (!openMegaKey && !accountOpen && !notifyOpen && !mobileMenuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      if (notifyOpen) setNotifyOpen(false);
      else if (accountOpen) setAccountOpen(false);
      else if (openMegaKey) setOpenMegaKey(null);
      else if (mobileMenuOpen) setMobileMenuOpen(false);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [openMegaKey, accountOpen, notifyOpen, mobileMenuOpen]);

  // إغلاق عند النقر خارج القوائم
  useEffect(() => {
    if (!openMegaKey && !accountOpen) return;
    const onDoc = (e: MouseEvent) => {
      const target = e.target as Node;
      if (openMegaKey && !megaRef.current?.contains(target)) setOpenMegaKey(null);
      if (accountOpen && !accountRef.current?.contains(target)) setAccountOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [openMegaKey, accountOpen]);

  // منع تمرير الخلفية عند فتح الدرج الجانبي أو درج الإشعارات
  useEffect(() => {
    if (!mobileMenuOpen && !notifyOpen) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = prev; };
  }, [mobileMenuOpen, notifyOpen]);

  useEffect(() => {
    if (!mobileMenuOpen) { setMobileExpandedKey(null); return; }
    const active = groups.find((g) => g.items.some((it) => isRouteActive(it.to)));
    if (active) setMobileExpandedKey(active.key);
  }, [mobileMenuOpen, groups, location.pathname]);

  // === بيانات الإشعارات ===
  const customerOrders = useStore((s) => s.customerOrders);
  const customers = useStore((s) => s.customers);
  const pickupAlerts = useMemo(() => selectNearPickupOrders(customerOrders), [customerOrders]);

  const [checkDue, setCheckDue] = useState<{ overdue: number; dueSoon: number; items: CheckDueItem[] }>({ overdue: 0, dueSoon: 0, items: [] });
  useEffect(() => {
    let active = true;
    const load = () => getCheckDueSummary().then((r) => { if (active) setCheckDue(r.data); }).catch(() => undefined);
    void load();
    const id = window.setInterval(load, 5 * 60 * 1000);
    return () => { active = false; window.clearInterval(id); };
  }, [location.pathname]);
  const checkAlertCount = checkDue.overdue + checkDue.dueSoon;

  const [pricingQueue, setPricingQueue] = useState<PricingQueueItem[]>([]);
  const mayPrice = canPriceUser(user, 'sales.invoices') || canPriceUser(user, 'purchases.invoices');
  useEffect(() => {
    if (!mayPrice) { setPricingQueue([]); return; }
    let active = true;
    const load = () => fetchPricingQueue().then((r) => { if (active) setPricingQueue(r.items); }).catch(() => undefined);
    void load();
    const id = window.setInterval(load, 2 * 60 * 1000);
    window.addEventListener('clotex:pricing-queue-changed', load);
    return () => { active = false; window.clearInterval(id); window.removeEventListener('clotex:pricing-queue-changed', load); };
  }, [mayPrice, location.pathname]);
  const pricingCount = pricingQueue.length;

  const [reservationUnread, setReservationUnread] = useState(0);
  useEffect(() => {
    const load = () => { void listReservationNotices().then((r) => setReservationUnread(r.unread)).catch(() => setReservationUnread(0)); };
    load();
    const timer = window.setInterval(load, 60000);
    return () => window.clearInterval(timer);
  }, []);

  const [approvals, setApprovals] = useState<EditRequestDto[]>([]);
  const loadApprovals = useCallback(() => pendingEditRequests().then(setApprovals).catch(() => undefined), []);
  useEffect(() => {
    void loadApprovals();
    const id = window.setInterval(() => void loadApprovals(), 30 * 1000);
    return () => window.clearInterval(id);
  }, [loadApprovals, location.pathname]);

  useEffect(() => { startLiveSync(); }, []);
  useLiveRefresh(['pricing', 'sales', 'reservations', 'notifications', 'purchases'], () => {
    window.dispatchEvent(new Event('clotex:pricing-queue-changed'));
    void listReservationNotices().then((r) => setReservationUnread(r.unread)).catch(() => undefined);
    void loadApprovals();
  }, 6000);

  const decide = async (id: string, approve: boolean) => {
    let note: string | undefined;
    if (!approve) note = window.prompt(t('shell.rejectReason')) ?? undefined;
    try {
      await decideEditRequestApi(id, approve, note);
      await loadApprovals();
    } catch (e) {
      window.alert(e instanceof Error ? e.message : t('shell.decisionFailed'));
    }
  };
  const approvalCount = approvals.length;

  const [wasteDrafts, setWasteDrafts] = useState<{ id: string; waste_no: string; reason: string | null }[]>([]);
  const mayApproveWaste = canApproveUser(user, 'inventory.waste');
  useEffect(() => {
    if (!mayApproveWaste) { setWasteDrafts([]); return; }
    let active = true;
    const load = () => listInventoryWaste({ status: 'DRAFT', page: 1, pageSize: 20 }).then((r) => { if (active) setWasteDrafts((r.data ?? []) as never); }).catch(() => undefined);
    void load();
    const id = window.setInterval(load, 2 * 60 * 1000);
    return () => { active = false; window.clearInterval(id); };
  }, [mayApproveWaste, location.pathname]);
  const wasteCount = wasteDrafts.length;

  const totalAlerts = pickupAlerts.length + checkAlertCount + pricingCount + approvalCount + wasteCount + reservationUnread;
  const hasAlerts = totalAlerts > 0;

  const isRouteActive = (to: string): boolean => {
    const clean = pathOnly(to);
    if (clean === '/') return location.pathname === '/';
    if (to.includes('?')) return `${location.pathname}${location.search}` === to;
    return location.pathname === clean || location.pathname.startsWith(`${clean}/`);
  };

  const isGroupActive = (g: NavCatalogGroup) =>
    g.items.some((it) => {
      const clean = pathOnly(it.to);
      if (clean === '/settings' && it.to.includes('tab=themes')) return location.pathname === '/settings' && location.search.includes('tab=themes');
      return isRouteActive(it.to);
    });

  const visibleBarItems = useMemo(
    () => (!user ? [] : qa.barItems.filter((i) => canAccessRoute(user, pathOnly(i.path)))),
    [qa.barItems, user]
  );

  const handleTogglePin = (entry: { path: string; label: string; icon: string; group?: string | null }) => {
    void qa.toggleBarPin(entry);
  };

  const userInitial = (user?.fullName?.trim() || user?.username || 'م').charAt(0).toUpperCase();
  const displayUserName = user ? (user.fullName?.trim() || user.username) : (userLoaded ? t('systemAdmin', { ns: 'common' }) : '…');

  // ارتفاع الشريط العلوي الفعلي (شريط الحساب والمثبّتات والتبويبات تظهر وتختفي): تثبت تحته رؤوس الجداول والقائمة الجانبية.
  const topbarRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const bar = topbarRef.current;
    if (!bar) return;
    const observer = new ResizeObserver(() => document.documentElement.style.setProperty('--topbar-h', `${bar.offsetHeight}px`));
    observer.observe(bar);
    return () => observer.disconnect();
  }, []);

  return (
    <>
      <header
        ref={topbarRef}
        data-testid="unified-topbar"
        className="sticky top-0 z-50 border-b border-[var(--border-default)] bg-[var(--surface-header)] backdrop-blur-md print:hidden"
      >
        <ActiveCompanyBanner />

        {/* الصف الموحّد: 62px */}
        <div className="mx-auto flex h-[62px] max-w-[1680px] items-center justify-between gap-2 px-3 sm:px-4 xl:gap-3 xl:px-5">
          {/* اليمين (بداية RTL): زر القائمة (موبايل) أو طيّ الجانبي + الشعار */}
          <div className="relative z-20 flex shrink-0 items-center gap-2">
            <button
              type="button"
              data-testid="mobile-drawer-toggle"
              className="inline-flex h-9 w-9 items-center justify-center rounded-[9px] border border-transparent text-[#242333] transition hover:border-[#E5E3EB] hover:bg-[#F4F3F8] lg:hidden"
              onClick={() => setMobileMenuOpen((v) => !v)}
              aria-expanded={mobileMenuOpen}
              aria-label={t(mobileMenuOpen ? 'closeMenu' : 'openMenu')}
            >
              {mobileMenuOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
            </button>

            {navMode === 'side' && (
              <button
                type="button"
                data-testid="sidebar-collapse-toggle"
                onClick={toggleSidebarCollapsed}
                title={t(sidebarCollapsed ? 'shell.expandSidebar' : 'shell.collapseSidebar')}
                className="hidden h-9 w-9 items-center justify-center rounded-[9px] border border-[#E5E3EB] bg-white text-[#242333] transition hover:bg-[#F4F3F8] lg:inline-flex"
              >
                {sidebarCollapsed ? <PanelRightOpen className="h-4 w-4" /> : <PanelRightClose className="h-4 w-4" />}
              </button>
            )}

            <Link
              to="/"
              data-testid="header-brand-logo"
              onClick={() => setMobileMenuOpen(false)}
              className="flex shrink-0 items-center gap-2 rounded-[9px] px-1 py-1 transition hover:opacity-90 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ui-accent)]"
              aria-label={`CLOTEX — ${t('home')}`}
            >
              <img
                src={BRAND.logoPng}
                alt={BRAND.name}
                className="h-8 w-auto select-none object-contain xl:h-9"
                draggable={false}
              />
            </Link>
          </div>

          {/* الوسط: 6 مجموعات بـ Mega Dropdown (وضع علوي فقط على الشاشات الكبيرة) */}
          {navMode === 'top' && (
            <nav
              ref={megaRef}
              data-testid="header-mega-nav"
              aria-label={t('shell.mainNav')}
              className="relative z-10 hidden min-w-0 flex-1 items-center justify-center gap-0.5 lg:flex xl:gap-1"
            >
              {groups.map((group) => {
                const active = isGroupActive(group);
                const open = openMegaKey === group.key;
                const Icon = group.icon;
                return (
                  <div key={group.key} className="relative shrink-0">
                    <button
                      type="button"
                      data-testid={`mega-trigger-${group.key}`}
                      aria-expanded={open}
                      aria-haspopup="dialog"
                      onClick={() => setOpenMegaKey((prev) => (prev === group.key ? null : group.key))}
                      className={`inline-flex items-center gap-1 whitespace-nowrap rounded-[9px] px-2 py-1.5 text-[11.5px] font-semibold transition xl:gap-1.5 xl:px-2.5 xl:py-2 xl:text-[13px] ${
                        open || active
                          ? 'bg-[var(--ui-accent-soft-bg)] text-[var(--ui-accent)]'
                          : 'text-[#4C495E] hover:bg-[#F4F3F8] hover:text-[#242333]'
                      }`}
                    >
                      <Icon className="hidden h-4 w-4 shrink-0 min-[1700px]:inline" strokeWidth={1.9} />
                      <span>{navText(group.labelAr, i18n.language)}</span>
                      <ChevronDown className={`h-3 w-3 shrink-0 transition-transform xl:h-3.5 xl:w-3.5 ${open ? 'rotate-180' : ''}`} />
                    </button>

                    {open && (
                      <div
                        role="dialog"
                        aria-modal="true"
                        aria-label={navText(group.labelAr, i18n.language)}
                        data-testid={`mega-panel-${group.key}`}
                        className="absolute start-0 top-[calc(100%+8px)] z-[100] w-[540px] max-w-[90vw] rounded-[12px] border border-[#E5E3EB] bg-white p-3 shadow-xl"
                      >
                        <div className="mb-2 flex items-center justify-between border-b border-[#EFEDF4] px-2 pb-2">
                          <div>
                            <p className="text-sm font-bold text-[#242333]">{navText(group.labelAr, i18n.language)}</p>
                            <p className="text-[11px] text-[#68657A]">{navText(group.descAr, i18n.language)}</p>
                          </div>
                          <button
                            type="button"
                            onClick={() => setOpenMegaKey(null)}
                            className="rounded-lg p-1 text-[#68657A] hover:bg-[#F4F3F8]"
                            aria-label={t('closeMenu')}
                          >
                            <X className="h-4 w-4" />
                          </button>
                        </div>
                        <div className="grid grid-cols-2 gap-1">
                          {group.items.map((item) => {
                            const SubIcon = navIconOf(item.iconKey);
                            const subActive = isRouteActive(item.to);
                            const pinned = qa.isBarPinned(item.to);
                            return (
                              <div
                                key={item.to}
                                className={`group/item flex items-center gap-1 rounded-[9px] p-1 transition ${
                                  subActive ? 'bg-[#F4F1FA]' : 'hover:bg-[#F8F8FA]'
                                }`}
                              >
                                <Link
                                  to={item.to}
                                  onClick={() => setOpenMegaKey(null)}
                                  className="flex min-w-0 flex-1 items-start gap-2.5 px-1.5 py-1.5 text-start"
                                >
                                  <span
                                    className={`mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border ${
                                      subActive
                                        ? 'border-[#D9CEF0] bg-white text-[#54349A]'
                                        : 'border-[#E5E3EB] bg-[#F8F8FA] text-[#68657A] group-hover/item:text-[#54349A]'
                                    }`}
                                  >
                                    <SubIcon className="h-3.5 w-3.5" strokeWidth={1.9} />
                                  </span>
                                  <span className="min-w-0 flex-1">
                                    <span className={`block truncate text-xs font-semibold ${subActive ? 'text-[#54349A]' : 'text-[#242333]'}`}>
                                      {navText(item.labelAr, i18n.language)}
                                    </span>
                                    <span className="block truncate text-[10px] text-[#68657A]">{navText(item.descAr, i18n.language)}</span>
                                  </span>
                                </Link>
                                <button
                                  type="button"
                                  data-testid={`mega-pin-${item.to}`}
                                  title={t(pinned ? 'shell.unpin' : 'shell.pin')}
                                  onClick={(e) => {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    handleTogglePin({ path: item.to, label: navText(item.labelAr, i18n.language), icon: item.iconKey, group: null });
                                  }}
                                  className={`shrink-0 rounded-md p-1.5 transition ${
                                    pinned
                                      ? 'text-[#54349A] bg-[#EAE3F6]/70'
                                      : 'text-[#B1ACC2] hover:bg-[#EAE3F6]/50 hover:text-[#54349A]'
                                  }`}
                                >
                                  <Pin className={`h-3 w-3 ${pinned ? 'fill-current' : ''}`} />
                                </button>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </nav>
          )}

          {navMode === 'side' && <div className="hidden flex-1 lg:block" />}

          {/* اليسار (نهاية RTL): بحث Ctrl+K + شارة الفرع/العملة + إشعارات + حساب المستخدم */}
          <div data-testid="header-right-tools" className="relative z-20 flex shrink-0 items-center gap-1.5 sm:gap-2">
            <InquiryTrigger />
            <button
              type="button"
              data-testid="global-search-trigger"
              onClick={() => setSearchOpen(true)}
              className="inline-flex h-9 items-center gap-2 rounded-[9px] border border-[#E5E3EB] bg-[#F8F8FA] px-2.5 text-xs font-medium text-[#68657A] transition hover:border-[#D9CEF0] hover:bg-[#F4F1FA] hover:text-[#54349A] sm:px-3"
              title={`${t('shell.searchTitle')} (Ctrl+K)`}
            >
              <Search className="h-3.5 w-3.5 shrink-0" />
              <span className={`hidden ${topNav ? '2xl:inline' : 'xl:inline'}`}>{t('shell.search')}</span>
              <kbd
                className={`hidden rounded border border-[#E5E3EB] bg-white px-1.5 py-0.5 font-mono text-[10px] text-[#68657A] ${topNav ? '2xl:inline' : 'xl:inline'}`}
                dir="ltr"
              >
                Ctrl+K
              </kbd>
            </button>

            {userLoaded && (
              <span
                data-testid="branch-currency-badge"
                title={`${t('shell.branchCurrency')} ${branchBadge.currencyCode}`}
                className={`hidden items-center gap-1.5 whitespace-nowrap rounded-full border border-[#E5E3EB] bg-white px-2.5 py-1 text-[11px] font-semibold text-[#242333] sm:inline-flex cx-tabular ${topNav ? 'lg:hidden xl:inline-flex' : ''}`}
              >
                <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: branchBadge.isEgypt ? '#B48B43' : '#54349A' }} />
                {branchBadge.text}
              </span>
            )}

            <WorkspaceSwitcher onAdd={() => setSearchOpen(true)} />
            {!IS_SIDE && <SplitButton canOpen={(path) => !user || canAccessRoute(user, path)} />}

            <button
              type="button"
              data-testid="notifications-trigger"
              onClick={() => setNotifyOpen(true)}
              className={`relative inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[9px] border transition ${
                notifyOpen
                  ? 'border-[#D9CEF0] bg-[#F4F1FA] text-[#54349A]'
                  : 'border-[#E5E3EB] bg-white text-[#4C495E] hover:bg-[#F4F3F8] hover:text-[#242333]'
              }`}
              title={t('notifications.title')}
              aria-expanded={notifyOpen}
              aria-haspopup="dialog"
            >
              <Bell className={`h-4 w-4 ${hasAlerts ? 'text-[#54349A]' : ''}`} strokeWidth={2} />
              {hasAlerts && (
                <span className="absolute -top-1 -start-1 flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-[#54349A] px-1 text-[9px] font-bold text-white ring-2 ring-white cx-tabular">
                  {totalAlerts > 99 ? '99+' : totalAlerts}
                </span>
              )}
            </button>

            {IS_SIDE && <SplitButton />}
            {/* تبديل الفرع أو الخروج من الشاشة الأساسية فقط */}
            <div ref={accountRef} className={IS_SIDE ? 'hidden' : 'relative shrink-0'}>
              <button
                type="button"
                data-testid="account-menu-trigger"
                onClick={() => setAccountOpen((v) => !v)}
                aria-expanded={accountOpen}
                aria-haspopup="dialog"
                className="inline-flex h-9 items-center gap-2 rounded-[9px] border border-[#E5E3EB] bg-white px-2 transition hover:bg-[#F4F3F8]"
              >
                <span className="flex h-6 w-6 items-center justify-center rounded-full bg-[#F4F1FA] text-[11px] font-bold text-[#54349A] border border-[#D9CEF0]">
                  {userInitial}
                </span>
                <span className={`hidden max-w-[110px] truncate text-xs font-semibold text-[#242333] md:inline ${topNav ? 'lg:hidden min-[1400px]:inline' : ''}`}>
                  {displayUserName}
                </span>
                <ChevronDown className="hidden h-3.5 w-3.5 text-[#68657A] md:inline" />
              </button>

              {accountOpen && (
                <div
                  role="dialog"
                  aria-modal="true"
                  aria-label={t('shell.accountMenu')}
                  data-testid="account-menu-popover"
                  className="absolute end-0 top-[calc(100%+8px)] z-[110] w-72 rounded-[12px] border border-[#E5E3EB] bg-white p-3 shadow-xl"
                >
                  <div className="mb-2.5 flex items-center gap-2.5 border-b border-[#EFEDF4] pb-2.5">
                    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-[#D9CEF0] bg-[#F4F1FA] text-sm font-bold text-[#54349A]">
                      {userInitial}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-bold text-[#242333]">{displayUserName}</p>
                      {user?.username && (
                        <p className="truncate text-[11px] text-[#68657A]" dir="ltr">
                          @{user.username}
                        </p>
                      )}
                    </div>
                  </div>

                  {/* تبديل فوري لوضع التنقل */}
                  <div className="mb-2.5 rounded-[9px] border border-[#EFEDF4] bg-[#F8F8FA] p-2">
                    <p className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold text-[#68657A]">
                      <LayoutGrid className="h-3.5 w-3.5 text-[#54349A]" />
                      {t('shell.navMode')}
                    </p>
                    <div className="grid grid-cols-2 gap-1">
                      <button
                        type="button"
                        data-testid="nav-mode-toggle-top"
                        onClick={() => setNavMode('top')}
                        className={`rounded-[7px] px-2.5 py-1.5 text-xs font-semibold transition ${
                          navMode === 'top'
                            ? 'bg-[#54349A] text-white shadow-xs'
                            : 'bg-white text-[#4C495E] border border-[#E5E3EB] hover:bg-[#F4F1FA]'
                        }`}
                      >
                        {t('shell.navTop')}
                      </button>
                      <button
                        type="button"
                        data-testid="nav-mode-toggle-side"
                        onClick={() => setNavMode('side')}
                        className={`rounded-[7px] px-2.5 py-1.5 text-xs font-semibold transition ${
                          navMode === 'side'
                            ? 'bg-[#54349A] text-white shadow-xs'
                            : 'bg-white text-[#4C495E] border border-[#E5E3EB] hover:bg-[#F4F1FA]'
                        }`}
                      >
                        {t('shell.navSide')}
                      </button>
                    </div>
                  </div>

                  <div className="space-y-1">
                    <Link
                      to="/settings?tab=themes"
                      onClick={() => setAccountOpen(false)}
                      className="flex items-center gap-2 rounded-[9px] px-2.5 py-2 text-xs font-semibold text-[#242333] transition hover:bg-[#F4F1FA] hover:text-[#54349A]"
                    >
                      <SlidersHorizontal className="h-4 w-4 text-[#54349A]" />
                      {t('shell.appearance')}
                    </Link>
                    <Link
                      to="/settings"
                      onClick={() => setAccountOpen(false)}
                      className="flex items-center gap-2 rounded-[9px] px-2.5 py-2 text-xs font-semibold text-[#242333] transition hover:bg-[#F4F3F8]"
                    >
                      <Settings className="h-4 w-4 text-[#68657A]" />
                      {t('shell.systemSettings')}
                    </Link>
                  </div>

                  <div className="mt-2.5 space-y-2 border-t border-[#EFEDF4] pt-2.5">
                    <div className="flex items-center justify-between gap-2 px-1">
                      <span className="text-[11px] font-medium text-[#68657A]">{t('shell.language')}</span>
                      <LanguageSwitcher />
                    </div>
                    <CompanySwitcher />
                    <div className="flex items-center justify-between gap-2 rounded-[9px] border border-[#EFEDF4] bg-[#F8F8FA] px-2.5 py-1.5">
                      <BackendConnectionBadge />
                      <Link
                        to="/login"
                        onClick={() => setAccountOpen(false)}
                        className="inline-flex items-center gap-1 text-[11px] font-bold text-[#54349A] hover:underline"
                      >
                        <UserCheck className="h-3.5 w-3.5" />
                        {t('apiLogin', { ns: 'common' })}
                      </Link>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* شريط التثبيت السريع (قابل للإخفاء من إعدادات المظهر) */}
        {showQuickBar && userLoaded && (
          <div
            data-testid="header-quick-pins-bar"
            className="hidden border-t border-[#EFEDF4] bg-[#FFFFFF]/80 px-5 py-1.5 lg:block"
          >
            <div className="mx-auto flex max-w-[1680px] flex-nowrap items-center gap-2">
              <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto hide-scrollbar">
                <span
                  data-testid="header-quick-pins-label"
                  title={t('shell.pinsHint')}
                  className="me-1 inline-flex shrink-0 items-center gap-1 text-[11px] font-semibold text-[#68657A]"
                >
                  <Pin className="h-3 w-3 text-[#54349A]" />
                  <span>{t('shell.pins')} ({visibleBarItems.length}):</span>
                </span>
                {visibleBarItems.map((it) => {
                  const Icon = iconOf(it.icon);
                  const lbl = resolveQuickLabel(t as never, it, i18n.language);
                  const active = isRouteActive(it.path);
                  return (
                    <span
                      key={it.path}
                      className={`group/chip inline-flex shrink-0 items-center gap-1 rounded-full border py-0.5 pe-1 ps-2.5 text-[11px] font-semibold transition ${
                        active
                          ? 'border-[#D9CEF0] bg-[#F4F1FA] text-[#54349A]'
                          : 'border-[#E5E3EB] bg-white text-[#4C495E] hover:border-[#D9CEF0] hover:bg-[#F4F1FA] hover:text-[#54349A]'
                      }`}
                    >
                      <Link to={it.path} className="inline-flex items-center gap-1.5 whitespace-nowrap py-0.5">
                        <Icon className="h-3 w-3 shrink-0" />
                        <span>{lbl}</span>
                      </Link>
                      <button
                        type="button"
                        data-testid={`quick-pin-remove-${it.path}`}
                        onClick={() => void qa.unpinFromBar(it.path)}
                        title={t('shell.unpin')}
                        aria-label={`${t('shell.unpin')}: ${lbl}`}
                        className="rounded-full p-0.5 text-[#9B97AC] transition hover:bg-[#EAE3F6] hover:text-[#54349A]"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </span>
                  );
                })}
                {visibleBarItems.length === 0 && (
                  <button
                    type="button"
                    onClick={() => setSearchOpen(true)}
                    className="whitespace-nowrap text-[11px] text-[#68657A] underline hover:text-[#54349A]"
                  >
                    {t('shell.pinsEmpty')}
                  </button>
                )}
              </div>
              <span className="inline-flex shrink-0 items-center border-s border-[#E5E3EB] ps-2">
                <button
                  type="button"
                  data-testid="quick-pins-reset"
                  onClick={() => void qa.reset()}
                  title={t('shell.resetHint')}
                  className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-transparent px-2 py-0.5 text-[11px] font-medium text-[#68657A] transition hover:border-[#E5E3EB] hover:bg-[#F4F3F8] hover:text-[#242333]"
                >
                  <RotateCcw className="h-3 w-3" />
                  {t('shell.reset')}
                </button>
              </span>
            </div>
          </div>
        )}
        <WorkspaceTabStrip onAdd={() => setSearchOpen(true)} />
      </header>

      {/* درج الإشعارات الجانبي */}
      {notifyOpen && createPortal(
        <div
          className="fixed inset-0 z-[120] flex justify-end bg-[#242333]/30 backdrop-blur-[1px]"
          onMouseDown={(e) => { if (e.target === e.currentTarget) setNotifyOpen(false); }}
        >
          <aside
            role="dialog"
            aria-modal="true"
            aria-label={t('notifications.title')}
            data-testid="notifications-drawer"
            className="flex h-full w-full max-w-[390px] flex-col border-s border-[#E5E3EB] bg-white shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-[#E5E3EB] px-4 py-3.5">
              <div>
                <p className="text-sm font-bold text-[#242333]">{t('notifications.title')}</p>
                <p className="text-[11px] text-[#68657A]">
                  {hasAlerts ? t('shell.alertCount', { count: totalAlerts }) : t('noAlertsCurrently', { ns: 'common' })}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setNotifyOpen(false)}
                className="rounded-lg p-1.5 text-[#68657A] hover:bg-[#F4F3F8]"
                aria-label={t('shell.closeNotifications')}
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto custom-scrollbar">
              <OrderNotificationInbox />
              <ReservationNoticeInbox />

              {wasteCount > 0 && (
                <div className="border-b border-[#EFEDF4] bg-rose-50/40 px-4 py-3">
                  <p className="mb-1.5 text-xs font-bold text-rose-900">{t('shell.wastePending')} ({wasteCount})</p>
                  <ul className="space-y-1">
                    {wasteDrafts.slice(0, 8).map((w) => (
                      <li key={w.id}>
                        <Link
                          to={`/inventory/depreciation?search=${encodeURIComponent(w.waste_no)}`}
                          onClick={() => setNotifyOpen(false)}
                          className="flex items-center justify-between gap-2 rounded-[8px] px-2.5 py-1.5 text-xs hover:bg-rose-100/60"
                        >
                          <span className="truncate font-mono font-bold text-[#242333]">{w.waste_no}</span>
                          <span className="shrink-0 truncate text-[#68657A]">{w.reason || ''}</span>
                        </Link>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {approvalCount > 0 && (
                <div className="border-b border-[#EFEDF4] bg-[#F4F1FA]/50 px-4 py-3">
                  <p className="mb-1.5 text-xs font-bold text-[#3D2275]">{t('shell.editRequests')} ({approvalCount})</p>
                  <ul className="space-y-1.5">
                    {approvals.slice(0, 8).map((r) => (
                      <li key={r.id} className="rounded-[9px] border border-[#E5E3EB] bg-white px-2.5 py-2 text-xs">
                        <Link
                          to={entityPath(r)}
                          onClick={() => setNotifyOpen(false)}
                          className="block font-bold text-[#54349A] hover:underline"
                        >
                          <bdi>{r.requestedByName}</bdi> · {t(`shell.entity.${r.entityType}`)} <bdi>{r.entityLabel}</bdi>
                        </Link>
                        <div className="mt-0.5 text-[#68657A]">{r.reason}</div>
                        <div className="mt-1.5 flex gap-1.5">
                          <button type="button" onClick={() => void decide(r.id, true)} className="rounded-[7px] bg-emerald-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-700">{t('shell.approve')}</button>
                          <button type="button" onClick={() => void decide(r.id, false)} className="rounded-[7px] bg-rose-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-rose-700">{t('shell.reject')}</button>
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {pricingCount > 0 && (
                <div className="border-b border-[#EFEDF4] bg-amber-50/35 px-4 py-3">
                  <p className="mb-1.5 text-xs font-bold text-amber-900">{t('shell.needsPricing')} ({pricingCount})</p>
                  <ul className="space-y-1">
                    {pricingQueue.slice(0, 8).map((q) => (
                      <li key={`${q.kind}:${q.id}`}>
                        <Link
                          to={q.href ?? (q.kind === 'SALES' ? `/invoices/sales/${q.id}/edit` : q.kind === 'EXTERNAL' ? `/purchases/external-jobs/${q.id}?tab=pricing` : `/invoices/purchases/${q.id}/edit`)}
                          onClick={() => setNotifyOpen(false)}
                          className="flex items-center justify-between gap-2 rounded-[8px] px-2.5 py-1.5 text-xs hover:bg-amber-100/50"
                        >
                          <span className="truncate font-mono font-semibold text-[#242333]">{q.invoiceNo} · {q.partyName}</span>
                          <span className="shrink-0 font-semibold text-amber-800">{i18n.language === 'ar' && q.label ? q.label : t(`shell.kind.${q.kind}`)}</span>
                        </Link>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {checkAlertCount > 0 && (
                <div className="border-b border-[#EFEDF4] px-4 py-3">
                  <p className="mb-1.5 text-xs font-bold text-[#242333]">{t('dueNotice.title', { ns: 'checksVault' })} ({checkAlertCount})</p>
                  <ul className="space-y-1">
                    {checkDue.items.slice(0, 6).map((c) => (
                      <li key={c.id}>
                        <Link
                          to={`/treasury/checks-vault?check=${c.id}&search=${encodeURIComponent(c.check_no)}`}
                          onClick={() => setNotifyOpen(false)}
                          className="flex items-center justify-between gap-2 rounded-[8px] px-2.5 py-1.5 text-xs hover:bg-[#F4F3F8]"
                        >
                          <span className="truncate font-mono font-semibold text-[#242333]">{c.check_no} · {c.party_name || c.bank_name}</span>
                          <span className={`shrink-0 font-semibold ${c.days_remaining < 0 ? 'text-rose-700' : 'text-amber-700'}`}>
                            {c.days_remaining === 0 ? t('countdown.today', { ns: 'checksVault' }) : c.days_remaining > 0 ? t('countdown.in', { ns: 'checksVault', count: c.days_remaining }) : t('countdown.overdue', { ns: 'checksVault', count: -c.days_remaining })}
                          </span>
                        </Link>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {pickupAlerts.length > 0 && (
                <div className="px-4 py-3">
                  <p className="mb-1.5 text-xs font-bold text-[#242333]">{t('shell.nearPickup')} ({pickupAlerts.length})</p>
                  <ul className="space-y-1.5">
                    {pickupAlerts.slice(0, 12).map((o) => {
                      const c = customers.find((x) => x.id === o.customerId);
                      return (
                        <li key={o.id}>
                          <Link
                            to={`/orders?order=${o.id}`}
                            onClick={() => setNotifyOpen(false)}
                            className="block rounded-[9px] border border-[#E5E3EB] px-3 py-2.5 transition hover:border-[#D9CEF0] hover:bg-[#F4F1FA]/60"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="truncate font-mono text-xs font-bold text-[#54349A]">{o.orderNumber}</span>
                              <span className="shrink-0 rounded-full bg-[#F4F3F8] px-2 py-0.5 text-[10px] font-semibold text-[#242333]">
                                {ORDER_STATUS_LABELS[o.status]}
                              </span>
                            </div>
                            <p className="mt-0.5 truncate text-xs font-medium text-[#242333]">{c?.name ?? t('customerFallback', { ns: 'common' })}</p>
                            {o.expectedDate && (
                              <p className="mt-0.5 text-[11px] text-[#68657A]">
                                {t('expectedSupplyDate', { ns: 'common', date: format(new Date(o.expectedDate), 'PP', { locale: dateFnsLocale }) })}
                              </p>
                            )}
                          </Link>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}

              {!hasAlerts && (
                <p className="px-6 py-16 text-center text-sm text-[#68657A]">{t('noAlertsCurrently', { ns: 'common' })}</p>
              )}
            </div>

            {hasAlerts && (
              <div className="border-t border-[#E5E3EB] bg-[#F8F8FA] p-3">
                <Link
                  to="/orders"
                  onClick={() => setNotifyOpen(false)}
                  className="block rounded-[9px] bg-[#54349A] py-2 text-center text-xs font-semibold text-white transition hover:bg-[#462A84]"
                >
                  {t('notifications.openOrders', { ns: 'common' })}
                </Link>
              </div>
            )}
          </aside>
        </div>,
        document.body
      )}

      {/* درج الموبايل المنزلق من اليمين (RTL — 292px) */}
      {mobileMenuOpen && createPortal(
        <div
          className="fixed inset-0 z-[120] flex justify-start bg-[#242333]/35 backdrop-blur-[1px] lg:hidden"
          onMouseDown={(e) => { if (e.target === e.currentTarget) setMobileMenuOpen(false); }}
        >
          <aside
            role="dialog"
            aria-modal="true"
            aria-label={t('shell.mainNav')}
            data-testid="mobile-rtl-drawer"
            className="flex h-full w-[292px] max-w-[86vw] flex-col border-e border-[#E5E3EB] bg-white shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-[#E5E3EB] px-4 py-3">
              <div className="flex items-center gap-2">
                <img src={BRAND.logoPng} alt={BRAND.name} className="h-7 w-auto object-contain" draggable={false} />
                <span
                  className="inline-flex items-center gap-1 rounded-full border border-[#E5E3EB] bg-[#F8F8FA] px-2 py-0.5 text-[10px] font-semibold text-[#242333] cx-tabular"
                  data-testid="mobile-branch-currency-badge"
                >
                  <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: branchBadge.isEgypt ? '#B48B43' : '#54349A' }} />
                  {branchBadge.text}
                </span>
              </div>
              <button
                type="button"
                data-testid="mobile-drawer-close"
                onClick={() => setMobileMenuOpen(false)}
                className="rounded-lg p-1.5 text-[#68657A] hover:bg-[#F4F3F8]"
                aria-label={t('closeMenu')}
              >
                <X className="h-4.5 w-4.5" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto px-3 py-3 custom-scrollbar">
              {/* اختصارات مثبتة سريعاً داخل درج الموبايل */}
              {visibleBarItems.length > 0 && (
                <div className="mb-3 rounded-[10px] border border-[#EFEDF4] bg-[#F8F8FA] p-2.5">
                  <div className="mb-2 flex items-center justify-between">
                    <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#68657A]">
                      <Pin className="h-3 w-3 text-[#54349A]" />
                      {t('shell.pins')}
                    </span>
                    <button
                      type="button"
                      onClick={() => void qa.reset()}
                      className="text-[10px] font-medium text-[#54349A] hover:underline"
                    >
                      {t('shell.resetShort')}
                    </button>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {visibleBarItems.map((it) => {
                      const lbl = resolveQuickLabel(t as never, it, i18n.language);
                      return (
                        <span
                          key={it.path}
                          className="inline-flex items-center gap-1 rounded-full border border-[#E5E3EB] bg-white py-0.5 pe-1 ps-2 text-[11px] font-medium text-[#242333]"
                        >
                          <Link to={it.path} onClick={() => setMobileMenuOpen(false)} className="whitespace-nowrap">
                            {lbl}
                          </Link>
                          <button
                            type="button"
                            onClick={() => void qa.unpinFromBar(it.path)}
                            aria-label={`${t('shell.unpin')}: ${lbl}`}
                            className="rounded-full p-0.5 text-[#9B97AC] hover:text-[#54349A]"
                          >
                            <X className="h-2.5 w-2.5" />
                          </button>
                        </span>
                      );
                    })}
                  </div>
                </div>
              )}

              <Link
                to="/"
                onClick={() => setMobileMenuOpen(false)}
                className={`mb-1.5 flex items-center gap-2.5 rounded-[9px] px-3 py-2 text-sm font-semibold ${
                  location.pathname === '/' ? 'bg-[#F4F1FA] text-[#54349A]' : 'text-[#242333] hover:bg-[#F4F3F8]'
                }`}
              >
                <span>{t('home')}</span>
              </Link>

              <div className="space-y-1">
                {groups.map((group) => {
                  const Icon = group.icon;
                  const expanded = mobileExpandedKey === group.key;
                  const gActive = isGroupActive(group);
                  return (
                    <div key={group.key} className="rounded-[10px] border border-[#EFEDF4]">
                      <button
                        type="button"
                        aria-expanded={expanded}
                        onClick={() => setMobileExpandedKey((prev) => (prev === group.key ? null : group.key))}
                        className={`flex w-full items-center justify-between gap-2 rounded-[10px] px-3 py-2.5 text-sm font-semibold transition ${
                          gActive ? 'bg-[#F4F1FA] text-[#54349A]' : 'text-[#242333] hover:bg-[#F8F8FA]'
                        }`}
                      >
                        <span className="flex items-center gap-2">
                          <Icon className="h-4 w-4 shrink-0" />
                          <span>{navText(group.labelAr, i18n.language)}</span>
                        </span>
                        <ChevronDown className={`h-4 w-4 shrink-0 text-[#68657A] transition-transform ${expanded ? 'rotate-180' : ''}`} />
                      </button>
                      {expanded && (
                        <div className="space-y-0.5 border-t border-[#EFEDF4] bg-[#FCFCFD] p-1.5">
                          {group.items.map((item) => {
                            const SubIcon = navIconOf(item.iconKey);
                            const pinned = qa.isBarPinned(item.to);
                            const subActive = isRouteActive(item.to);
                            return (
                              <div key={item.to} className="flex items-center gap-1">
                                <Link
                                  to={item.to}
                                  onClick={() => setMobileMenuOpen(false)}
                                  className={`flex min-w-0 flex-1 items-center gap-2 rounded-[8px] px-2.5 py-2 text-xs font-medium ${
                                    subActive ? 'bg-[#F4F1FA] font-bold text-[#54349A]' : 'text-[#4C495E] hover:bg-[#F4F3F8]'
                                  }`}
                                >
                                  <SubIcon className="h-3.5 w-3.5 shrink-0" />
                                  <span className="truncate">{navText(item.labelAr, i18n.language)}</span>
                                </Link>
                                <button
                                  type="button"
                                  onClick={() => handleTogglePin({ path: item.to, label: navText(item.labelAr, i18n.language), icon: item.iconKey, group: null })}
                                  aria-label={t(pinned ? 'shell.unpin' : 'shell.pin')}
                                  className={`rounded-md p-1.5 ${pinned ? 'text-[#54349A]' : 'text-[#B1ACC2]'}`}
                                >
                                  <Pin className={`h-3 w-3 ${pinned ? 'fill-current' : ''}`} />
                                </button>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="space-y-2 border-t border-[#E5E3EB] bg-[#F8F8FA] p-3">
              <Link
                to="/settings?tab=themes"
                onClick={() => setMobileMenuOpen(false)}
                className="flex items-center gap-2 rounded-[9px] border border-[#E5E3EB] bg-white px-3 py-2 text-xs font-semibold text-[#242333]"
              >
                <SlidersHorizontal className="h-3.5 w-3.5 text-[#54349A]" />
                {t('shell.appearance')}
              </Link>
              <div className="flex items-center justify-between gap-2 px-1 text-[11px] text-[#68657A]">
                <span className="truncate font-semibold text-[#242333]">{displayUserName}</span>
                <button
                  type="button"
                  onClick={() => { setMobileMenuOpen(false); navigate('/login'); }}
                  className="font-bold text-[#54349A] hover:underline"
                >
                  {t('apiLogin', { ns: 'common' })}
                </button>
              </div>
            </div>
          </aside>
        </div>,
        document.body
      )}

      <GlobalQuickSearchModal
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        user={user}
        isBarPinned={qa.isBarPinned}
        onTogglePin={handleTogglePin}
      />
    </>
  );
};

/** الشريط الجانبي الأيمن الاختياري (وضع «جانبي» في RTL فقط على الشاشات الكبيرة) */
const DesktopSidebar: React.FC<{ user: AuthUser | null; userLoaded: boolean }> = ({ user, userLoaded }) => {
  const { t, i18n } = useTranslation('nav');
  const location = useLocation();
  const navMode = useUiPreferences((s) => s.navMode);
  const collapsed = useUiPreferences((s) => s.sidebarCollapsed);
  const toggleCollapsed = useUiPreferences((s) => s.toggleSidebarCollapsed);
  const qa = useQuickAccess();
  const groups = useMemo(() => (userLoaded ? filterNavGroupsForUser(user) : []), [userLoaded, user]);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [railFlyoutKey, setRailFlyoutKey] = useState<string | null>(null);

  const isRouteActive = (to: string): boolean => {
    const clean = pathOnly(to);
    if (clean === '/') return location.pathname === '/';
    if (to.includes('?')) return `${location.pathname}${location.search}` === to;
    return location.pathname === clean || location.pathname.startsWith(`${clean}/`);
  };

  useEffect(() => {
    const active = groups.find((g) => g.items.some((it) => isRouteActive(it.to)));
    if (active) setExpandedKey(active.key);
    setRailFlyoutKey(null);
  }, [location.pathname, groups.length]);

  useEffect(() => {
    if (!railFlyoutKey) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setRailFlyoutKey(null); }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [railFlyoutKey]);

  if (navMode !== 'side') return null;

  return (
    <aside
      data-testid="desktop-rtl-sidebar"
      className={`sticky z-30 top-[var(--topbar-h,0px)] hidden h-[calc(100vh-var(--topbar-h,0px))] shrink-0 flex-col border-e border-[#E5E3EB] bg-white transition-all duration-200 lg:flex print:hidden ${
        collapsed ? 'w-12' : 'w-64'
      }`}
    >
      <div className={`flex-1 overflow-y-auto py-3 custom-scrollbar ${collapsed ? 'px-1.5' : 'px-2.5'}`}>
        {groups.map((group) => {
          const Icon = group.icon;
          const active = group.items.some((it) => isRouteActive(it.to));
          const expanded = expandedKey === group.key;
          const flyoutOpen = railFlyoutKey === group.key;

          if (collapsed) {
            return (
              <div key={group.key} className="relative mb-1 flex justify-center">
                <button
                  type="button"
                  title={navText(group.labelAr, i18n.language)}
                  onClick={() => setRailFlyoutKey((k) => (k === group.key ? null : group.key))}
                  className={`flex h-9 w-9 items-center justify-center rounded-[9px] transition ${
                    active || flyoutOpen
                      ? 'bg-[#F4F1FA] text-[#54349A]'
                      : 'text-[#68657A] hover:bg-[#F4F3F8] hover:text-[#242333]'
                  }`}
                >
                  <Icon className="h-4.5 w-4.5" strokeWidth={1.9} />
                </button>
                {flyoutOpen && (
                  <div
                    role="dialog"
                    aria-modal="true"
                    aria-label={navText(group.labelAr, i18n.language)}
                    className="fixed start-14 z-[110] w-64 rounded-[12px] border border-[#E5E3EB] bg-white p-2 shadow-xl"
                  >
                    <p className="mb-1.5 border-b border-[#EFEDF4] px-2 pb-1.5 text-xs font-bold text-[#242333]">
                      {navText(group.labelAr, i18n.language)}
                    </p>
                    <div className="max-h-[65vh] space-y-0.5 overflow-y-auto custom-scrollbar">
                      {group.items.map((item) => {
                        const pinned = qa.isBarPinned(item.to);
                        return (
                          <div key={item.to} className="flex items-center gap-1">
                            <Link
                              to={item.to}
                              onClick={() => setRailFlyoutKey(null)}
                              className="min-w-0 flex-1 truncate rounded-[8px] px-2 py-1.5 text-xs font-medium text-[#242333] hover:bg-[#F4F1FA] hover:text-[#54349A]"
                            >
                              {navText(item.labelAr, i18n.language)}
                            </Link>
                            <button
                              type="button"
                              onClick={() => void qa.toggleBarPin({ path: item.to, label: navText(item.labelAr, i18n.language), icon: item.iconKey, group: null })}
                              className={`rounded p-1 ${pinned ? 'text-[#54349A]' : 'text-[#B1ACC2] hover:text-[#54349A]'}`}
                              aria-label={t(pinned ? 'shell.unpin' : 'shell.pin')}
                            >
                              <Pin className={`h-3 w-3 ${pinned ? 'fill-current' : ''}`} />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            );
          }

          return (
            <div key={group.key} className="mb-1">
              <button
                type="button"
                aria-expanded={expanded}
                onClick={() => setExpandedKey((prev) => (prev === group.key ? null : group.key))}
                className={`flex w-full items-center justify-between gap-2 rounded-[9px] px-2.5 py-2 text-xs font-bold transition ${
                  active ? 'bg-[#F4F1FA] text-[#54349A]' : 'text-[#242333] hover:bg-[#F4F3F8]'
                }`}
              >
                <span className="flex items-center gap-2">
                  <Icon className="h-4 w-4 shrink-0" />
                  <span>{navText(group.labelAr, i18n.language)}</span>
                </span>
                <ChevronDown className={`h-3.5 w-3.5 shrink-0 text-[#68657A] transition-transform ${expanded ? 'rotate-180' : ''}`} />
              </button>
              {expanded && (
                <div className="mt-0.5 space-y-0.5 border-s border-[#E5E3EB] ms-4 ps-2">
                  {group.items.map((item) => {
                    const subActive = isRouteActive(item.to);
                    const pinned = qa.isBarPinned(item.to);
                    return (
                      <div key={item.to} className="flex items-center gap-0.5">
                        <Link
                          to={item.to}
                          className={`min-w-0 flex-1 truncate rounded-[7px] px-2 py-1.5 text-xs transition ${
                            subActive
                              ? 'bg-[#F4F1FA] font-bold text-[#54349A]'
                              : 'font-medium text-[#4C495E] hover:bg-[#F8F8FA] hover:text-[#242333]'
                          }`}
                        >
                          {navText(item.labelAr, i18n.language)}
                        </Link>
                        <button
                          type="button"
                          onClick={() => void qa.toggleBarPin({ path: item.to, label: navText(item.labelAr, i18n.language), icon: item.iconKey, group: null })}
                          title={t(pinned ? 'shell.unpin' : 'shell.pin')}
                          className={`shrink-0 rounded p-1 ${pinned ? 'text-[#54349A]' : 'text-[#C2BDD1] hover:text-[#54349A]'}`}
                        >
                          <Pin className={`h-3 w-3 ${pinned ? 'fill-current' : ''}`} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="border-t border-[#EFEDF4] p-2">
        <button
          type="button"
          onClick={toggleCollapsed}
          className="flex w-full items-center justify-center gap-1.5 rounded-[9px] border border-[#E5E3EB] bg-[#F8F8FA] px-2 py-1.5 text-[11px] font-semibold text-[#4C495E] hover:bg-[#F4F1FA] hover:text-[#54349A]"
          title={t(collapsed ? 'shell.expandSidebar' : 'shell.collapseSidebar')}
        >
          {collapsed ? <PanelRightOpen className="h-3.5 w-3.5" /> : <><PanelRightClose className="h-3.5 w-3.5" /><span>{t('shell.collapseSidebar')}</span></>}
        </button>
      </div>
    </aside>
  );
};

export const DashboardLayout: React.FC<{ routes: React.ReactNode }> = ({ routes }) => {
  const location = useLocation();
  const isReports = location.pathname === '/reports' || location.pathname.startsWith('/reports/');
  const [guardUser, setGuardUser] = useState<AuthUser | null>(null);
  const [guardLoaded, setGuardLoaded] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void fetchMe()
      .then((user) => {
        if (!cancelled) {
          setGuardUser(user);
          useUiPreferences.getState().bindUserScope({
            userId: user.id,
            companyId: user.companyId,
            companyCode: user.companyCode,
          });
          void applyCompanyDefaultLanguage(user.companyDefaultLanguage);
        }
      })
      .catch(() => {
        /* غير مسجّل دخول أو فشل الطلب */
      })
      .finally(() => { if (!cancelled) setGuardLoaded(true); });
    return () => {
      cancelled = true;
    };
  }, []);

  const isCartelaScreen = location.pathname === '/cartela' || location.pathname.startsWith('/cartela/');
  // حقل المسح والشريط السفلي (وشريط حفظ ملاحظات الكشف، ورؤوس جداول العملاء والموردين) ثابتة أثناء التمرير: لا يعمل sticky إن كان main نفسه حاوية تمرير
  const hasStickyBars = /^\/((invoices\/(sales|returns)|inventory\/(reservations|transfers))\/(new|[^/]+\/edit)|invoices\/statement(\/[^/]+)?|inventory\/(create|edit\/[^/]+)|purchases\/(external-jobs\/processing\/new|external-legacy-receipt)|(customers|suppliers)(\/(log|statement))?)$/.test(location.pathname);
  const mainClass = isReports
    ? 'min-w-0 flex-1 p-0 overflow-y-auto w-full max-w-none'
    : `min-w-0 flex-1 p-4 sm:p-6 lg:p-7 ${isCartelaScreen || hasStickyBars ? 'overflow-x-clip' : 'overflow-y-auto'} w-full max-w-[1600px] mx-auto`;

  return (
    <div className="flex min-h-screen flex-col bg-[var(--page-bg)] lg:[--ws-strip:38px] transition-colors duration-200">
      <WorkspaceMenuScope><ShellHeaderAndNav user={guardUser} userLoaded={guardLoaded} /></WorkspaceMenuScope>
      <div className="flex min-h-0 flex-1">
        <WorkspaceMenuScope><DesktopSidebar user={guardUser} userLoaded={guardLoaded} /></WorkspaceMenuScope>
        <main className={mainClass}>
          <ToastProvider>
            <SessionPresenceTracker />
            <div className="flex flex-wrap items-center"><BackButton /><PinScreenButton /></div>
            {!guardLoaded ? (
              <div aria-busy="true" data-testid="auth-loading" className="py-24 text-center text-sm text-[#68657A]">…</div>
            ) : <WorkspacePanes routes={routes} canOpen={(pathname) => !guardUser || canAccessRoute(guardUser, pathname)} />}
            <EntryConflictDialog />
            <WorkspaceMenuScope><SideWindows /></WorkspaceMenuScope>
            {!IS_SIDE && <><ChatWidget /><AiAssistantLauncher /></>}
            <SplitView />
          </ToastProvider>
        </main>
      </div>
      <footer className="px-4 py-1.5 text-center font-mono text-[10px] text-[#8E8A9E] print:hidden" dir="ltr" data-testid="build-stamp">
        Build: {__APP_COMMIT_SHA__} · {__APP_BUILD_TIME__}
      </footer>
    </div>
  );
};
