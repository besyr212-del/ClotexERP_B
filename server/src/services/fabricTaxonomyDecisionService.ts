/**
 * قرارات تعارض الألوان داخل الخامة: مجموعة = (خامة + ألوان متعارضة). قرار واحد يوحّد كل أتواب المجموعة
 * على لون واحد (اسم + كود). إعادة ربط فقط، بمعاينة وسجل وتراجع (عبر applyRelink).
 */
import { itemStageFilter } from './fabricTaxonomyAuditService.js';
import { applyRelink } from './fabricTaxonomyService.js';
import { normCode, normText } from './fabricImportAuditCore.js';
import { findColorConflictForItem } from '../utils/classificationConflict.js';
import { commercialColorCode } from '../utils/colorIdentity.js';
import { compareColorCodes, compareColorNames } from '../utils/colorCodeSort.js';

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };
const err = (message: string, code = 'VALIDATION') => Object.assign(new Error(message), { code });

export interface ConflictOption { colorId: string; name: string; code: string; rolls: number; meters: number; kg: number; sourceRolls: number }
export interface ConflictGroup {
  id: string; kind: 'COLOR_MULTI_CODES' | 'CODE_MULTI_COLORS'; itemId: string; itemName: string; itemCode: string; label: string;
  options: ConflictOption[]; totalRolls: number; totalMeters: number;
}

export interface ConflictFilters { q?: string; kind?: ConflictGroup['kind'] | null; warehouseId?: string | null; sort?: 'rolls' | 'quantity' | null }

export async function listConflictGroups(companyId: string, db: Db, stage: 'RAW' | 'FINISHED' | null = null, filters: ConflictFilters = {}): Promise<ConflictGroup[]> {
  let out = await listConflictGroupsRaw(companyId, db, stage);
  if (filters.kind) out = out.filter((g) => g.kind === filters.kind);
  const q = (filters.q ?? '').trim();
  if (q) {
    const nq = normText(q);
    const hit = new Set((await db.query(
      `SELECT DISTINCT item_id FROM fabric_rolls WHERE company_id=$1 AND upper(btrim(barcode)) LIKE '%'||upper(btrim($2))||'%' LIMIT 500`, [companyId, q])).rows.map((x) => x.item_id as string));
    out = out.filter((g) => hit.has(g.itemId) || normText(g.itemName).includes(nq) || normText(g.itemCode).includes(nq)
      || g.options.some((o) => normText(o.name).includes(nq) || normCode(o.code).includes(normCode(q))));
  }
  if (filters.warehouseId) {
    const inWh = new Set((await db.query(`SELECT DISTINCT item_id FROM fabric_rolls WHERE company_id=$1 AND warehouse_id=$2 AND status<>'INACTIVE'`, [companyId, filters.warehouseId])).rows.map((x) => x.item_id as string));
    out = out.filter((g) => inWh.has(g.itemId));
  }
  if (filters.sort === 'quantity') out = [...out].sort((a, b) => b.totalMeters - a.totalMeters);
  return out;
}

async function listConflictGroupsRaw(companyId: string, db: Db, stage: 'RAW' | 'FINISHED' | null): Promise<ConflictGroup[]> {
  const r = await db.query(
    `SELECT i.id AS item_id, i.name AS item_name, COALESCE(NULLIF(i.supplier_code,''), CASE WHEN i.internal_code ~* '^(IMP|AUTO)-' THEN '' ELSE i.internal_code END) AS item_code,
            c.id AS color_id, COALESCE(NULLIF(c.name_ar,''), c.name_tr, '') AS cname, COALESCE(NULLIF(c.color_code,''), c.supplier_color_code, '') AS ccode,
            count(*)::int AS rolls, COALESCE(sum(CASE WHEN r.entry_basis='WEIGHT' THEN 0 ELSE r.length_m END),0)::float AS meters, COALESCE(sum(CASE WHEN r.entry_basis='WEIGHT' THEN r.length_m ELSE 0 END),0)::float AS kg
       FROM fabric_rolls r JOIN fabric_items i ON i.id=r.item_id JOIN fabric_colors c ON c.id=r.color_id
      WHERE r.company_id=$1 AND r.status<>'INACTIVE' AND ${itemStageFilter('i', 2)}
      GROUP BY i.id, c.id`, [companyId, stage]);
  const byItem = new Map<string, any[]>();
  for (const x of r.rows) { if (!byItem.has(x.item_id)) byItem.set(x.item_id, []); byItem.get(x.item_id)!.push(x); }
  const out: ConflictGroup[] = [];
  const mk = (kind: ConflictGroup['kind'], rows: any[], label: string): ConflictGroup => {
    const ids = rows.map((x) => x.color_id).sort().join(',');
    const options = rows.map((x) => ({ colorId: x.color_id, name: x.cname, code: commercialColorCode(x.ccode, x.cname), rolls: x.rolls, meters: x.meters, kg: x.kg, sourceRolls: 0 }))
      .sort((a, b) => compareColorCodes(a.code, b.code, 'asc') || compareColorNames(a.name, b.name));
    return { id: `${kind}:${rows[0].item_id}:${ids}`, kind, itemId: rows[0].item_id, itemName: rows[0].item_name, itemCode: rows[0].item_code, label,
      options, totalRolls: options.reduce((s, o) => s + o.rolls, 0), totalMeters: options.reduce((s, o) => s + o.meters, 0) };
  };
  for (const rows of byItem.values()) {
    const names = new Map<string, any[]>(), codes = new Map<string, any[]>();
    for (const x of rows) {
      x.ccode = commercialColorCode(x.ccode, x.cname); // الاسم المنسوخ كوداً/0 = بلا كود (لا يُعدّ كوداً تجارياً)
      const n = normText(x.cname), k = normCode(x.ccode);
      if (n) (names.get(n) ?? names.set(n, []).get(n)!).push(x);
      if (k) (codes.get(k) ?? codes.set(k, []).get(k)!).push(x);
    }
    for (const [n, g] of names) if (new Set(g.map((x) => normCode(x.ccode))).size > 1) { const sortedCodes = [...g].sort((a, b) => compareColorCodes(a.ccode, b.ccode, 'asc')); out.push(mk('COLOR_MULTI_CODES', sortedCodes, `اللون «${g[0].cname}» بأكواد: ${sortedCodes.map((x) => x.ccode || 'بلا كود').join(' / ')}`)); }
    for (const [k, g] of codes) if (new Set(g.map((x) => normText(x.cname))).size > 1) out.push(mk('CODE_MULTI_COLORS', g, `الكود «${g[0].ccode}» لألوان: ${g.map((x) => x.cname).join(' / ')}`));
  }
  // إدراج عدد الأتواب التي يقول مصدر الاستيراد إن هذا الخيار صحيح لها (معلومة مساعدة للقرار)
  const src = await db.query(
    `SELECT r.item_id, r.color_id, count(*)::int n FROM purchase_import_rows pr JOIN fabric_rolls r ON r.id=pr.created_roll_id
      WHERE pr.company_id=$1 AND r.company_id=$1 AND pr.raw_data ? 'colorName'
        AND lower(trim(pr.raw_data->>'colorName')) IN (SELECT lower(trim(COALESCE(NULLIF(c.name_ar,''), c.name_tr))) FROM fabric_colors c WHERE c.id=r.color_id)
        AND lower(trim(COALESCE(pr.raw_data->>'colorCode',''))) IN (SELECT lower(trim(COALESCE(NULLIF(c.color_code,''), c.supplier_color_code,''))) FROM fabric_colors c WHERE c.id=r.color_id)
      GROUP BY 1,2`, [companyId]);
  const sm = new Map(src.rows.map((x) => [`${x.item_id}:${x.color_id}`, x.n as number]));
  for (const g of out) for (const o of g.options) o.sourceRolls = sm.get(`${g.itemId}:${o.colorId}`) ?? 0;
  // دمج المجموعات المتطابقة الخيارات (نفس الألوان تظهر بنوعي التعارض)
  const seen = new Set<string>();
  return out.filter((g) => { const k = g.itemId + g.options.map((o) => o.colorId).sort().join(','); if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((a, b) => b.totalRolls - a.totalRolls);
}

export type DecisionTarget = { colorId: string } | { name: string; code: string };

async function resolveTarget(c: Db, companyId: string, groupColorIds: string[], t: DecisionTarget) {
  if ('colorId' in t) {
    if (!groupColorIds.includes(t.colorId)) throw err('اللون المختار ليس ضمن المجموعة');
    const r = await c.query(`SELECT id, COALESCE(NULLIF(name_ar,''), name_tr) AS name, COALESCE(NULLIF(color_code,''), supplier_color_code) AS code FROM fabric_colors WHERE id=$1`, [t.colorId]);
    return { id: t.colorId, name: r.rows[0].name as string, code: (r.rows[0].code ?? '') as string, create: false };
  }
  const name = t.name.trim(), code = t.code.trim();
  if (!name || !code) throw err('اسم اللون وكوده مطلوبان');
  const f = await c.query(
    `SELECT id FROM fabric_colors WHERE (company_id=$1 OR company_id IS NULL) AND is_active=true
       AND (lower(trim(coalesce(name_ar,'')))=lower(trim($2)) OR lower(trim(coalesce(name_tr,'')))=lower(trim($2)))
       AND lower(trim(coalesce(color_code,'')))=lower(trim($3)) LIMIT 1`, [companyId, name, code]);
  return { id: (f.rows[0]?.id ?? null) as string | null, name, code, create: !f.rows[0] };
}

async function groupRolls(c: Db, companyId: string, itemId: string, colorIds: string[]) {
  return (await c.query(`SELECT id, length_m, entry_basis FROM fabric_rolls WHERE company_id=$1 AND item_id=$2 AND color_id = ANY($3::uuid[]) AND status<>'INACTIVE'`, [companyId, itemId, colorIds])).rows;
}

export async function previewDecision(c: Db, input: { companyId: string; itemId: string; colorIds: string[]; target: DecisionTarget }) {
  const rolls = await groupRolls(c, input.companyId, input.itemId, input.colorIds);
  if (!rolls.length) throw err('لا أتواب في هذه المجموعة', 'NOT_FOUND');
  const t = await resolveTarget(c, input.companyId, input.colorIds, input.target);
  const conflict = await findColorConflictForItem(c as never, input.companyId, input.itemId, t.name, t.code, rolls.map((r) => r.id));
  const already = t.id ? (await c.query(`SELECT count(*)::int n FROM fabric_rolls WHERE company_id=$1 AND item_id=$2 AND color_id=$3 AND id = ANY($4::uuid[])`, [input.companyId, input.itemId, t.id, rolls.map((r) => r.id)])).rows[0].n : 0;
  return { target: { name: t.name, code: t.code, willCreate: t.create }, rolls: rolls.length - already, alreadyOnTarget: already,
    meters: rolls.reduce((s, r) => s + (r.entry_basis === 'WEIGHT' ? 0 : Number(r.length_m || 0)), 0), kg: rolls.reduce((s, r) => s + (r.entry_basis === 'WEIGHT' ? Number(r.length_m || 0) : 0), 0), conflict };
}

export async function applyDecision(c: Db, input: { companyId: string; userId: string | null; itemId: string; colorIds: string[]; target: DecisionTarget; reason: string; requestKey: string }) {
  const rolls = await groupRolls(c, input.companyId, input.itemId, input.colorIds);
  if (!rolls.length) throw err('لا أتواب في هذه المجموعة', 'NOT_FOUND');
  const t = await resolveTarget(c, input.companyId, input.colorIds, input.target);
  const conflict = await findColorConflictForItem(c as never, input.companyId, input.itemId, t.name, t.code, rolls.map((r) => r.id));
  if (conflict) throw err(conflict, 'CONFLICT');
  let colorId = t.id;
  if (!colorId) {
    colorId = (await c.query(`INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES ($1,$2,'',$3,true) RETURNING id`, [input.companyId, t.name, t.code])).rows[0].id;
  }
  return applyRelink(c as never, { companyId: input.companyId, userId: input.userId, rollIds: rolls.map((r) => r.id), targetItemId: input.itemId, targetColorId: colorId,
    reason: input.reason, requestKey: input.requestKey, opType: 'DECISION_COLOR' });
}
