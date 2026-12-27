import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { applyRelink, ensureVariant } from './fabricTaxonomyService.js';
import {
  buildColorBarcodeCode,
  normalizeColorCode,
} from './cartelaColorService.js';
import {
  colorCodeFromCategoryOnly,
  colorNameFromCategory,
  materialCodeFromCategory,
} from '../utils/categoryBusinessValues.js';
import { commercialItemCodeSql } from '../utils/commercialItemCode.js';
import {
  acquireTaxonomyLock,
  listColorSharingItems,
  snapshotHistoricalInvoiceLinesForColor,
  snapshotHistoricalInvoiceLinesForItem,
  withScopedBulkGuard,
} from './taxonomyHistorySnapshot.js';
import { resolveIsolatedColorForItem } from '../utils/isolatedColorResolver.js';

type CatSnapshot = {
  id: string;
  parent_id: string | null;
  code: string;
  name: string;
  fabric_stage?: string | null;
};

export type CategoryMasterSyncResult = {
  itemsUpdated: number;
  colorsUpdated: number;
  cartelaColorsUpdated: number;
  detachedRolls?: number;
  detachOperationIds?: string[];
  preservedBarcodes?: number;
};

export type CartelaColorChange = {
  id: string;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
};

export type VariantActiveChange = {
  id: string;
  before: { is_active: boolean };
  after: { is_active: boolean };
};

export type RetargetOptions = {
  preserveBarcodes?: boolean;
  updateCartelaText?: boolean;
  targetCartelaIds?: string[] | null;
  userId?: string | null;
  requestKey?: string;
  reactivateInactive?: boolean;
  oldName?: string;
  oldCode?: string;
  migrateVariants?: boolean;
  deactivateEmptySourceVariants?: boolean;
  forceIsolate?: boolean;
};

export type CategorySyncOptions = {
  targetItemIds?: string[] | null;
  targetCartelaIds?: string[] | null;
  preserveBarcodes?: boolean;
  updateStock?: boolean;
  updateCartelas?: boolean;
  userId?: string | null;
  requestKey?: string;
};

function norm(value: string): string {
  return value.trim().toLowerCase();
}

function conflictErr(message: string, code = 'CONFLICT') {
  return Object.assign(new Error(message), { code });
}

async function loadCategoryPath(
  client: PoolClient,
  companyId: string,
  categoryId: string,
): Promise<CatSnapshot[]> {
  const rows = await client.query<CatSnapshot>(
    `WITH RECURSIVE ancestors AS (
       SELECT id, parent_id, code, name, fabric_stage, 0 AS depth
       FROM fabric_categories
       WHERE id = $1 AND company_id = $2
       UNION ALL
       SELECT c.id, c.parent_id, c.code, c.name, c.fabric_stage, ancestors.depth + 1
       FROM fabric_categories c
       INNER JOIN ancestors ON c.id = ancestors.parent_id
     )
     SELECT id, parent_id, code, name, fabric_stage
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

/**
 * تحديث ألوان الكارتيلات المرتبطة بخامة محددة مع الحفاظ على الباركود المطبوع افتراضياً
 * وعدم مساس أي لون آخر يشترك بالكود أو بأي كارتيلة خارجية غير مرتبطة.
 */
async function syncCartelaColorRows(
  client: PoolClient,
  companyId: string,
  itemIds: string[],
  match: { oldColorId?: string | null; oldName?: string | null; oldCode?: string | null },
  next: { colorId?: string | null; name?: string | null; code?: string | null },
  opts: { preserveBarcodes: boolean; targetCartelaIds?: string[] | null },
): Promise<{ updated: number; preservedBarcodes: number; changes: CartelaColorChange[] }> {
  if (!itemIds.length) return { updated: 0, preservedBarcodes: 0, changes: [] };
  const filterCartelas = Array.isArray(opts.targetCartelaIds);
  if (filterCartelas && opts.targetCartelaIds!.length === 0) return { updated: 0, preservedBarcodes: 0, changes: [] };

  const conds = ['c.company_id = $1', 'cl.fabric_item_id = ANY($2::uuid[])'];
  const params: unknown[] = [companyId, itemIds];
  if (filterCartelas) {
    params.push(opts.targetCartelaIds);
    conds.push(`cl.id = ANY($${params.length}::uuid[])`);
  }
  if (match.oldColorId) {
    params.push(match.oldColorId);
    conds.push(`c.fabric_color_id = $${params.length}`);
  } else {
    if (match.oldName !== undefined && match.oldName !== null && match.oldName.trim()) {
      params.push(match.oldName.trim());
      conds.push(`lower(btrim(coalesce(c.name_ar, ''))) = lower(btrim($${params.length}::text))`);
    }
    if (match.oldCode !== undefined && match.oldCode !== null && match.oldCode.trim()) {
      params.push(match.oldCode.trim());
      conds.push(`lower(btrim(coalesce(c.color_code, ''))) = lower(btrim($${params.length}::text))`);
    }
  }
  conds.push(`cl.lifecycle = 'active'`);
  const rows = (await client.query<{ id: string; cartela_label_id: string; serial_no: string; fabric_color_id: string | null; color_code: string; name_ar: string; barcode_code: string }>(
    `SELECT c.id, c.cartela_label_id, cl.serial_no, c.fabric_color_id, c.color_code, c.name_ar, c.barcode_code
       FROM cartela_label_colors c
       JOIN cartela_labels cl ON cl.id = c.cartela_label_id AND cl.company_id = c.company_id
      WHERE ${conds.join(' AND ')}
      FOR UPDATE OF c`,
    params,
  )).rows;

  let updated = 0;
  let preservedBarcodes = 0;
  const changes: CartelaColorChange[] = [];
  for (const row of rows) {
    const sets: string[] = [];
    const uParams: unknown[] = [row.id, companyId];
    const beforeData: Record<string, unknown> = {};
    const afterData: Record<string, unknown> = {};
    if (next.colorId !== undefined && next.colorId !== null && next.colorId !== row.fabric_color_id) {
      uParams.push(next.colorId);
      sets.push(`fabric_color_id = $${uParams.length}`);
      beforeData.fabric_color_id = row.fabric_color_id ?? null;
      afterData.fabric_color_id = next.colorId;
    }
    if (next.name !== undefined && next.name !== null) {
      const nextName = next.name.trim();
      if (nextName !== (row.name_ar ?? '')) {
        uParams.push(nextName);
        sets.push(`name_ar = $${uParams.length}`);
        beforeData.name_ar = row.name_ar ?? null;
        afterData.name_ar = nextName;
      }
    }
    if (next.code !== undefined && next.code !== null) {
      const nextCode = normalizeColorCode(next.code);
      if (nextCode) {
        if (nextCode !== (row.color_code ?? '')) {
          uParams.push(nextCode);
          sets.push(`color_code = $${uParams.length}`);
          beforeData.color_code = row.color_code ?? null;
          afterData.color_code = nextCode;
        }
        if (opts.preserveBarcodes) {
          preservedBarcodes += 1;
        } else {
          const serial = row.serial_no?.trim();
          if (!serial) throw conflictErr('تعذّر إعادة توليد الباركود: الكارتيلة بلا رقم تسلسلي');
          const nextBarcode = buildColorBarcodeCode(serial, nextCode);
          if (nextBarcode !== (row.barcode_code ?? '')) {
            uParams.push(nextBarcode);
            sets.push(`barcode_code = $${uParams.length}`);
            beforeData.barcode_code = row.barcode_code ?? null;
            afterData.barcode_code = nextBarcode;
          }
        }
      }
    }
    if (!sets.length) continue;
    sets.push('updated_at = now()');
    try {
      await withScopedBulkGuard(client, () =>
        client.query(`UPDATE cartela_label_colors SET ${sets.join(', ')} WHERE id = $1 AND company_id = $2`, uParams),
      );
      changes.push({ id: row.id, before: beforeData, after: afterData });
      updated += 1;
    } catch (e: unknown) {
      const pgCode = (e as { code?: string; constraint?: string }).code;
      if (pgCode === '23505') {
        throw conflictErr(
          `تعارض عند تحديث الكارتيلة «${row.serial_no}»: كود اللون أو الباركود مستخدم مسبقاً في الكارتيلة نفسها`,
          'CONFLICT',
        );
      }
      throw e;
    }
  }
  return { updated, preservedBarcodes, changes };
}

/**
 * اللون الرئيسي (fabric_colors) كتالوج مشترك بين الخامات. تعديل كود/اسم لون لخامة محددة لا يجوز أن يُغيّر السجل المشترك.
 * إن كان اللون مستعملاً بخامات أخرى (أو شركة أخرى / لون عام): نربط أتواب ومتغيرات وكارتيلات الخامات المستهدفة فقط
 * بلون رئيسي فعّال مطابق (أو جديد) ونُثبت لقطة الفواتير التاريخية، مع الحفاظ على الباركودات المطبوعة افتراضياً.
 */
export async function retargetItemColors(
  client: PoolClient,
  companyId: string,
  itemIds: string[],
  colorIds: string[],
  patch: { name?: string; code?: string },
  reason: string,
  opts: RetargetOptions = {},
): Promise<{
  updated: number;
  cartelaColors: number;
  detached: number;
  operationIds: string[];
  duplicateOperationIds?: string[];
  preservedBarcodes: number;
  targetColorIds: string[];
  deactivatedVariants?: number;
}> {
  if (opts.userId) {
    await client.query("SELECT set_config('app.cartela_actor', $1, true)", [opts.userId]);
  }
  const preserveBarcodes = opts.preserveBarcodes !== false;
  let updated = 0, cartelaColors = 0, detached = 0, preservedBarcodes = 0, deactivatedVariants = 0;
  const operationIds: string[] = [];
  const duplicateOperationIds: string[] = [];
  const targetColorIds: string[] = [];
  if (!itemIds.length) return { updated, cartelaColors, detached, operationIds, duplicateOperationIds, preservedBarcodes, targetColorIds, deactivatedVariants };

  const itemSet = new Set(itemIds);
  for (const colorId of colorIds) {
    const cur = (await client.query<{
      id: string; company_id: string | null; name_ar: string | null; name_tr: string | null; color_code: string | null; hex_color: string | null; is_active: boolean;
    }>(
      `SELECT id, company_id, name_ar, name_tr, color_code, hex_color, is_active
         FROM fabric_colors WHERE id=$1 AND (company_id=$2 OR company_id IS NULL) FOR UPDATE`,
      [colorId, companyId],
    )).rows[0];
    if (!cur) continue;
    const oldName = String(cur.name_ar ?? '').trim();
    const oldCode = String(cur.color_code ?? '').trim();
    const newName = (patch.name !== undefined ? patch.name : String(cur.name_ar ?? '')).trim();
    const newCode = (patch.code !== undefined ? patch.code : String(cur.color_code ?? '')).trim();
    const nameChanged = norm(newName) !== norm(oldName);
    const codeChanged = norm(newCode) !== norm(oldCode);

    const sharing = await listColorSharingItems(client, companyId, colorId);
    const sharedOutside =
      cur.company_id === null ||
      sharing.some((s) => s.otherCompany || !itemSet.has(s.itemId));
    // تحقق أيضاً من ألوان كارتيلات غير مرتبطة بخامة وتشير لهذا الـcolorId
    const unlinkedCc = Number((await client.query<{ n: string }>(
      `SELECT count(*)::text n FROM cartela_label_colors c
         JOIN cartela_labels cl ON cl.id=c.cartela_label_id AND cl.company_id=c.company_id
        WHERE c.company_id=$1 AND c.fabric_color_id=$2 AND cl.fabric_item_id IS NULL`,
      [companyId, colorId],
    )).rows[0]?.n ?? 0);
    const shared = sharedOutside || unlinkedCc > 0;

    if (!shared && cur.company_id === companyId && !opts.forceIsolate) {
      const oldNameTr = String(cur.name_tr ?? '').trim();
      const clearNameTr = nameChanged && oldNameTr !== '' && norm(oldNameTr) === norm(oldName);
      const colorChanged = nameChanged || codeChanged || clearNameTr;
      const opKey = opts.requestKey ? `${opts.requestKey}:color-tr:${colorId}` : `tree-color:${randomUUID()}`;
      if (opts.requestKey) {
        const prev = await client.query<{ id: string }>(
          `SELECT id FROM taxonomy_operations WHERE company_id=$1 AND request_key=$2`,
          [companyId, opKey],
        );
        if (prev.rows.length) {
          operationIds.push(prev.rows[0].id);
          duplicateOperationIds.push(prev.rows[0].id);
          targetColorIds.push(colorId);
          continue;
        }
      }
      let opId: string | null = null;
      if (colorChanged) {
        await snapshotHistoricalInvoiceLinesForColor(client, companyId, colorId);
        await client.query(
          `UPDATE fabric_colors
              SET name_ar=$3,
                  name_tr=CASE WHEN $5 THEN '' ELSE name_tr END,
                  color_code=$4,
                  updated_at=now()
            WHERE id=$1 AND company_id=$2`,
          [colorId, companyId, newName, newCode || null, clearNameTr],
        );
        const { logChange, logOperation } = await import('./fabricTaxonomyService.js');
        opId = await logOperation(client as never, companyId, 'EDIT_COLOR', opKey, reason.trim() || 'تعديل اللون من الشجرة', opts.userId ?? null);
        await logChange(
          client as never,
          opId,
          'color',
          colorId,
          { name_ar: cur.name_ar ?? null, name_tr: cur.name_tr ?? null, color_code: cur.color_code ?? null },
          { name_ar: newName, name_tr: clearNameTr ? '' : (cur.name_tr ?? null), color_code: newCode || null },
        );
        operationIds.push(opId);
      }
      if (opts.updateCartelaText) {
        const synced = await syncCartelaColorRows(
          client,
          companyId,
          itemIds,
          { oldColorId: colorId },
          { colorId, name: patch.name, code: patch.code },
          { preserveBarcodes, targetCartelaIds: opts.targetCartelaIds },
        );
        cartelaColors += synced.updated;
        preservedBarcodes += synced.preservedBarcodes;
        if (opId && synced.changes.length) {
          await client.query(
            `UPDATE taxonomy_operations SET summary = COALESCE(summary, '{}'::jsonb) || $2::jsonb WHERE id=$1 AND company_id=$3`,
            [opId, JSON.stringify({ cartelaChanges: synced.changes }), companyId],
          );
        }
      }
      targetColorIds.push(colorId);
      if (colorChanged || opts.updateCartelaText) updated += 1;
      continue;
    }

    // مشترك: لون هدف فعّال معزول لهذه الخامة (أو جديد عند التداخل مع خامات أخرى)
    let targetId: string;
    let colorCreated = false;
    if (itemIds.length === 1) {
      const isolated = await resolveIsolatedColorForItem(client, {
        companyId,
        itemId: itemIds[0],
        nameAr: newName,
        nameTr: nameChanged ? '' : String(cur.name_tr ?? ''),
        colorCode: newCode,
        hexColor: cur.hex_color,
        excludeColorId: colorId,
        allowCreate: true,
        reactivateInactive: opts.reactivateInactive,
        throwOnInactive: true,
        matchCodeAsCommercial: false,
      });
      targetId = isolated.id!;
      colorCreated = isolated.created;
    } else {
      await acquireTaxonomyLock(client, `color|${companyId}|${norm(newName)}|${norm(newCode)}`);
      const target = (await client.query<{ id: string; is_active: boolean }>(
        `SELECT fc.id, fc.is_active FROM fabric_colors fc
          WHERE fc.company_id=$1 AND fc.id<>$2
            AND lower(btrim(coalesce(fc.name_ar,'')))=lower(btrim($3))
            AND lower(btrim(coalesce(fc.color_code,'')))=lower(btrim($4))
            AND NOT EXISTS (SELECT 1 FROM fabric_rolls r WHERE r.color_id=fc.id AND (r.company_id<>$1 OR NOT (r.item_id = ANY($5::uuid[]))))
          ORDER BY fc.is_active DESC, fc.created_at LIMIT 1`,
        [companyId, colorId, newName, newCode, itemIds],
      )).rows[0];
      if (target && !target.is_active && !opts.reactivateInactive) {
        throw conflictErr(`يوجد تعريف لون معطّل مطابق («${newName} / ${newCode}») — أعد تفعيله صراحةً أولاً`, 'CONFLICT');
      }
      if (target && !target.is_active && opts.reactivateInactive) {
        await client.query(`UPDATE fabric_colors SET is_active=true, updated_at=now() WHERE id=$1 AND company_id=$2`, [target.id, companyId]);
      }
      if (target?.id) {
        targetId = target.id;
      } else {
        targetId = (await client.query<{ id: string }>(
          `INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,hex_color,is_active)
           VALUES ($1,$2,$3,$4,$5,true) RETURNING id`,
          [companyId, newName, nameChanged ? '' : String(cur.name_tr ?? ''), newCode || null, cur.hex_color],
        )).rows[0].id;
        colorCreated = true;
      }
    }
    let colorCreatedAttached = false;
    for (const itemId of itemIds) {
      if (opts.migrateVariants) {
        const srcVars = (await client.query<{ id: string; width_cm: string | null; gsm: string | null }>(
          `SELECT id, width_cm, gsm FROM fabric_item_variants WHERE company_id=$1 AND item_id=$2 AND color_id=$3`,
          [companyId, itemId, colorId],
        )).rows;
        for (const sv of srcVars) {
          const ex = (await client.query<{ id: string }>(
            `SELECT id FROM fabric_item_variants WHERE company_id=$1 AND item_id=$2 AND color_id=$3 AND width_cm IS NOT DISTINCT FROM $4::numeric AND gsm IS NOT DISTINCT FROM $5::numeric AND id<>$6 AND is_active LIMIT 1`,
            [companyId, itemId, targetId, sv.width_cm, sv.gsm, sv.id],
          )).rows[0];
          if (ex) await client.query(`UPDATE fabric_item_variants SET is_active=false, updated_at=now() WHERE id=$1 AND company_id=$2`, [sv.id, companyId]);
          else await client.query(`UPDATE fabric_item_variants SET color_id=$3, updated_at=now() WHERE id=$1 AND company_id=$2`, [sv.id, companyId, targetId]);
        }
      }
      const rolls = (await client.query<{ id: string }>(
        `SELECT id FROM fabric_rolls WHERE company_id=$1 AND item_id=$2 AND color_id=$3`,
        [companyId, itemId, colorId],
      )).rows.map((r) => r.id);
      let opId: string | null = null;
      let isDupOp = false;
      const itemTracker = { createdVariantIds: [] as string[], reactivatedVariantIds: [] as string[] };
      const itemCreatedColorIds = colorCreated && !colorCreatedAttached ? [targetId] : [];
      if (rolls.length) {
        const rl = await applyRelink(client as never, {
          companyId,
          userId: opts.userId ?? null,
          rollIds: rolls,
          targetItemId: itemId,
          targetColorId: targetId,
          reason,
          requestKey: opts.requestKey ? `${opts.requestKey}:${itemId}:${colorId}` : `tree-edit:${randomUUID()}`,
          opType: 'TREE_EDIT_DETACH',
          allowStageCrossing: true,
          reactivateInactive: opts.reactivateInactive,
          createdColorIds: itemCreatedColorIds,
        });
        opId = rl.operationId;
        isDupOp = Boolean(rl.duplicate);
        if (itemCreatedColorIds.length) colorCreatedAttached = true;
        operationIds.push(rl.operationId);
        if (!isDupOp) detached += rolls.length;
      } else {
        // إن كان هناك variant فعال بدون أتواب نضمن وجود variant فعال للّون الجديد
        const hasVar = await client.query(
          `SELECT 1 FROM fabric_item_variants WHERE company_id=$1 AND item_id=$2 AND color_id=$3 AND is_active LIMIT 1`,
          [companyId, itemId, colorId],
        );
        if (hasVar.rows.length) {
          await ensureVariant(client as never, companyId, itemId, targetId, {
            reactivateInactive: opts.reactivateInactive,
            tracker: itemTracker,
          });
        }
      }
      const synced = isDupOp
        ? { updated: 0, preservedBarcodes: 0, changes: [] as CartelaColorChange[] }
        : await syncCartelaColorRows(
            client,
            companyId,
            [itemId],
            { oldColorId: colorId },
            {
              colorId: targetId,
              name: opts.updateCartelaText ? (patch.name !== undefined ? newName : undefined) : undefined,
              code: opts.updateCartelaText ? (patch.code !== undefined ? newCode : undefined) : undefined,
            },
            { preserveBarcodes, targetCartelaIds: opts.targetCartelaIds },
          );
      cartelaColors += synced.updated;
      preservedBarcodes += synced.preservedBarcodes;

      const variantChanges: VariantActiveChange[] = [];
      if (!isDupOp && opts.deactivateEmptySourceVariants && !opts.migrateVariants && targetId !== colorId) {
        const leftUse = (await client.query<{ n: string }>(
          `SELECT (
             (SELECT count(*) FROM fabric_rolls WHERE company_id=$1 AND item_id=$2 AND color_id=$3)
             + (SELECT count(*) FROM cartela_label_colors c JOIN cartela_labels cl ON cl.id=c.cartela_label_id AND cl.company_id=c.company_id
                 WHERE c.company_id=$1 AND cl.fabric_item_id=$2 AND c.fabric_color_id=$3)
           )::text AS n`,
          [companyId, itemId, colorId],
        )).rows[0]?.n ?? '1';
        if (Number(leftUse) === 0) {
          const oldVars = (await client.query<{ id: string }>(
            `SELECT id FROM fabric_item_variants WHERE company_id=$1 AND item_id=$2 AND color_id=$3 AND is_active=true FOR UPDATE`,
            [companyId, itemId, colorId],
          )).rows;
          for (const ov of oldVars) {
            await client.query(`UPDATE fabric_item_variants SET is_active=false, updated_at=now() WHERE id=$1 AND company_id=$2`, [ov.id, companyId]);
            variantChanges.push({ id: ov.id, before: { is_active: true }, after: { is_active: false } });
            deactivatedVariants += 1;
          }
        }
      }

      const emptyCreatedColors = !opId && colorCreated && !colorCreatedAttached ? [targetId] : [];
      if (!isDupOp && opId && (synced.changes.length || variantChanges.length)) {
        const patchSummary = JSON.stringify({
          ...(synced.changes.length ? { cartelaChanges: synced.changes } : {}),
          ...(variantChanges.length ? { variantChanges } : {}),
        });
        await client.query(
          `UPDATE taxonomy_operations SET summary = COALESCE(summary, '{}'::jsonb) || $2::jsonb WHERE id=$1 AND company_id=$3`,
          [opId, patchSummary, companyId],
        );
      } else if (!opId && (synced.changes.length || variantChanges.length || itemTracker.createdVariantIds.length || itemTracker.reactivatedVariantIds.length || emptyCreatedColors.length)) {
        if (emptyCreatedColors.length) colorCreatedAttached = true;
        const emptyKey = opts.requestKey ? `${opts.requestKey}:${itemId}:${colorId}:empty` : `tree-edit:${randomUUID()}`;
        const prev = await client.query<{ id: string }>(`SELECT id FROM taxonomy_operations WHERE company_id=$1 AND request_key=$2`, [companyId, emptyKey]);
        if (prev.rows.length) {
          operationIds.push(prev.rows[0].id);
        } else {
          const summary = {
            rolls: 0,
            alreadyCorrect: 0,
            meters: 0,
            kg: 0,
            targetItemId: itemId,
            targetColorId: targetId,
            ...(synced.changes.length ? { cartelaChanges: synced.changes } : {}),
            ...(variantChanges.length ? { variantChanges } : {}),
            ...(itemTracker.createdVariantIds.length ? { createdVariantIds: itemTracker.createdVariantIds } : {}),
            ...(itemTracker.reactivatedVariantIds.length ? { reactivatedVariantIds: itemTracker.reactivatedVariantIds } : {}),
            ...(emptyCreatedColors.length ? { createdColorIds: emptyCreatedColors } : {}),
          };
          const insOp = await client.query<{ id: string }>(
            `INSERT INTO taxonomy_operations(company_id,op_type,request_key,reason,user_id,summary)
             VALUES ($1,'TREE_EDIT_DETACH',$2,$3,$4,$5::jsonb) RETURNING id`,
            [companyId, emptyKey, reason.trim() || 'عزل لون مشترك', opts.userId ?? null, JSON.stringify(summary)],
          );
          operationIds.push(insOp.rows[0].id);
        }
      }
    }
    targetColorIds.push(targetId);
    updated += 1;
  }
  return { updated, cartelaColors, detached, operationIds, duplicateOperationIds, preservedBarcodes, targetColorIds, deactivatedVariants };
}

function stageCond(alias: string, stage: string | null | undefined): string {
  if (stage === 'RAW') return `${alias}.fabric_stage = 'RAW'`;
  if (stage === 'FINISHED') return `${alias}.fabric_stage IS DISTINCT FROM 'RAW'`;
  return 'TRUE';
}

/**
 * يربط تعديل عقدة الشجرة وتحديث نص الكارتيلة بالعمليات الناتجة عنه، حتى يعيد التراجع (undoOperation)
 * اللون والشجرة والكارتيلة معاً ذرياً أو يرفض بأمان بلا تغيير جزئي.
 * اسم اللون الواحد قد يحمل عدة أكواد فينتج عدة عمليات: تُسجَّل كمجموعة واحدة (treeEditGroup) تُتراجَع معاً،
 * والأولى فيها تحمل تغيير الشجرة ونص الكارتيلة لأنه آخر ما كُتب. الترتيب معكوس عن التنفيذ: العملية التي أنشأت
 * اللون الجديد تُتراجَع أخيراً بعد أن تتركه بقية العمليات، وإلا بقي اللون ومتغيره يتيمين.
 */
async function attachTreeAndCartelaChangesToOps(
  client: PoolClient,
  companyId: string,
  freshOpIds: string[],
  before: CatSnapshot,
  after: CatSnapshot,
  cartelaChanges: CartelaColorChange[],
): Promise<void> {
  if (!freshOpIds.length) return;
  const opsRes = await client.query<{ id: string; op_type: string; summary: Record<string, unknown> | null }>(
    `SELECT id, op_type, summary FROM taxonomy_operations WHERE company_id=$1 AND id = ANY($2::uuid[]) FOR UPDATE`,
    [companyId, freshOpIds],
  );
  const ordered = freshOpIds.map((id) => opsRes.rows.find((r) => r.id === id)).filter((r) => r !== undefined);
  const op = ordered.find((r) => r.op_type === 'EDIT_COLOR') ?? ordered[ordered.length - 1];
  if (!op) return;
  if (ordered.length > 1) {
    const group = [op.id, ...ordered.filter((r) => r.id !== op.id).map((r) => r.id).reverse()];
    await client.query(
      `UPDATE taxonomy_operations SET summary = COALESCE(summary, '{}'::jsonb) || $2::jsonb WHERE company_id=$1 AND id = ANY($3::uuid[])`,
      [companyId, JSON.stringify({ treeEditGroup: group }), group],
    );
  }
  const catBefore: Record<string, unknown> = {};
  const catAfter: Record<string, unknown> = {};
  if ((before.name ?? null) !== (after.name ?? null)) {
    catBefore.name = before.name ?? null;
    catAfter.name = after.name ?? null;
  }
  if ((before.code ?? null) !== (after.code ?? null)) {
    catBefore.code = before.code ?? null;
    catAfter.code = after.code ?? null;
  }
  if (Object.keys(catBefore).length) {
    const existsCat = await client.query(
      `SELECT 1 FROM taxonomy_operation_changes WHERE operation_id=$1 AND entity_type='category' AND entity_id=$2 LIMIT 1`,
      [op.id, before.id],
    );
    if (!existsCat.rows.length) {
      const { logChange } = await import('./fabricTaxonomyService.js');
      await logChange(client as never, op.id, 'category', before.id, catBefore, catAfter);
    }
  }
  const existingCc = Array.isArray(op.summary?.cartelaChanges) ? op.summary!.cartelaChanges : [];
  if (cartelaChanges.length) {
    await client.query(
      `UPDATE taxonomy_operations SET summary = COALESCE(summary, '{}'::jsonb) || $2::jsonb WHERE id=$1 AND company_id=$3`,
      [op.id, JSON.stringify({ cartelaChanges: [...existingCc, ...cartelaChanges] }), companyId],
    );
  }
}

export async function syncCategoryUpdateToMasterData(
  client: PoolClient,
  companyId: string,
  before: CatSnapshot,
  after: CatSnapshot,
  opts: CategorySyncOptions = {},
): Promise<CategoryMasterSyncResult> {
  if (opts.userId) {
    await client.query("SELECT set_config('app.cartela_actor', $1, true)", [opts.userId]);
  }
  const preserveBarcodes = opts.preserveBarcodes !== false;
  const updateStock = opts.updateStock !== false;
  const updateCartelas = opts.updateCartelas !== false;
  const depth = await categoryDepth(client, companyId, before.id);
  let itemsUpdated = 0;
  let colorsUpdated = 0;
  let cartelaColorsUpdated = 0;
  let detachedRolls = 0;
  let preservedBarcodes = 0;
  const detachOperationIds: string[] = [];

  if (depth === 0 && norm(before.name) !== norm(after.name)) {
    const scope = Array.isArray(opts.targetItemIds) && opts.targetItemIds.length
      ? await client.query<{ id: string }>(
          `SELECT id FROM fabric_items WHERE company_id=$1 AND category_id=$2 AND id = ANY($3::uuid[])`,
          [companyId, after.id, opts.targetItemIds],
        )
      : await client.query<{ id: string }>(
          `SELECT id FROM fabric_items WHERE company_id=$1 AND category_id=$2`,
          [companyId, after.id],
        );
    for (const it of scope.rows) await snapshotHistoricalInvoiceLinesForItem(client, companyId, it.id);
    if (scope.rows.length) {
      const res = await client.query(
        `UPDATE fabric_items SET name=$3, updated_at=now() WHERE company_id=$1 AND id = ANY($2::uuid[])`,
        [companyId, scope.rows.map((r) => r.id), after.name.trim()],
      );
      itemsUpdated = res.rowCount ?? 0;
    }
  }

  if (depth === 1 && before.parent_id && norm(before.code) !== norm(after.code)) {
    const oldCode = materialCodeFromCategory(before);
    const newCode = materialCodeFromCategory(after);
    const l1 = await client.query<{ name: string; fabric_stage: string | null }>(
      `SELECT name, fabric_stage FROM fabric_categories WHERE id=$1 AND company_id=$2`,
      [before.parent_id, companyId],
    );
    const l1Name = l1.rows[0]?.name?.trim() ?? '';
    const nodeStage = before.fabric_stage ?? l1.rows[0]?.fabric_stage ?? null;
    if (!l1Name) {
      return { itemsUpdated, colorsUpdated, cartelaColorsUpdated, detachedRolls, detachOperationIds, preservedBarcodes };
    }
    const targetParams: unknown[] = [companyId, l1Name, oldCode, before.parent_id];
    let itemScopeSql = '';
    if (Array.isArray(opts.targetItemIds)) {
      if (!opts.targetItemIds.length) {
        return { itemsUpdated, colorsUpdated, cartelaColorsUpdated, detachedRolls, detachOperationIds, preservedBarcodes };
      }
      targetParams.push(opts.targetItemIds);
      itemScopeSql = ` AND fi.id = ANY($${targetParams.length}::uuid[])`;
    }
    const matched = (await client.query<{ id: string }>(
      `SELECT fi.id FROM fabric_items fi
        WHERE fi.company_id=$1
          AND trim(lower(fi.name))=trim(lower($2::text))
          AND (trim(lower(${commercialItemCodeSql('fi')}))=trim(lower($3::text)) OR trim(lower(fi.internal_code))=trim(lower($3::text)))
          AND ${stageCond('fi', nodeStage)}
          AND (
            fi.category_id = $4
            OR fi.category_id IN (SELECT id FROM fabric_categories WHERE company_id=$1 AND parent_id=$4)
            OR fi.category_id IS NULL
          )${itemScopeSql}`,
      targetParams,
    )).rows.map((r) => r.id);
    for (const id of matched) await snapshotHistoricalInvoiceLinesForItem(client, companyId, id);
    if (matched.length) {
      const res = await client.query(
        `UPDATE fabric_items fi
            SET internal_code = CASE WHEN fi.internal_code ~* '^(IMP-AUTO-|AUTO-)' THEN fi.internal_code ELSE $3 END,
                supplier_code = CASE WHEN NULLIF(btrim(coalesce(fi.supplier_code, '')), '') IS NOT NULL THEN $3 ELSE fi.supplier_code END,
                updated_at = now()
          WHERE fi.company_id=$1 AND fi.id = ANY($2::uuid[])`,
        [companyId, matched, newCode],
      );
      itemsUpdated = res.rowCount ?? 0;
    }
  }

  if (depth === 2) {
    const oldColorName = colorNameFromCategory(before);
    const newColorName = colorNameFromCategory(after);
    if (norm(oldColorName) !== norm(newColorName)) {
      const path = await loadCategoryPath(client, companyId, before.id);
      const materialName = path[0];
      const materialCode = path[1];
      const nodeStage = before.fabric_stage ?? materialCode?.fabric_stage ?? materialName?.fabric_stage ?? null;
      if (materialName && materialCode) {
        const dsan = materialCodeFromCategory(materialCode);
        const mName = String(materialName.name ?? '');
        const itemParams: unknown[] = [companyId, mName, dsan];
        let itemFilter = '';
        if (Array.isArray(opts.targetItemIds)) {
          itemParams.push(opts.targetItemIds);
          itemFilter = ` AND fi.id = ANY($${itemParams.length}::uuid[])`;
        }
        const ids = (await client.query<{ id: string }>(
          `SELECT fi.id FROM fabric_items fi
            WHERE fi.company_id=$1
              AND trim(lower(fi.name))=trim(lower($2::text))
              AND (trim(lower(${commercialItemCodeSql('fi')}))=trim(lower($3::text)) OR trim(lower(fi.internal_code))=trim(lower($3::text)))
              AND ${stageCond('fi', nodeStage)}${itemFilter}`,
          itemParams,
        )).rows.map((r) => r.id);
        let freshOpIds: string[] = [];
        let allDup = false;
        if (updateStock && ids.length) {
          const cols = (await client.query<{ id: string }>(
            `SELECT DISTINCT x.color_id AS id
               FROM (
                 SELECT fr.color_id FROM fabric_rolls fr WHERE fr.company_id=$1 AND fr.item_id = ANY($2::uuid[]) AND fr.color_id IS NOT NULL
                 UNION
                 SELECT fv.color_id FROM fabric_item_variants fv WHERE fv.company_id=$1 AND fv.item_id = ANY($2::uuid[]) AND fv.is_active
                 UNION
                 SELECT cc.fabric_color_id AS color_id
                   FROM cartela_label_colors cc
                   JOIN cartela_labels cl ON cl.id = cc.cartela_label_id AND cl.company_id = cc.company_id
                  WHERE cc.company_id=$1 AND cl.fabric_item_id = ANY($2::uuid[]) AND cl.lifecycle='active' AND cc.fabric_color_id IS NOT NULL
               ) x
               JOIN fabric_colors fc ON fc.id = x.color_id
              WHERE trim(lower(coalesce(fc.name_ar,'')))=trim(lower($3::text))`,
            [companyId, ids, oldColorName],
          )).rows.map((r) => r.id);
          const r2 = await retargetItemColors(
            client, companyId, ids, cols, { name: newColorName },
            `تعديل اسم لون بالشجرة: ${oldColorName} → ${newColorName}`,
            {
              preserveBarcodes,
              targetCartelaIds: opts.targetCartelaIds,
              userId: opts.userId,
              updateCartelaText: false,
              requestKey: opts.requestKey,
            },
          );
          colorsUpdated = r2.updated;
          detachedRolls += r2.detached;
          detachOperationIds.push(...r2.operationIds);
          const dupSet = new Set(r2.duplicateOperationIds ?? []);
          freshOpIds = r2.operationIds.filter((id) => !dupSet.has(id));
          allDup = r2.operationIds.length > 0 && freshOpIds.length === 0;
        }
        let ccChanges: CartelaColorChange[] = [];
        if (updateCartelas && ids.length && !allDup) {
          const cs = await syncCartelaColorRows(
            client, companyId, ids,
            { oldName: oldColorName },
            { name: newColorName },
            { preserveBarcodes: true, targetCartelaIds: opts.targetCartelaIds },
          );
          cartelaColorsUpdated += cs.updated;
          ccChanges = cs.changes;
        }
        await attachTreeAndCartelaChangesToOps(client, companyId, freshOpIds, before, after, ccChanges);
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
      const nodeStage = before.fabric_stage ?? colorName?.fabric_stage ?? materialCode?.fabric_stage ?? materialName?.fabric_stage ?? null;
      if (materialName && materialCode && colorName) {
        const dsan = materialCodeFromCategory(materialCode);
        const mName = String(materialName.name ?? '');
        const cName = colorNameFromCategory(colorName);
        const itemParams: unknown[] = [companyId, mName, dsan];
        let itemFilter = '';
        if (Array.isArray(opts.targetItemIds)) {
          itemParams.push(opts.targetItemIds);
          itemFilter = ` AND fi.id = ANY($${itemParams.length}::uuid[])`;
        }
        const ids = (await client.query<{ id: string }>(
          `SELECT fi.id FROM fabric_items fi
            WHERE fi.company_id=$1
              AND trim(lower(fi.name))=trim(lower($2::text))
              AND (trim(lower(${commercialItemCodeSql('fi')}))=trim(lower($3::text)) OR trim(lower(fi.internal_code))=trim(lower($3::text)))
              AND ${stageCond('fi', nodeStage)}${itemFilter}`,
          itemParams,
        )).rows.map((r) => r.id);
        let freshOpIds: string[] = [];
        let allDup = false;
        if (updateStock && ids.length) {
          const cols = (await client.query<{ id: string }>(
            `SELECT DISTINCT x.color_id AS id
               FROM (
                 SELECT fr.color_id FROM fabric_rolls fr WHERE fr.company_id=$1 AND fr.item_id = ANY($2::uuid[]) AND fr.color_id IS NOT NULL
                 UNION
                 SELECT fv.color_id FROM fabric_item_variants fv WHERE fv.company_id=$1 AND fv.item_id = ANY($2::uuid[]) AND fv.is_active
                 UNION
                 SELECT cc.fabric_color_id AS color_id
                   FROM cartela_label_colors cc
                   JOIN cartela_labels cl ON cl.id = cc.cartela_label_id AND cl.company_id = cc.company_id
                  WHERE cc.company_id=$1 AND cl.fabric_item_id = ANY($2::uuid[]) AND cl.lifecycle='active' AND cc.fabric_color_id IS NOT NULL
               ) x
               JOIN fabric_colors fc ON fc.id = x.color_id
              WHERE trim(lower(coalesce(fc.name_ar,'')))=trim(lower($3::text))
                AND trim(lower(coalesce(fc.color_code,'')))=trim(lower($4::text))`,
            [companyId, ids, cName, oldColorCode],
          )).rows.map((r) => r.id);
          const r3 = await retargetItemColors(
            client, companyId, ids, cols, { code: newColorCode },
            `تعديل كود لون بالشجرة: ${cName} ${oldColorCode} → ${newColorCode}`,
            {
              preserveBarcodes,
              targetCartelaIds: opts.targetCartelaIds,
              userId: opts.userId,
              updateCartelaText: false,
              requestKey: opts.requestKey,
            },
          );
          colorsUpdated = r3.updated;
          detachedRolls += r3.detached;
          detachOperationIds.push(...r3.operationIds);
          const dupSet = new Set(r3.duplicateOperationIds ?? []);
          freshOpIds = r3.operationIds.filter((id) => !dupSet.has(id));
          allDup = r3.operationIds.length > 0 && freshOpIds.length === 0;
        }
        // إصلاح G-04: فلتر name_ar إلزامي حتى لا نمسّ لوناً آخر يشترك بالكود نفسه، والباركود محفوظ افتراضياً!
        let ccChanges: CartelaColorChange[] = [];
        if (updateCartelas && ids.length && !allDup) {
          const cs = await syncCartelaColorRows(
            client, companyId, ids,
            { oldName: cName, oldCode: oldColorCode },
            { code: newColorCode },
            { preserveBarcodes, targetCartelaIds: opts.targetCartelaIds },
          );
          cartelaColorsUpdated += cs.updated;
          preservedBarcodes += cs.preservedBarcodes;
          ccChanges = cs.changes;
        }
        await attachTreeAndCartelaChangesToOps(client, companyId, freshOpIds, before, after, ccChanges);
      }
    }
  }

  return { itemsUpdated, colorsUpdated, cartelaColorsUpdated, detachedRolls, detachOperationIds, preservedBarcodes };
}

export type { CatSnapshot };
