import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { applyRelink } from './fabricTaxonomyService.js';
import {
  buildColorBarcodeCode,
  normalizeColorCode,
} from './cartelaColorService.js';
import {
  colorCodeFromCategoryOnly,
  colorNameFromCategory,
  materialCodeFromCategory,
} from '../utils/categoryBusinessValues.js';

type CatSnapshot = {
  id: string;
  parent_id: string | null;
  code: string;
  name: string;
};

export type CategoryMasterSyncResult = {
  itemsUpdated: number;
  colorsUpdated: number;
  cartelaColorsUpdated: number;
};

function norm(value: string): string {
  return value.trim().toLowerCase();
}

async function loadCategoryPath(
  client: PoolClient,
  companyId: string,
  categoryId: string,
): Promise<CatSnapshot[]> {
  const rows = await client.query<CatSnapshot>(
    `WITH RECURSIVE ancestors AS (
       SELECT id, parent_id, code, name, 0 AS depth
       FROM fabric_categories
       WHERE id = $1 AND company_id = $2
       UNION ALL
       SELECT c.id, c.parent_id, c.code, c.name, ancestors.depth + 1
       FROM fabric_categories c
       INNER JOIN ancestors ON c.id = ancestors.parent_id
     )
     SELECT id, parent_id, code, name
     FROM ancestors
     ORDER BY depth DESC`,
    [categoryId, companyId],
  );
  return rows.rows;
}

async function categoryDepth(client: PoolClient, companyId: string, categoryId: string): Promise<number> {
  const rows = await client.query<{ depth: number }>(
    `WITH RECURSIVE depth_cte AS (
       SELECT id, parent_id, 0 AS depth
       FROM fabric_categories
       WHERE id = $1 AND company_id = $2
       UNION ALL
       SELECT p.id, p.parent_id, depth_cte.depth + 1
       FROM fabric_categories p
       INNER JOIN depth_cte ON p.id = depth_cte.parent_id
     )
     SELECT MAX(depth)::int AS depth FROM depth_cte`,
    [categoryId, companyId],
  );
  return rows.rows[0]?.depth ?? 0;
}

/** Propagate fabric_categories edits to fabric_items / fabric_colors shown on rolls. */

/**
 * اللون الرئيسي (fabric_colors) كتالوج مشترك بين عشرات الخامات. تعديل كود/اسم لون بشجرة خامة واحدة لا يجوز أن يُغيّر السجل المشترك
 * (كان يغيّر كود اللون بكل الخامات الأخرى بصمت). إن كان اللون مستعملاً بخامات أخرى: نربط أتواب هذه الخامة (وألوان كارتيلاتها) بلون رئيسي
 * مطابق (اسم+كود) يُوجَد أو يُنشأ، ويبقى السجل القديم لغيرها؛ وإلا يُعدَّل السجل نفسه.
 * ربط الأتواب يتم عبر applyRelink فيُسجَّل ويُتراجع عنه من سجل عمليات التصنيف.
 */
export async function retargetItemColors(
  client: PoolClient, companyId: string, itemIds: string[], colorIds: string[], patch: { name?: string; code?: string }, reason: string,
): Promise<{ updated: number; cartelaColors: number; detached: number }> {
  let updated = 0, cartelaColors = 0, detached = 0;
  if (!itemIds.length) return { updated, cartelaColors, detached };
  for (const colorId of colorIds) {
    const cur = (await client.query<{ id: string; name_ar: string | null; name_tr: string | null; color_code: string | null; hex_color: string | null; is_active: boolean }>(
      `SELECT id, name_ar, name_tr, color_code, hex_color, is_active FROM fabric_colors WHERE id=$1 AND company_id=$2 FOR UPDATE`, [colorId, companyId])).rows[0];
    if (!cur) continue;
    const newName = patch.name !== undefined ? patch.name : String(cur.name_ar ?? '');
    const newCode = patch.code !== undefined ? patch.code : String(cur.color_code ?? '');
    const shared = (await client.query<{ n: number }>(
      `SELECT (
          (SELECT count(*) FROM fabric_rolls WHERE company_id=$1 AND color_id=$2 AND item_id <> ALL($3::uuid[]))
        + (SELECT count(*) FROM fabric_item_variants WHERE company_id=$1 AND color_id=$2 AND item_id <> ALL($3::uuid[]))
        + (SELECT count(*) FROM cartela_label_colors c JOIN cartela_labels cl ON cl.id=c.cartela_label_id AND cl.company_id=c.company_id
            WHERE c.company_id=$1 AND c.fabric_color_id=$2 AND (cl.fabric_item_id IS NULL OR cl.fabric_item_id <> ALL($3::uuid[])))
        )::int AS n`, [companyId, colorId, itemIds])).rows[0].n;
    if (!shared) {
      await client.query(`UPDATE fabric_colors SET name_ar=$3, color_code=$4, updated_at=now() WHERE id=$1 AND company_id=$2`, [colorId, companyId, newName, newCode]);
      updated += 1; continue;
    }
    // مشترك: لون هدف مطابق أو جديد، ثم إعادة ربط هذه الخامة فقط
    let target = (await client.query<{ id: string }>(
      `SELECT id FROM fabric_colors WHERE company_id=$1 AND id<>$2 AND is_active AND lower(btrim(coalesce(name_ar,'')))=lower(btrim($3)) AND lower(btrim(coalesce(color_code,'')))=lower(btrim($4)) ORDER BY created_at LIMIT 1`,
      [companyId, colorId, newName, newCode])).rows[0]?.id;
    if (!target) target = (await client.query<{ id: string }>(
      `INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,hex_color,is_active) VALUES ($1,$2,$3,$4,$5,true) RETURNING id`,
      [companyId, newName, patch.name !== undefined ? '' : String(cur.name_tr ?? ''), newCode || null, cur.hex_color])).rows[0].id;
    for (const itemId of itemIds) {
      const rolls = (await client.query<{ id: string }>(`SELECT id FROM fabric_rolls WHERE company_id=$1 AND item_id=$2 AND color_id=$3`, [companyId, itemId, colorId])).rows.map((r) => r.id);
      if (rolls.length) {
        await applyRelink(client as never, { companyId, userId: null, rollIds: rolls, targetItemId: itemId, targetColorId: target, reason, requestKey: `tree-edit:${randomUUID()}`, opType: 'TREE_EDIT_DETACH', allowStageCrossing: true });
        detached += rolls.length;
      }
      const cc = await client.query(
        `UPDATE cartela_label_colors c SET fabric_color_id=$4, updated_at=now() FROM cartela_labels cl
          WHERE cl.id=c.cartela_label_id AND cl.company_id=c.company_id AND c.company_id=$1 AND c.fabric_color_id=$2 AND cl.fabric_item_id=$3`, [companyId, colorId, itemId, target]);
      cartelaColors += cc.rowCount ?? 0;
    }
    updated += 1;
  }
  return { updated, cartelaColors, detached };
}

export async function syncCategoryUpdateToMasterData(
  client: PoolClient,
  companyId: string,
  before: CatSnapshot,
  after: CatSnapshot,
): Promise<CategoryMasterSyncResult> {
  const depth = await categoryDepth(client, companyId, before.id);
  let itemsUpdated = 0;
  let colorsUpdated = 0;
  let cartelaColorsUpdated = 0;

  if (depth === 0 && norm(before.name) !== norm(after.name)) {
    const materialNameCatId = after.id;
    // Only items explicitly linked to this L1 category — never by design code alone.
    const res = await client.query(
      `UPDATE fabric_items fi
       SET name = $3, updated_at = now()
       WHERE fi.company_id = $1
         AND fi.category_id = $2`,
      [companyId, materialNameCatId, after.name.trim()],
    );
    itemsUpdated = res.rowCount ?? 0;
  }

  if (depth === 1 && before.parent_id && norm(before.code) !== norm(after.code)) {
    const oldCode = materialCodeFromCategory(before);
    const newCode = materialCodeFromCategory(after);
    const l1 = await client.query<{ name: string }>(
      `SELECT name FROM fabric_categories WHERE id=$1 AND company_id=$2`,
      [before.parent_id, companyId],
    );
    const l1Name = l1.rows[0]?.name?.trim() ?? '';
    if (!l1Name) {
      return { itemsUpdated, colorsUpdated, cartelaColorsUpdated };
    }
    const res = await client.query(
      `UPDATE fabric_items fi
       SET internal_code = $5, updated_at = now()
       WHERE fi.company_id = $1
         AND trim(lower(fi.name)) = trim(lower($2::text))
         AND trim(lower(fi.internal_code)) = trim(lower($3::text))
         AND (
           fi.category_id = $4
           OR fi.category_id IN (
             SELECT id FROM fabric_categories WHERE company_id = $1 AND parent_id = $4
           )
         )`,
      [companyId, l1Name, oldCode, before.parent_id, newCode],
    );
    itemsUpdated = res.rowCount ?? 0;
  }

  if (depth === 2) {
    const oldColorName = colorNameFromCategory(before);
    const newColorName = colorNameFromCategory(after);
    if (norm(oldColorName) !== norm(newColorName)) {
      const path = await loadCategoryPath(client, companyId, before.id);
      const materialName = path[0];
      const materialCode = path[1];
      if (materialName && materialCode) {
        const ids = (await client.query<{ id: string }>(`SELECT id FROM fabric_items WHERE company_id=$1 AND trim(lower(name))=trim(lower($2::text)) AND trim(lower(internal_code))=trim(lower($3::text))`, [companyId, String(materialName.name ?? ''), materialCodeFromCategory(materialCode)])).rows.map((r) => r.id);
        const cols = (await client.query<{ id: string }>(`SELECT DISTINCT fr.color_id AS id FROM fabric_rolls fr JOIN fabric_colors fc ON fc.id=fr.color_id WHERE fr.company_id=$1 AND fr.item_id = ANY($2::uuid[]) AND trim(lower(coalesce(fc.name_ar,'')))=trim(lower($3::text))`, [companyId, ids, oldColorName])).rows.map((r) => r.id);
        const r2 = await retargetItemColors(client, companyId, ids, cols, { name: newColorName }, `تعديل اسم لون بالشجرة: ${oldColorName} → ${newColorName}`);
        const res = { rowCount: r2.updated };
        colorsUpdated = res.rowCount ?? 0;
        // الألوان الفرعية داخل الكارتيلات (نفس الخامة+الدسان فقط): الاسم يتبع الشجرة؛ الكود والباركود لا يتغيران
        const cres = await client.query(
          `UPDATE cartela_label_colors c
              SET name_ar = $3, updated_at = now()
             FROM cartela_labels cl
             LEFT JOIN fabric_items fi ON fi.id = cl.fabric_item_id AND fi.company_id = cl.company_id
            WHERE cl.id = c.cartela_label_id AND cl.company_id = c.company_id
              AND c.company_id = $1
              AND trim(lower(c.name_ar)) = trim(lower($2::text))
              AND (
                (fi.id IS NOT NULL AND trim(lower(fi.internal_code)) = trim(lower($4::text)) AND trim(lower(fi.name)) = trim(lower($5::text)))
              )`,
          [companyId, oldColorName, newColorName, materialCodeFromCategory(materialCode), String(materialName.name ?? '')],
        );
        cartelaColorsUpdated += cres.rowCount ?? 0;
      }
    }
  }

  if (depth === 3) {
    const oldColorCode = colorCodeFromCategoryOnly(before);
    const newColorCode = colorCodeFromCategoryOnly(after);
    if (norm(oldColorCode) !== norm(newColorCode)) {
    const path = await loadCategoryPath(client, companyId, before.id);
    const materialName = path[0];
    const materialCode = path[1];
    const colorName = path[2];
    if (materialName && materialCode && colorName) {
      const ids = (await client.query<{ id: string }>(`SELECT id FROM fabric_items WHERE company_id=$1 AND trim(lower(name))=trim(lower($2::text)) AND trim(lower(internal_code))=trim(lower($3::text))`, [companyId, String(materialName.name ?? ''), materialCodeFromCategory(materialCode)])).rows.map((r) => r.id);
      const cols = (await client.query<{ id: string }>(`SELECT DISTINCT fr.color_id AS id FROM fabric_rolls fr JOIN fabric_colors fc ON fc.id=fr.color_id WHERE fr.company_id=$1 AND fr.item_id = ANY($2::uuid[]) AND trim(lower(coalesce(fc.name_ar,'')))=trim(lower($3::text)) AND trim(lower(coalesce(fc.color_code,'')))=trim(lower($4::text))`, [companyId, ids, colorNameFromCategory(colorName), oldColorCode])).rows.map((r) => r.id);
      const r3 = await retargetItemColors(client, companyId, ids, cols, { code: newColorCode }, `تعديل كود لون بالشجرة: ${colorNameFromCategory(colorName)} ${oldColorCode} → ${newColorCode}`);
      const res = { rowCount: r3.updated };
      colorsUpdated = res.rowCount ?? 0;

      const cartelaRows = await client.query<{ id: string; cartela_label_id: string; serial_no: string }>(
        `SELECT c.id, c.cartela_label_id, cl.serial_no
         FROM cartela_label_colors c
         JOIN cartela_labels cl ON cl.id = c.cartela_label_id AND cl.company_id = c.company_id
         LEFT JOIN fabric_items fi ON fi.id = cl.fabric_item_id AND fi.company_id = cl.company_id
         WHERE c.company_id = $1
           AND trim(lower(c.color_code)) = trim(lower($2::text))
           -- نطاق الخامة+الدسان نفسهما فقط: لا نمسّ كارتيلات خامات أخرى تحمل الكود نفسه
           AND (
             (fi.id IS NOT NULL AND trim(lower(fi.internal_code)) = trim(lower($3::text)) AND trim(lower(fi.name)) = trim(lower($4::text)))
           )`,
        [companyId, oldColorCode, materialCodeFromCategory(materialCode), String(materialName.name ?? '')],
      );
      for (const row of cartelaRows.rows) {
        const serial = row.serial_no?.trim();
        if (!serial) continue;
        const nextCode = normalizeColorCode(newColorCode);
        const barcodeCode = buildColorBarcodeCode(serial, nextCode);
        await client.query(
          `UPDATE cartela_label_colors
           SET color_code = $3, barcode_code = $4, updated_at = now()
           WHERE id = $1 AND company_id = $2`,
          [row.id, companyId, nextCode, barcodeCode],
        );
        cartelaColorsUpdated += 1;
      }
    }
    }
  }

  return { itemsUpdated, colorsUpdated, cartelaColorsUpdated };
}

export type { CatSnapshot };
