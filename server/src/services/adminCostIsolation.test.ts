import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

/**
 * التكلفة الإدارية سرّية للمالك: لا يجوز لأي ملف غير adminCostService قراءة جداولها، فلا تتسرب لتقرير أو تصدير أو API آخر.
 * (جداول الأمثلة: admin_cost_rates / admin_cost_delegates / sales_line_admin_cost.)
 */
const SECRET = /admin_cost_rates|admin_cost_delegates|sales_line_admin_cost/;
const ALLOWED = new Set(['adminCostService.ts']);
/** ملفات تذكر الجداول بلا مبلغ. السبب مكتوب لكل ملف، والاختبار الثاني يفشل إذا قرأ أحدها عمود مبلغ. */
const LINK_ONLY = new Map([
  ['taxonomyCleanupService.ts', 'ينقل روابط الخامة/اللون عند الدمج ويعدّ الأزواج المستعملة'],
  ['fabricTaxonomyService.ts', 'يفحص هل اللون مستعمل قبل حذفه (SELECT 1)'],
  ['rollBulkStatusService.ts', 'نص عربي لسبب منع التعديل، بلا أي استعلام على الجدول'],
]);
/** أعمدة هذه الجداول المسموح ذكرها بجوار اسم الجدول: مفاتيح ربط فقط. */
const LINK_COLUMNS = new Set(['item_id', 'color_id', 'company_id']);

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) { if (name !== 'node_modules' && name !== 'migrations') walk(p, out); }
    else if (p.endsWith('.ts') && !p.endsWith('.test.ts')) out.push(p);
  }
  return out;
}

test('only adminCostService touches the secret admin-cost tables', () => {
  const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const offenders = walk(root).filter((f) => SECRET.test(readFileSync(f, 'utf8')) && !ALLOWED.has(f.split(/[\\/]/).pop()!) && !LINK_ONLY.has(f.split(/[\\/]/).pop()!));
  assert.deepEqual(offenders, [], 'ملفات تقرأ التكلفة الإدارية خارج الخدمة المخصّصة');
});

/** كل مقطع نص يذكر جدولاً سرّياً: الاستعلام كاملاً (بين علامتي `) أو السطر إن كان نصاً عادياً. */
function secretSnippets(source: string): string[] {
  const templates = source.match(/`[^`]*`/g) ?? [];
  const rest = source.replace(/`[^`]*`/g, '``');
  return [...templates, ...rest.split('\n')].filter((s) => SECRET.test(s));
}

/** يعيد سبب الرفض إن كان المقطع يمكن أن يقرأ مبلغاً، وإلا null. */
function amountRead(snippet: string): string | null {
  const amount = snippet.match(/\b(unit_cost_per_meter|total_cost|previous_cost|previous_currency|currency_code|unit_cost|cost_\w+|\w+_cost)\b/g)
    ?.filter((w) => !SECRET.test(w));
  if (amount?.length) return `عمود مبلغ: ${amount.join('، ')}`;
  if (/SELECT\s+(\w+\.)?\*|\bto_json|row_to_json|\bjson_agg|RETURNING\s+\*/i.test(snippet)) return 'قراءة الصف كاملاً';
  for (const pair of snippet.matchAll(/\['(?:admin_cost_rates|admin_cost_delegates|sales_line_admin_cost)',\s*'(\w+)'\]/g)) {
    if (!LINK_COLUMNS.has(pair[1])) return `عمود غير مفتاح ربط: ${pair[1]}`;
  }
  return null;
}

test('الملفات المسموحة للربط فقط لا تقرأ أي مبلغ من جداول التكلفة الإدارية', () => {
  const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  for (const [name, reason] of LINK_ONLY) {
    const files = walk(root).filter((f) => f.split(/[\\/]/).pop() === name);
    assert.equal(files.length, 1, name);
    const snippets = secretSnippets(readFileSync(files[0], 'utf8'));
    assert.ok(snippets.length > 0, `${name} لم يعد يذكر الجداول؛ احذفه من LINK_ONLY (${reason})`);
    for (const s of snippets) assert.equal(amountRead(s), null, `${name}: ${s.slice(0, 160)}`);
  }
  // الفحص نفسه يمسك القراءة الممنوعة
  assert.ok(amountRead('`SELECT unit_cost_per_meter FROM admin_cost_rates WHERE color_id=$1`'));
  assert.ok(amountRead('`SELECT r.* FROM admin_cost_rates r`'));
  assert.ok(amountRead('`SELECT sum(total_cost) FROM sales_line_admin_cost`'));
  assert.ok(amountRead("['admin_cost_rates', 'unit_cost_per_meter']"));
});

test('only the sales confirmation hook and the owner routes import the admin-cost service', () => {
  const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const importers = walk(root).filter((f) => /adminCostService\.js/.test(readFileSync(f, 'utf8'))).map((f) => f.split(/[\\/]/).pop()!).sort();
  assert.deepEqual(importers, ['platformRoutes.ts', 'salesInvoiceService.ts'], 'لا تقارير ولا تصديرات تستورد الخدمة السرّية');
});
