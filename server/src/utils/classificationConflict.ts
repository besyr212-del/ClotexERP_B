import type { PoolClient } from 'pg';
import { normCode, normText } from '../services/fabricImportAuditCore.js';
import { isNoCommercialCode } from './colorIdentity.js';

/**
 * قاعدة الشجرة: ضمن (اسم خامة + كود خامة) لكل لون كود واحد، ولكل كود لون اسم لون واحد.
 * يفحص هل إدخال (لون/كود) جديد على خامة موجودة سيُنشئ تعارضاً مع الألوان المستخدمة فعلاً بأتواب هذه الخامة.
 * لا يمنع التعارضات القديمة الموجودة أصلاً؛ فقط ما يُضيفه هذا الصف.
 */
export async function findColorConflictForItem(
  db: Pick<PoolClient, 'query'>,
  companyId: string,
  itemId: string,
  colorName: string,
  colorCode: string,
  /** أتواب ستُنقل إلى هذا التصنيف (تُستثنى من الفحص لأن لونها الحالي سيزول عنها) */
  ignoreRollIds: string[] = [],
): Promise<string | null> {
  const name = normText(colorName);
  const code = normCode(colorCode);
  if (!name || !code) return null; // لا ادّعاء كود أو اسم: لا يمكن أن يُنشئ تعارضاً
  const r = await db.query<{ name_ar: string | null; name_tr: string | null; color_code: string | null }>(
    `SELECT DISTINCT c.name_ar, c.name_tr, c.color_code
     FROM fabric_rolls fr JOIN fabric_colors c ON c.id = fr.color_id
     WHERE fr.company_id = $1 AND fr.item_id = $2 AND NOT (fr.id = ANY($3::uuid[]))`,
    [companyId, itemId, ignoreRollIds],
  );
  // درجات معتمدة صراحةً (لون واحد بأكواد متعددة) لا تُعدّ تعارضاً
  const shades = await db.query<{ name_norm: string; code_norm: string }>(`SELECT name_norm, code_norm FROM fabric_color_shades WHERE company_id=$1 AND item_id=$2`, [companyId, itemId]).catch(() => ({ rows: [] as { name_norm: string; code_norm: string }[] }));
  const shadeSet = new Set(shades.rows.map((s) => `${s.name_norm}|${s.code_norm}`));
  const isShade = (n: string, c: string) => shadeSet.has(`${n.normalize('NFKC').trim().toLowerCase()}|${c.normalize('NFKC').trim().toLowerCase()}`);
  for (const c of r.rows) {
    const names = [normText(c.name_ar), normText(c.name_tr)].filter(Boolean);
    const existingCode = normCode(c.color_code);
    // لون قديم بلا كود تجاري حقيقي (فارغ/0/الاسم منسوخ كوداً) مستخدم في الخامة نفسها، وقد وصل لونٌ بنفس الاسم بكود تجاري:
    // تعارض يُحلّ بربط الكود باللون الموجود من شاشة التصنيفات، لا بإنشاء لون مكرر. (الخام/0 معتمد وغير مشمول)
    if (isNoCommercialCode(c.color_code, [c.name_ar, c.name_tr])) {
      if (names.includes(name) && name !== normText('خام')) {
        return `اللون «${colorName}» مستخدم ضمن هذه الخامة بلا كود تجاري؛ اربط الكود «${colorCode}» به من شاشة تصنيف الألوان (تعديل/ربط) بدل إنشاء لون مكرر`;
      }
      continue;
    }
    if (!existingCode) continue;
    if (names.includes(name) && existingCode !== code && !(isShade(colorName, colorCode) && isShade(colorName, String(c.color_code ?? '')))) {
      return `اللون «${colorName}» مستخدم ضمن هذه الخامة بكود «${c.color_code}» — الكود «${colorCode}» يخالف قاعدة: لكل لون كود واحد`;
    }
    if (existingCode === code && names.length && !names.includes(name)) {
      return `كود اللون «${colorCode}» مستخدم ضمن هذه الخامة للون «${c.name_ar || c.name_tr}» — لا يجوز استخدامه للون «${colorName}»`;
    }
  }
  return null;
}
