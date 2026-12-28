/**
 * النصف الثاني من «شاشتين جنب بعض» نسخة كاملة من البرنامج داخل إطار، لها تبويباتها وقوائمها.
 * يُحمَّل هذا الملف قبل الراوتر: سجل المتصفح واحد للنافذة كلها، فلو كتب النصف الثاني فيه لصار زر الرجوع
 * في الشاشة الأساسية يحرّك الثانية. لذلك يبقى سجل النصف الثاني في الذاكرة ويُحدَّث عنوانه فقط.
 */
export const SIDE_NAME = 'clotex-side';
export const SIDE_URL_KEY = 'clotex:split';

export const IS_SIDE = typeof window !== 'undefined' && window.parent !== window && window.name === SIDE_NAME;
/** تخزين الجلسة مشترك بين النصفين، فلكل نصف مفاتيحه. */
export const halfKey = (key: string) => (IS_SIDE ? `${key}:side` : key);

/** الخروج وتبديل الفرع والدخول تخصّ النافذة كلها: رمز الدخول واحد للنصفين. */
export const wholeWindow = (): Window => (IS_SIDE ? window.parent : window);

/** ما يراه كل نصف من الآخر: لا يُفتح مستند واحد للتعديل في النصفين، ولا تُفقد إدخالات أحدهما بصمت. */
interface Half {
  showDocument: (pathname: string) => boolean;
  /** يفتح شاشة في هذا النصف بتبويبها، فلا يضيع إدخال الشاشة الظاهرة فيه. */
  open: (path: string) => void;
  dirty: () => boolean;
  approveUnload: (v: boolean) => void;
  closeSplit: () => void;
}
declare global { interface Window { clotexHalf?: Half } }

const sideFrame = () => document.querySelector<HTMLIFrameElement>(`iframe[name="${SIDE_NAME}"]`);
export function otherHalf(): Half | null {
  try { return (IS_SIDE ? window.parent : sideFrame()?.contentWindow)?.clotexHalf ?? null; } catch { return null; }
}

/** يحلّ محل سجل المتصفح: كل خطوة تستبدل العنوان الحالي، والرجوع يقرأ من الذاكرة. */
export function keepHistoryInMemory(win: Window, onUrl: (url: string) => void) {
  const { history } = win;
  const replace = history.replaceState.bind(history);
  const urlNow = () => `${win.location.pathname}${win.location.search}${win.location.hash}`;
  const steps: Array<{ state: unknown; url: string }> = [{ state: history.state, url: urlNow() }];
  let at = 0;
  const write = (state: unknown, url?: string | URL | null) => { replace(state, '', url ?? undefined); onUrl(urlNow()); };
  const go = (n = 0) => {
    win.setTimeout(() => {
      const next = at + n;
      if (!n || !steps[next]) return;
      at = next;
      write(steps[at].state, steps[at].url);
      win.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
    }, 0);
  };
  Object.defineProperties(history, {
    pushState: { configurable: true, value: (state: unknown, _t: string, url?: string | URL | null) => { write(state, url); steps.splice(at + 1, steps.length, { state, url: urlNow() }); at += 1; } },
    replaceState: { configurable: true, value: (state: unknown, _t: string, url?: string | URL | null) => { write(state, url); steps[at] = { state, url: urlNow() }; } },
    go: { configurable: true, value: go },
    back: { configurable: true, value: () => go(-1) },
    forward: { configurable: true, value: () => go(1) },
    length: { configurable: true, get: () => steps.length + 1 },
  });
}

if (IS_SIDE) {
  keepHistoryInMemory(window, (url) => { try { sessionStorage.setItem(SIDE_URL_KEY, url); } catch { /* التخزين محجوب */ } });
}
