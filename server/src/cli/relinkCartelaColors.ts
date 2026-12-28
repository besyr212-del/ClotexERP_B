/**
 * تصحيح ربط ألوان كارتيلات محددة بسجل اللون الصحيح، وتوحيد كود اللون الظاهر في الشجرة معها.
 *
 * الضوابط:
 *   - شركة واحدة عبر --company، وألوان محددة بالاسم عبر --colors "<باركود لون>,<باركود لون>" (بلا افتراضي).
 *   - الافتراضي معاينة فقط داخل BEGIN READ ONLY.
 *   - المرجع هو المكتوب على الكارتيلة؛ لا يتغير نصها ولا كودها ولا باركودها، ولا يُمس أي توب أو خامة أو سجل لون موجود.
 *   - الربط: سجل اللون الذي عليه أتواب الخامة بنفس الاسم والكود؛ وإن لم توجد أتواب فسجل خاص بالخامة.
 *     إذا كانت على اللون المربوط أتواب واسمه أو كوده مختلف عن المكتوب يُترك «يحتاج قرار».
 *   - الشجرة: يُضاف كود اللون إن كان ناقصاً ولا يخالف أتواب الخامة ولا بنداً آخر في القائمة، وتُملأ خانة اسم الكود إن كانت فارغة أو قديمة؛ ولا يُغيَّر كود موجود.
 *   - التنفيذ يتطلب --apply و --approval "<نص موافقة بشير>" و --fingerprint "<بصمة المعاينة>".
 *
 * الاستخدام:
 *   DATABASE_URL=... node relinkCartelaColors.js --company <uuid> --colors "0210-V2,0201-V1"
 *   DATABASE_URL=... node relinkCartelaColors.js --company <uuid> --colors "..." --apply --approval "..." --fingerprint "..."
 */
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import pg from 'pg';
import { checkCategoryNode } from '../services/fabricCategoryGuard.js';
import { stageForNewNode, type Stage } from '../services/fabricCategoryStage.js';
import { logChange, logOperation } from '../services/fabricTaxonomyService.js';
import { isNoCommercialCode } from '../utils/colorIdentity.js';
import { commercialItemCode } from '../utils/commercialItemCode.js';
import { resolveIsolatedColorForItem } from '../utils/isolatedColorResolver.js';

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };
const norm = (v: unknown) => String(v ?? '').normalize('NFKC').trim().toLowerCase();

export interface LinkPlan {
  action: 'KEEP' | 'USE_STOCK_COLOR' | 'USE_ITEM_COLOR' | 'BLOCKED';
  fromColorId: string | null; from: string | null;
  /** السجل الذي عليه الأتواب؛ وفي USE_ITEM_COLOR يُحدَّد أو يُنشأ عند التنفيذ */
  toColorId: string | null; rollsOnTarget: number; reason: string | null;
}
export interface TreePlan {
  action: 'KEEP' | 'ADD' | 'SET_NAME' | 'BLOCKED';
  nodeId: string | null; oldName: string | null;
  /** عند الإضافة: عقدة كود الخامة، وعقدة اللون إن كانت موجودة */
  codeNodeId: string | null; colorNodeId: string | null; reason: string | null;
}
export interface ColorPlan {
  id: string; barcode: string; name: string; code: string;
  itemId: string; material: string; itemCode: string; stage: Stage | null; link: LinkPlan; tree: TreePlan;
}
export interface RelinkPlan { companyId: string; fingerprint: string; colors: ColorPlan[]; totals: Record<string, number> }

export async function planCartelaRelink(db: Db, companyId: string, barcodes: string[]): Promise<RelinkPlan> {
  const wanted = [...new Set(barcodes.map((b) => b.trim()).filter(Boolean))].sort();
  if (!wanted.length) throw new Error('حدّد ألوان الكارتيلات عبر --colors');
  const cards = (await db.query(
    `SELECT c.id, c.barcode_code, c.name_ar, c.color_code, c.fabric_color_id, f.name_ar AS link_name, f.color_code AS link_code, f.company_id AS link_company,
            i.id AS item_id, i.name AS material, i.internal_code, i.supplier_code, i.fabric_stage,
            (EXISTS (SELECT 1 FROM cartela_label_colors t WHERE t.company_id=c.company_id AND t.replacement_color_id=c.id)
              OR EXISTS (SELECT 1 FROM cartela_recovered_tokens t WHERE t.company_id=c.company_id AND t.color_id=c.id)) AS is_target
       FROM cartela_label_colors c
       JOIN cartela_labels l ON l.id=c.cartela_label_id AND l.company_id=c.company_id AND l.lifecycle='active'
       JOIN fabric_items i ON i.id=l.fabric_item_id AND i.company_id=c.company_id
       LEFT JOIN fabric_colors f ON f.id=c.fabric_color_id
      WHERE c.company_id=$1 AND c.barcode_code = ANY($2::text[]) ORDER BY c.barcode_code`, [companyId, wanted])).rows;
  const missing = wanted.filter((b) => !cards.some((c) => c.barcode_code === b));
  if (missing.length) throw new Error(`لا توجد كارتيلة فعّالة مربوطة بخامة لهذه الألوان: ${missing.join('، ')}`);

  const stock = (await db.query(
    `SELECT r.item_id, r.color_id, f.name_ar, f.color_code, f.is_active, f.company_id, count(*)::int AS rolls
       FROM fabric_rolls r JOIN fabric_colors f ON f.id=r.color_id
      WHERE r.company_id=$1 AND r.item_id = ANY($2::uuid[]) AND r.status <> 'INACTIVE'
      GROUP BY 1,2,3,4,5,6 ORDER BY 1,2`, [companyId, [...new Set(cards.map((c) => c.item_id))]])).rows;
  const nodes = (await db.query(
    'SELECT id, parent_id, name, code, fabric_stage FROM fabric_categories WHERE company_id=$1 AND is_active ORDER BY created_at, id', [companyId])).rows;
  const childrenOf = (id: string) => nodes.filter((n) => n.parent_id === id);

  const colors: ColorPlan[] = [];
  for (const c of cards) {
    const name = String(c.name_ar ?? '').trim(), code = String(c.color_code ?? '').trim();
    const same = (n: unknown, v: unknown) => norm(n) === norm(name) && norm(v) === norm(code);
    const itemCode = commercialItemCode(c.internal_code, c.supplier_code);
    const stage: Stage | null = c.fabric_stage === 'RAW' || c.fabric_stage === 'FINISHED' ? c.fabric_stage : null;
    const from = c.fabric_color_id ? `${c.link_name ?? ''} ${c.link_code ?? ''}`.trim() : null;

    const onItem = stock.filter((s) => s.item_id === c.item_id);
    const linkedRolls = onItem.find((s) => s.color_id === c.fabric_color_id)?.rolls ?? 0;
    const matches = onItem.filter((s) => s.color_id !== c.fabric_color_id && same(s.name_ar, s.color_code));
    const linkMatches = Boolean(c.fabric_color_id) && same(c.link_name, c.link_code);
    const link: LinkPlan = { action: 'KEEP', fromColorId: c.fabric_color_id ?? null, from, toColorId: null, rollsOnTarget: 0, reason: null };
    const blockLink = (reason: string) => { link.action = 'BLOCKED'; link.reason = reason; };
    // أتواب الخامة بنفس اسم اللون وكود آخر: قد يكون الكود المكتوب هو الخطأ
    const otherCodes = [...new Set(onItem.filter((s) => norm(s.name_ar) === norm(name) && norm(s.color_code) !== norm(code)).map((s) => String(s.color_code ?? '').trim() || 'بلا كود'))];
    const otherCodeReason = `أتواب «${name}» في هذه الخامة بكود آخر: ${otherCodes.join('، ')}`;
    if (!name || isNoCommercialCode(code, [name])) blockLink('اسم اللون أو كوده فارغ أو غير صالح على الكارتيلة');
    else if (linkMatches && (linkedRolls || !matches.length)) { /* الربط صحيح */ }
    else if (c.is_target) blockLink('كارتيلة أخرى تُحوَّل إلى هذا اللون');
    else if (linkedRolls) blockLink(`على اللون المربوط «${from}» ${linkedRolls} توب من هذه الخامة`);
    else if (matches.length > 1) blockLink('أتواب هذا اللون موزعة على أكثر من سجل');
    else if (matches.length === 1 && !matches[0].is_active) blockLink('سجل اللون الذي عليه الأتواب معطّل');
    else if (matches.length === 1 && matches[0].company_id !== companyId) blockLink('سجل اللون الذي عليه الأتواب عام وليس خاصاً بالشركة');
    else if (matches.length === 1) Object.assign(link, { action: 'USE_STOCK_COLOR', toColorId: matches[0].color_id, rollsOnTarget: matches[0].rolls });
    else if (otherCodes.length) blockLink(otherCodeReason);
    else link.action = 'USE_ITEM_COLOR';

    const tree: TreePlan = { action: 'KEEP', nodeId: null, oldName: null, codeNodeId: null, colorNodeId: null, reason: null };
    const blockTree = (reason: string) => { tree.action = 'BLOCKED'; tree.reason = reason; };
    const fits = (n: { fabric_stage: string | null }) => !stage || !n.fabric_stage || n.fabric_stage === stage;
    const codeNodes = nodes.filter((n) => !n.parent_id && norm(n.name) === norm(c.material) && fits(n))
      .flatMap((n) => childrenOf(n.id)).filter((n) => [norm(n.name), norm(n.code)].includes(norm(itemCode)) && fits(n))
      .sort((a, b) => Number(b.fabric_stage === stage) - Number(a.fabric_stage === stage));
    const colorNodes = codeNodes.flatMap((n) => childrenOf(n.id)).filter((n) => norm(n.name) === norm(name) && fits(n));
    const shades = colorNodes.flatMap((n) => childrenOf(n.id));
    const exact = shades.filter((n) => norm(n.code) === norm(code));
    const stale = exact.filter((n) => norm(n.name) !== norm(code));
    // الكود الفعلي للعقدة هو code، وname احتياط عند غيابه (كما تعرضه الشاشة)
    const otherColors = codeNodes.flatMap((n) => childrenOf(n.id)).filter((n) => norm(n.name) !== norm(name) && fits(n));
    const usedBy = otherColors.find((n) => childrenOf(n.id).some((v) => norm(v.code || v.name) === norm(code)));
    if (!codeNodes.length) blockTree('الخامة أو كودها غير موجود في الشجرة');
    else if (stale.length > 1) blockTree('اللون مكرر في الشجرة بالكود نفسه');
    else if (stale.length && usedBy) blockTree(`الكود «${code}» مستعمل في الشجرة للون «${usedBy.name}»`);
    else if (stale.length) Object.assign(tree, { action: 'SET_NAME', nodeId: stale[0].id, oldName: String(stale[0].name ?? '') });
    else if (exact.length) tree.nodeId = exact[0].id;
    else if (shades.length) blockTree(`اللون موجود في الشجرة بكود آخر: ${shades.map((n) => String(n.code || n.name).trim() || '—').join('، ')}`);
    else {
      const colorNode = colorNodes[0] ?? null;
      const codeNodeId = colorNode?.parent_id ?? codeNodes[0].id;
      const used = usedBy ?? otherColors.find((n) => childrenOf(n.id).some((v) => norm(v.name) === norm(code)));
      const conflict = used ? { message: `الكود «${code}» مستعمل في الشجرة للون «${used.name}»` }
        : otherCodes.length ? { message: otherCodeReason }
        : colorNode ? await checkCategoryNode(db as never, companyId, { parentId: colorNode.id, name: code, code, stage })
          : await checkCategoryNode(db as never, companyId, { parentId: codeNodeId, name, code: '', stage });
      if (conflict) blockTree(conflict.message);
      else Object.assign(tree, { action: 'ADD', codeNodeId, colorNodeId: colorNode?.id ?? null });
    }
    if (link.action === 'BLOCKED' && (tree.action === 'ADD' || tree.action === 'SET_NAME')) Object.assign(tree, { action: 'BLOCKED', nodeId: null, oldName: null, codeNodeId: null, colorNodeId: null, reason: 'الربط يحتاج قراراً أولاً' });
    colors.push({ id: c.id, barcode: c.barcode_code, name, code, itemId: c.item_id, material: String(c.material).trim(), itemCode, stage, link, tree });
  }
  // بنود المعاينة نفسها قد تتعارض: لون جديد بكودين أو كود جديد للونين ⇒ كلاهما يحتاج قراراً؛ والبند المكرر يُنفَّذ مرة واحدة
  const place = (c: ColorPlan) => `${norm(c.material)}|${norm(c.itemCode)}`;
  const adds = colors.filter((c) => c.tree.action === 'ADD');
  const clashing = adds.filter((c) => adds.some((o) => place(o) === place(c) && (norm(o.name) === norm(c.name)) !== (norm(o.code) === norm(c.code))));
  for (const c of clashing) Object.assign(c.tree, { action: 'BLOCKED', codeNodeId: null, colorNodeId: null, reason: 'لون آخر في القائمة نفسها يضيف الاسم أو الكود نفسه' });
  const seen = new Set<string>();
  for (const c of colors) {
    if (c.tree.action !== 'ADD' && c.tree.action !== 'SET_NAME') continue;
    const key = c.tree.nodeId ?? `${place(c)}|${norm(c.name)}|${norm(c.code)}`;
    if (seen.has(key)) Object.assign(c.tree, { action: 'KEEP', oldName: null, codeNodeId: null, colorNodeId: null, reason: 'يُصحَّح مع بند آخر في القائمة' });
    seen.add(key);
  }
  const totals: Record<string, number> = { colors: colors.length };
  for (const c of colors) for (const k of [`link.${c.link.action}`, `tree.${c.tree.action}`]) totals[k] = (totals[k] ?? 0) + 1;
  const fingerprint = createHash('sha256').update(JSON.stringify({ version: 1, companyId, colors })).digest('hex');
  return { companyId, fingerprint, colors, totals };
}

export async function applyCartelaRelink(client: pg.PoolClient, o: { companyId: string; barcodes: string[]; approval: string; fingerprint: string; userId: string | null }) {
  if (o.approval.trim().length < 5) throw new Error('نص موافقة بشير مطلوب (--approval)');
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
  try {
    // لا يُنتظر خلف موظف يحفظ: عند أي تعارض تُلغى العملية كاملة وتُعاد لاحقاً. الأتواب لا تُقفل.
    await client.query("SET LOCAL lock_timeout = '3s'");
    await client.query("SET LOCAL statement_timeout = '30s'");
    await client.query('LOCK TABLE fabric_categories IN SHARE ROW EXCLUSIVE MODE');
    await client.query('SELECT id FROM cartela_label_colors WHERE company_id=$1 AND barcode_code = ANY($2::text[]) ORDER BY id FOR UPDATE', [o.companyId, o.barcodes]);
    const plan = await planCartelaRelink(client, o.companyId, o.barcodes);
    if (plan.fingerprint !== o.fingerprint) throw new Error(`البصمة تغيّرت (الحالية ${plan.fingerprint}) — أعد المعاينة`);
    const links = plan.colors.filter((c) => c.link.action === 'USE_STOCK_COLOR' || c.link.action === 'USE_ITEM_COLOR');
    const trees = plan.colors.filter((c) => c.tree.action === 'ADD' || c.tree.action === 'SET_NAME');
    if (!links.length && !trees.length) throw new Error('لا يوجد ما يُصحَّح');

    // اسم سجل اللون الهدف لا يتغير تحتنا: تعديله بالتزامن يلغي العملية
    await client.query('SELECT id FROM fabric_colors WHERE id = ANY($1::uuid[]) ORDER BY id FOR SHARE', [links.flatMap((c) => c.link.toColorId ? [c.link.toColorId] : [])]);

    const linkIds = links.map((c) => c.id), renamedIds = trees.flatMap((c) => c.tree.action === 'SET_NAME' ? [c.tree.nodeId!] : []);
    const oldColorIds = (await client.query('SELECT id FROM fabric_colors')).rows.map((r) => r.id as string);
    const oldNodeIds = (await client.query('SELECT id FROM fabric_categories')).rows.map((r) => r.id as string);
    const hash = async (sql: string, params: unknown[] = []) => (await client.query(sql, params)).rows[0].h as string | null;
    const snapshot = async () => ({
      'سجل توب': await hash(`SELECT md5(string_agg(to_jsonb(r)::text, '|' ORDER BY r.id)) h FROM fabric_rolls r`),
      'خامة': await hash(`SELECT md5(string_agg(to_jsonb(i)::text, '|' ORDER BY i.id)) h FROM fabric_items i`),
      'سجل لون موجود': await hash(`SELECT md5(string_agg(to_jsonb(f)::text, '|' ORDER BY f.id)) h FROM fabric_colors f WHERE f.id = ANY($1::uuid[])`, [oldColorIds]),
      'لون كارتيلة غير مدرج': await hash(`SELECT md5(string_agg(to_jsonb(c)::text, '|' ORDER BY c.id)) h FROM cartela_label_colors c WHERE NOT (c.id = ANY($1::uuid[]))`, [linkIds]),
      'نص كارتيلة أو باركودها': await hash(`SELECT md5(string_agg((to_jsonb(c) - 'fabric_color_id' - 'updated_at')::text, '|' ORDER BY c.id)) h FROM cartela_label_colors c WHERE c.id = ANY($1::uuid[])`, [linkIds]),
      'عقدة شجرة غير مدرجة': await hash(`SELECT md5(string_agg(to_jsonb(n)::text, '|' ORDER BY n.id)) h FROM fabric_categories n WHERE n.id = ANY($1::uuid[]) AND NOT (n.id = ANY($2::uuid[]))`, [oldNodeIds, renamedIds]),
      'حقل آخر في عقدة شجرة': await hash(`SELECT md5(string_agg((to_jsonb(n) - 'name' - 'updated_at')::text, '|' ORDER BY n.id)) h FROM fabric_categories n WHERE n.id = ANY($1::uuid[])`, [renamedIds]),
    });
    const before = await snapshot();

    const operations: string[] = [];
    let createdColors = 0, addedNodes = 0;
    for (const c of plan.colors) {
      const doLink = links.includes(c), doTree = trees.includes(c);
      if (!doLink && !doTree) continue;
      const opId = await logOperation(client as never, o.companyId, 'EDIT_COLOR', `relink-cartela-color:${c.id}:${randomUUID()}`,
        `تصحيح ربط كارتيلة ${c.barcode} (${c.material} / ${c.itemCode}) — موافقة: ${o.approval.trim()}`, o.userId);
      const summary: Record<string, unknown> = {};
      if (doTree && c.tree.action === 'SET_NAME') {
        await client.query('UPDATE fabric_categories SET name=$3, updated_at=now() WHERE id=$1 AND company_id=$2', [c.tree.nodeId, o.companyId, c.code]);
        await logChange(client as never, opId, 'category', c.tree.nodeId!, { name: c.tree.oldName }, { name: c.code });
      } else if (doTree) {
        const add = async (parentId: string, name: string, code: string) => {
          const stage = await stageForNewNode(client as never, o.companyId, parentId, null);
          addedNodes += 1;
          return (await client.query('INSERT INTO fabric_categories(company_id,parent_id,code,name,fabric_stage) VALUES ($1,$2,$3,$4,$5) RETURNING id', [o.companyId, parentId, code, name, stage])).rows[0].id as string;
        };
        const created: string[] = [];
        let colorNodeId = c.tree.colorNodeId;
        if (!colorNodeId) created.push(colorNodeId = await add(c.tree.codeNodeId!, c.name, ''));
        created.push(await add(colorNodeId, c.code, c.code));
        summary.addedCategoryIds = created;
      }
      if (doLink) {
        let to = c.link.toColorId;
        if (!to) {
          const r = await resolveIsolatedColorForItem(client as never, { companyId: o.companyId, itemId: c.itemId, nameAr: c.name, colorCode: c.code, reactivateInactive: false, throwOnInactive: true });
          to = r.id; if (r.created) { createdColors += 1; summary.createdColorIds = [r.id]; }
        }
        await client.query('UPDATE cartela_label_colors SET fabric_color_id=$3, updated_at=now() WHERE id=$1 AND company_id=$2', [c.id, o.companyId, to]);
        summary.cartelaChanges = [{ id: c.id, before: { fabric_color_id: c.link.fromColorId }, after: { fabric_color_id: to } }];
      }
      await client.query('UPDATE taxonomy_operations SET summary=$2::jsonb WHERE id=$1', [opId, JSON.stringify(summary)]);
      operations.push(opId);
    }

    const after = await snapshot();
    for (const k of Object.keys(before) as Array<keyof typeof before>) if (before[k] !== after[k]) throw new Error(`تحقق فشل: تغيّر ${k}`);
    const wrong = (await client.query(
      `SELECT c.barcode_code FROM cartela_label_colors c LEFT JOIN fabric_colors f ON f.id=c.fabric_color_id AND f.company_id=c.company_id
        WHERE c.id = ANY($1::uuid[]) AND (f.id IS NULL OR lower(btrim(f.name_ar)) <> lower(btrim(c.name_ar)) OR lower(btrim(COALESCE(f.color_code,''))) <> lower(btrim(c.color_code)))`, [linkIds])).rows;
    if (wrong.length) throw new Error(`تحقق فشل: اللون المربوط لا يطابق المكتوب: ${wrong.map((w) => w.barcode_code).join('، ')}`);
    const again = await planCartelaRelink(client, o.companyId, o.barcodes);
    const pending = again.colors.filter((c) => !['KEEP', 'BLOCKED'].includes(c.link.action) || !['KEEP', 'BLOCKED'].includes(c.tree.action));
    if (pending.length) throw new Error(`تحقق فشل: بقي ما يحتاج تصحيحاً: ${pending.map((c) => c.barcode).join('، ')}`);

    await client.query('COMMIT');
    return { fingerprint: plan.fingerprint, relinked: links.length, createdColors, renamedNodes: renamedIds.length, addedNodes, rollsUnchanged: true, cartelaTextUnchanged: true, totalsAfter: again.totals, operations };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  }
}

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };

async function main() {
  const url = process.env.DATABASE_URL, companyId = arg('company');
  if (!url) throw new Error('DATABASE_URL مطلوب');
  if (!companyId) throw new Error('--company مطلوب');
  const barcodes = (arg('colors') ?? '').split(',').map((b) => b.trim()).filter(Boolean);
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  const client = await pool.connect();
  try {
    if (process.argv.includes('--apply')) {
      const result = await applyCartelaRelink(client, { companyId, barcodes, approval: arg('approval') ?? '', fingerprint: arg('fingerprint') ?? '', userId: arg('user-id') ?? null });
      console.log(JSON.stringify({ mode: 'apply', ...result }, null, 2));
      return;
    }
    await client.query('BEGIN READ ONLY');
    try { console.log(JSON.stringify({ mode: 'preview', ...(await planCartelaRelink(client, companyId, barcodes)) }, null, 2)); }
    finally { await client.query('ROLLBACK'); }
  } finally { client.release(); await pool.end(); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
}
