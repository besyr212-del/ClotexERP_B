/**
 * استعادة الحالات المؤكَّدة فقط من خلل «الألوان المشتركة» (تعديل شجرة خامة غيّر ماستر لون مشتركاً فتغيّر كود مخزون خامات أخرى).
 * الحالة «مؤكدة» عند تحقق كل ما يلي على قاعدة البيانات الحية لحظة التنفيذ:
 *  - الدليل (من نسخة احتياطية): كود ماستر اللون القديم = oldCode ويخالف كوده الحالي؛
 *  - الخامة (اسم + كود تجاري) لها في الشجرة عقدة لون بنفس الاسم وكودها = oldCode فقط وليس الكود الحالي (أي أن تعديلاً صحيحاً لاحقاً لم يغيّرها).
 * التنفيذ: retargetItemColors (ربط أتواب تلك الخامة فقط بماستر مطابق/جديد + عملية تصنيف TREE_EDIT_DETACH قابلة للتراجع) —
 * لا تعديل لأي خامة أخرى ولا لكمية/باركود/تكلفة/حجز، ولا حذف.
 */
import type { PoolClient } from 'pg';
import { commercialItemCodeSql } from '../utils/commercialItemCode.js';
import { retargetItemColors } from './syncCategoryToMasterData.js';

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> };

export type RestoreEvidence = { colorId: string; oldCode: string; source: string };
export type RestoreCase = {
  colorId: string; colorName: string; currentCode: string; oldCode: string; source: string;
  items: Array<{ itemId: string; material: string; commercialCode: string; rolls: number; meters: number; kg: number }>;
  skipped: Array<{ itemId: string; material: string; reason: string }>;
};

export async function planSharedColorRestore(db: Db, companyId: string, evidence: RestoreEvidence[]): Promise<RestoreCase[]> {
  const out: RestoreCase[] = [];
  for (const ev of evidence) {
    const c = (await db.query(`SELECT id, name_ar, color_code FROM fabric_colors WHERE id=$1 AND company_id=$2`, [ev.colorId, companyId])).rows[0];
    if (!c) continue;
    const kase: RestoreCase = { colorId: ev.colorId, colorName: String(c.name_ar ?? ''), currentCode: String(c.color_code ?? ''), oldCode: ev.oldCode, source: ev.source, items: [], skipped: [] };
    if (kase.currentCode.trim().toLowerCase() === ev.oldCode.trim().toLowerCase()) { out.push(kase); continue; } // لا شيء لاستعادته
    const items = (await db.query(
      `SELECT fi.id AS item_id, fi.name AS material, ${commercialItemCodeSql('fi')} AS cc,
              count(*)::int AS rolls, coalesce(sum(CASE WHEN r.entry_basis='WEIGHT' THEN 0 ELSE r.length_m END),0)::float AS meters,
              coalesce(sum(coalesce(r.actual_weight_kg, r.calculated_weight_kg, 0)),0)::float AS kg
         FROM fabric_rolls r JOIN fabric_items fi ON fi.id=r.item_id AND fi.company_id=r.company_id
        WHERE r.company_id=$1 AND r.color_id=$2 AND fi.fabric_stage IS DISTINCT FROM 'RAW' GROUP BY fi.id, fi.name, cc`, [companyId, ev.colorId])).rows;
    for (const it of items) {
      const tree = (await db.query(
        `SELECT array_agg(DISTINCT lower(btrim(c4.code))) AS codes
           FROM fabric_categories c1 JOIN fabric_categories c2 ON c2.parent_id=c1.id AND lower(c2.code)=lower($3)
           JOIN fabric_categories c3 ON c3.parent_id=c2.id AND lower(btrim(c3.name))=lower(btrim($4))
           JOIN fabric_categories c4 ON c4.parent_id=c3.id AND btrim(coalesce(c4.code,''))<>''
          WHERE c1.company_id=$1 AND lower(btrim(c1.name))=lower(btrim($2))`, [companyId, it.material, it.cc ?? '', kase.colorName])).rows[0]?.codes as string[] | null;
      const codes = tree ?? [];
      const old = ev.oldCode.trim().toLowerCase(), cur = kase.currentCode.trim().toLowerCase();
      if (!codes.length) kase.skipped.push({ itemId: it.item_id, material: it.material, reason: 'لا عقدة لون بالشجرة لهذه الخامة' });
      else if (codes.includes(cur)) kase.skipped.push({ itemId: it.item_id, material: it.material, reason: 'الشجرة تحمل الكود الحالي (تعديل صحيح/مقصود) — لا تُمس' });
      else if (!codes.includes(old)) kase.skipped.push({ itemId: it.item_id, material: it.material, reason: 'الشجرة لا تحمل الكود القديم — يحتاج مراجعة بشرية' });
      else kase.items.push({ itemId: it.item_id, material: it.material, commercialCode: it.cc ?? '', rolls: it.rolls, meters: it.meters, kg: it.kg });
    }
    out.push(kase);
  }
  return out;
}

export async function applySharedColorRestore(client: PoolClient, companyId: string, cases: RestoreCase[], approvalNote: string) {
  const done: Array<{ colorId: string; itemIds: string[]; detached: number; variants: Array<{ variantId: string; variantCode: string; itemId: string; fromColorId: string; toColorId: string }> }> = [];
  for (const k of cases) {
    if (!k.items.length) continue;
    const reason = `استعادة لون مشترك تضرر بخلل الألوان المشتركة: ${k.colorName} ${k.currentCode} → ${k.oldCode} (الدليل: ${k.source}). ${approvalNote}`;
    const r = await retargetItemColors(client, companyId, k.items.map((i) => i.itemId), [k.colorId], { code: k.oldCode }, reason);
    // تعريفات الـvariant لنفس الخامات تتبع اللون المستعاد أيضاً (لا يغطيها retargetItemColors): فقط إن بقي الماستر المشترك بكوده الحالي
    // (أي جرى فصل لا تعديل في مكانه) ووُجد الهدف المطابق (الاسم + الكود القديم). كل variant يُسجَّل بقيمه القديمة للعكس اليدوي.
    const variants: Array<{ variantId: string; variantCode: string; itemId: string; fromColorId: string; toColorId: string }> = [];
    const master = (await client.query<{ color_code: string | null }>(`SELECT color_code FROM fabric_colors WHERE id=$1 AND company_id=$2`, [k.colorId, companyId])).rows[0];
    if (master && String(master.color_code ?? '').trim().toLowerCase() === String(k.currentCode).trim().toLowerCase()) {
      const target = (await client.query<{ id: string }>(
        `SELECT id FROM fabric_colors WHERE company_id=$1 AND id<>$2 AND is_active AND lower(btrim(coalesce(name_ar,'')))=lower(btrim($3)) AND lower(btrim(coalesce(color_code,'')))=lower(btrim($4)) ORDER BY created_at LIMIT 1`,
        [companyId, k.colorId, k.colorName, k.oldCode])).rows[0]?.id;
      if (target) {
        const moved = await client.query<{ id: string; variant_code: string; item_id: string }>(
          `UPDATE fabric_item_variants SET color_id=$4, updated_at=now() WHERE company_id=$1 AND color_id=$2 AND item_id = ANY($3::uuid[]) RETURNING id, variant_code, item_id`,
          [companyId, k.colorId, k.items.map((i) => i.itemId), target]);
        for (const v of moved.rows) variants.push({ variantId: v.id, variantCode: v.variant_code, itemId: v.item_id, fromColorId: k.colorId, toColorId: target });
      }
    }
    done.push({ colorId: k.colorId, itemIds: k.items.map((i) => i.itemId), detached: r.detached, variants });
  }
  return done;
}
