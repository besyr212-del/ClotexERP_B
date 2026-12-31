/** توحيد الكتابة: الهمزات والتاء المربوطة والتشكيل و«ال» التعريف، والحروف التركية. */
export const normalizeSearch = (text: string): string =>
  text
    .toLocaleLowerCase('tr')
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').replace(/ؤ/g, 'و').replace(/ئ/g, 'ي')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ı/g, 'i')
    .split(/[^\p{L}\p{N}]+/u).filter(Boolean).map((word) => word.replace(/^(وال|بال|ال)(?=.{3,})/, ''))
    .join(' ');

export interface SearchTarget {
  label: string;
  /** كلمات إضافية: الوصف والقسم والمرادفات. */
  more?: string;
  isOperation?: boolean;
}

/** 0 = لا تطابق. كل كلمة مكتوبة يجب أن ترد، والاسم أهم من الوصف، والعملية قبل الشاشة. */
export function searchScore(query: string, target: SearchTarget): number {
  const tokens = normalizeSearch(query).split(' ').filter(Boolean);
  if (!tokens.length) return 0;
  const label = normalizeSearch(target.label);
  const more = normalizeSearch(target.more ?? '');
  let score = 0;
  for (const token of tokens) {
    const inWord = (text: string) => text.split(' ').some((word) => word.startsWith(token));
    const hit = inWord(label) ? 30 : label.includes(token) ? 20 : inWord(more) ? 10 : more.includes(token) ? 5 : 0;
    if (!hit) return 0;
    score += hit;
  }
  score /= tokens.length;
  if (label === tokens.join(' ')) score += 15;
  else if (label.startsWith(tokens.join(' '))) score += 8;
  return score + (target.isOperation ? 12 : 0);
}

export function rankTargets<T extends SearchTarget>(query: string, targets: T[], limit = 20): T[] {
  return targets
    .map((target, index) => ({ target, index, score: searchScore(query, target) }))
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, limit)
    .map((r) => r.target);
}

const RECENT_LIMIT = 6;
const recentKey = (scope: string) => `clotex:recent-screens:v1:${scope}`;

/** آخر شاشات فتحها هذا المستخدم في هذا الفرع (على هذا الجهاز). */
export function readRecentScreens(scope: string): string[] {
  try {
    const list: unknown = JSON.parse(localStorage.getItem(recentKey(scope)) ?? '[]');
    return Array.isArray(list) ? list.filter((p): p is string => typeof p === 'string') : [];
  } catch { return []; }
}
export function rememberScreen(scope: string, path: string): void {
  try {
    localStorage.setItem(recentKey(scope), JSON.stringify([path, ...readRecentScreens(scope).filter((p) => p !== path)].slice(0, RECENT_LIMIT + 1)));
  } catch { /* التخزين محجوب: يعمل البحث بلا «آخر الشاشات» */ }
}
export const recentScreensExcept = (scope: string, current: string | null): string[] =>
  readRecentScreens(scope).filter((p) => p !== current).slice(0, RECENT_LIMIT);
