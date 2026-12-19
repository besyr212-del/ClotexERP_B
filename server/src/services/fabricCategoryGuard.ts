import type { Pool, PoolClient } from 'pg';
import { isNoCommercialCode, sameColorCode } from '../utils/colorIdentity.js';

type Db = Pick<Pool | PoolClient, 'query'>;

export type CategoryConflict = {
  kind: 'DUPLICATE_DSAN_CODE' | 'DUPLICATE_COLOR_NAME' | 'MULTI_CODE_FOR_COLOR' | 'CODE_USED_BY_OTHER_COLOR' | 'LEGACY_COLOR_WITHOUT_CODE' | 'COLOR_USED_WITH_OTHER_CODE';
  message: string;
  details: Record<string, unknown>;
};

const norm = (v: unknown) => String(v ?? '').trim().toLowerCase();
/** اسم العقدة للعرض/المطابقة: الاسم، وإن كان فارغاً (عقد الدسان/الكود تُخزَّن بالكود) فالكود. */
const nm = (n: { name?: string | null; code?: string | null }) => (String(n.name ?? '').trim() ? String(n.name) : String(n.code ?? ''));

type Stage = 'RAW' | 'FINISHED';
type Node = { id: string; parent_id: string | null; code: string; name: string; is_active: boolean; fabric_stage?: string | null };
const RAW_SUFFIX = /-RAW\d*$/i;
/** مرحلة العقدة من وسمها أو لاحقة -RAW القديمة؛ null = غير محسوم (مشترك). */
const tagStage = (n: { fabric_stage?: string | null; name?: string; code?: string }): Stage | null =>
  n.fabric_stage === 'RAW' || n.fabric_stage === 'FINISHED' ? n.fabric_stage
    : (RAW_SUFFIX.test(String(n.name ?? '')) || RAW_SUFFIX.test(String(n.code ?? ''))) ? 'RAW' : null;

async function ancestry(db: Db, companyId: string, id: string | null): Promise<Node[]> {
  const chain: Node[] = [];
  let cur = id;
  for (let i = 0; cur && i < 6; i++) {
    const r = await db.query<Node>(
      `SELECT id,parent_id,code,name,is_active,fabric_stage FROM fabric_categories WHERE id=$1 AND company_id=$2`, [cur, companyId]);
    if (!r.rows.length) break;
    chain.unshift(r.rows[0]);
    cur = r.rows[0].parent_id;
  }
  return chain;
}

/** عدد الأتواب المرتبطة فعلاً بالمسار (خامة + دسان + لون + كود) — لعرض الارتباطات في رسالة التعارض. */
async function rollsOnPath(db: Db, companyId: string, p: { material: string; dsan: string; color: string; code?: string }): Promise<number> {
  const r = await db.query<{ n: string }>(
    `SELECT count(*)::text n FROM fabric_rolls r
       JOIN fabric_items i ON i.id=r.item_id AND i.company_id=r.company_id
       JOIN fabric_colors c ON c.id=r.color_id
      WHERE r.company_id=$1 AND lower(btrim(i.name))=$2
        AND (lower(btrim(i.supplier_code))=$3 OR lower(btrim(i.internal_code))=$3 OR lower(btrim(i.internal_code)) LIKE '%-'||$3)
        AND lower(btrim(c.name_ar))=$4 AND ($5::text IS NULL OR lower(btrim(c.color_code))=$5)`,
    [companyId, norm(p.material), norm(p.dsan), norm(p.color), p.code ? norm(p.code) : null]);
  return Number(r.rows[0]?.n ?? 0);
}

/**
 * يفحص إنشاء/تعديل عقدة تحت parentId. المستويات: الجذر=اسم الخامة، 1=الدسان، 2=اسم اللون، 3=كود اللون.
 * - لا يمنع التصحيح: تعديل العقدة نفسها (excludeId) مسموح، والتعارض يُرجع تفاصيل الارتباطات للمراجعة.
 */
export async function checkCategoryNode(
  db: Db, companyId: string,
  p: { parentId: string | null; name: string; code?: string | null; excludeId?: string | null; stage?: Stage | null; /** درجة لونية جديدة بقرار صريح (لون واحد بأكواد متعددة) */ allowShade?: boolean },
): Promise<CategoryConflict | null> {
  if (!p.parentId) return null;
  const chain = await ancestry(db, companyId, p.parentId);
  const depth = chain.length; // مستوى العقدة الجديدة = عدد الأسلاف (1=دسان، 2=لون، 3=كود)
  const label = norm(p.name) || norm(p.code);
  if (!label) return null;
  const sibs = (await db.query<Node>(
    `SELECT id,parent_id,code,name,is_active,fabric_stage FROM fabric_categories
      WHERE company_id=$1 AND parent_id=$2 AND ($3::uuid IS NULL OR id<>$3)`, [companyId, p.parentId, p.excludeId ?? null])).rows;
  // مرحلة العقدة الجديدة: المطلوبة، وإلا أول وسم في السلسلة، وإلا لاحقة -RAW على التسمية
  const newStage: Stage | null = p.stage ?? [...chain].reverse().map(tagStage).find(Boolean) ?? tagStage({ name: p.name, code: p.code ?? '' });

  if (depth === 1) {
    // نفس اسم الخامة+الدسان مسموح في المرحلتين: التكرار فقط داخل المرحلة نفسها (أو إن كانت إحداهما غير محسومة)
    const dup = sibs.find((s) => (norm(s.name) === label || norm(s.code) === label) && !(newStage && tagStage(s) && tagStage(s) !== newStage));
    if (dup) return { kind: 'DUPLICATE_DSAN_CODE', message: 'كود الخامة موجود مسبقاً ضمن اسم الخامة نفسه', details: { existing: dup.name } };
  }
  if (depth === 2) {
    const dup = sibs.find((s) => norm(s.name) === label);
    if (dup) return { kind: 'DUPLICATE_COLOR_NAME', message: `اللون «${dup.name}» موجود مسبقاً ضمن الدسان نفسه`, details: { existing: dup.name } };
  }
  if (depth === 3) {
    const [mat, dsan, color] = chain;
    // الخام: الكود اختياري (فارغ أو 0 أو أي كود) ولا تُطبَّق عليه قواعد تعارض أكواد الجاهز
    if (newStage === 'RAW') return null;
    // الأقمشة الخام: اللون «خام» يُسمح بلا كود، والكود الفارغ يعادل 0 — لا تُطبَّق عليه قواعد أكواد الجاهز
    if (norm(nm(color)) === 'خام' && (label === '0' || !label)) return null;
    // التعديل (excludeId) تصحيح مسموح؛ يُفحص الإنشاء فقط حتى لا يُمنع إصلاح كودين موروثين
    const other = p.excludeId || p.allowShade ? undefined : sibs.find((s) => s.is_active && norm(s.name) !== label);
    if (other) {
      const used = await rollsOnPath(db, companyId, { material: nm(mat), dsan: nm(dsan), color: nm(color), code: other.name });
      return {
        kind: 'MULTI_CODE_FOR_COLOR',
        message: `اللون «${nm(color)}» له كود فعّال «${other.name}» ضمن الدسان ${nm(dsan)}${used ? ` (مرتبط بـ ${used} توب)` : ' (غير مستعمل)'}؛ عدّل الكود الحالي أو ادمجه بدل إضافة كود ثانٍ`,
        details: { material: nm(mat), dsan: nm(dsan), color: nm(color), existingCode: other.name, requestedCode: p.name, rollsLinkedToExisting: used, existingId: other.id },
      };
    }
    // الاتساق مع المخزون: ألوان (fabric_colors) مستعملة بأتواب هذه الخامة والدسان بنفس اسم اللون
    if (!p.excludeId && !p.allowShade && label !== '0') {
      const used = (await db.query<{ id: string; color_code: string | null; name_ar: string | null; name_tr: string | null; n: string }>(
        `SELECT c.id, c.color_code, c.name_ar, c.name_tr, count(*)::text n FROM fabric_rolls r
           JOIN fabric_items i ON i.id=r.item_id AND i.company_id=r.company_id JOIN fabric_colors c ON c.id=r.color_id
          WHERE r.company_id=$1 AND lower(btrim(i.name))=$2
            AND (lower(btrim(i.supplier_code))=$3 OR lower(btrim(i.internal_code))=$3 OR lower(btrim(i.internal_code)) LIKE '%-'||$3)
            AND (lower(btrim(c.name_ar))=$4 OR lower(btrim(c.name_tr))=$4)
          GROUP BY c.id`, [companyId, norm(nm(mat)), norm(nm(dsan)), norm(nm(color))])).rows;
      const noCode = used.filter((u) => isNoCommercialCode(u.color_code, [u.name_ar, u.name_tr]));
      const otherCode = used.filter((u) => !isNoCommercialCode(u.color_code, [u.name_ar, u.name_tr]) && !sameColorCode(u.color_code, p.name));
      if (norm(nm(color)) !== 'خام' && noCode.length) {
        const n = noCode.reduce((a, u) => a + Number(u.n), 0);
        return { kind: 'LEGACY_COLOR_WITHOUT_CODE',
          message: `اللون «${nm(color)}» مستخدم ضمن الدسان ${nm(dsan)} بلا كود تجاري (${n} توب)؛ اربط الكود «${p.name}» بهذا اللون من شاشة تصنيف الألوان (تعديل/ربط) بدل إنشاء كود مكرر، ثم أضف العقدة`,
          details: { material: nm(mat), dsan: nm(dsan), color: nm(color), requestedCode: p.name, colorIds: noCode.map((u) => u.id), rollsLinked: n } };
      }
      if (otherCode.length) {
        return { kind: 'COLOR_USED_WITH_OTHER_CODE',
          message: `اللون «${nm(color)}» مستخدم ضمن الدسان ${nm(dsan)} بكود «${otherCode[0].color_code}»؛ لا يجوز كود ثانٍ «${p.name}» — عدّل الكود الحالي أو ادمج من شاشة تصنيف الألوان`,
          details: { material: nm(mat), dsan: nm(dsan), color: nm(color), existingCode: otherCode[0].color_code, requestedCode: p.name, colorIds: otherCode.map((u) => u.id) } };
      }
    }
    // نفس الكود لونٌ آخر ضمن الدسان نفسه
    const colorSibs = (await db.query<Node>(
      `SELECT id,parent_id,code,name,is_active FROM fabric_categories WHERE company_id=$1 AND parent_id=$2 AND id<>$3 AND is_active`, // اللون المعطّل (محذوف منطقياً) لا يحجز أكواده
      [companyId, dsan.id, color.id])).rows;
    for (const cs of colorSibs) {
      const hit = (await db.query<Node>(
        `SELECT id,parent_id,code,name,is_active FROM fabric_categories WHERE company_id=$1 AND parent_id=$2 AND is_active AND lower(btrim(name))=$3`,
        [companyId, cs.id, label])).rows[0];
      if (hit) {
        const used = await rollsOnPath(db, companyId, { material: nm(mat), dsan: nm(dsan), color: cs.name, code: hit.name });
        return {
          kind: 'CODE_USED_BY_OTHER_COLOR',
          message: `الكود «${p.name}» مستعمل للون «${cs.name}» ضمن الدسان ${nm(dsan)}${used ? ` (مرتبط بـ ${used} توب)` : ''}؛ راجع التعارض من شاشة تصنيف الألوان (تعديل/دمج/تبديل)`,
          details: { material: nm(mat), dsan: nm(dsan), otherColor: cs.name, code: p.name, rollsLinked: used },
        };
      }
    }
  }
  return null;
}
