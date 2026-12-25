import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest } from '../middleware/auth.js';
import { sendError } from '../middleware/errorHandler.js';
import { insertAuditLog } from '../services/auditLogService.js';
import {
  allocateUniqueColorBarcode,
  normalizeColorCode,
  validateColorCode,
} from '../services/cartelaColorService.js';
import { freezeCartelaCustodyBeforeRelink } from '../services/cartelaCustodyService.js';
import { assertNoDuplicateCartela } from '../services/cartelaIdentityService.js';
import { resolveFabricClassificationWithClient } from '../services/fabricClassificationService.js';
import { cleanCartelaDesignNo } from '../utils/cartelaDesignNo.js';
import { compareColorCodes, compareColorNames } from '../utils/colorCodeSort.js';
import { commercialItemCodeSql } from '../utils/commercialItemCode.js';
import { resolveIsolatedColorForItem } from '../utils/isolatedColorResolver.js';
import { operationalNodeSql } from '../utils/operationalNodeSql.js';

const actions = ['correct', 'pause', 'cancel', 'restore', 'substitute', 'history', 'print'] as const;
type Action = (typeof actions)[number];
export function canManageCartela(req: FastifyRequest, action: Action) {
  const u = req.user!;
  return (
    u.role === 'admin' ||
    (u.customPerms ? u.matrix?.includes('p:cartela.' + action) : action === 'print' || u.role === 'manager')
  );
}
const body = z.object({
  reason: z.string().trim().min(1).max(500),
  serial: z.string().trim().max(50).optional(),
  item: z.string().uuid().optional(),
  material: z.string().trim().min(1).max(150).optional(),
  design: z.string().trim().min(1).max(100).optional(),
  colorIds: z.array(z.string().uuid()).max(500).optional(),
  colorBarcodes: z.array(z.string().trim().min(1).max(120)).max(500).optional(),
});
const norm = (s?: string | null) => s?.trim().toLowerCase() || '';
const normalizeStage = (s?: string | null): 'RAW' | 'FINISHED' => (s === 'RAW' ? 'RAW' : 'FINISHED');
class Conflict extends Error {}
const items = `SELECT fi.id,fi.name,${commercialItemCodeSql('fi')} AS code,fi.fabric_stage,fi.category_id FROM fabric_items fi
 WHERE fi.company_id=$1 AND fi.is_active`;

export function registerLifecycle(app: FastifyInstance) {
  const auth = { preHandler: authenticateRequest };
  app.get('/lifecycle', auth, async (req) => ({
    recover: req.user!.role === 'admin',
    actions: actions.filter((a) => canManageCartela(req, a)),
  }));
  app.get('/lifecycle/items', auth, async (req, reply) => {
    if (!canManageCartela(req, 'correct')) return sendError(reply, 403, 'غير مخول', 'FORBIDDEN');
    const q = String((req.query as { q?: string }).q ?? '').trim();
    const pattern = '%' + q + '%';
    return {
      data: (
        await getPool().query(
          `SELECT id, name, code, fabric_stage FROM (
             SELECT fi.id,
                    fi.name,
                    ${commercialItemCodeSql('fi')} AS code,
                    COALESCE(fi.fabric_stage, 'FINISHED')::text AS fabric_stage
               FROM fabric_items fi
              WHERE fi.company_id = $1
                AND fi.is_active
                AND btrim(coalesce(${commercialItemCodeSql('fi')}, '')) <> ''
                AND (fi.name ILIKE $2 OR fi.internal_code ILIKE $2 OR fi.supplier_code ILIKE $2)
             UNION ALL
             SELECT c2.id,
                    btrim(c1.name) AS name,
                    btrim(c2.code) AS code,
                    'FINISHED'::text AS fabric_stage
               FROM fabric_categories c2
               JOIN fabric_categories c1
                 ON c1.id = c2.parent_id AND c1.company_id = c2.company_id AND c1.parent_id IS NULL
              WHERE c2.company_id = $1
                AND ${operationalNodeSql('c1')}
                AND ${operationalNodeSql('c2')}
                AND btrim(coalesce(c2.code, '')) <> ''
                AND COALESCE(c2.fabric_stage, c1.fabric_stage, 'FINISHED') IS DISTINCT FROM 'RAW'
                AND c1.name !~* '-RAW$'
                AND (c1.name ILIKE $2 OR c2.code ILIKE $2 OR c2.name ILIKE $2)
                AND NOT EXISTS (
                  SELECT 1 FROM fabric_items fi
                   WHERE fi.company_id = c2.company_id
                     AND fi.is_active
                     AND lower(btrim(fi.name)) = lower(btrim(c1.name))
                     AND lower(${commercialItemCodeSql('fi')}) = lower(btrim(c2.code))
                     AND COALESCE(fi.fabric_stage, 'FINISHED') IS DISTINCT FROM 'RAW'
                )
           ) choices
           ORDER BY name, code, id
           LIMIT 60`,
          [req.user!.companyId, pattern],
        )
      ).rows,
    };
  });
  app.get('/:id/lifecycle/history', auth, async (req, reply) => {
    if (!canManageCartela(req, 'history')) return sendError(reply, 403, 'غير مخول', 'FORBIDDEN');
    const { id } = req.params as { id: string };
    return {
      data: (
        await getPool().query(
          `SELECT a.action,a.created_at,a.details,a.user_id,COALESCE(NULLIF(u.full_name,''), u.username) AS username FROM audit_logs a
      LEFT JOIN users u ON u.id=a.user_id
      WHERE a.company_id=$1 AND a.entity_type IN ('cartela','cartela_label') AND a.entity_id=$2 ORDER BY a.created_at DESC`,
          [req.user!.companyId, id],
        )
      ).rows,
    };
  });

  for (const action of actions) {
    if (action === 'history') continue;
    app.post('/:id/lifecycle/' + action, auth, async (req, reply) => {
      if (!canManageCartela(req, action)) return sendError(reply, 403, 'غير مخول', 'FORBIDDEN');
      const input = body.safeParse(req.body);
      const { id } = req.params as { id: string };
      if (!input.success || !z.string().uuid().safeParse(id).success)
        return sendError(reply, 400, 'راجع السبب والبيانات', 'VALIDATION');
      const d = input.data;
      const { companyId: co, sub: userId } = req.user!;
      const db = await getPool().connect();
      try {
        await db.query('BEGIN');
        await db.query("SELECT set_config('app.cartela_action',$1,true), set_config('app.cartela_actor',$2,true)", [
          action,
          userId,
        ]);
        // Lock in UUID order, including the target of a simultaneous reverse request.
        const labels = (
          await db.query(
            `SELECT * FROM cartela_labels WHERE company_id=$1
          AND (id=$2 OR cartela_token(serial_no)=cartela_token($3)) ORDER BY id FOR UPDATE`,
            [co, id, action === 'substitute' ? d.serial || null : null],
          )
        ).rows;
        const src = labels.find((x) => x.id === id);
        if (
          !src ||
          !(action === 'restore' ? ['paused', 'cancelled'].includes(src.lifecycle) : src.lifecycle === 'active')
        )
          throw new Conflict('الحالة لا تسمح بهذه العملية');
        if (!src.serial_no.trim() && (action === 'print' || action === 'substitute'))
          throw new Conflict('لا يوجد رقم تسلسلي صادر لهذه الكارتيلة');
        const colors = async (label: string) =>
          (
            await db.query(
              `SELECT * FROM cartela_label_colors WHERE company_id=$1
          AND cartela_label_id=$2 ORDER BY id FOR UPDATE`,
              [co, label],
            )
          ).rows;
        const old = await colors(id);
        const before = { ...src, colors: old };
        let target = null;
        if (action === 'substitute' || action === 'correct') {
          const refRow = (
            await db.query(
              'SELECT serial_no FROM cartela_labels WHERE company_id=$1 AND replacement_id=$2 LIMIT 1',
              [co, id],
            )
          ).rows[0];
          if (refRow) {
            throw new Conflict(
              `لا يمكن تعديل ارتباط هذه الكارتيلة لأنها معتمدة بديلاً للكارتيلة السابقة رقم (${refRow.serial_no})`,
            );
          }
          const recRow = (
            await db.query(
              'SELECT original FROM cartela_recovered_tokens WHERE company_id=$1 AND target_id=$2 LIMIT 1',
              [co, id],
            )
          ).rows[0];
          if (recRow) {
            throw new Conflict(
              `لا يمكن تعديل ارتباط هذه الكارتيلة لأنها مرتبطة بهوية تاريخية مستردة ومعتمدة (${recRow.original})`,
            );
          }
          const stage = async (itemId: string) =>
            (
              await db.query('SELECT fabric_stage FROM fabric_items WHERE company_id=$1 AND id=$2 FOR SHARE', [
                co,
                itemId,
              ])
            ).rows[0]?.fabric_stage;
          const originalStage = src.fabric_item_id ? await stage(src.fabric_item_id) : null;

          if (action === 'substitute') {
            const variant = async (variantId: string) =>
              (
                await db.query(
                  `SELECT fc.name_ar,fc.name_tr,fc.color_code
              FROM fabric_item_variants v JOIN fabric_colors fc ON fc.id=v.color_id AND fc.company_id=v.company_id
              WHERE v.company_id=$1 AND v.id=$2`,
                  [co, variantId],
                )
              ).rows[0];
            const sourceColor = src.fabric_variant_id ? await variant(src.fabric_variant_id) : null;
            if (src.fabric_variant_id && !sourceColor) throw new Conflict('تعذر تحديد اللون الأصلي');
            const owners = await db.query(
              'SELECT label_id FROM cartela_scan_candidates WHERE company_id=$1 AND token=cartela_token($2)',
              [co, d.serial],
            );
            if (owners.rowCount !== 1) throw new Conflict('الرقم المعتمد غير موجود أو مكرر تاريخياً');
            target = labels.find((x) => x.id !== id);
            if (!target || target.lifecycle !== 'active') throw new Conflict('اختر كارتيلة فعالة أخرى من الفرع');
            if (originalStage && target.fabric_item_id && originalStage !== (await stage(target.fabric_item_id)))
              throw new Conflict('لا يمكن الاستبدال بين مرحلتين');
            const targetColor = target.fabric_variant_id ? await variant(target.fabric_variant_id) : null;
            if (
              Boolean(sourceColor) !== Boolean(targetColor) ||
              (sourceColor &&
                (!norm(sourceColor.color_code) ||
                  norm(sourceColor.color_code) !== norm(targetColor.color_code) ||
                  norm(sourceColor.name_ar) !== norm(targetColor.name_ar)))
            )
              throw new Conflict('لون الكارتيلة المفردة غير مطابق');
            const options = await colors(target.id);
            const used = new Set<string>();
            for (const c of old) {
              // Never guess between shades. A changed code is safe only with one unique named match.
              const named = options.filter(
                (o) =>
                  (!norm(c.name_ar) || norm(c.name_ar) === norm(o.name_ar)) &&
                  (!norm(c.name_tr) || norm(c.name_tr) === norm(o.name_tr)),
              );
              const matches = named.filter((o) => norm(o.color_code) === norm(c.color_code));
              if (
                !matches.length &&
                (norm(c.name_ar) || norm(c.name_tr)) &&
                named.length === 1 &&
                !options.some((o) => norm(o.color_code) === norm(c.color_code)) &&
                norm(named[0].color_code)
              )
                matches.push(named[0]);
              if (matches.length !== 1 || used.has(matches[0].id))
                throw new Conflict('تعذرت مطابقة اللون بدقة: ' + c.color_code);
              const match = matches[0];
              used.add(match.id);
              await db.query(
                'UPDATE cartela_label_colors SET replacement_color_id=$3 WHERE company_id=$1 AND id=$2',
                [co, c.id, match.id],
              );
            }
          } else if (!d.item) {
            if (!d.material || !d.design || src.fabric_item_id || src.external_kind === 'TREE')
              throw new Conflict('اختر خامة ودساناً صالحين من الفرع');
            const nextArt = d.material.trim();
            const nextDesign = cleanCartelaDesignNo(d.design);
            if (!nextDesign) throw new Conflict('أدخل رقم دسان صالحاً');
            await assertNoDuplicateCartela(
              db,
              co,
              { fabricItemId: null, artCode: nextArt, designNo: nextDesign, fabricVariantId: null },
              id,
            );
            await freezeCartelaCustodyBeforeRelink(db, co, id, { archiveColorCopies: false });
            await db.query(
              `UPDATE cartela_labels
                  SET fabric_variant_id = NULL, fabric_item_id = NULL, art_code = $3, design_no = $4,
                      external_kind = 'STANDALONE', updated_at = now(), updated_by_user_id = $5
                WHERE company_id = $1 AND id = $2`,
              [co, id, nextArt, nextDesign, userId],
            );
          } else {
            if (!String(src.serial_no ?? '').trim())
              throw new Conflict('لا يمكن تغيير ارتباط كارتيلة بلا رقم تسلسلي صادر');
            const replColor = (
              await db.query(
                `SELECT src_c.barcode_code
                   FROM cartela_label_colors c
                   JOIN cartela_label_colors src_c ON src_c.id = c.replacement_color_id AND src_c.company_id = c.company_id
                  WHERE c.company_id = $1 AND src_c.cartela_label_id = $2
                  LIMIT 1`,
                [co, id],
              )
            ).rows[0];
            if (replColor) {
              throw new Conflict(
                `لا يمكن فصل ألوان هذه الكارتيلة لأن باركود اللون (${replColor.barcode_code}) معتمد كبديل للون كارتيلة مستبدلة`,
              );
            }
            const recColor = (
              await db.query(
                `SELECT src_c.barcode_code, rt.original
                   FROM cartela_recovered_tokens rt
                   JOIN cartela_label_colors src_c ON src_c.id = rt.color_id AND src_c.company_id = rt.company_id
                  WHERE rt.company_id = $1 AND src_c.cartela_label_id = $2
                  LIMIT 1`,
                [co, id],
              )
            ).rows[0];
            if (recColor) {
              throw new Conflict(
                `لا يمكن فصل ألوان هذه الكارتيلة لأن باركود اللون (${recColor.barcode_code}) مرتبط بباركود تاريخي مسترد (${recColor.original})`,
              );
            }
            const colorStock = (
              await db.query<{ color_id: string; quantity: string; color_code: string | null; held: number }>(
                `SELECT lvl.color_id, lvl.quantity, c.color_code,
                        (SELECT count(*)::int FROM cartela_custody_lines l
                           JOIN cartela_copies cp ON cp.id = l.copy_id
                          WHERE l.company_id = lvl.company_id AND l.returned_on IS NULL
                            AND cp.cartela_label_id = lvl.cartela_label_id AND cp.color_id = lvl.color_id) AS held
                   FROM cartela_stock_levels lvl
                   LEFT JOIN cartela_label_colors c ON c.id = lvl.color_id AND c.company_id = lvl.company_id
                  WHERE lvl.company_id = $1 AND lvl.cartela_label_id = $2 AND lvl.color_id IS NOT NULL
                  ORDER BY held DESC, c.color_code
                  LIMIT 1`,
                [co, id],
              )
            ).rows[0];
            if (colorStock) {
              const held = Number(colorStock.held ?? 0);
              const quantity = Number(colorStock.quantity ?? 0);
              const codeLabel = colorStock.color_code || '—';
              if (held > 0) {
                throw new Conflict(
                  `لا يمكن تغيير ارتباط الكارتيلة لوجود عهدة مفتوحة (${held} من أصل ${quantity}) على رصيد اللون (${codeLabel}) — استرجع العهدة وألغِ التتبع العددي للون أولاً`,
                );
              }
              throw new Conflict(
                `لا يمكن تغيير ارتباط الكارتيلة لوجود رصيد مخزون عددي مسجّل على اللون (${codeLabel}: العدد ${quantity}) — ألغِ التتبع العددي للون من «مخزون الكارتيلات» أولاً لمنع فقدان الرصيد`,
              );
            }

            const effectiveStage = normalizeStage(originalStage);
            let targetItem = (await db.query(items + ' AND fi.id=$2 FOR UPDATE', [co, d.item])).rows[0] ?? null;
            let chosenLevel2Id: string | null = null;
            if (!targetItem) {
              const treeRow = (
                await db.query<{ l1: string; l2: string; material: string; dsan: string; stage: string }>(
                  `SELECT c1.id AS l1, c2.id AS l2, btrim(c1.name) AS material, btrim(c2.code) AS dsan,
                          COALESCE(c2.fabric_stage, c1.fabric_stage, 'FINISHED') AS stage
                     FROM fabric_categories c2
                     JOIN fabric_categories c1 ON c1.id = c2.parent_id AND c1.company_id = c2.company_id AND c1.parent_id IS NULL
                    WHERE c2.company_id = $1 AND c2.id = $2
                      AND ${operationalNodeSql('c1')} AND ${operationalNodeSql('c2')}
                      AND btrim(coalesce(c2.code, '')) <> ''`,
                  [co, d.item],
                )
              ).rows[0];
              if (treeRow) {
                if (normalizeStage(treeRow.stage) !== effectiveStage) {
                  throw new Conflict('لا يمكن تغيير مرحلة الخامة بين الخام والجاهز');
                }
                const resolved = await resolveFabricClassificationWithClient(db, {
                  companyId: co,
                  level1CategoryId: treeRow.l1,
                  level2CategoryId: treeRow.l2,
                  widthCm: null,
                  gsm: null,
                  stage: effectiveStage,
                });
                chosenLevel2Id = treeRow.l2;
                targetItem =
                  (await db.query(items + ' AND fi.id=$2 FOR UPDATE', [co, resolved.itemId])).rows[0] ?? null;
              }
            }
            if (!targetItem || !String(targetItem.code ?? '').trim()) {
              throw new Conflict('اختر خامة ودساناً صالحين وفعّالين من الفرع');
            }
            if (normalizeStage(targetItem.fabric_stage) !== effectiveStage) {
              throw new Conflict('لا يمكن تغيير مرحلة الخامة بين الخام والجاهز');
            }
            const nextArtCode = String(targetItem.name).trim();
            const nextDesignNo = cleanCartelaDesignNo(String(targetItem.code));
            if (
              src.fabric_item_id === targetItem.id &&
              src.fabric_variant_id === null &&
              norm(src.art_code) === norm(nextArtCode) &&
              norm(cleanCartelaDesignNo(src.design_no)) === norm(nextDesignNo)
            ) {
              throw new Conflict('الكارتيلة مرتبطة بالفعل بهذه الخامة والدسان');
            }

            await assertNoDuplicateCartela(
              db,
              co,
              { fabricItemId: targetItem.id, artCode: nextArtCode, designNo: nextDesignNo, fabricVariantId: null },
              id,
            );

            // Collect all active colors of the new taxonomy before mutating any rows.
            const stageFilter =
              effectiveStage === 'RAW'
                ? `(c2.fabric_stage = 'RAW' OR (c2.fabric_stage IS NULL AND c1.fabric_stage = 'RAW'))`
                : `COALESCE(c2.fabric_stage, c1.fabric_stage) IS DISTINCT FROM 'RAW' AND c1.name !~* '-RAW$'`;
            const treeMatches = (
              await db.query<{ l1: string; l2: string }>(
                `SELECT c1.id AS l1, c2.id AS l2
                   FROM fabric_categories c2
                   JOIN fabric_categories c1 ON c1.id = c2.parent_id AND c1.company_id = c2.company_id AND c1.parent_id IS NULL
                  WHERE c2.company_id = $1
                    AND lower(btrim(c1.name)) = lower(btrim($2))
                    AND lower(btrim(c2.code)) = lower(btrim($3))
                    AND ${operationalNodeSql('c1')} AND ${operationalNodeSql('c2')}
                    AND ${stageFilter}
                  ORDER BY c2.created_at
                  LIMIT 20`,
                [co, nextArtCode, nextDesignNo],
              )
            ).rows;
            let matchedL2: string | null = null;
            if (chosenLevel2Id) {
              const hit = treeMatches.find((m) => m.l2 === chosenLevel2Id);
              matchedL2 = hit?.l2 ?? chosenLevel2Id;
            } else if (treeMatches.length === 1) {
              matchedL2 = treeMatches[0].l2;
            } else if (treeMatches.length > 1) {
              const narrowed = targetItem.category_id
                ? treeMatches.filter((m) => m.l1 === targetItem.category_id || m.l2 === targetItem.category_id)
                : [];
              if (narrowed.length === 1) {
                matchedL2 = narrowed[0].l2;
              } else {
                throw new Conflict('يوجد أكثر من تصنيف مطابق في الشجرة لهذه الخامة والدسان — وحّد التصنيف في الشجرة أولاً');
              }
            }

            let l3Count = 0;
            if (matchedL2) {
              l3Count = Number(
                (
                  await db.query<{ n: string }>(
                    `SELECT count(*)::text AS n FROM fabric_categories WHERE company_id=$1 AND parent_id=$2`,
                    [co, matchedL2],
                  )
                ).rows[0]?.n ?? '0',
              );
            }

            const rawColorRows =
              matchedL2 && l3Count > 0
                ? (
                    await db.query<{ name_ar: string; name_tr: string; raw_code: string }>(
                      `SELECT btrim(c3.name) AS name_ar, ''::text AS name_tr, btrim(c4.code) AS raw_code
                         FROM fabric_categories c3
                         JOIN fabric_categories c4 ON c4.parent_id = c3.id AND c4.company_id = c3.company_id AND ${operationalNodeSql('c4')}
                        WHERE c3.company_id = $1 AND c3.parent_id = $2 AND ${operationalNodeSql('c3')}
                          AND ${
                            effectiveStage === 'RAW'
                              ? `(c3.fabric_stage IS NULL OR c3.fabric_stage = 'RAW')`
                              : `(c3.fabric_stage IS NULL OR c3.fabric_stage = 'FINISHED')`
                          }
                          AND btrim(coalesce(c4.code, '')) <> ''
                        ORDER BY c3.created_at, c4.created_at`,
                      [co, matchedL2],
                    )
                  ).rows
                : (
                    await db.query<{ name_ar: string; name_tr: string; raw_code: string }>(
                      `SELECT COALESCE(btrim(fc.name_ar), '') AS name_ar,
                              COALESCE(btrim(fc.name_tr), '') AS name_tr,
                              btrim(fc.color_code) AS raw_code
                         FROM fabric_item_variants v
                         JOIN fabric_colors fc ON fc.id = v.color_id
                        WHERE v.company_id = $1 AND v.item_id = $2 AND v.is_active AND fc.is_active
                          AND (fc.company_id = $1 OR fc.company_id IS NULL)
                          AND btrim(coalesce(fc.color_code, '')) <> ''
                        ORDER BY v.created_at, v.id
                        FOR SHARE OF v, fc`,
                      [co, targetItem.id],
                    )
                  ).rows;

            const byCode = new Map<string, { nameAr: string; nameTr: string; colorCode: string }>();
            for (const r of rawColorRows) {
              const codeErr = validateColorCode(r.raw_code);
              if (codeErr) {
                throw new Conflict(
                  `كود اللون (${r.raw_code}) للون «${r.name_ar || r.name_tr}» في التصنيف الجديد غير صالح لإصدار باركود: ${codeErr}`,
                );
              }
              const colorCode = normalizeColorCode(r.raw_code);
              const existing = byCode.get(colorCode);
              if (existing) {
                if (norm(existing.nameAr) !== norm(r.name_ar)) {
                  throw new Conflict(
                    `تعارض في التصنيف الجديد: الكود (${colorCode}) مكرر لأكثر من اسم لون — صحّح التصنيف أولاً`,
                  );
                }
                continue;
              }
              byCode.set(colorCode, { nameAr: r.name_ar, nameTr: r.name_tr, colorCode });
            }
            const newSpecs = [...byCode.values()].sort(
              (a, b) =>
                compareColorCodes(a.colorCode, b.colorCode, 'asc') ||
                compareColorNames(a.nameAr || a.nameTr, b.nameAr || b.nameTr),
            );

            // Freeze historical custody identity and archive all color-associated copies (including KC...)
            // BEFORE DELETE FROM cartela_label_colors triggers ON DELETE SET NULL on cartela_copies.color_id.
            await freezeCartelaCustodyBeforeRelink(db, co, id, { archiveColorCopies: true });

            // Detach and archive all previous swatches first so their tokens lock in cartela_withdrawn_swatches.
            if (old.length > 0) {
              await db.query("SET LOCAL app.cartela_undo = 'on'");
              await db.query('DELETE FROM cartela_label_colors WHERE company_id=$1 AND cartela_label_id=$2', [co, id]);
              await db.query("SET LOCAL app.cartela_undo = 'off'");
            }

            // N-0246 (03): Clear COLOUR header if it does not match any active color of the new taxonomy (old value stays in audit before).
            const prevColourNorm = norm(src.colour);
            const colourStillValid = !prevColourNorm || newSpecs.some(
              (sp) => norm(sp.nameAr) === prevColourNorm || norm(sp.nameTr) === prevColourNorm || norm(sp.colorCode) === prevColourNorm,
            );
            const nextColour = colourStillValid ? String(src.colour ?? '') : '';

            // Update cartela header before inserting new colors so tree guard validates against the new fabric_item_id.
            await db.query(
              `UPDATE cartela_labels
                  SET fabric_variant_id = NULL,
                      fabric_item_id = $3,
                      art_code = $4,
                      design_no = $5,
                      colour = $7,
                      title = CASE
                                WHEN btrim(coalesce(title, '')) = '' OR lower(btrim(title)) = lower(btrim(art_code))
                                THEN $4
                                ELSE title
                              END,
                      external_kind = 'TREE',
                      updated_at = now(),
                      updated_by_user_id = $6
                WHERE company_id = $1 AND id = $2`,
              [co, id, targetItem.id, nextArtCode, nextDesignNo, userId, nextColour],
            );

            await db.query(
              `UPDATE cartela_stock_reviews
                  SET approved = false, approved_keys = '[]'::jsonb, last_reviewed_by = $3, last_reviewed_at = now()
                WHERE company_id = $1 AND cartela_id = $2`,
              [co, id, userId],
            );

            const serial = String(src.serial_no).trim();
            for (let idx = 0; idx < newSpecs.length; idx += 1) {
              const spec = newSpecs[idx];
              const iso = await resolveIsolatedColorForItem(db, {
                companyId: co,
                itemId: targetItem.id,
                nameAr: spec.nameAr,
                nameTr: spec.nameTr,
                colorCode: spec.colorCode,
                allowCreate: true,
                matchCodeAsCommercial: false,
                notes: 'أُنشئ تلقائياً عند ربط الكارتيلة بالتصنيف',
              });
              const barcodeCode = await allocateUniqueColorBarcode(db, co, serial, spec.colorCode);
              const colorNo = idx + 1;
              await db.query(
                `INSERT INTO cartela_label_colors
                   (company_id, cartela_label_id, color_no, color_code, barcode_code, name_ar, name_tr, fabric_color_id, sort_order)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$3)`,
                [co, id, colorNo, spec.colorCode, barcodeCode, spec.nameAr, spec.nameTr, iso.id],
              );
            }
          }
        }
        if (action === 'print' && (d.colorIds?.length || d.colorBarcodes?.length)) {
          const curColors = await colors(id);
          if (d.colorIds?.length) {
            const validIds = new Set(curColors.map((c: { id: string }) => c.id));
            const staleId = d.colorIds.find((cid) => !validIds.has(cid));
            if (staleId) throw new Conflict('أحد الألوان المحددة لم يعد مرتبطاً بهذه الكارتيلة — حدّث الصفحة قبل الطباعة');
          }
          if (d.colorBarcodes?.length) {
            const validBcs = new Set(curColors.map((c: { barcode_code: string }) => norm(c.barcode_code)));
            const staleBc = d.colorBarcodes.find((bc) => !validBcs.has(norm(bc)));
            if (staleBc) throw new Conflict(`باركود اللون (${staleBc}) غير نشط أو لم يعد مرتبطاً بهذه الكارتيلة`);
          }
        }
        if (action !== 'correct' && action !== 'print') {
          const state = { pause: 'paused', cancel: 'cancelled', restore: 'active', substitute: 'replaced' }[
            action
          ];
          await db.query(
            `UPDATE cartela_labels SET lifecycle=$3,lifecycle_reason=$4,replacement_id=$5,
            updated_at=now(),updated_by_user_id=$6 WHERE company_id=$1 AND id=$2`,
            [co, id, state, state === 'active' ? null : d.reason, target?.id ?? null, userId],
          );
        }
        const after = {
          ...(await db.query('SELECT * FROM cartela_labels WHERE company_id=$1 AND id=$2', [co, id])).rows[0],
          colors: await colors(id),
        };
        const details =
          action === 'correct'
            ? {
                before,
                after,
                reason: d.reason,
                previousLink: {
                  fabric_item_id: src.fabric_item_id,
                  fabric_variant_id: src.fabric_variant_id,
                  art_code: src.art_code,
                  design_no: src.design_no,
                  external_kind: src.external_kind,
                },
                newLink: {
                  fabric_item_id: after.fabric_item_id,
                  fabric_variant_id: after.fabric_variant_id,
                  art_code: after.art_code,
                  design_no: after.design_no,
                  external_kind: after.external_kind,
                },
                ...(d.item
                  ? {
                      archivedColors: old.map((c) => ({
                        color_code: c.color_code,
                        name_ar: c.name_ar,
                        barcode_code: c.barcode_code,
                      })),
                      addedColors: after.colors.map((c: Record<string, unknown>) => ({
                        color_code: c.color_code,
                        name_ar: c.name_ar,
                        barcode_code: c.barcode_code,
                      })),
                    }
                  : {}),
              }
            : { before, after, reason: d.reason, targetSerial: target?.serial_no };
        await insertAuditLog(db, {
          companyId: co,
          userId,
          action,
          entityType: 'cartela',
          entityId: id,
          details,
        });
        await db.query('COMMIT');
        return { ok: true };
      } catch (e) {
        await db.query('ROLLBACK');
        if (e instanceof Conflict) return sendError(reply, 409, e.message, 'CONFLICT');
        throw e;
      } finally {
        db.release();
      }
    });
  }
}
