/**
 * يُطبَّق على CSS الناتج وقت البناء (vite.config.ts): الألوان والمقاسات مكتوبة حرفياً في مئات الشاشات،
 * فتُربط هنا بمتغيرات المظهر كي يصل اللون وحجم الخط المختاران إلى البرنامج كله دون تعديل كل شاشة.
 * القيمة الأصلية تبقى احتياطاً داخل var()، فالمظهر الافتراضي لا يتغير.
 */
export const BRAND_HEX_VARS: Record<string, string> = {
  '#54349A': '--ui-accent',
  '#462A84': '--ui-accent-hover',
  '#462A82': '--ui-accent-hover',
  '#6E4DB8': '--ui-accent-muted',
  '#38216B': '--ui-accent-strong',
  '#3D2275': '--ui-nav-active-text',
  '#F4F1FA': '--ui-accent-soft-bg',
  '#F1EDFA': '--ui-accent-soft-bg-alt',
  '#EAE3F6': '--ui-accent-soft-bg-strong',
  '#D9CEF0': '--ui-accent-border',
  '#E5E3EB': '--border-default',
  '#D6D3E0': '--border-strong',
  '#EFEDF4': '--border-subtle',
  '#ECEAF2': '--border-subtle-alt',
  '#F8F8FA': '--page-bg',
  '#F4F3F8': '--surface-muted-nav',
  '#242333': '--text-primary',
  '#4C495E': '--text-secondary',
  '#5A5670': '--text-secondary-alt',
  '#68657A': '--text-muted',
  '#7A768F': '--text-faint',
  '#8E8A9E': '--text-fainter',
  '#9B97AC': '--icon-faint',
  '#B1ACC2': '--icon-fainter',
};

/**
 * نص التفاصيل (باركود، كميات، تسميات) كان رمادياً فاتحاً: كلون نص فقط يأخذ درجة أغمق من القالب،
 * وتبقى الخلفيات والحدود بالرماديات نفسها.
 */
const DETAIL_TEXT_COLORS: Record<string, string> = {
  '#68657A': '--text-detail',
  '#7A768F': '--text-detail-soft',
  '#8E8A9E': '--text-detail-soft',
  'var(--color-slate-500)': '--text-detail',
  'var(--color-slate-400)': '--text-detail-soft',
};

/** النص الصغير وحده يكبر (`--ui-detail-boost`: 1 على الشاشة، 0 في الطباعة)؛ 14px فما فوق كما هو. */
const detailBoost = (px: number) => (px > 13 ? 0 : px === 13 ? 1 : 1.5);
const boosted = (size: string, px: number) => {
  const boost = detailBoost(px);
  return boost ? `(${size} + ${boost}px * var(--ui-detail-boost, 0))` : size;
};

/** متغيرات تعرّفها القوالب نفسها: ربطها بنفسها يجعلها دائرية. ألوان Tailwind (--color-*) تُربط. */
const isThemeVar = (prop: string) => prop.startsWith('--') && !/^--(color|tw)-/.test(prop);
/** ما كان احتياطاً داخل var() مربوط أصلاً. */
const HEX = /(?<!var\(--[\w-]+,\s*)#[0-9a-f]{6}(?![0-9a-f])/gi;
const PX = /(?<![\w.-])(\d*\.?\d+)px\b/g;

/** قيمة CSS بعد ربطها بمتغيرات المظهر. */
export function linkCssValue(prop: string, value: string): string {
  if (isThemeVar(prop)) return value;
  if (prop === 'color') {
    const detail = DETAIL_TEXT_COLORS[value.startsWith('#') ? value.toUpperCase() : value];
    if (detail) return `var(${detail}, ${value})`;
  }
  // text-xs بوحدة rem، فتكبر أصلاً مع حجم الخط المختار؛ الزيادة وحدها تُضرب به
  if (prop === 'font-size' && value === 'var(--text-xs)') return `calc(${value} + ${detailBoost(12)}px * var(--ui-detail-boost, 0) * var(--ui-text-scale, 1))`;
  let next = value;
  if (prop === 'font-size' && !value.includes('--ui-text-scale')) next = next.replace(PX, (px, size) => `calc(${boosted(px, Number(size))} * var(--ui-text-scale, 1))`);
  return next.replace(HEX, (hex) => {
    const token = BRAND_HEX_VARS[hex.toUpperCase()];
    return token ? `var(${token}, ${hex})` : hex;
  });
}

type CssNode = { type: string; name?: string; params?: string; parent?: CssNode };
type CssDeclaration = CssNode & { prop: string; value: string };
type CssRoot = { walkDecls: (visit: (decl: CssDeclaration) => void) => void };

/** ما يخص الطباعة وحدها يبقى كما كُتب. */
const isPrintOnly = (decl: CssDeclaration): boolean => {
  for (let node = decl.parent; node; node = node.parent) {
    if (node.type !== 'atrule') continue;
    if (node.name === 'page' || node.name === 'font-face') return true;
    if (node.name === 'media' && /\bprint\b/.test(node.params ?? '') && !/screen/.test(node.params ?? '')) return true;
  }
  return false;
};

/** إضافة PostCSS. */
export const linkCssToPreferences = () => ({
  postcssPlugin: 'clotex-ui-preferences',
  OnceExit(root: CssRoot) {
    root.walkDecls((decl) => {
      if (!isPrintOnly(decl)) decl.value = linkCssValue(decl.prop, decl.value);
    });
  },
});
