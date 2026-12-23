/**
 * معاينة (قراءة فقط) لإعادة تصنيف أتواب مستودع خام كـ«خام» دفعة واحدة.
 * لا تغيّر أي بيانات: لا باركود ولا كميات ولا تكلفة ولا مستودع ولا حالة. التنفيذ الفعلي غير متاح عمداً
 * قبل اعتماد المعاينة من المالك (يُبنى لاحقاً فوق applyRelink المسجَّل والقابل للتراجع).
 */
import { allocateUniqueInternalCode } from '../utils/importItemCodes.js';

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export type ReclassPlan = 'ALREADY_RAW' | 'SET_ITEM_STAGE' | 'MOVE_TO_EXISTING_RAW_TWIN' | 'MOVE_TO_NEW_RAW_TWIN';

export async function previewRawWarehouseReclass(db: Db, companyId: string, warehouseId: string) {
  const wh = (await db.query(`SELECT id, name, fabric_stage FROM warehouses WHERE id=$1 AND company_id=$2`, [warehouseId, companyId])).rows[0];
  if (!wh) throw Object.assign(new Error('المستودع غير موجود ضمن هذه الشركة'), { code: 'NOT_FOUND' });
  if (wh.fabric_stage !== 'RAW') throw Object.assign(new Error('المعاينة متاحة لمستودعات مرحلتها «خام» فقط'), { code: 'VALIDATION' });

  const rows = (await db.query(
    `SELECT i.id AS item_id, i.name, i.internal_code, i.supplier_code, i.fabric_stage,
            count(*) FILTER (WHERE r.warehouse_id=$2)::int AS rolls_here,
            COALESCE(sum(CASE WHEN r.warehouse_id=$2 AND r.entry_basis<>'WEIGHT' THEN r.length_m END),0)::float AS meters_here,
            COALESCE(sum(CASE WHEN r.warehouse_id=$2 AND r.entry_basis='WEIGHT' THEN r.length_m END),0)::float AS kg_here,
            count(*) FILTER (WHERE r.warehouse_id<>$2 AND w.fabric_stage IS DISTINCT FROM 'RAW')::int AS rolls_in_other_stage
       FROM fabric_items i
       JOIN fabric_rolls r ON r.item_id=i.id AND r.company_id=i.company_id AND r.status<>'INACTIVE'
       LEFT JOIN warehouses w ON w.id=r.warehouse_id
      WHERE i.company_id=$1
      GROUP BY i.id
     HAVING count(*) FILTER (WHERE r.warehouse_id=$2) > 0
      ORDER BY i.name`, [companyId, warehouseId])).rows;

  const items = [] as any[];
  for (const x of rows) {
    let plan: ReclassPlan; let twinId: string | null = null;
    if (x.fabric_stage === 'RAW' && x.rolls_in_other_stage === 0) plan = 'ALREADY_RAW';
    else if (x.fabric_stage !== 'FINISHED' && x.rolls_in_other_stage === 0) plan = 'SET_ITEM_STAGE';
    else {
      // الخامة تخدم الجاهز أيضاً: لا نغيّر مرحلتها؛ تُنقل أتواب هذا المستودع إلى خامة «خام» مقابلة
      const twin = (await db.query(
        `SELECT id FROM fabric_items WHERE company_id=$1 AND id<>$2 AND fabric_stage='RAW' AND is_active
            AND lower(btrim(name))=lower(btrim($3)) AND lower(btrim(coalesce(supplier_code,'')))=lower(btrim($4)) LIMIT 1`,
        [companyId, x.item_id, x.name, x.supplier_code ?? ''])).rows[0];
      twinId = twin?.id ?? null;
      plan = twin ? 'MOVE_TO_EXISTING_RAW_TWIN' : 'MOVE_TO_NEW_RAW_TWIN';
    }
    items.push({
      itemId: x.item_id, name: x.name, code: x.supplier_code || '', currentStage: x.fabric_stage,
      rollsHere: x.rolls_here, metersHere: x.meters_here, kgHere: x.kg_here, rollsInOtherStage: x.rolls_in_other_stage, plan, twinItemId: twinId,
    });
  }
  const sum = (f: (i: any) => number, plans?: ReclassPlan[]) => items.filter((i) => !plans || plans.includes(i.plan)).reduce((s, i) => s + f(i), 0);
  return {
    warehouse: { id: wh.id, name: wh.name }, applyEnabled: true,
    guarantees: ['لا تتغير الباركودات', 'لا تتغير الكميات (متر/كيلو)', 'لا تتغير التكاليف', 'لا يتغير المستودع أو الحالة', 'تُسجَّل العملية وتقبل التراجع عند التنفيذ بعد الاعتماد'],
    totals: { items: items.length, rolls: sum((i) => i.rollsHere), meters: sum((i) => i.metersHere), kg: sum((i) => i.kgHere) },
    byPlan: (['ALREADY_RAW', 'SET_ITEM_STAGE', 'MOVE_TO_EXISTING_RAW_TWIN', 'MOVE_TO_NEW_RAW_TWIN'] as ReclassPlan[]).map((p) => ({
      plan: p, items: items.filter((i) => i.plan === p).length,
      rolls: sum((i) => i.rollsHere, [p]), meters: sum((i) => i.metersHere, [p]), kg: sum((i) => i.kgHere, [p]),
    })),
    items,
  };
}

// ───────── التنفيذ (بعد اعتماد المالك): يعيد الربط فقط عبر العمليات المسجَّلة والقابلة للتراجع ─────────
import { applyRelink, editDefinition } from './fabricTaxonomyService.js';

type Tx = Db & { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export async function applyRawWarehouseReclass(
  client: Tx, input: { companyId: string; userId: string | null; warehouseId: string; reason: string; requestKey: string },
) {
  if (!input.reason?.trim()) throw Object.assign(new Error('سبب العملية مطلوب'), { code: 'VALIDATION' });
  const prior = await client.query(`SELECT id, summary FROM taxonomy_operations WHERE company_id=$1 AND request_key=$2`, [input.companyId, `${input.requestKey}:done`]);
  if (prior.rows[0]) return { duplicate: true, summary: prior.rows[0].summary };
  const pv = await previewRawWarehouseReclass(client, input.companyId, input.warehouseId);
  const done: any[] = [], failed: any[] = [];
  const operations: string[] = [];
  for (const it of pv.items) {
    if (it.plan === 'ALREADY_RAW') continue;
    await client.query('SAVEPOINT reclass_item');
    try {
      if (it.plan === 'SET_ITEM_STAGE') {
        const r = await editDefinition(client as never, {
          companyId: input.companyId, userId: input.userId, entity: 'item', id: it.itemId, patch: { fabric_stage: 'RAW' },
          reason: `${input.reason.trim()} — إعادة تصنيف مستودع «${pv.warehouse.name}» كخام`, requestKey: `${input.requestKey}:${it.itemId}`,
        });
        operations.push(r.operationId);
      } else {
        let twinId = it.twinItemId as string | null;
        const src = (await client.query(`SELECT * FROM fabric_items WHERE id=$1 AND company_id=$2`, [it.itemId, input.companyId])).rows[0];
        let createdTwin = false;
        if (!twinId) {
          const base = `${src.internal_code}-RAW`;
          const internal = await allocateUniqueInternalCode(client, input.companyId, base, { stage: 'RAW' });
          twinId = (await client.query(
            `INSERT INTO fabric_items(company_id, category_id, supplier_id, internal_code, supplier_code, name, fabric_type, unit, notes, season, pattern_id, fabric_stage)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'RAW') RETURNING id`,
            [input.companyId, src.category_id, src.supplier_id, internal, src.supplier_code, src.name, src.fabric_type, src.unit,
              'خامة «خام» مقابلة أُنشئت عند إعادة تصنيف مستودع الخام', src.season, src.pattern_id])).rows[0].id;
          createdTwin = true;
        }
        const rollIds = (await client.query(
          `SELECT id FROM fabric_rolls WHERE company_id=$1 AND item_id=$2 AND warehouse_id=$3 AND status<>'INACTIVE'`,
          [input.companyId, it.itemId, input.warehouseId])).rows.map((x) => x.id as string);
        const r = await applyRelink(client as never, {
          companyId: input.companyId, userId: input.userId, opType: 'RECLASS_RAW_WAREHOUSE', allowStageCrossing: true, rollIds, targetItemId: twinId!, targetColorId: null,
          reason: `${input.reason.trim()} — نقل أتواب مستودع «${pv.warehouse.name}» إلى الخامة الخام المقابلة${createdTwin ? ' (جديدة)' : ''}`,
          requestKey: `${input.requestKey}:${it.itemId}`,
        });
        operations.push(r.operationId);
        if (createdTwin) {
          // التراجع يُعطّل الخامة المقابلة المنشأة (لا حذف)
          await client.query(`INSERT INTO taxonomy_operation_changes(operation_id,entity_type,entity_id,before_data,after_data) VALUES ($1,'item',$2,'{"is_active":false}','{"is_active":true}')`, [r.operationId, twinId]);
        }
      }
      await client.query('RELEASE SAVEPOINT reclass_item');
      done.push({ itemId: it.itemId, name: it.name, plan: it.plan, rolls: it.rollsHere });
    } catch (e) {
      await client.query('ROLLBACK TO SAVEPOINT reclass_item');
      failed.push({ itemId: it.itemId, name: it.name, plan: it.plan, error: (e as Error).message });
    }
  }
  const summary = { warehouse: pv.warehouse.name, items: done.length, rolls: done.reduce((s, x) => s + x.rolls, 0), failed, operations };
  const op = await client.query(
    `INSERT INTO taxonomy_operations(company_id,op_type,request_key,reason,user_id,summary) VALUES ($1,'RECLASS_RAW_WAREHOUSE_DONE',$2,$3,$4,$5::jsonb) RETURNING id`,
    [input.companyId, `${input.requestKey}:done`, input.reason.trim(), input.userId, JSON.stringify(summary)]);
  return { duplicate: false, operationId: op.rows[0].id, summary, done };
}


// ───────── تصنيف «الجاهز» (بعد اعتماد المالك 2026-12-08): تعيين المرحلة فقط، لا مساس بالأتواب إطلاقاً ─────────
import { logChange, logOperation } from './fabricTaxonomyService.js';

/** معاينة: خامات بلا مرحلة كل أتوابها الفعّالة في مستودعات «جاهز»، وفئات بلا مرحلة تحتها جاهز فقط. */
export async function previewFinishedClassification(db: Db, companyId: string) {
  const items = (await db.query(
    `SELECT i.id, i.name, i.supplier_code FROM fabric_items i
      WHERE i.company_id=$1 AND i.fabric_stage IS NULL
        AND EXISTS (SELECT 1 FROM fabric_rolls r WHERE r.item_id=i.id AND r.company_id=i.company_id AND r.status<>'INACTIVE')
        AND NOT EXISTS (SELECT 1 FROM fabric_rolls r LEFT JOIN warehouses w ON w.id=r.warehouse_id
                         WHERE r.item_id=i.id AND r.company_id=i.company_id AND r.status<>'INACTIVE' AND w.fabric_stage IS DISTINCT FROM 'FINISHED')
      ORDER BY i.name`, [companyId])).rows;
  return { items };
}

async function categoriesToFinished(db: Db, companyId: string): Promise<string[]> {
  const r = await db.query(
    `WITH RECURSIVE
      eff AS (SELECT i.category_id cid, COALESCE(i.fabric_stage,(SELECT w.fabric_stage FROM fabric_rolls r JOIN warehouses w ON w.id=r.warehouse_id WHERE r.item_id=i.id AND r.status<>'INACTIVE' GROUP BY 1 ORDER BY count(*) DESC LIMIT 1)) s
                FROM fabric_items i WHERE i.company_id=$1 AND i.category_id IS NOT NULL),
      up AS (SELECT e.cid start_id, e.s, c.id cur, c.parent_id FROM eff e JOIN fabric_categories c ON c.id=e.cid
             UNION ALL SELECT u.start_id, u.s, p.id, p.parent_id FROM up u JOIN fabric_categories p ON p.id=u.parent_id),
      agg AS (SELECT u.cur id, bool_or(u.s='RAW') has_raw, bool_or(u.s='FINISHED') has_fin FROM up u GROUP BY 1)
     SELECT c.id FROM fabric_categories c JOIN agg a ON a.id=c.id
      WHERE c.company_id=$1 AND c.fabric_stage IS NULL AND a.has_fin AND NOT a.has_raw`, [companyId]);
  return r.rows.map((x) => x.id as string);
}

export async function applyFinishedClassification(
  client: Tx, input: { companyId: string; userId: string | null; reason: string; requestKey: string },
) {
  if (!input.reason?.trim()) throw Object.assign(new Error('سبب العملية مطلوب'), { code: 'VALIDATION' });
  const prior = await client.query(`SELECT id, summary FROM taxonomy_operations WHERE company_id=$1 AND request_key=$2`, [input.companyId, `${input.requestKey}:done`]);
  if (prior.rows[0]) return { duplicate: true, summary: prior.rows[0].summary };
  const pv = await previewFinishedClassification(client, input.companyId);
  const done: string[] = [], failed: Array<{ name: string; error: string }> = [], operations: string[] = [];
  for (const it of pv.items) {
    await client.query('SAVEPOINT fin_item');
    try {
      const r = await editDefinition(client as never, {
        companyId: input.companyId, userId: input.userId, entity: 'item', id: it.id, patch: { fabric_stage: 'FINISHED' },
        reason: `${input.reason.trim()} — تعيين نوع الخامة «جاهز»`, requestKey: `${input.requestKey}:item:${it.id}`,
      });
      operations.push(r.operationId); done.push(it.id);
      await client.query('RELEASE SAVEPOINT fin_item');
    } catch (e) {
      await client.query('ROLLBACK TO SAVEPOINT fin_item');
      failed.push({ name: it.name, error: (e as Error).message });
    }
  }
  const cats = await categoriesToFinished(client, input.companyId);
  let catOp: string | null = null;
  if (cats.length) {
    catOp = await logOperation(client as never, input.companyId, 'CATEGORY_STAGE', `${input.requestKey}:cats`, `${input.reason.trim()} — تعيين فئات «جاهز»`, input.userId);
    for (const id of cats) {
      await client.query(`UPDATE fabric_categories SET fabric_stage='FINISHED' WHERE id=$1 AND company_id=$2 AND fabric_stage IS NULL`, [id, input.companyId]);
      await logChange(client as never, catOp, 'category', id, { fabric_stage: null }, { fabric_stage: 'FINISHED' });
    }
    await client.query(`UPDATE taxonomy_operations SET summary=$2::jsonb WHERE id=$1`, [catOp, JSON.stringify({ categories: cats.length })]);
    operations.push(catOp);
  }
  const summary = { items: done.length, categories: cats.length, failed, operations };
  const op = await client.query(
    `INSERT INTO taxonomy_operations(company_id,op_type,request_key,reason,user_id,summary) VALUES ($1,'CLASSIFY_FINISHED_DONE',$2,$3,$4,$5::jsonb) RETURNING id`,
    [input.companyId, `${input.requestKey}:done`, input.reason.trim(), input.userId, JSON.stringify(summary)]);
  return { duplicate: false, operationId: op.rows[0].id, summary };
}
