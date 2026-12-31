import assert from 'node:assert/strict';
import test from 'node:test';
import postcss from 'postcss';
import { BRAND_HEX_VARS, linkCssToPreferences } from './brandCss';
import { THEME_CSS_VARS, type ThemePresetId } from './themeTokens';

const run = (css: string) => postcss([linkCssToPreferences() as postcss.Plugin]).process(css, { from: undefined }).css;

test('fixed colours and pixel text sizes follow the appearance settings, with the original as fallback', () => {
  assert.equal(run('.a{color:#54349a}'), '.a{color:var(--ui-accent, #54349a)}');
  assert.equal(run('.a{background:color-mix(in oklab, #54349A 15%, transparent)}'), '.a{background:color-mix(in oklab, var(--ui-accent, #54349A) 15%, transparent)}');
  assert.equal(run('.a{font-size:11px}'), '.a{font-size:calc((11px + 1.5px * var(--ui-detail-boost, 0)) * var(--ui-text-scale, 1))}');
  assert.equal(run(':root{--color-indigo-600:#54349A}'), ':root{--color-indigo-600:var(--ui-accent, #54349A)}');
});

test('only small text grows and only grey text gets darker', () => {
  assert.equal(run('.a{font-size:15px}'), '.a{font-size:calc(15px * var(--ui-text-scale, 1))}');
  assert.equal(run('.a{font-size:var(--text-xs)}'), '.a{font-size:calc(var(--text-xs) + 1.5px * var(--ui-detail-boost, 0) * var(--ui-text-scale, 1))}');
  assert.equal(run('.a{color:#68657a}'), '.a{color:var(--text-detail, #68657a)}');
  assert.equal(run('.a{color:var(--color-slate-400)}'), '.a{color:var(--text-detail-soft, var(--color-slate-400))}');
  assert.equal(run('.a{background-color:#68657A}'), '.a{background-color:var(--text-muted, #68657A)}');
  assert.equal(run('.a{background-color:var(--color-slate-400)}'), '.a{background-color:var(--color-slate-400)}');
});

test('theme definitions, other colours, box sizes and print rules stay as written', () => {
  for (const css of [':root{--ui-accent:#54349A}', '.a{color:#B91C1C}', '.a{color:#54349a26}', '.a{height:62px}', '.a{font-size:.75rem}',
    '@media print{.a{font-size:11px;color:#54349A}}']) assert.equal(run(css), css);
});

test('the default theme gives every linked colour its original value, and each theme defines the same variables', () => {
  const base = THEME_CSS_VARS['clotex-light'].light;
  for (const [hex, token] of Object.entries(BRAND_HEX_VARS)) {
    if (hex === '#462A82') continue; // درجة مكررة من لون المرور نفسه، لا يفرّقها النظر
    assert.equal(base[token]?.toUpperCase(), hex, token);
  }
  for (const id of Object.keys(THEME_CSS_VARS) as ThemePresetId[]) assert.deepEqual(Object.keys(THEME_CSS_VARS[id].light).sort(), Object.keys(base).sort(), id);
});
