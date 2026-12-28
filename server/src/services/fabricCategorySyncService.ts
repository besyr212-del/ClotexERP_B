import type { PoolClient } from 'pg';
import { commercialItemCode } from '../utils/commercialItemCode.js';
import { checkCategoryNode } from './fabricCategoryGuard.js';
import { resolveNodeStages, type Stage } from './fabricCategoryStage.js';
import { isNoCommercialCode } from '../utils/colorIdentity.js';
import { rollBarcodeOwners, sameMaterialName } from '../utils/rollBarcodeAsCode.js';

type Cat = { id: string; parent_id: string | null; code: string; name: string; is_active: boolean };
const norm = (v: string) => v.trim().replace(/\s+/g, ' ').toLowerCase();
const safeText = (v: unknown) => String(v ?? '').trim();
const toCode = (value: string, fallback: string) => {
  const cleaned = value.normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')
    .replace(/[^A-Za-z0-9-]/g, '').toUpperCase().slice(0, 64);
  return cleaned || fallback;
};

export type SyncCounters = {
  scannedMaterials: number; scannedColors: number;
  createdLevel1: number; createdLevel2: number; createdLevel3: number; createdLevel4: number;
  skippedNoCommercialCode: number; skippedUnderArchived: number; skippedConflicts: number; totalCreated: number;
};

/**
 * مزامنة الشجرة من بيانات الخامات — تضيف فقط، وتبني من البيانات الحيّة وحدها:
 *  - أصناف فعّالة، بكود دسان تجاري (لا IMP-/AUTO ولا باركود توب) ؛
 *  - ألوان فعّالة عبر متغيّرات فعّالة أو أتواب قائمة؛
 *  - لا تُنشئ شيئاً تحت عقدة معطّلة/مؤرشفة، ولا كوداً ثانياً للون نفسه، ولا كوداً مستعملاً للون آخر.
 * فلا تُعيد إنشاء ما حذفه/أرشفه/دمجه التنظيف لأن مصدره لم يعد حيّاً.
 */
export async function syncCategoriesFromMaterials(client: PoolClient, companyId: string): Promise<SyncCounters> {
  const existing = await client.query<Cat & { fabric_stage: string | null }>(`SELECT id,parent_id,code,name,is_active,fabric_stage FROM fabric_categories WHERE company_id=$1`, [companyId]);
  // فصل المرحلة تعريفي: لا تُعاد عقدة المرحلة الأخرى، والجديدة تُوسم بمرحلة الخامة
  const stages = await resolveNodeStages(client, companyId, existing.rows);
  const byName = new Map<string, Cat[]>();
  const add = (c: Cat) => { const k = `${c.parent_id ?? 'root'}::${norm(c.name)}`; byName.set(k, [...(byName.get(k) ?? []), c]); };
  for (const c of existing.rows) if (safeText(c.name)) add(c);
  const counters: SyncCounters = { scannedMaterials: 0, scannedColors: 0, createdLevel1: 0, createdLevel2: 0, createdLevel3: 0, createdLevel4: 0,
    skippedNoCommercialCode: 0, skippedUnderArchived: 0, skippedConflicts: 0, totalCreated: 0 };

  const create = async (level: 1 | 2 | 3 | 4, parent: Cat | null, name: string, code: string, stage: Stage | null): Promise<Cat | null> => {
    const n = safeText(name);
    const hit = (byName.get(`${parent?.id ?? 'root'}::${norm(n)}`) ?? []).find((c) => { const st = stages.get(c.id) ?? null; return level === 1 || !stage || st === null || st === stage; });
    if (hit) return hit;
    if (parent && !parent.is_active) { counters.skippedUnderArchived++; return null; }
    if (parent) {
      const conflict = await checkCategoryNode(client, companyId, { parentId: parent.id, name: n, code, stage });
      if (conflict) { counters.skippedConflicts++; return null; }
    }
    const row = (await client.query<Cat>(
      `INSERT INTO fabric_categories(company_id,parent_id,code,name,fabric_stage) VALUES($1,$2,$3,$3,$4) RETURNING id,parent_id,code,name,is_active`,
      [companyId, parent?.id ?? null, n || code || `CAT-${level}`, parent ? stage : null])).rows[0];
    row.name = n || code; add(row); stages.set(row.id, parent ? stage : null);
    if (level === 1) counters.createdLevel1++; if (level === 2) counters.createdLevel2++;
    if (level === 3) counters.createdLevel3++; if (level === 4) counters.createdLevel4++;
    return row;
  };

  const rows = (await client.query<{ item_name: string; internal_code: string | null; supplier_code: string | null; color_name: string | null; color_code: string | null; stage: string | null }>(
    `WITH src AS (
       SELECT fi.id item_id, fi.name item_name, fi.internal_code, fi.supplier_code, fi.fabric_stage stage, fc.id color_id,
              COALESCE(NULLIF(fc.name_ar,''),NULLIF(fc.name_tr,''),NULLIF(fc.color_code,'')) color_name,
              NULLIF(fc.color_code,'') color_code
         FROM fabric_items fi
         LEFT JOIN fabric_item_variants v ON v.company_id=fi.company_id AND v.item_id=fi.id AND v.is_active
         LEFT JOIN fabric_colors fc ON fc.id=v.color_id AND fc.is_active
        WHERE fi.company_id=$1 AND fi.is_active
       UNION
       SELECT fi.id, fi.name, fi.internal_code, fi.supplier_code, fi.fabric_stage, fc.id,
              COALESCE(NULLIF(fc.name_ar,''),NULLIF(fc.name_tr,''),NULLIF(fc.color_code,'')), NULLIF(fc.color_code,'')
         FROM fabric_items fi
         JOIN fabric_rolls fr ON fr.company_id=fi.company_id AND fr.item_id=fi.id
         JOIN fabric_colors fc ON fc.id=fr.color_id AND fc.is_active
        WHERE fi.company_id=$1 AND fi.is_active)
     SELECT item_name,internal_code,supplier_code,color_name,color_code,stage FROM src ORDER BY item_name,color_name`, [companyId])).rows;

  // باركود توب من الخامة نفسها محفوظ خطأً ككودها ليس دساناً: لا يُنشأ له تصنيف
  const barcodeOwners = await rollBarcodeOwners(client, companyId, rows.map((x) => commercialItemCode(x.internal_code, x.supplier_code)));

  const seenM = new Set<string>(), seenC = new Set<string>();
  for (const row of rows) {
    const itemName = safeText(row.item_name);
    if (!itemName) continue;
    const dsan = commercialItemCode(row.internal_code, row.supplier_code);
    const owner = barcodeOwners.get(dsan);
    if (!dsan || (owner && sameMaterialName(owner.name, itemName))) { counters.skippedNoCommercialCode++; continue; }
    const mk = `${norm(itemName)}::${norm(dsan)}`;
    if (!seenM.has(mk)) { seenM.add(mk); counters.scannedMaterials++; }
    const stage: Stage | null = row.stage === 'RAW' || row.stage === 'FINISHED' ? row.stage : null;
    const l1 = await create(1, null, itemName, toCode(itemName, 'MAT'), null);
    const l2 = l1 && await create(2, l1, dsan, toCode(dsan, 'MAT'), stage);
    const colorName = safeText(row.color_name), colorCode = safeText(row.color_code);
    if (!l2 || !colorName) continue;
    const ck = `${l2.id}::${norm(colorName)}::${norm(colorCode)}`;
    if (!seenC.has(ck)) { seenC.add(ck); counters.scannedColors++; }
    const l3 = await create(3, l2, colorName, toCode(colorName, 'CLR'), stage);
    // الكود التجاري فقط: لا يُنشأ مستوى 4 من اسم اللون أو الصفر
    if (l3 && colorCode && !isNoCommercialCode(colorCode, [colorName])) await create(4, l3, colorCode, toCode(colorCode, 'CLR'), stage);
  }
  counters.totalCreated = counters.createdLevel1 + counters.createdLevel2 + counters.createdLevel3 + counters.createdLevel4;
  return counters;
}
