import type { Pool, PoolClient } from 'pg';
import { commercialItemCode } from '../utils/commercialItemCode.js';

type Db = Pick<Pool | PoolClient, 'query'>;
export type Stage = 'RAW' | 'FINISHED';
export interface StageNode { id: string; parent_id: string | null; code: string; name: string; is_active: boolean; fabric_stage?: string | null }

const norm = (v: unknown) => String(v ?? '').normalize('NFKC').trim().toLowerCase();
const RAW_SUFFIX = /-RAW\d*$/i;

/**
 * مرحلة كل عقدة في شجرة التصنيفات (خام/جاهز) بالفصل التعريفي، لا بوجود أتواب أو رصيد:
 *  1) الوسم الصريح fabric_stage على العقدة؛ 2) وإلا ترث من أصلها؛
 *  3) مستوى كود الدسان القديم غير الموسوم: لاحقة -RAW ⇒ خام؛ وإلا من تعريف الخامات (fabric_items.fabric_stage بالاسم والكود التجاري)،
 *     والعقدة العادية بجانب شقيقتها -RAW ⇒ جاهز. غير المحسوم ⇒ null (مشترك قديم يظهر بالمرحلتين حتى يوسَم).
 * الجذر (اسم الخامة) مشترك بين المرحلتين ما لم يُوسَم.
 */
export async function resolveNodeStages(db: Db, companyId: string, nodes: StageNode[]): Promise<Map<string, Stage | null>> {
  const items = (await db.query<{ name: string; internal_code: string | null; supplier_code: string | null; fabric_stage: string | null }>(
    `SELECT name, internal_code, supplier_code, fabric_stage FROM fabric_items WHERE company_id=$1`, [companyId])).rows;
  const itemStages = new Map<string, Set<string>>();
  for (const it of items) {
    const k = `${norm(it.name)}|${norm(commercialItemCode(it.internal_code, it.supplier_code))}`;
    if (!itemStages.has(k)) itemStages.set(k, new Set());
    itemStages.get(k)!.add(it.fabric_stage ?? 'NULL');
  }
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const kids = new Map<string | null, StageNode[]>();
  for (const n of nodes) {
    const k = n.parent_id && byId.has(n.parent_id) ? n.parent_id : null;
    if (!kids.has(k)) kids.set(k, []);
    kids.get(k)!.push(n);
  }
  const out = new Map<string, Stage | null>();
  const tag = (n: StageNode): Stage | null => (n.fabric_stage === 'RAW' || n.fabric_stage === 'FINISHED' ? n.fabric_stage : null);
  const visit = (n: StageNode, parent: Stage | null, depth: number, root?: StageNode) => {
    let st = tag(n) ?? parent;
    if (!tag(n) && depth === 1 && root) {
      const label = String(n.code || n.name || '');
      const base = label.replace(RAW_SUFFIX, '');
      if (RAW_SUFFIX.test(label) || RAW_SUFFIX.test(String(n.name ?? ''))) st = 'RAW';
      else {
        const set = itemStages.get(`${norm(root.name)}|${norm(base)}`);
        const hasRawSibling = (kids.get(root.id) ?? []).some((s) => s.id !== n.id && RAW_SUFFIX.test(String(s.name)) && norm(String(s.name).replace(RAW_SUFFIX, '')) === norm(base));
        if (set) {
          if ([...set].every((x) => x === 'RAW')) st = 'RAW';
          else if (set.has('FINISHED') || hasRawSibling) st = 'FINISHED';
        } else if (hasRawSibling) st = 'FINISHED';
      }
    }
    out.set(n.id, st);
    for (const c of kids.get(n.id) ?? []) visit(c, st, depth + 1, depth === 0 ? n : root);
  };
  for (const r of kids.get(null) ?? []) visit(r, tag(r), 0);
  return out;
}

/** العقد الظاهرة لمرحلة محددة: مرحلتها = المطلوبة (أو مشتركة قديمة)، والجذر بلا أبناء ظاهرين يُخفى. */
export function visibleIdsForStage(nodes: StageNode[], stages: Map<string, Stage | null>, stage: Stage): Set<string> {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const kids = new Map<string, StageNode[]>();
  for (const n of nodes) {
    if (n.parent_id && byId.has(n.parent_id)) {
      if (!kids.has(n.parent_id)) kids.set(n.parent_id, []);
      kids.get(n.parent_id)!.push(n);
    }
  }
  const ok = new Set<string>();
  const walk = (n: StageNode): boolean => {
    const st = stages.get(n.id) ?? null;
    if (st !== null && st !== stage) return false;
    const ch = kids.get(n.id) ?? [];
    let any = false;
    for (const c of ch) if (walk(c)) any = true;
    if (ch.length && !any && !n.parent_id) return false; // جذر كل أبنائه في المرحلة الأخرى
    ok.add(n.id);
    return true;
  };
  for (const n of nodes) if (!n.parent_id || !byId.has(n.parent_id)) walk(n);
  return ok;
}

/** مرحلة التصنيف الجديد: الصريحة المطلوبة، وإلا مرحلة الأصل (الموسومة أو المستنتجة). */
export async function stageForNewNode(db: Db, companyId: string, parentId: string | null, requested: Stage | null): Promise<Stage | null> {
  if (!parentId) return requested;
  const all = (await db.query<StageNode>(`SELECT id,parent_id,code,name,is_active,fabric_stage FROM fabric_categories WHERE company_id=$1`, [companyId])).rows;
  const st = await resolveNodeStages(db, companyId, all);
  return st.get(parentId) ?? requested;
}

/**
 * أول عقدة بالاسم نفسه تحت الأب وتصلح لمرحلة الإدخال (مرحلتها = المطلوبة أو غير محسومة)؛ لا تُعاد عقدة المرحلة الأخرى.
 * بلا مرحلة مطلوبة يُعاد أول تطابق (السلوك القديم).
 */
export async function findNodeForStage(db: Db, companyId: string, parentId: string | null, name: string, stage: Stage | null): Promise<string | null> {
  const cands = (await db.query<{ id: string }>(
    `SELECT id FROM fabric_categories WHERE company_id=$1 AND parent_id IS NOT DISTINCT FROM $2 AND lower(btrim(name))=lower(btrim($3)) ORDER BY created_at`,
    [companyId, parentId, name])).rows;
  if (!cands.length) return null;
  if (!stage || !parentId) return cands[0]!.id;
  const all = (await db.query<StageNode>(`SELECT id,parent_id,code,name,is_active,fabric_stage FROM fabric_categories WHERE company_id=$1`, [companyId])).rows;
  const st = await resolveNodeStages(db, companyId, all);
  const hit = cands.find((c) => { const s = st.get(c.id) ?? null; return s === null || s === stage; });
  return hit?.id ?? null;
}
