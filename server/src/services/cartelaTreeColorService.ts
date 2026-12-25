import type { PoolClient } from 'pg';
import { operationalNodeSql } from '../utils/operationalNodeSql.js';
import { commercialItemCodeSql } from '../utils/commercialItemCode.js';
import { allocateNextColorNo, allocateUniqueColorBarcode, normalizeColorCode, validateColorCode } from './cartelaColorService.js';
import { resolveFabricClassificationWithClient } from './fabricClassificationService.js';
import { checkCategoryNode } from './fabricCategoryGuard.js';
import { stageForNewNode } from './fabricCategoryStage.js';
import { insertAuditLog } from './auditLogService.js';
import { compareColorCodes, compareColorNames } from '../utils/colorCodeSort.js';

type Db = Pick<PoolClient, 'query'>;

/**
 * المرحلة 2 (كارتيلات): مصدر واحد لاقتراح وإضافة الألوان الفرعية.
 *  - شجرة التصنيفات (fabric_categories) = تعريف اللون وكوده وفعاليته. المخزون = الكميات فقط.
 *  - الكارتيلة المرتبطة: هوية الخامة من الصنف المرتبط. الخارجية غير المرتبطة: مطابقة دقيقة (اسم الخامة + كود الدسان) مع الشجرة.
 *  - لا يُنشأ مخزون ولا أتواب ولا حركات: فقط (إن لزم) صنف/لون رئيسي للتعريف عبر resolveFabricClassification.
 */

export type TreeColorCandidate = {
  /** معرّف عقدة اللون (المستوى 3) في الشجرة */
  categoryId: string;
  codeCategoryId: string;
  colorName: string;
  colorCode: string;
  source: 'STOCK' | 'TREE';
  stockRolls: number;
  stockMeters: number;
};

export type TreeColorBlocked = { categoryId: string; colorName: string; reason: 'NO_CODE' | 'MULTIPLE_CODES' | 'INVALID_CODE'; codes: string[] };

/** لون بالمخزون (اسم+كود) غير معرّف بالشجرة تحت هذه الخامة+الدسان: للمراجعة (إضافته للشجرة والكارتيلة أو تصحيح ارتباطه). */
export type StockUnmappedColor = {
  colorName: string; colorCode: string; stockRolls: number; stockMeters: number;
  reason: 'CODE_DIFFERS' | 'NAME_DIFFERS' | 'NOT_IN_TREE';
  /** أكواد الشجرة لنفس اسم اللون (CODE_DIFFERS) */ treeCodes: string[];
  /** أسماء الشجرة لنفس الكود (NAME_DIFFERS) */ treeNames: string[];
};

export type TreeColorSuggestions = {
  cartelaId: string;
  linked: boolean;
  /** هل للكارتيلة هوية خامة+دسان مطابقة تماماً لعقد بالشجرة */
  treeMatched: boolean;
  material: string;
  dsan: string;
  level1Id: string | null;
  level2Id: string | null;
  candidates: TreeColorCandidate[];
  blocked: TreeColorBlocked[];
  /** ألوان بالمخزون غير معرّفة بالشجرة (للمراجعة) — لا تُضاف تلقائياً. */
  stockUnmapped: StockUnmappedColor[];
  alreadyAdded: number;
  /** كارتيلة خارجية مستقلة بحتة: لا اقتراحات ولا ربط ولا تأثر بالشجرة إلا بتحويل صريح. */
  standalone: boolean;
  ambiguousItems?: Array<{ id: string; name: string; code: string; stage: string | null; rolls: number }>;
  /** أكثر من تصنيف محتمل (خامة+دسان): لا ربط ولا اقتراح تلقائي — يجب تحديد التصنيف الصحيح (level2Id). */
  /** كارتيلة مرتبطة بصنف كود دسانه يخالف كود الدسان المحفوظ بالكارتيلة: لا اقتراح ألوان (تفادي ألوان دسان آخر). */
  identityMismatch: string | null;
  ambiguousMatches: { level1Id: string; level2Id: string; material: string; dsan: string; stage: string | null }[];
};

export class TreeColorError extends Error {
  constructor(message: string, public code: 'NOT_FOUND' | 'VALIDATION' | 'CONFLICT') { super(message); }
}


type CartelaRow = { id: string; art_code: string; design_no: string; serial_no: string; external_kind: string | null; fabric_item_id: string | null; item_name: string | null; item_code: string | null; item_stage: string | null };

async function loadCartela(db: Db, companyId: string, cartelaId: string, lock = false): Promise<CartelaRow> {
  const r = await db.query(
    `SELECT cl.id, cl.art_code, cl.design_no, cl.serial_no, cl.external_kind, cl.fabric_item_id, fi.name AS item_name, ${commercialItemCodeSql('fi')} AS item_code, fi.fabric_stage AS item_stage
       FROM cartela_labels cl LEFT JOIN fabric_items fi ON fi.id = cl.fabric_item_id AND fi.company_id = cl.company_id
      WHERE cl.id = $1 AND cl.company_id = $2${lock ? ' FOR UPDATE OF cl' : ''}`, [cartelaId, companyId]);
  if (!r.rows.length) throw new TreeColorError('الكارتيلة غير موجودة', 'NOT_FOUND');
  return r.rows[0] as CartelaRow;
}

/** هوية الخامة والدسان: المرتبطة من صنفها، وغير المرتبطة من بياناتها التجارية المحفوظة (مطابقة دقيقة معاً). */
function identityOf(c: CartelaRow): { material: string; dsan: string } {
  if (c.fabric_item_id) return { material: String(c.item_name ?? '').trim(), dsan: String(c.item_code ?? '').trim() };
  const art = String(c.art_code ?? '').trim(); const design = String(c.design_no ?? '').trim();
  return design ? { material: art, dsan: design } : { material: '', dsan: art };
}

type TreeMatch = { hit: { l1: string; l2: string } | null; ambiguous: TreeColorSuggestions['ambiguousMatches'] };

async function matchTreeNodes(db: Db, companyId: string, material: string, dsan: string, chosenLevel2Id?: string | null): Promise<TreeMatch> {
  if (!dsan) return { hit: null, ambiguous: [] };
  const r = await db.query(
    `SELECT c1.id AS l1, c2.id AS l2, c1.name AS l1name, c2.code AS l2code, COALESCE(c2.fabric_stage, c1.fabric_stage) AS stage
       FROM fabric_categories c2
       JOIN fabric_categories c1 ON c1.id = c2.parent_id AND c1.company_id = c2.company_id AND c1.parent_id IS NULL
      WHERE c2.company_id = $1 AND lower(btrim(c2.code)) = lower($2)
        AND ($3 = '' OR lower(btrim(c1.name)) = lower($3))
        AND (c1.is_active AND c1.name !~* '^(IMP|AUTO)-') AND (c2.is_active AND c2.code !~* '^(IMP|AUTO)-')
        -- الكارتيلة للجاهز: تصنيفات الخام (وسم/اسم -RAW) خارج المطابقة
        AND COALESCE(c2.fabric_stage, c1.fabric_stage) IS DISTINCT FROM 'RAW' AND c1.name !~* '-RAW$'
      ORDER BY c2.created_at LIMIT 20`, [companyId, dsan, material]);
  if (!r.rows.length) return { hit: null, ambiguous: [] };
  const all = r.rows.map((x) => ({ level1Id: x.l1 as string, level2Id: x.l2 as string, material: String(x.l1name ?? ''), dsan: String(x.l2code ?? ''), stage: (x.stage as string | null) ?? null }));
  if (chosenLevel2Id) {
    const pick = all.find((x) => x.level2Id === chosenLevel2Id);
    return pick ? { hit: { l1: pick.level1Id, l2: pick.level2Id }, ambiguous: [] } : { hit: null, ambiguous: all };
  }
  // أكثر من تطابق ⇒ لا اختيار تلقائي: تُعرض الاحتمالات ويحدّد المستخدم
  if (all.length > 1) return { hit: null, ambiguous: all };
  return { hit: { l1: all[0].level1Id, l2: all[0].level2Id }, ambiguous: [] };
}

export async function computeTreeColorSuggestions(db: Db, companyId: string, cartelaId: string, cartela?: CartelaRow, chosenLevel2Id?: string | null, chosenItemId?: string | null): Promise<TreeColorSuggestions> {
  const c = cartela ?? await loadCartela(db, companyId, cartelaId);
  const { material, dsan } = identityOf(c);
  const base: TreeColorSuggestions = { cartelaId, linked: !!c.fabric_item_id, treeMatched: false, material, dsan, level1Id: null, level2Id: null, candidates: [], blocked: [], stockUnmapped: [], alreadyAdded: 0, standalone: !c.fabric_item_id && c.external_kind === 'STANDALONE', ambiguousMatches: [], identityMismatch: null };
  if (base.standalone) return base;
  const own = String(c.design_no ?? '').trim();
  if (c.fabric_item_id && own && dsan && own.toLowerCase() !== dsan.toLowerCase()) {
    base.identityMismatch = `كود الدسان بالكارتيلة (${own}) لا يطابق كود دسان الصنف المرتبط (${dsan}) — لا تُقترح ألوان حتى يُصحَّح الربط`;
    return base;
  }
  const m = await matchTreeNodes(db, companyId, material, dsan, chosenLevel2Id);
  base.ambiguousMatches = m.ambiguous;
  const hit = m.hit;
  if (!hit) return base;
  base.treeMatched = true; base.level1Id = hit.l1; base.level2Id = hit.l2;

  // ألوان الشجرة الفعالة تشغيلياً (لا خامل/مؤرشف/تقني) تحت الخامة+الدسان، مع أكوادها الفعالة
  const nodes = await db.query(
    `SELECT c3.id AS l3, c3.name AS colour, c4.id AS l4, c4.code AS code
       FROM fabric_categories c3
       LEFT JOIN fabric_categories c4 ON c4.parent_id = c3.id AND c4.company_id = c3.company_id AND ${operationalNodeSql('c4')}
      WHERE c3.company_id = $1 AND c3.parent_id = $2 AND ${operationalNodeSql('c3')}
        AND (c3.fabric_stage IS NULL OR c3.fabric_stage = 'FINISHED')
      ORDER BY c3.name`, [companyId, hit.l2]);
  const byColour = new Map<string, { name: string; codes: { id: string; code: string }[] }>();
  for (const n of nodes.rows) {
    const e = byColour.get(n.l3) ?? { name: String(n.colour ?? '').trim(), codes: [] };
    if (n.l4 && String(n.code ?? '').trim()) e.codes.push({ id: n.l4 as string, code: String(n.code).trim() });
    byColour.set(n.l3 as string, e);
  }

  // ما أُضيف مسبقاً للكارتيلة (بكود اللون المطبَّع)
  const existing = await db.query(`SELECT color_code FROM cartela_label_colors WHERE cartela_label_id = $1 AND company_id = $2`, [cartelaId, companyId]);
  const added = new Set(existing.rows.map((r) => normalizeColorCode(String(r.color_code ?? ''))));

  // المخزون: كميات فقط (لا تعريف). عزل صارم بالمعرّف الفعلي للخامة عند الارتباط أو الاختيار؛ وإلا كشف الغموض دون خلط خامتين.
  const effectiveItemId = c.fabric_item_id ?? chosenItemId ?? null;
  const matName = material || (await db.query('SELECT name FROM fabric_categories WHERE id=$1', [hit.l1])).rows[0]?.name || '';
  let stockRows: Array<{ colour: string; code: string; rolls: number; meters: number }> = [];
  if (effectiveItemId) {
    stockRows = (await db.query(
      `SELECT btrim(fc.name_ar) AS colour, upper(btrim(coalesce(fc.color_code,''))) AS code, count(*)::int AS rolls, COALESCE(sum(r.length_m),0)::float AS meters
         FROM fabric_rolls r
         JOIN fabric_items fi ON fi.id = r.item_id AND fi.company_id = r.company_id
         JOIN fabric_colors fc ON fc.id = r.color_id
        WHERE r.company_id = $1 AND r.status IN ('AVAILABLE','RESERVED')
          AND r.length_m > 0
          AND r.inspection_hold_ref IS NULL
          AND COALESCE(r.inspection_disposition, 'GOOD') NOT IN ('SCRAP_PENDING', 'SCRAPPED', 'DEFECTIVE', 'REWORK', 'PENDING_DECISION')
          AND r.item_id = $2 AND fi.fabric_stage IS DISTINCT FROM 'RAW'
        GROUP BY 1, 2`, [companyId, effectiveItemId])).rows;
  } else {
    const matches = (await db.query(
      `SELECT fi.id, fi.name, ${commercialItemCodeSql('fi')} AS code, fi.fabric_stage AS stage,
              (SELECT count(*)::int FROM fabric_rolls r WHERE r.company_id=fi.company_id AND r.item_id=fi.id AND r.status IN ('AVAILABLE','RESERVED') AND r.length_m > 0 AND r.inspection_hold_ref IS NULL AND COALESCE(r.inspection_disposition, 'GOOD') NOT IN ('SCRAP_PENDING', 'SCRAPPED', 'DEFECTIVE', 'REWORK', 'PENDING_DECISION')) AS rolls
         FROM fabric_items fi
        WHERE fi.company_id=$1 AND lower(btrim(fi.name))=lower($2) AND lower(${commercialItemCodeSql('fi')})=lower($3)
          AND fi.fabric_stage IS DISTINCT FROM 'RAW' AND fi.is_active
        ORDER BY fi.created_at LIMIT 20`, [companyId, matName, dsan])).rows;
    if (matches.length > 1) {
      base.ambiguousItems = matches.map((x: any) => ({ id: x.id, name: x.name, code: x.code, stage: x.stage, rolls: Number(x.rolls) }));
      stockRows = [];
    } else if (matches.length === 1) {
      stockRows = (await db.query(
        `SELECT btrim(fc.name_ar) AS colour, upper(btrim(coalesce(fc.color_code,''))) AS code, count(*)::int AS rolls, COALESCE(sum(r.length_m),0)::float AS meters
           FROM fabric_rolls r
           JOIN fabric_items fi ON fi.id = r.item_id AND fi.company_id = r.company_id
           JOIN fabric_colors fc ON fc.id = r.color_id
          WHERE r.company_id = $1 AND r.status IN ('AVAILABLE','RESERVED')
            AND r.length_m > 0
            AND r.inspection_hold_ref IS NULL
            AND COALESCE(r.inspection_disposition, 'GOOD') NOT IN ('SCRAP_PENDING', 'SCRAPPED', 'DEFECTIVE', 'REWORK', 'PENDING_DECISION')
            AND r.item_id = $2 AND fi.fabric_stage IS DISTINCT FROM 'RAW'
          GROUP BY 1, 2`, [companyId, matches[0].id])).rows;
    }
  }
  const stock = { rows: stockRows };
  const stockKey = (colour: string, code: string) => `${colour.toLowerCase()}|${normalizeColorCode(code)}`;
  const treeKeys = new Set<string>();
  const stockMap = new Map(stock.rows.map((s) => [stockKey(String(s.colour), String(s.code)), { rolls: Number(s.rolls), meters: Number(s.meters) }]));

  for (const [l3, e] of byColour) {
    if (!e.codes.length) { base.blocked.push({ categoryId: l3, colorName: e.name, reason: 'NO_CODE', codes: [] }); continue; }
    // درجات متعددة لنفس اسم اللون بأكواد مختلفة (لبني V2 / لبني V7): كل كود لون مستقل؛ وجود أحدها لا يخفي الآخر.
    for (const k of e.codes) {
      if (validateColorCode(k.code)) { base.blocked.push({ categoryId: l3, colorName: e.name, reason: 'INVALID_CODE', codes: [k.code] }); continue; }
      treeKeys.add(stockKey(e.name, k.code));
      if (added.has(normalizeColorCode(k.code))) { base.alreadyAdded += 1; continue; }
      const st = stockMap.get(stockKey(e.name, k.code));
      base.candidates.push({ categoryId: l3, codeCategoryId: k.id, colorName: e.name, colorCode: k.code, source: st && st.rolls > 0 ? 'STOCK' : 'TREE', stockRolls: st?.rolls ?? 0, stockMeters: st?.meters ?? 0 });
    }
  }
  // ألوان المخزون غير المعرّفة بالشجرة (اسم+كود) وغير المضافة للكارتيلة: تُعرض للمراجعة لا تُهمل.
  const treeNamesByCode = new Map<string, Set<string>>(); const treeCodesByName = new Map<string, Set<string>>();
  for (const e of byColour.values()) for (const k of e.codes) {
    const nc = normalizeColorCode(k.code); const nn = e.name.toLowerCase();
    (treeNamesByCode.get(nc) ?? treeNamesByCode.set(nc, new Set()).get(nc)!).add(e.name);
    (treeCodesByName.get(nn) ?? treeCodesByName.set(nn, new Set()).get(nn)!).add(k.code);
  }
  for (const s of stock.rows) {
    const name = String(s.colour ?? '').trim(); const code = normalizeColorCode(String(s.code ?? ''));
    if (!name && !code) continue;
    if (treeKeys.has(stockKey(name, code))) continue;
    if (code && added.has(code)) continue;
    const tn = [...(treeNamesByCode.get(code) ?? [])]; const tc = [...(treeCodesByName.get(name.toLowerCase()) ?? [])];
    base.stockUnmapped.push({ colorName: name, colorCode: code, stockRolls: Number(s.rolls), stockMeters: Number(s.meters), reason: tc.length ? 'CODE_DIFFERS' : tn.length ? 'NAME_DIFFERS' : 'NOT_IN_TREE', treeCodes: tc, treeNames: tn });
  }
  base.stockUnmapped.sort((a, b) => compareColorCodes(a.colorCode, b.colorCode, 'asc') || compareColorNames(a.colorName, b.colorName));
  base.candidates.sort((a, b) => compareColorCodes(a.colorCode, b.colorCode, 'asc') || compareColorNames(a.colorName, b.colorName));
  base.blocked.sort((a, b) => compareColorCodes(a.codes[0] ?? '', b.codes[0] ?? '', 'asc') || compareColorNames(a.colorName, b.colorName));
  return base;
}

/** أعداد الألوان المتاحة لكل كارتيلة (للمكتبة والتنبيهات). */
export async function treeColorSummary(db: Db, companyId: string): Promise<Array<{ cartelaId: string; serialNo: string; title: string; material: string; dsan: string; linked: boolean; available: number; inStock: number; blocked: number }>> {
  const cartelas = await db.query(`SELECT id FROM cartela_labels WHERE company_id = $1 ORDER BY updated_at DESC LIMIT 1000`, [companyId]);
  const out = [];
  for (const row of cartelas.rows) {
    const c = await loadCartela(db, companyId, row.id as string);
    const s = await computeTreeColorSuggestions(db, companyId, c.id, c);
    const title = (await db.query('SELECT title FROM cartela_labels WHERE id=$1', [c.id])).rows[0]?.title ?? '';
    out.push({ cartelaId: c.id, serialNo: c.serial_no, title: String(title), material: s.material, dsan: s.dsan, linked: s.linked, available: s.candidates.length, inStock: s.candidates.filter((x) => x.source === 'STOCK').length, blocked: s.blocked.length });
  }
  return out;
}

export type AddTreeColorsResult = {
  created: { id: string; colorCode: string; colorName: string; barcodeCode: string }[];
  skipped: { colorCode: string; colorName: string; message: string }[];
};

/**
 * إضافة ألوان من الشجرة كألوان فرعية داخل الكارتيلة نفسها. تُقفل الكارتيلة (FOR UPDATE) فيتسلسل النقر المتكرر/عدة أجهزة،
 * ويُعاد حساب الاقتراحات داخل المعاملة فلا يُقبل لون غير فعّال أو مضاف مسبقاً أو غير مطابق (تحقق الخادم).
 * على المستدعي فتح المعاملة.
 */
/**
 * سبب فعلي لعدم إضافة لون الشجرة للكارتيلة (بدل رسالة عامة): مضاف مسبقاً بالكود نفسه (ولو باسم مختلف)، غير فعّال،
 * لا يتبع الخامة/الدسان، أو لا كود صالحاً له. يستعمل المصدر نفسه الذي يبني المرشَّحين فلا يتناقض مع الواجهة.
 */
async function explainNotAddable(db: Db, companyId: string, cartelaId: string, categoryId: string, sug: TreeColorSuggestions): Promise<{ name: string; code: string; message: string }> {
  const generic = { name: '', code: '', message: 'اللون غير موجود بشجرة تصنيفات هذه الخامة والدسان' };
  const n = (await db.query(`SELECT id, parent_id, name, code, is_active FROM fabric_categories WHERE id=$1 AND company_id=$2`, [categoryId, companyId])).rows[0];
  if (!n) return generic;
  const parent = n.parent_id ? (await db.query(`SELECT id, parent_id, name FROM fabric_categories WHERE id=$1 AND company_id=$2`, [n.parent_id, companyId])).rows[0] : null;
  const isCode = !!parent && parent.parent_id === sug.level2Id;
  const isColour = n.parent_id === sug.level2Id;
  if (!isCode && !isColour) return { ...generic, name: String(n.name ?? ''), message: 'هذا التصنيف لا يتبع الخامة والدسان الخاصَّين بهذه الكارتيلة' };
  const name = String(isCode ? parent!.name : n.name).trim(); const code = String(isCode ? n.code : '').trim();
  if (!n.is_active) return { name, code, message: `«${name}» ${code} غير فعّال بشجرة التصنيفات` };
  const cc = (await db.query(`SELECT name_ar, color_code FROM cartela_label_colors WHERE cartela_label_id=$1 AND company_id=$2`, [cartelaId, companyId])).rows;
  const codes = isCode ? [code] : (await db.query(`SELECT code FROM fabric_categories WHERE parent_id=$1 AND company_id=$2`, [categoryId, companyId])).rows.map((r) => String(r.code ?? ''));
  for (const k of codes) {
    if (!k.trim()) continue;
    const hit = cc.find((x) => normalizeColorCode(String(x.color_code ?? '')) === normalizeColorCode(k));
    if (hit) {
      const same = String(hit.name_ar ?? '').trim().toLowerCase() === name.toLowerCase();
      return { name, code: k, message: same ? `«${name}» ${k} مضاف للكارتيلة مسبقاً` : `الكود ${k} مضاف للكارتيلة مسبقاً باسم «${String(hit.name_ar ?? '').trim()}» — لا يتكرر الكود داخل الكارتيلة؛ صحّح ربط اللون أو انقل الأتواب إلى اللون الموجود` };
    }
    if (validateColorCode(k)) return { name, code: k, message: `كود اللون «${k}» غير صالح للكارتيلة: ${validateColorCode(k)}` };
  }
  if (!codes.some((k) => k.trim())) return { name, code, message: `«${name}» بلا كود تجاري بالشجرة` };
  return { name, code, message: 'اللون غير متاح للإضافة بحالة التصنيف الحالية' };
}

export async function addTreeColorsToCartela(client: PoolClient, companyId: string, cartelaId: string, categoryIds: string[], chosenLevel2Id?: string | null): Promise<AddTreeColorsResult> {
  const c = await loadCartela(client, companyId, cartelaId, true);
  assertNotStandalone(c);
  if (!c.serial_no.trim()) throw new TreeColorError('احفظ الكارتيلة برقم تسلسلي قبل إضافة ألوان', 'VALIDATION');
  const sug = await computeTreeColorSuggestions(client, companyId, cartelaId, c, chosenLevel2Id);
  if (sug.identityMismatch) throw new TreeColorError(sug.identityMismatch, 'CONFLICT');
  if (sug.ambiguousMatches.length) throw new TreeColorError('يوجد أكثر من تصنيف محتمل لهذه الخامة والدسان — حدّد التصنيف الصحيح أولاً', 'VALIDATION');
  if (!sug.treeMatched) throw new TreeColorError('لا يوجد تطابق مؤكد بين الكارتيلة وشجرة التصنيفات (الخامة + كود الدسان) — اربطيها أو عرّفي التصنيف أولاً', 'VALIDATION');
  // المعرّف المعتمد = معرّف عقدة الكود (المستوى 4) لأن اللون الواحد قد يحمل عدة أكواد؛ ويُقبل معرّف اللون (المستوى 3) القديم إن كان له كود واحد فقط.
  const byId = new Map<string, (typeof sug.candidates)[number]>(sug.candidates.map((x) => [x.codeCategoryId, x]));
  const perL3 = new Map<string, number>(); for (const x of sug.candidates) perL3.set(x.categoryId, (perL3.get(x.categoryId) ?? 0) + 1);
  for (const x of sug.candidates) if (perL3.get(x.categoryId) === 1) byId.set(x.categoryId, x);
  const out: AddTreeColorsResult = { created: [], skipped: [] };
  const stage = c.item_stage === 'RAW' || c.item_stage === 'FINISHED' ? c.item_stage : 'FINISHED';
  const seenCand = new Set<string>();
  for (const id of [...new Set(categoryIds)]) {
    const cand = byId.get(id);
    if (cand && seenCand.has(cand.codeCategoryId)) continue;
    if (cand) seenCand.add(cand.codeCategoryId);
    if (!cand) { const why = await explainNotAddable(client, companyId, cartelaId, id, sug); out.skipped.push({ colorCode: why.code, colorName: why.name, message: why.message }); continue; }
    await client.query('SAVEPOINT tree_color');
    try {
      // اللون الرئيسي (تعريف فقط): يُوجَد أو يُنشأ ليظهر الاسم/الكود نفسه عند إدخال البضاعة. لا أتواب ولا مخزون.
      const resolved = await resolveFabricClassificationWithClient(client, {
        companyId, level1CategoryId: sug.level1Id!, level2CategoryId: sug.level2Id!, level3CategoryId: cand.categoryId, level4CategoryId: cand.codeCategoryId,
        widthCm: null, gsm: null, stage,
      });
      const colorCode = normalizeColorCode(cand.colorCode);
      const colorNo = await allocateNextColorNo(client, cartelaId);
      const barcodeCode = await allocateUniqueColorBarcode(client, companyId, c.serial_no.trim(), colorCode);
      const ins = await client.query(
        `INSERT INTO cartela_label_colors (company_id, cartela_label_id, color_no, color_code, barcode_code, name_ar, name_tr, notes, image_url, fabric_color_id, sort_order)
         VALUES ($1,$2,$3,$4,$5,$6,'',NULL,NULL,$7,$3) RETURNING id`,
        [companyId, cartelaId, colorNo, colorCode, barcodeCode, cand.colorName, resolved.colorId]);
      await client.query('RELEASE SAVEPOINT tree_color');
      out.created.push({ id: ins.rows[0].id as string, colorCode, colorName: cand.colorName, barcodeCode });
    } catch (e) {
      await client.query('ROLLBACK TO SAVEPOINT tree_color');
      const code = (e as { code?: string }).code;
      out.skipped.push({ colorCode: cand.colorCode, colorName: cand.colorName, message: code === '23505' ? 'كود اللون أو الباركود مستخدم مسبقاً' : e instanceof Error ? e.message : 'تعذّرت الإضافة' });
    }
  }
  return out;
}

/**
 * ربط كارتيلة خارجية غير مرتبطة بالخامة/الدسان المطابقين تماماً في الشجرة (حتى بلا مخزون): يُوجَد/يُنشأ الصنف الرئيسي للتعريف فقط.
 * لا يمسّ الرقم التسلسلي ولا ألوانها ولا باركوداتها المحفوظة.
 */
export async function linkCartelaToTree(client: PoolClient, companyId: string, cartelaId: string, chosenLevel2Id?: string | null, opts: { allowStandalone?: boolean } = {}): Promise<{ itemId: string; alreadyLinked: boolean }> {
  const c = await loadCartela(client, companyId, cartelaId, true);
  if (c.fabric_item_id) return { itemId: c.fabric_item_id, alreadyLinked: true };
  if (!opts.allowStandalone) assertNotStandalone(c);
  const sug = await computeTreeColorSuggestions(client, companyId, cartelaId, opts.allowStandalone ? { ...c, external_kind: null } : c, chosenLevel2Id);
  if (sug.ambiguousMatches.length) throw new TreeColorError('يوجد أكثر من تصنيف محتمل لهذه الخامة والدسان — لن يُربط تلقائياً؛ حدّد التصنيف الصحيح', 'VALIDATION');
  if (!sug.treeMatched || !sug.level1Id || !sug.level2Id) throw new TreeColorError('لا يوجد تطابق مؤكد (الخامة + كود الدسان) في شجرة التصنيفات — لن يُربط تلقائياً', 'VALIDATION');
  const resolved = await resolveFabricClassificationWithClient(client, { companyId, level1CategoryId: sug.level1Id, level2CategoryId: sug.level2Id, level3CategoryId: '', level4CategoryId: '', widthCm: null, gsm: null, stage: 'FINISHED' });
  await client.query(`UPDATE cartela_labels SET fabric_item_id = $3, external_kind = 'TREE', updated_at = now() WHERE id = $1 AND company_id = $2 AND fabric_item_id IS NULL`, [cartelaId, companyId, resolved.itemId]);
  return { itemId: resolved.itemId, alreadyLinked: false };
}

/**
 * إضافة لون وكوده التجاري إلى شجرة التصنيفات من داخل الكارتيلة (تحت الخامة+الدسان المطابقين)، ثم (اختيارياً) إضافته للكارتيلة.
 * الشجرة تبقى مصدر التعريف: يُستخدم اللون الموجود بالاسم نفسه إن وُجد، ولا يُنشأ تكرار؛ ويُرفض التعارض (كود مستعمل بلون آخر...).
 * لا مخزون ولا أتواب.
 */
function assertNotStandalone(c: CartelaRow) {
  if (!c.fabric_item_id && c.external_kind === 'STANDALONE') throw new TreeColorError('هذه كارتيلة خارجية مستقلة (غير مرتبطة بالشجرة) — حوّلها إلى كارتيلة مرتبطة بالشجرة أولاً بقرار صريح', 'VALIDATION');
}

export async function addColorToTreeFromCartela(
  client: PoolClient, companyId: string, cartelaId: string,
  input: { name: string; code: string; level2Id?: string | null; addToCartela?: boolean; /** درجة لونية جديدة بقرار صريح من المطابقة */ allowShade?: boolean },
): Promise<{ categoryId: string; codeCategoryId: string; createdColour: boolean; createdCode: boolean; added: AddTreeColorsResult | null }> {
  const name = input.name.trim(); const code = input.code.trim();
  if (!name) throw new TreeColorError('اسم اللون مطلوب', 'VALIDATION');
  if (!code || validateColorCode(code)) throw new TreeColorError('الكود التجاري للون مطلوب وصالح', 'VALIDATION');
  const c = await loadCartela(client, companyId, cartelaId, true);
  assertNotStandalone(c);
  const sug = await computeTreeColorSuggestions(client, companyId, cartelaId, c, input.level2Id ?? null);
  if (sug.ambiguousMatches.length) throw new TreeColorError('يوجد أكثر من تصنيف محتمل — حدّد التصنيف الصحيح أولاً', 'VALIDATION');
  if (!sug.treeMatched || !sug.level2Id) throw new TreeColorError('لا يوجد تطابق مؤكد (الخامة + كود الدسان) في الشجرة — عرّف الخامة والدسان أولاً', 'VALIDATION');
  const l2 = sug.level2Id;
  // تعارض حقيقي: الكود نفسه مستعمل تحت هذا الدسان للون بالاسم المختلف
  const clash = await client.query<{ colour: string }>(
    `SELECT c3.name AS colour FROM fabric_categories c3 JOIN fabric_categories c4 ON c4.parent_id=c3.id AND c4.company_id=c3.company_id
      WHERE c3.company_id=$1 AND c3.parent_id=$2 AND c3.is_active AND lower(btrim(c4.code))=lower($3) AND lower(btrim(c3.name))<>lower($4) LIMIT 1`, [companyId, l2, code, name]);
  if (clash.rows.length) throw new TreeColorError(`الكود «${code}» مستعمل تحت هذا الدسان للون «${clash.rows[0].colour}» — لا يمكن إعطاؤه للون «${name}»`, 'CONFLICT');
  // اللون (المستوى 3): الموجود بالاسم نفسه تحت الدسان يُعاد استخدامه
  const ex = await client.query<{ id: string }>(
    `SELECT id FROM fabric_categories WHERE company_id=$1 AND parent_id=$2 AND lower(btrim(name))=lower($3) AND is_active ORDER BY created_at LIMIT 1`, [companyId, l2, name]);
  let l3 = ex.rows[0]?.id ?? ''; let createdColour = false;
  if (!l3) {
    const stage = await stageForNewNode(client as never, companyId, l2, null);
    const conflict = await checkCategoryNode(client as never, companyId, { parentId: l2, name, code: '', stage });
    if (conflict) throw new TreeColorError(conflict.message, 'CONFLICT');
    l3 = (await client.query<{ id: string }>(`INSERT INTO fabric_categories(company_id,parent_id,code,name,fabric_stage) VALUES ($1,$2,'',$3,$4) RETURNING id`, [companyId, l2, name, stage])).rows[0].id;
    createdColour = true;
  }
  // الكود (المستوى 4)
  const exCode = await client.query<{ id: string; is_active: boolean }>(
    `SELECT id, is_active FROM fabric_categories WHERE company_id=$1 AND parent_id=$2 AND lower(btrim(code))=lower($3) ORDER BY is_active DESC, created_at LIMIT 1`, [companyId, l3, code]);
  if (exCode.rows[0] && exCode.rows[0].is_active === false) {
    throw new TreeColorError(`يوجد تعريف كود اللون «${code}» معطّلاً تحت «${name}» — أعد تفعيله بقرار صريح قبل إعادة استخدامه`, 'CONFLICT');
  }
  let l4 = exCode.rows[0]?.id ?? ''; let createdCode = false;
  if (!l4) {
    const stage4 = await stageForNewNode(client as never, companyId, l3, null);
    const conflict = await checkCategoryNode(client as never, companyId, { parentId: l3, name: code, code, stage: stage4, allowShade: input.allowShade });
    if (conflict) throw new TreeColorError(conflict.message, 'CONFLICT');
    l4 = (await client.query<{ id: string }>(`INSERT INTO fabric_categories(company_id,parent_id,code,name,fabric_stage) VALUES ($1,$2,$3,'',$4) RETURNING id`, [companyId, l3, code, stage4])).rows[0].id;
    createdCode = true;
  }
  const added = input.addToCartela === false ? null : await addTreeColorsToCartela(client, companyId, cartelaId, [l4], l2);
  return { categoryId: l3, codeCategoryId: l4, createdColour, createdCode, added };
}

// ───── تحويل كارتيلة خارجية (مستقلة/قديمة) إلى مرتبطة بالشجرة — بقرار صريح فقط ─────
const normName = (v: unknown) => String(v ?? '').normalize('NFKC').trim().toLowerCase().replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/\s+/g, ' ');

export type ConvertColourRow = { cartelaColorId: string; colorNo: number; colorCode: string; name: string; status: 'MATCHED' | 'NAME_DIFFERS' | 'NOT_IN_TREE'; treeName?: string; categoryId?: string; codeCategoryId?: string };
export type ConvertPreview = {
  cartelaId: string; serialNo: string; alreadyLinked: boolean; treeMatched: boolean; level1Id: string | null; level2Id: string | null; material: string; dsan: string;
  ambiguousMatches: TreeColorSuggestions['ambiguousMatches']; colours: ConvertColourRow[];
  summary: { matched: number; nameDiffers: number; notInTree: number; treeOnly: number };
};

export async function previewConvertToTree(db: Db, companyId: string, cartelaId: string, chosenLevel2Id?: string | null): Promise<ConvertPreview> {
  const c = await loadCartela(db, companyId, cartelaId);
  const { material, dsan } = identityOf(c);
  const base: ConvertPreview = { cartelaId, serialNo: c.serial_no, alreadyLinked: !!c.fabric_item_id, treeMatched: false, level1Id: null, level2Id: null, material, dsan, ambiguousMatches: [], colours: [], summary: { matched: 0, nameDiffers: 0, notInTree: 0, treeOnly: 0 } };
  if (c.fabric_item_id) return base;
  const m = await matchTreeNodes(db, companyId, material, dsan, chosenLevel2Id);
  base.ambiguousMatches = m.ambiguous;
  if (!m.hit) return base;
  base.treeMatched = true; base.level1Id = m.hit.l1; base.level2Id = m.hit.l2;
  const tree = await db.query(
    `SELECT c3.id AS l3, c3.name AS colour, c4.id AS l4, c4.code AS code
       FROM fabric_categories c3
       JOIN fabric_categories c4 ON c4.parent_id = c3.id AND c4.company_id = c3.company_id AND ${operationalNodeSql('c4')}
      WHERE c3.company_id = $1 AND c3.parent_id = $2 AND ${operationalNodeSql('c3')} AND (c3.fabric_stage IS NULL OR c3.fabric_stage = 'FINISHED')`, [companyId, m.hit.l2]);
  const byCode = new Map<string, { l3: string; l4: string; name: string }>();
  for (const r of tree.rows) byCode.set(normalizeColorCode(String(r.code ?? '')), { l3: r.l3 as string, l4: r.l4 as string, name: String(r.colour ?? '') });
  const cc = await db.query(`SELECT id, color_no, color_code, name_ar FROM cartela_label_colors WHERE cartela_label_id = $1 AND company_id = $2 ORDER BY sort_order, color_no`, [cartelaId, companyId]);
  const seen = new Set<string>();
  for (const r of cc.rows) {
    const code = normalizeColorCode(String(r.color_code ?? ''));
    const hit = byCode.get(code);
    const row: ConvertColourRow = { cartelaColorId: r.id as string, colorNo: Number(r.color_no), colorCode: String(r.color_code ?? ''), name: String(r.name_ar ?? ''), status: 'NOT_IN_TREE' };
    if (hit) {
      seen.add(code); row.treeName = hit.name; row.categoryId = hit.l3; row.codeCategoryId = hit.l4;
      row.status = normName(hit.name) === normName(r.name_ar) ? 'MATCHED' : 'NAME_DIFFERS';
    }
    base.colours.push(row);
  }
  base.summary.matched = base.colours.filter((x) => x.status === 'MATCHED').length;
  base.summary.nameDiffers = base.colours.filter((x) => x.status === 'NAME_DIFFERS').length;
  base.summary.notInTree = base.colours.filter((x) => x.status === 'NOT_IN_TREE').length;
  base.summary.treeOnly = [...byCode.keys()].filter((k) => !seen.has(k)).length;
  return base;
}

/**
 * التحويل الصريح إلى كارتيلة مرتبطة بالشجرة: يربط الكارتيلة بالخامة+الدسان المطابقين (بلا ربط إن غمض الأمر أو لم يتطابق)،
 * ويربط ألوانها المطابقة تماماً (الاسم+الكود) بألوان الشجرة (fabric_color_id فقط).
 * لا يمسّ الرقم التسلسلي ولا الباركودات ولا أكواد/أسماء/ترتيب/صور ألوان الكارتيلة ولا مواصفاتها. غير المطابق يُترك ويُبلَّغ عنه.
 */
export async function convertCartelaToTree(client: PoolClient, companyId: string, userId: string | null, cartelaId: string, input: { level2Id?: string | null; confirm: boolean }): Promise<ConvertPreview & { linkedColours: number; itemId: string }> {
  if (input.confirm !== true) throw new TreeColorError('يلزم تأكيد صريح للتحويل', 'VALIDATION');
  const c = await loadCartela(client, companyId, cartelaId, true);
  if (c.fabric_item_id) throw new TreeColorError('الكارتيلة مرتبطة أصلاً', 'CONFLICT');
  const pv = await previewConvertToTree(client, companyId, cartelaId, input.level2Id ?? null);
  if (pv.ambiguousMatches.length) throw new TreeColorError('يوجد أكثر من تصنيف محتمل — حدّد التصنيف الصحيح أولاً', 'VALIDATION');
  if (!pv.treeMatched || !pv.level1Id || !pv.level2Id) throw new TreeColorError('لا يوجد تطابق مؤكد (الخامة + كود الدسان) في شجرة التصنيفات', 'VALIDATION');
  const link = await linkCartelaToTree(client, companyId, cartelaId, pv.level2Id, { allowStandalone: true });
  let linkedColours = 0;
  for (const col of pv.colours.filter((x) => x.status === 'MATCHED')) {
    const resolved = await resolveFabricClassificationWithClient(client, { companyId, level1CategoryId: pv.level1Id, level2CategoryId: pv.level2Id, level3CategoryId: col.categoryId!, level4CategoryId: col.codeCategoryId!, widthCm: null, gsm: null, stage: 'FINISHED' });
    const u = await client.query(`UPDATE cartela_label_colors SET fabric_color_id = $3, updated_at = now() WHERE id = $1 AND company_id = $2 AND fabric_color_id IS DISTINCT FROM $3`, [col.cartelaColorId, companyId, resolved.colorId]);
    linkedColours += u.rowCount ?? 0;
  }
  await insertAuditLog(client, { companyId, userId, action: 'CARTELA_CONVERTED_TO_TREE', entityType: 'cartela_label', entityId: cartelaId,
    details: { serialNo: pv.serialNo, material: pv.material, dsan: pv.dsan, level2Id: pv.level2Id, summary: pv.summary, linkedColours, note: 'الرقم التسلسلي والباركودات والصور والمواصفات وترتيب الألوان لم تتغير' } });
  return { ...pv, linkedColours, itemId: link.itemId };
}
