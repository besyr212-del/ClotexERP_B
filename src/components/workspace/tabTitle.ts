import i18n from '../../i18n/config';
import { SCREEN_CATALOG } from '../../lib/quickAccessCatalog';
import type { WsLocation, WsTab } from '../../lib/workspace/workspaceStore';
import { tabLocation } from '../../lib/workspace/workspaceStore';

const clean = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);

/** عنوان الشاشة كما تكتبه هي (`hidden` لتبويب محمّل غير ظاهر)؛ `data-ws-title` لمن يريد عنواناً أدق (رقم المستند مثلاً). */
export function screenTitle(pane: HTMLElement | null, location: WsLocation, hidden = false): string {
  if (location.pathname === '/') return '';
  const own = pane?.querySelector<HTMLElement>('[data-ws-title]')?.dataset.wsTitle;
  if (own) return clean(own);
  const heading = [...(pane?.querySelectorAll<HTMLElement>('h1, h2') ?? [])].find((h) => (hidden || h.offsetParent !== null) && clean(h.textContent));
  // شارة الحالة (مؤكدة، مسودة) تطيل الاسم وتتغير بعد حفظه، والمستند يُعرف بنوعه ورقمه
  const status = clean(heading?.querySelector('[data-testid$="-status"]')?.textContent);
  const title = clean(hidden ? heading?.textContent : heading?.innerText);
  return status && title.endsWith(status) ? title.slice(0, -status.length).trim() : title;
}

/** أسماء بعض الشاشات في الدليل عربية فقط؛ بلغة أخرى يُستعمل اسمها في القائمة، وإلا عنوان الشاشة المترجم. */
const catalogLabel = (path: string, anyLanguage = false): string => {
  const entry = SCREEN_CATALOG.find((c) => c.path === path);
  if (!entry) return '';
  if (entry.labelKey) return String(i18n.t(entry.labelKey as never));
  if (i18n.language.startsWith('ar')) return entry.label ?? '';
  return entry.titleKey ? String(i18n.t(entry.titleKey as never)) : anyLanguage ? entry.label ?? '' : '';
};

/** شاشات خارج الدليل: تبويب محفوظ لم يُفتح بعد لا شاشة له يُقرأ منها العنوان، فيبقى بلغة آخر مرة. */
const TITLE_KEYS: Record<string, string> = {
  '/inventory/reservations/new': 'reservationForm:titleNew',
  '/inventory/transfers/new': 'transfers:titleNew',
  '/invoices/returns/new': 'returns:formModal.newTitle',
};

const PATTERN_TITLE_KEYS: Array<[RegExp, string]> = [
  [/^\/bonds\/records\/[^/]+$/, 'bondDetails:page.title'],
];

export function tabLabel(tab: WsTab): string {
  const { pathname, search } = tabLocation(tab);
  if (pathname === '/') return i18n.t('workspace:home');
  if (!search && TITLE_KEYS[pathname]) return String(i18n.t(TITLE_KEYS[pathname] as never));
  const patternMatch = PATTERN_TITLE_KEYS.find(([re]) => re.test(pathname));
  if (patternMatch) return String(i18n.t(patternMatch[1] as never));
  return catalogLabel(pathname + search) || catalogLabel(pathname) || tab.title || catalogLabel(pathname.split('/').slice(0, 3).join('/')) || catalogLabel(pathname, true) || i18n.t('workspace:screen');
}
