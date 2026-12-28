/**
 * تصليح ألوان محددة بالاسم من ملف قرارات: أتواب بأرقامها، ألوان كارتيلات بباركودها، وعقد شجرة بمعرّفاتها.
 *
 * الضوابط:
 *   - شركة واحدة، ولا يُنفَّذ إلا المكتوب في الملف. كل بند يحمل «from» (الموجود الآن) و«to» (الصحيح)؛ وأي اختلاف عن «from» يوقف كل شيء.
 *   - الافتراضي معاينة فقط داخل BEGIN READ ONLY.
 *   - لا تُمس خامة ولا كمية ولا حالة ولا باركود ولا سجل لون موجود؛ التوب يتغير لونه فقط، والعقدة الزائدة تُعطَّل ولا تُحذف.
 *   - الحالة النهائية تُفحص قبل التنفيذ: لكل لون كود واحد ولكل كود لون واحد، والأتواب والكارتيلة والشجرة متطابقة.
 *   - التنفيذ يتطلب --apply و --approval "<نص موافقة بشير>" و --fingerprint "<بصمة المعاينة>"، ولكل خامة عمليات تُتراجَع معاً.
 *
 * الاستخدام:
 *   DATABASE_URL=... node fixColorsFromList.js --file /path/decisions.json
 *   DATABASE_URL=... node fixColorsFromList.js --file /path/decisions.json --apply --approval "..." --fingerprint "..."
 */
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import pg from 'pg';
import { stageForNewNode, type Stage } from '../services/fabricCategoryStage.js';
import { applyRelink, logChange, logOperation } from '../services/fabricTaxonomyService.js';
import { withScopedBulkGuard } from '../services/taxonomyHistorySnapshot.js';
import { isNoCommercialCode } from '../utils/colorIdentity.js';
import { commercialItemCode } from '../utils/commercialItemCode.js';
import { resolveIsolatedColorForItem } from '../utils/isolatedColorResolver.js';

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };
const norm = (v: unknown) => String(v ?? '').normalize('NFKC').trim().toLowerCase();
const text = (v: unknown) => String(v ?? '').trim();

export interface ColorKey { name: string; code: string }
export interface ItemDecisions {
  itemId: string; label: string;
  rolls?: Array<{ barcodes: string[]; from: ColorKey; to: ColorKey }>;
  cartela?: Array<{ barcode: string; from: ColorKey; to: ColorKey }>;
  tree?: Array<
    | { action: 'SET_CODE'; codeNodeId: string; color: string; from: string; to: string }
    | { action: 'RENAME'; colorNodeId: string; from: string; to: string }
    | { action: 'DEACTIVATE'; colorNodeId: string; color: string }
    | { action: 'ADD'; color: string; code: string }
    /** اسم الخامة أو كودها معطّل في الشجرة مع أن له أتواباً: يُعاد تفعيله قبل فحص ألوانه */
    | { action: 'ACTIVATE'; nodeId: string; name: string }
    /** كود الخامة مكرر في الشجرة: يُعطَّل الفرع الزائد بألوانه، ويبقى الفرع الآخر الذي فيه كل المستعمَل */
    | { action: 'HIDE_BRANCH'; nodeId: string; name: string }>;
}
/** branches: أكواد في الشجرة لا خامة لها إطلاقاً، تُعطَّل بألوانها. label = «الاسم / الكود» */
export interface Decisions { companyId: string; items: ItemDecisions[]; branches?: Array<{ nodeId: string; label: string }> }

type State = 'TODO' | 'DONE' | 'BLOCKED';
interface RollsPlan { state: State; from: ColorKey; to: ColorKey; rollIds: string[]; barcodes: string[]; statuses: Record<string, number>; meters: number; kg: number; reason: string | null }
interface CartelaPlan { state: State; id: string | null; barcode: string; from: ColorKey; to: ColorKey; before: ColorKey; nameTr: string; linkId: string | null; link: string | null; reason: string | null }
interface TreePlan { state: State; action: 'SET_CODE' | 'RENAME' | 'DEACTIVATE' | 'ADD' | 'ACTIVATE' | 'HIDE_BRANCH'; color: string; from: string; to: string; nodeIds: string[]; codeNodeId: string | null; colorNodeId: string | null; reason: string | null }
interface TargetPlan extends ColorKey { colorId: string | null }
export interface ItemPlan {
  itemId: string; material: string; itemCode: string; stage: Stage | null;
  rolls: RollsPlan[]; cartela: CartelaPlan[]; tree: TreePlan[]; targets: TargetPlan[]; problems: string[];
  /** لا توقف التنفيذ لكنها تُعرض: كارتيلات متوقفة وفواتير شراء هذه الأتواب */
  notes: string[];
}
interface BranchPlan { state: State; label: string; nodeIds: string[]; colors: string[]; reason: string | null }
export interface FixPlan { companyId: string; fingerprint: string; items: ItemPlan[]; branches: BranchPlan[]; totals: Record<string, number>; blocked: number }

const show = (k: ColorKey) => `${k.name} ${k.code}`.trim();
const same = (a: ColorKey, b: ColorKey) => norm(a.name) === norm(b.name) && norm(a.code) === norm(b.code);
const keyOf = (k: ColorKey) => `${norm(k.name)}|${norm(k.code)}`;

/** كود اللون الفعلي كما يقرأه حارس الأتواب في القاعدة: كود اللون، وعند غيابه كود المورد. */
const codeOf = (code: unknown, supplierCode: unknown) => text(code) || text(supplierCode);

/** تعارض كما يرفضه حارس الأتواب: الاسم نفسه بكود آخر (أو بلا كود)، أو الكود نفسه لاسم آخر. */
function clash(a: ColorKey, all: ColorKey[]): ColorKey | undefined {
  return all.find((b) => norm(b.name) && (norm(a.name) === norm(b.name)) !== (norm(a.code) === norm(b.code)));
}

export async function planColorFixes(db: Db, d: Decisions): Promise<FixPlan> {
  if (!d?.companyId || !Array.isArray(d.items) || !(d.items.length || d.branches?.length)) throw new Error('ملف القرارات يحتاج companyId و items');
  const dupItem = d.items.find((x, i) => d.items.findIndex((y) => y.itemId === x.itemId) !== i);
  if (dupItem) throw new Error(`الخامة مكررة في الملف: ${dupItem.label}`);
  const allRolls = d.items.flatMap((x) => (x.rolls ?? []).flatMap((r) => r.barcodes.map(text)));
  const allCards = d.items.flatMap((x) => (x.cartela ?? []).map((c) => text(c.barcode)));
  const allNodes = d.items.flatMap((x) => (x.tree ?? []).map((t) => t.action === 'SET_CODE' ? t.codeNodeId : t.action === 'ACTIVATE' || t.action === 'HIDE_BRANCH' ? t.nodeId : t.action !== 'ADD' ? t.colorNodeId : `${x.label} — إضافة ${norm(t.color)}`)).concat((d.branches ?? []).map((b) => b.nodeId));
  for (const list of [allRolls, allCards, allNodes]) {
    const dup = list.find((b, i) => list.indexOf(b) !== i);
    if (dup) throw new Error(`مكرر في الملف: ${dup}`);
  }

  const items: ItemPlan[] = [];
  for (const it of d.items) {
    const head = (await db.query('SELECT id, name, internal_code, supplier_code, fabric_stage, is_active FROM fabric_items WHERE id=$1 AND company_id=$2', [it.itemId, d.companyId])).rows[0];
    if (!head) throw new Error(`الخامة غير موجودة في هذه الشركة: ${it.label}`);
    const itemCode = commercialItemCode(head.internal_code, head.supplier_code);
    const stage: Stage | null = head.fabric_stage === 'RAW' || head.fabric_stage === 'FINISHED' ? head.fabric_stage : null;
    const p: ItemPlan = { itemId: it.itemId, material: text(head.name), itemCode, stage, rolls: [], cartela: [], tree: [], targets: [], problems: [], notes: [] };
    if (norm(it.label) !== norm(`${p.material} / ${itemCode}`)) p.problems.push(`اسم الخامة في الملف «${it.label}» يخالف النظام «${p.material} / ${itemCode}»`);
    if (head.is_active === false) p.problems.push('الخامة معطّلة');

    const stock = (await db.query(
      `SELECT r.id, r.barcode, r.color_id, r.status, r.entry_basis, r.length_m::float8 AS qty, r.purchase_invoice_id, f.name_ar, f.name_tr, f.color_code, f.supplier_color_code, f.is_active, f.company_id
         FROM fabric_rolls r LEFT JOIN fabric_colors f ON f.id=r.color_id
        WHERE r.company_id=$1 AND r.item_id=$2 ORDER BY r.barcode, r.id`, [d.companyId, it.itemId])).rows
      .map((r) => ({ ...r, key: { name: text(r.name_ar) || text(r.name_tr), code: codeOf(r.color_code, r.supplier_color_code) } as ColorKey }));
    for (const g of it.rolls ?? []) {
      const barcodes = g.barcodes.map(text), rows = stock.filter((r) => barcodes.includes(r.barcode));
      const r: RollsPlan = { state: 'TODO', from: g.from, to: g.to, rollIds: rows.map((x) => x.id), barcodes, statuses: {}, meters: 0, kg: 0, reason: null };
      for (const x of rows) {
        r.statuses[x.status] = (r.statuses[x.status] ?? 0) + 1;
        if (x.entry_basis === 'WEIGHT') r.kg += x.qty; else r.meters += x.qty;
      }
      r.meters = Math.round(r.meters * 1000) / 1000; r.kg = Math.round(r.kg * 1000) / 1000;
      const block = (reason: string) => { r.state = 'BLOCKED'; r.reason = reason; };
      const missing = barcodes.filter((b) => !rows.some((x) => x.barcode === b));
      const wrong = rows.filter((x) => !same(x.key, g.from));
      if (!barcodes.length || isNoCommercialCode(g.to.code, [g.to.name]) || !text(g.to.name)) block('لون أو كود أو أرقام أتواب ناقصة في الملف');
      else if (missing.length) block(`أتواب ليست في هذه الخامة: ${missing.join('، ')}`);
      else if (rows.length !== barcodes.length) block('رقم توب مكرر داخل الخامة');
      else if (rows.every((x) => same(x.key, g.to))) r.state = 'DONE';
      else if (wrong.length) block(`لونها الآن ليس «${show(g.from)}»: ${wrong.map((x) => `${x.barcode} (${show(x.key)})`).join('، ')}`);
      p.rolls.push(r);
    }
    const moved = new Map(p.rolls.flatMap((r) => r.state === 'BLOCKED' ? [] : r.rollIds.map((id) => [id, r.to] as const)));
    const finalStock = stock.filter((r) => r.color_id).map((r) => ({ ...r, final: moved.get(r.id) ?? r.key }));

    const labelColors = (await db.query(
      `SELECT c.id, c.cartela_label_id, c.barcode_code, c.name_ar, c.name_tr, c.color_code, c.fabric_color_id, f.name_ar AS link_name, COALESCE(NULLIF(btrim(f.color_code),''), f.supplier_color_code) AS link_code, l.lifecycle, l.serial_no,
              (EXISTS (SELECT 1 FROM cartela_label_colors t WHERE t.company_id=c.company_id AND t.replacement_color_id=c.id)
                OR EXISTS (SELECT 1 FROM cartela_recovered_tokens t WHERE t.company_id=c.company_id AND t.color_id=c.id)) AS is_target
         FROM cartela_label_colors c
         JOIN cartela_labels l ON l.id=c.cartela_label_id AND l.company_id=c.company_id AND l.lifecycle IN ('active','paused')
         LEFT JOIN fabric_colors f ON f.id=c.fabric_color_id
        WHERE c.company_id=$1 AND l.fabric_item_id=$2 ORDER BY c.barcode_code`, [d.companyId, it.itemId])).rows;
    const cards = labelColors.filter((c) => c.lifecycle === 'active');
    for (const g of it.cartela ?? []) {
      const c = cards.find((x) => x.barcode_code === text(g.barcode));
      const now: ColorKey = { name: text(c?.name_ar), code: text(c?.color_code) };
      const link: ColorKey | null = c?.fabric_color_id ? { name: text(c.link_name), code: text(c.link_code) } : null;
      const r: CartelaPlan = { state: 'TODO', id: c?.id ?? null, barcode: text(g.barcode), from: g.from, to: g.to, before: { name: String(c?.name_ar ?? ''), code: String(c?.color_code ?? '') }, nameTr: text(c?.name_tr), linkId: c?.fabric_color_id ?? null, link: link && show(link), reason: null };
      const block = (reason: string) => { r.state = 'BLOCKED'; r.reason = reason; };
      if (!c) block('لا توجد كارتيلة فعّالة لهذه الخامة بهذا الباركود');
      else if (isNoCommercialCode(g.to.code, [g.to.name]) || !text(g.to.name)) block('لون أو كود ناقص في الملف');
      else if (same(now, g.to) && link && same(link, g.to)) r.state = 'DONE';
      else if (!same(now, g.from)) block(`المكتوب الآن «${show(now)}» وليس «${show(g.from)}»`);
      else if (c.is_target) block('كارتيلة أخرى تُحوَّل إلى هذا اللون');
      p.cartela.push(r);
    }
    const finalCards = cards.map((c) => ({ ...c, final: p.cartela.find((x) => x.id === c.id && x.state !== 'BLOCKED')?.to ?? { name: text(c.name_ar), code: text(c.color_code) } }));

    const nodes = (await db.query(
      `SELECT n.id, n.parent_id, n.name, n.code, n.is_active, n.fabric_stage FROM fabric_categories n WHERE n.company_id=$1 ORDER BY n.created_at, n.id`, [d.companyId])).rows;
    const fits = (n: { fabric_stage: string | null }) => !stage || !n.fabric_stage || n.fabric_stage === stage;
    const kids = (id: string) => nodes.filter((n) => n.parent_id === id && fits(n));
    // المطلوب تفعيله يُقرأ كأنه فعّال، بشرط أن يكون اسم هذه الخامة أو كودها وبمرحلتها
    const isItemNode = (n: any) => fits(n) && (!n.parent_id ? norm(n.name) === norm(p.material)
      : [norm(n.name), norm(n.code)].includes(norm(itemCode)) && nodes.some((x) => x.id === n.parent_id && !x.parent_id && norm(x.name) === norm(p.material) && fits(x)));
    const inactiveIds = new Set(nodes.filter((n) => !n.is_active).map((n) => n.id as string));
    for (const g of it.tree ?? []) if (g.action === 'ACTIVATE') {
      const n = nodes.find((x) => x.id === g.nodeId);
      if (n && isItemNode(n)) n.is_active = true;
    }
    // الفرع الزائد يُقرأ كأنه معطّل: كل ما بعده يُفحص على الفرع الباقي وحده
    const hidden = new Map<string, { nodeIds: string[]; colors: string[]; reason: string | null }>();
    for (const g of it.tree ?? []) if (g.action === 'HIDE_BRANCH') {
      const n = nodes.find((x) => x.id === g.nodeId);
      const l3 = nodes.filter((x) => x.parent_id === g.nodeId), l4 = nodes.filter((x) => l3.some((c) => c.id === x.parent_id));
      const live = [...(n ? [n] : []), ...l3, ...l4].filter((x) => x.is_active);
      const kept = n && nodes.filter((x) => x.id !== n.id && x.is_active && x.parent_id && isItemNode(x));
      const reason = !n || !n.parent_id || !isItemNode(n) || norm(n.name) !== norm(g.name) ? 'العقدة ليست كود هذه الخامة'
        : !kept!.length ? 'لا يوجد فرع آخر لهذا الكود'
          : [...l3, ...l4].some((x) => x.is_active && !fits(x)) || (!n.fabric_stage && kept!.every((x: { fabric_stage: string | null }) => x.fabric_stage)) ? 'الفرع تستعمله مرحلة أخرى (خام/جاهز)' : null;
      hidden.set(g.nodeId, { nodeIds: live.map((x) => x.id), colors: l3.filter((x) => x.is_active).map((x) => text(x.name)), reason });
      if (!reason) for (const x of live) x.is_active = false;
    }
    const codeNodes = nodes.filter((n) => !n.parent_id && n.is_active && norm(n.name) === norm(p.material) && fits(n))
      .flatMap((n) => kids(n.id)).filter((n) => n.is_active && [norm(n.name), norm(n.code)].includes(norm(itemCode)));
    const colorNodes = codeNodes.flatMap((n) => kids(n.id));
    if (codeNodes.length !== 1) p.problems.push(codeNodes.length ? 'كود الخامة مكرر في الشجرة' : 'كود الخامة غير موجود في الشجرة');
    for (const g of it.tree ?? []) {
      const r: TreePlan = { state: 'TODO', action: g.action, color: text(g.action === 'RENAME' ? g.from : g.action === 'ACTIVATE' || g.action === 'HIDE_BRANCH' ? g.name : g.color), from: '', to: '', nodeIds: [], codeNodeId: null, colorNodeId: null, reason: null };
      const block = (reason: string) => { r.state = 'BLOCKED'; r.reason = reason; };
      if (g.action === 'ACTIVATE') {
        const n = nodes.find((x) => x.id === g.nodeId);
        r.nodeIds = [g.nodeId];
        if (!n || !isItemNode(n) || norm(n.name) !== norm(g.name)) block('العقدة ليست اسم هذه الخامة أو كودها');
        else if (!inactiveIds.has(n.id)) r.state = 'DONE';
        else if (!n.parent_id) {
          const others = nodes.filter((x) => x.parent_id === n.id && x.is_active && !codeNodes.includes(x)).map((x) => text(x.name) || text(x.code));
          if (others.length) p.notes.push(`يظهر مع تفعيل «${text(n.name)}» في الشجرة أيضاً: ${others.join('، ')}`);
        }
      } else if (g.action === 'HIDE_BRANCH') {
        const h = hidden.get(g.nodeId)!;
        Object.assign(r, { nodeIds: h.nodeIds, from: h.colors.join('، ') });
        if (h.reason) block(h.reason);
        else if (!h.nodeIds.length) r.state = 'DONE';
      } else if (g.action === 'SET_CODE') {
        const n = nodes.find((x) => x.id === g.codeNodeId), parent = n && colorNodes.find((x) => x.id === n.parent_id);
        Object.assign(r, { from: text(g.from), to: text(g.to), nodeIds: [g.codeNodeId] });
        if (!n || !parent || !n.is_active || !parent.is_active || norm(parent.name) !== norm(g.color)) block('العقدة ليست كوداً فعّالاً لهذا اللون في هذه الخامة');
        else if (norm(n.code) === norm(g.to) && norm(n.name) === norm(g.to)) r.state = 'DONE';
        else if (norm(n.code) !== norm(g.from)) block(`كود الشجرة الآن «${text(n.code) || '—'}» وليس «${text(g.from) || '—'}»`);
      } else if (g.action === 'RENAME') {
        const n = colorNodes.find((x) => x.id === g.colorNodeId);
        Object.assign(r, { from: text(g.from), to: text(g.to), nodeIds: [g.colorNodeId] });
        if (!n || !n.is_active || !text(g.to)) block('العقدة ليست لوناً فعّالاً لهذه الخامة');
        else if (norm(n.name) === norm(g.to)) r.state = 'DONE';
        else if (norm(n.name) !== norm(g.from)) block(`اسم اللون في الشجرة الآن «${text(n.name)}» وليس «${text(g.from)}»`);
        else if (colorNodes.some((x) => x.is_active && norm(x.name) === norm(g.to))) block(`اللون «${text(g.to)}» موجود في الشجرة`);
        else if (nodes.some((x) => x.parent_id === n.id && x.is_active && !fits(x))) block('تحت اللون كود لمرحلة أخرى (خام/جاهز)');
      } else if (g.action === 'DEACTIVATE') {
        const n = colorNodes.find((x) => x.id === g.colorNodeId);
        if (!n || norm(n.name) !== norm(g.color)) block('العقدة ليست لوناً لهذه الخامة');
        else {
          const children = nodes.filter((x) => x.parent_id === n.id && x.is_active);
          r.from = children.map((x) => text(x.code) || text(x.name)).join('، ');
          r.nodeIds = [n, ...children].filter((x) => x.is_active).map((x) => x.id);
          if (children.some((x) => !fits(x))) block('تحت اللون كود لمرحلة أخرى (خام/جاهز)');
          else if (!n.is_active && !children.length) r.state = 'DONE';
        }
      } else {
        r.to = text(g.code);
        const same3 = colorNodes.filter((x) => x.is_active && norm(x.name) === norm(g.color));
        const codes = same3.flatMap((x) => kids(x.id).filter((k) => k.is_active));
        if (codes.some((k) => norm(k.code) === norm(g.code))) r.state = 'DONE';
        else if (codes.length || same3.length > 1) block('اللون موجود في الشجرة بكود آخر');
        else Object.assign(r, { codeNodeId: codeNodes[0]?.id ?? null, colorNodeId: same3[0]?.id ?? null });
      }
      p.tree.push(r);
    }
    // الشجرة بعد التصليح: (لون، كود) لكل عقدة تبقى فعّالة
    const off = new Set(p.tree.flatMap((t) => t.action === 'DEACTIVATE' && t.state !== 'BLOCKED' ? t.nodeIds : []));
    const setTo = new Map(p.tree.flatMap((t) => t.action === 'SET_CODE' && t.state !== 'BLOCKED' ? [[t.nodeIds[0], t.to] as const] : []));
    const renamed = new Map(p.tree.flatMap((t) => t.action === 'RENAME' && t.state !== 'BLOCKED' ? [[t.nodeIds[0], t.to] as const] : []));
    const finalTree: ColorKey[] = [
      ...colorNodes.filter((n) => n.is_active && !off.has(n.id)).flatMap((n) => kids(n.id).filter((k) => k.is_active && !off.has(k.id))
        .map((k) => ({ name: renamed.get(n.id) ?? text(n.name), code: setTo.get(k.id) ?? (text(k.code) || text(k.name)) }))),
      ...p.tree.flatMap((t) => t.action === 'ADD' && t.state === 'TODO' ? [{ name: t.color, code: t.to }] : []),
    ];

    // فحص الحالة النهائية
    const changed = [...p.rolls.map((r) => r.to), ...p.cartela.map((c) => c.to)];
    const keys = [...new Map(changed.map((k) => [keyOf(k), k])).values()];
    const touched = [...keys, ...p.tree.flatMap((t) => t.action === 'SET_CODE' || t.action === 'ADD' ? [{ name: t.color, code: t.to }]
      : t.action === 'RENAME' ? finalTree.filter((k) => norm(k.name) === norm(t.to)) : [])];
    const problem = (m: string) => { if (!p.problems.includes(m)) p.problems.push(m); };
    for (const k of touched) {
      for (const [where, list] of [['الأتواب', finalStock.map((r) => r.final)], ['الكارتيلة', finalCards.map((c) => c.final)], ['الشجرة', finalTree]] as const) {
        const c = clash(k, list);
        if (c) problem(`«${show(k)}» يتعارض مع «${show(c)}» في ${where}`);
      }
      if (!finalTree.some((t) => same(t, k))) problem(`«${show(k)}» غير موجود في الشجرة بعد التصليح`);
    }
    // كل توب أو لون كارتيلة يحمل اسم لون تتغير عقدته يجب أن يبقى (اسمه + كوده) في الشجرة، ومعه الخامات الأخرى التي تقرأ الفرع نفسه
    const siblingIds = (await db.query('SELECT id, name, internal_code, supplier_code, fabric_stage FROM fabric_items WHERE company_id=$1 AND id<>$2 AND lower(btrim(name))=lower(btrim($3))', [d.companyId, it.itemId, head.name])).rows
      .filter((x) => norm(commercialItemCode(x.internal_code, x.supplier_code)) === norm(itemCode) && (!stage || !x.fabric_stage || x.fabric_stage === stage)).map((x) => x.id as string);
    const siblings = p.tree.length && siblingIds.length ? (await db.query(
      `SELECT f.name_ar, f.name_tr, f.color_code, f.supplier_color_code FROM fabric_rolls r JOIN fabric_colors f ON f.id=r.color_id WHERE r.company_id=$1 AND r.item_id = ANY($2::uuid[])
       UNION SELECT c.name_ar, c.name_tr, c.color_code, NULL FROM cartela_label_colors c JOIN cartela_labels l ON l.id=c.cartela_label_id AND l.company_id=c.company_id AND l.lifecycle='active' WHERE c.company_id=$1 AND l.fabric_item_id = ANY($2::uuid[])
       ORDER BY 1,2,3,4`, [d.companyId, siblingIds])).rows.map((x) => ({ name: text(x.name_ar) || text(x.name_tr), code: codeOf(x.color_code, x.supplier_color_code) })) : [];
    const users: Array<[string, ColorKey[]]> = [['أتواب', finalStock.map((r) => r.final)], ['كارتيلة', finalCards.map((c) => c.final)], ['خامة أخرى بنفس الاسم والكود', siblings]];
    for (const t of p.tree) for (const [where, list] of users) {
      const lost = list.find((k) => norm(k.name) === norm(t.color) && norm(k.code) && !finalTree.some((x) => same(x, k)))
        ?? ((t.action === 'DEACTIVATE' || t.action === 'RENAME') && !finalTree.some((x) => norm(x.name) === norm(t.color)) ? list.find((k) => norm(k.name) === norm(t.color)) : undefined);
      if (lost) problem(`تعديل «${t.color}» في الشجرة يترك «${show(lost)}» بلا عقدة: عليه ${where}`);
    }
    // ما كان ظاهراً في الفرع الزائد وعليه أتواب أو كارتيلة يجب أن يكون في الفرع الباقي بنفس الاسم والكود
    for (const h of hidden.values()) if (!h.reason) for (const [where, list] of users) {
      const lost = list.find((k) => h.colors.some((c) => norm(c) === norm(k.name)) && (norm(k.code) ? !finalTree.some((x) => same(x, k)) : !finalTree.some((x) => norm(x.name) === norm(k.name))));
      if (lost) problem(`تعطيل الفرع المكرر يترك «${show(lost)}» بلا عقدة: عليه ${where}`);
    }
    if (p.tree.some((t) => t.action === 'ACTIVATE' && t.state === 'TODO')) for (const [where, list] of users) {
      const wrong = list.find((k) => norm(k.code) && finalTree.some((x) => norm(x.name) === norm(k.name)) && !finalTree.some((x) => same(x, k)));
      if (wrong) problem(`بعد التفعيل «${show(wrong)}» يخالف كود الشجرة: عليه ${where}`);
    }
    for (const c of labelColors) if (c.lifecycle === 'paused') {
      const k = { name: text(c.name_ar), code: text(c.color_code) };
      if (touched.some((t) => clash(t, [k]))) p.notes.push(`كارتيلة متوقفة ${c.serial_no}: «${show(k)}» يخالف الألوان بعد التصليح`);
    }
    // إعادة حفظ فاتورة شراء مؤكدة تعيد لون سطرها القديم إلى التوب
    const movedIds = new Set(p.rolls.flatMap((r) => r.rollIds));
    const invoices = (await db.query(
      `SELECT i.invoice_no FROM purchase_invoices i
        WHERE i.company_id=$1 AND i.document_status<>'VOIDED' AND (i.id = ANY($2::uuid[]) OR EXISTS (SELECT 1 FROM purchase_invoice_lines l WHERE l.invoice_id=i.id AND l.fabric_roll_id = ANY($3::uuid[])))
        ORDER BY 1`, [d.companyId, stock.filter((r) => movedIds.has(r.id) && r.purchase_invoice_id).map((r) => r.purchase_invoice_id), [...movedIds]])).rows;
    if (invoices.length) p.notes.push(`فواتير شراء هذه الأتواب (لا تُعدَّل لأن حفظها يعيد اللون القديم): ${invoices.map((i) => i.invoice_no).join('، ')}`);
    for (const labelId of new Set(finalCards.map((c) => c.cartela_label_id))) {
      const codes = finalCards.filter((c) => c.cartela_label_id === labelId).map((c) => text(c.final.code));
      const dup = codes.find((c, i) => codes.indexOf(c) !== i);
      if (dup) problem(`الكود «${dup}» مكرر داخل الكارتيلة بعد التصليح`);
    }

    // سجل اللون الهدف: الذي عليه أكبر عدد أتواب من الخامة نفسها، وإلا سجل خاص بالخامة يُحدَّد أو يُنشأ عند التنفيذ
    const need = [...p.rolls.filter((r) => r.state === 'TODO').map((r) => r.to), ...p.cartela.filter((c) => c.state === 'TODO').map((c) => c.to)];
    for (const k of new Map(need.map((x) => [keyOf(x), x])).values()) {
      const counts = new Map<string, number>();
      for (const r of stock) if (r.color_id && r.is_active && r.company_id === d.companyId && same(r.key, k)) counts.set(r.color_id, (counts.get(r.color_id) ?? 0) + 1);
      const best = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
      p.targets.push({ name: k.name, code: k.code, colorId: best?.[0] ?? null });
    }
    items.push(p);
  }

  const branches: BranchPlan[] = [];
  if (d.branches?.length) {
    const nodes = (await db.query('SELECT id, parent_id, name, code, is_active FROM fabric_categories WHERE company_id=$1 ORDER BY created_at, id', [d.companyId])).rows;
    const all = (await db.query('SELECT name, internal_code, supplier_code FROM fabric_items WHERE company_id=$1', [d.companyId])).rows;
    for (const b of d.branches) {
      const n = nodes.find((x) => x.id === b.nodeId), root = n && nodes.find((x) => x.id === n.parent_id && !x.parent_id);
      const l3 = nodes.filter((x) => x.parent_id === b.nodeId), l4 = nodes.filter((x) => l3.some((c) => c.id === x.parent_id));
      const r: BranchPlan = { state: 'TODO', label: b.label, nodeIds: [...(n ? [n] : []), ...l3, ...l4].filter((x) => x.is_active).map((x) => x.id), colors: l3.filter((x) => x.is_active).map((x) => text(x.name)), reason: null };
      // الاسم والكود يكفيان: خامة بأي مرحلة أو معطّلة تمنع التعطيل
      const user = root && all.find((i) => norm(i.name) === norm(root.name) && [commercialItemCode(i.internal_code, i.supplier_code), i.internal_code].some((c) => norm(c) && [norm(n.name), norm(n.code)].includes(norm(c))));
      if (!n || !root || norm(b.label) !== norm(`${text(root.name)} / ${text(n.name)}`)) { r.state = 'BLOCKED'; r.reason = 'العقدة ليست كود خامة بهذا الاسم'; }
      else if (user) { r.state = 'BLOCKED'; r.reason = 'توجد خامة بهذا الاسم والكود'; }
      else if (!r.nodeIds.length) r.state = 'DONE';
      branches.push(r);
    }
  }

  const totals: Record<string, number> = { items: items.length };
  const add = (k: string, n: number) => { totals[k] = Math.round(((totals[k] ?? 0) + n) * 1000) / 1000; };
  for (const p of items) {
    for (const r of p.rolls) { add(`rolls.${r.state}`, r.barcodes.length); if (r.state === 'TODO') { add('rolls.meters', r.meters); add('rolls.kg', r.kg); } }
    for (const c of p.cartela) add(`cartela.${c.state}`, 1);
    for (const t of p.tree) add(`tree.${t.action}.${t.state}`, 1);
    add('problems', p.problems.length);
  }
  for (const b of branches) add(`branches.${b.state}`, 1);
  const blocked = branches.filter((b) => b.state === 'BLOCKED').length + items.reduce((n, p) => n + p.problems.length + [...p.rolls, ...p.cartela, ...p.tree].filter((x) => x.state === 'BLOCKED').length, 0);
  const fingerprint = createHash('sha256').update(JSON.stringify({ version: 2, companyId: d.companyId, items, branches })).digest('hex');
  return { companyId: d.companyId, fingerprint, items, branches, totals, blocked };
}

export async function applyColorFixes(client: pg.PoolClient, o: { decisions: Decisions; approval: string; fingerprint: string; userId: string | null }) {
  const d = o.decisions;
  if (o.approval.trim().length < 5) throw new Error('نص موافقة بشير مطلوب (--approval)');
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
  try {
    // لا يُنتظر خلف موظف يحفظ: عند أي تعارض تُلغى العملية كاملة وتُعاد لاحقاً
    await client.query("SET LOCAL lock_timeout = '3s'");
    await client.query("SET LOCAL statement_timeout = '30s'");
    await client.query('LOCK TABLE fabric_categories IN SHARE ROW EXCLUSIVE MODE');
    await client.query('SELECT id FROM cartela_label_colors WHERE company_id=$1 AND barcode_code = ANY($2::text[]) ORDER BY id FOR UPDATE',
      [d.companyId, d.items.flatMap((x) => (x.cartela ?? []).map((c) => c.barcode))]);
    await client.query('SELECT id FROM fabric_rolls WHERE company_id=$1 AND barcode = ANY($2::text[]) ORDER BY id FOR UPDATE',
      [d.companyId, d.items.flatMap((x) => (x.rolls ?? []).flatMap((r) => r.barcodes))]);
    const plan = await planColorFixes(client, d);
    if (plan.fingerprint !== o.fingerprint) throw new Error(`البصمة تغيّرت (الحالية ${plan.fingerprint}) — أعد المعاينة`);
    if (plan.blocked) throw new Error('في الملف بنود موقوفة — لا يُنفَّذ شيء قبل حلها');
    const todo = <T extends { state: State }>(list: T[]) => list.filter((x) => x.state === 'TODO');
    const rollIds = plan.items.flatMap((p) => todo(p.rolls).flatMap((r) => r.rollIds));
    const cardIds = plan.items.flatMap((p) => todo(p.cartela).map((c) => c.id!));
    const nodeIds = [...plan.items.flatMap((p) => todo(p.tree).flatMap((t) => t.nodeIds)), ...todo(plan.branches).flatMap((b) => b.nodeIds)];
    if (!rollIds.length && !cardIds.length && !nodeIds.length && !plan.items.some((p) => todo(p.tree).length)) throw new Error('لا يوجد ما يُصحَّح');
    // اسم سجل اللون الهدف لا يتغير تحتنا
    await client.query('SELECT id FROM fabric_colors WHERE id = ANY($1::uuid[]) ORDER BY id FOR SHARE', [plan.items.flatMap((p) => p.targets.flatMap((t) => t.colorId ? [t.colorId] : []))]);

    const ids = async (table: string) => (await client.query(`SELECT id FROM ${table}`)).rows.map((r) => r.id as string);
    const oldColors = await ids('fabric_colors'), oldNodes = await ids('fabric_categories');
    const hash = async (table: string, minus: string[], where: string, params: unknown[]) => (await client.query(
      `SELECT md5(string_agg((to_jsonb(t)${minus.map((k) => ` - '${k}'`).join('')})::text, '|' ORDER BY t.id)) h FROM ${table} t WHERE ${where}`, params)).rows[0].h as string | null;
    const snapshot = async () => ({
      'توب غير مدرج': await hash('fabric_rolls', [], 'NOT (t.id = ANY($1::uuid[]))', [rollIds]),
      'بيانات توب غير اللون': await hash('fabric_rolls', ['color_id', 'variant_id', 'updated_at'], 't.id = ANY($1::uuid[])', [rollIds]),
      'خامة': await hash('fabric_items', [], 'true', []),
      'سجل لون موجود': await hash('fabric_colors', [], 't.id = ANY($1::uuid[])', [oldColors]),
      'لون كارتيلة غير مدرج': await hash('cartela_label_colors', [], 'NOT (t.id = ANY($1::uuid[]))', [cardIds]),
      'باركود كارتيلة أو بياناتها': await hash('cartela_label_colors', ['name_ar', 'color_code', 'fabric_color_id', 'updated_at'], 't.id = ANY($1::uuid[])', [cardIds]),
      'عقدة شجرة غير مدرجة': await hash('fabric_categories', [], 't.id = ANY($1::uuid[]) AND NOT (t.id = ANY($2::uuid[]))', [oldNodes, nodeIds]),
      'حقل آخر في عقدة شجرة': await hash('fabric_categories', ['name', 'code', 'is_active', 'updated_at'], 't.id = ANY($1::uuid[])', [nodeIds]),
    });
    const before = await snapshot();

    const operations: Array<{ item: string; operationIds: string[] }> = [];
    let createdColors = 0;
    for (const p of plan.items) {
      const rolls = todo(p.rolls), cards = todo(p.cartela), tree = todo(p.tree);
      if (!rolls.length && !cards.length && !tree.length) continue;
      const reason = `تصليح ألوان ${p.material} / ${p.itemCode} — موافقة: ${o.approval.trim()}`;
      const definitionOp = await logOperation(client as never, d.companyId, 'EDIT_COLOR', `fix-colors:${p.itemId}:${randomUUID()}`, reason, o.userId);
      const createdColorIds: string[] = [], createdCategoryIds: string[] = [], group: string[] = [];

      for (const t of tree) {
        if (t.action === 'ADD') {
          const add = async (parentId: string, name: string, code: string) => {
            const stage = await stageForNewNode(client as never, d.companyId, parentId, null);
            const id = (await client.query('INSERT INTO fabric_categories(company_id,parent_id,code,name,fabric_stage) VALUES ($1,$2,$3,$4,$5) RETURNING id', [d.companyId, parentId, code, name, stage])).rows[0].id as string;
            createdCategoryIds.push(id);
            return id;
          };
          await add(t.colorNodeId ?? await add(t.codeNodeId!, t.color, ''), t.to, t.to);
          continue;
        }
        const rows = (await client.query('SELECT id, name, code FROM fabric_categories WHERE company_id=$1 AND id = ANY($2::uuid[])', [d.companyId, t.nodeIds])).rows;
        for (const n of rows) {
          const [was, now, set, params] = t.action === 'SET_CODE' ? [{ name: n.name, code: n.code }, { name: t.to, code: t.to }, 'name=$3, code=$3', [t.to]]
            : t.action === 'RENAME' ? [{ name: n.name }, { name: t.to }, 'name=$3', [t.to]]
              : t.action === 'ACTIVATE' ? [{ is_active: false }, { is_active: true }, 'is_active=true', []]
                : [{ is_active: true }, { is_active: false }, 'is_active=false', []];
          await client.query(`UPDATE fabric_categories SET ${set}, updated_at=now() WHERE id=$1 AND company_id=$2`, [n.id, d.companyId, ...params]);
          await logChange(client as never, definitionOp, 'category', n.id, was, now);
        }
      }

      const colorIds = new Map<string, string>();
      for (const t of p.targets) {
        let id = t.colorId;
        if (!id) {
          const r = await resolveIsolatedColorForItem(client as never, { companyId: d.companyId, itemId: p.itemId, nameAr: t.name, colorCode: t.code, reactivateInactive: false, throwOnInactive: true });
          id = r.id!; if (r.created) { createdColors += 1; createdColorIds.push(id); }
        }
        colorIds.set(keyOf(t), id);
      }
      for (const r of rolls) {
        const res = await applyRelink(client as never, { companyId: d.companyId, userId: o.userId, rollIds: r.rollIds, targetItemId: p.itemId, targetColorId: colorIds.get(keyOf(r.to))!, reason: `${reason} — ${show(r.from)} ← ${show(r.to)}`, requestKey: `fix-colors-rolls:${randomUUID()}` });
        group.unshift(res.operationId);                                  // التراجع بعكس التنفيذ: من أنشأ اللون يُتراجَع بعد من استعمله
      }
      const cartelaChanges: unknown[] = [];
      await withScopedBulkGuard(client as never, async () => {
        const recoded = cards.filter((c) => norm(c.from.code) !== norm(c.to.code));
        // تبديل الأكواد داخل الكارتيلة الواحدة يمر بقيمة مؤقتة لأن الكود فريد داخلها
        if (recoded.some((c) => recoded.some((x) => x !== c && norm(x.from.code) === norm(c.to.code)))) {
          for (const c of recoded) await client.query('UPDATE cartela_label_colors SET color_code=$3 WHERE id=$1 AND company_id=$2', [c.id, d.companyId, `__FIX_${randomUUID().slice(0, 12)}__`]);
        }
        for (const c of cards) {
          const to = colorIds.get(keyOf(c.to))!;
          await client.query('UPDATE cartela_label_colors SET name_ar=$3, color_code=$4, fabric_color_id=$5, updated_at=now() WHERE id=$1 AND company_id=$2', [c.id, d.companyId, c.to.name, c.to.code, to]);
          cartelaChanges.push({ id: c.id, before: { name_ar: c.before.name, color_code: c.before.code, fabric_color_id: c.linkId }, after: { name_ar: c.to.name, color_code: c.to.code, fabric_color_id: to } });
        }
      });
      // التعريفات تُتراجَع أخيراً: الأتواب ترجع أولاً فيتحرر سجل اللون الجديد
      group.push(definitionOp);
      await client.query('UPDATE taxonomy_operations SET summary=$2::jsonb WHERE id=$1', [definitionOp, JSON.stringify({
        ...(cartelaChanges.length ? { cartelaChanges } : {}), ...(createdColorIds.length ? { createdColorIds } : {}), ...(createdCategoryIds.length ? { createdCategoryIds } : {}),
      })]);
      if (group.length > 1) await client.query('UPDATE taxonomy_operations SET summary=COALESCE(summary,\'{}\'::jsonb) || $1::jsonb WHERE id = ANY($2::uuid[])', [JSON.stringify({ treeEditGroup: group }), group]);
      operations.push({ item: `${p.material} / ${p.itemCode}`, operationIds: group });
    }

    for (const b of todo(plan.branches)) {
      const op = await logOperation(client as never, d.companyId, 'EDIT_COLOR', `fix-colors-branch:${randomUUID()}`, `تعطيل فرع بلا خامة ${b.label} — موافقة: ${o.approval.trim()}`, o.userId);
      await client.query('UPDATE fabric_categories SET is_active=false, updated_at=now() WHERE company_id=$1 AND id = ANY($2::uuid[])', [d.companyId, b.nodeIds]);
      for (const id of b.nodeIds) await logChange(client as never, op, 'category', id, { is_active: true }, { is_active: false });
      operations.push({ item: b.label, operationIds: [op] });
    }

    const after = await snapshot();
    for (const k of Object.keys(before) as Array<keyof typeof before>) if (before[k] !== after[k]) throw new Error(`تحقق فشل: تغيّر ${k}`);
    const again = await planColorFixes(client, d);
    const left = [...again.items.flatMap((p) => [...p.rolls, ...p.cartela, ...p.tree]), ...again.branches].filter((x) => x.state !== 'DONE').length;
    if (left || again.blocked) throw new Error(`تحقق فشل: بقي ${left} بند غير مصحَّح: ${again.items.flatMap((p) => p.problems).join('؛ ')}`);

    await client.query('COMMIT');
    return { fingerprint: plan.fingerprint, rolls: rollIds.length, cartelaColors: cardIds.length, createdColors, totalsBefore: plan.totals, totalsAfter: again.totals, quantitiesUnchanged: true, operations };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  }
}

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };

async function main() {
  const url = process.env.DATABASE_URL, file = arg('file');
  if (!url) throw new Error('DATABASE_URL مطلوب');
  if (!file) throw new Error('--file مطلوب');
  const decisions = JSON.parse(await readFile(file, 'utf8')) as Decisions;
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  const client = await pool.connect();
  try {
    if (process.argv.includes('--apply')) {
      const result = await applyColorFixes(client, { decisions, approval: arg('approval') ?? '', fingerprint: arg('fingerprint') ?? '', userId: arg('user-id') ?? null });
      // توب حفظه موظف بالكود القديم أثناء التنفيذ لا يُرى داخله: تكشفه معاينة بعد الحفظ
      const after = await planColorFixes(client, decisions);
      const left = after.items.filter((p) => p.problems.length || [...p.rolls, ...p.cartela, ...p.tree].some((x) => x.state !== 'DONE'))
        .map((p) => ({ item: `${p.material} / ${p.itemCode}`, problems: p.problems, entries: [...p.rolls, ...p.cartela, ...p.tree].filter((x) => x.state !== 'DONE') }));
      console.log(JSON.stringify({ mode: 'apply', ...result, checkedAfterCommit: { totals: after.totals, clean: !left.length && after.branches.every((b) => b.state === 'DONE'), left } }, null, 2));
      return;
    }
    await client.query('BEGIN READ ONLY');
    try { console.log(JSON.stringify({ mode: 'preview', ...(await planColorFixes(client, decisions)) }, null, 2)); }
    finally { await client.query('ROLLBACK'); }
  } finally { client.release(); await pool.end(); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
}
