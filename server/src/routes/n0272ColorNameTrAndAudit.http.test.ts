import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { resolveIsolatedColorForItem } from '../utils/isolatedColorResolver.js';
import {
  loadItemBulkColorTable,
  previewItemBulkColorCorrection,
  applyItemBulkColorCorrection,
} from '../services/cartelaBulkColorService.js';
import {
  scanImportAuditItems,
  previewBatchImportAuditCorrection,
  applyBatchImportAuditCorrection,
} from '../services/importAuditBulkService.js';
import {
  editDefinition,
  ensureVariant,
  undoOperation,
} from '../services/fabricTaxonomyService.js';
import { retargetItemColors } from '../services/syncCategoryToMasterData.js';
import {
  applyRenamedSharedColorsRestore,
  planRenamedSharedColorsRestore,
} from '../cli/restoreRenamedSharedColors.js';
import { setPoolOverrideForTests } from '../db/pool.js';
import { setCompanyActivationStatus } from '../services/activationService.js';

const testDbUrl =
  process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL
  || process.env.TEST_DATABASE_URL
  || process.env.DATABASE_URL
  || 'postgresql://postgres@127.0.0.1:55483/clotex_manufacturing_test';

test(
  'n-0272: name_tr ignored when name_ar is non-empty (non-shared & shared, single & batch, undo), Turkish-only preserved, edit/tree clear name_tr, and partial-move abort guard',
  { skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1' },
  async () => {
    const url = new URL(testDbUrl);
    assert.equal(url.port, '55483', 'isolated local test PostgreSQL only');
    const db = new pg.Client({ connectionString: url.href });
    await db.connect();

    let sp = 0;
    const fakeClient: any = {
      query: (sql: string, params?: unknown[]) => {
        const t = String(sql).trim().toUpperCase();
        if (t === 'BEGIN' || t.startsWith('BEGIN ')) return db.query(`SAVEPOINT sp_n272_${++sp}`);
        if (t === 'COMMIT') return db.query(`RELEASE SAVEPOINT sp_n272_${sp--}`);
        if (t === 'ROLLBACK') return db.query(`ROLLBACK TO SAVEPOINT sp_n272_${sp--}`);
        return db.query(sql, params);
      },
      release: () => undefined,
      on: () => undefined,
    };
    const poolAdapter: any = {
      query: (sql: string, p?: unknown[]) => db.query(sql, p),
      connect: async () => fakeClient,
      on: () => undefined,
    };
    const q = async (sql: string, p?: unknown[]) => (await db.query(sql, p)).rows as any[];

    try {
      await db.query('BEGIN');
      setPoolOverrideForTests(poolAdapter);

      const co = randomUUID();
      const adm = randomUUID();
      const wh = randomUUID();
      await q(
        `INSERT INTO companies(id,name,code,is_active,default_currency_code) VALUES ($1,'n-0272 audit',$2,true,'EGP')`,
        [co, `A272${co.slice(0, 4)}`],
      );
      await setCompanyActivationStatus(fakeClient, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
      await q(
        `INSERT INTO users(id,company_id,username,password_hash,role,is_active,full_name) VALUES ($1,$2,'adm_n272','x','admin',true,'مدير')`,
        [adm, co],
      );
      await q(`INSERT INTO warehouses(id,company_id,name,code) VALUES ($1,$2,'مستودع','W272A')`, [wh, co]);

      const mkCat = async (parentId: string | null, code: string, name: string, stage = 'FINISHED') =>
        (await q(
          `INSERT INTO fabric_categories(company_id,parent_id,code,name,fabric_stage,is_active) VALUES ($1,$2,$3,$4,$5,true) RETURNING id`,
          [co, parentId, code, name, stage],
        ))[0].id as string;
      const mkColor = async (nameAr: string, nameTr: string, code: string) =>
        (await q(
          `INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES ($1,$2,$3,$4,true) RETURNING id`,
          [co, nameAr, nameTr, code],
        ))[0].id as string;
      const mkItem = async (name: string, code: string) =>
        (await q(
          `INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage,is_active) VALUES ($1,$2,$2,$3,'FINISHED',true) RETURNING id`,
          [co, code, name],
        ))[0].id as string;
      const mkCartela = async (serialNo: string, title: string, artCode: string, itemId: string) =>
        (await q(
          `INSERT INTO cartela_labels(company_id,serial_no,title,art_code,design_no,fabric_item_id,lifecycle)
           VALUES ($1,$2,$3,$4,$4,$5,'active') RETURNING id`,
          [co, serialNo, title, artCode, itemId],
        ))[0].id as string;
      const mkCc = async (cartelaId: string, no: number, nameAr: string, code: string, bc: string, colorId: string | null) =>
        (await q(
          `INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,name_ar,color_code,barcode_code,fabric_color_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
          [co, cartelaId, no, nameAr, code, bc, colorId],
        ))[0].id as string;
      const mkBatch = async (fn: string) =>
        (await q(
          `INSERT INTO purchase_import_batches(company_id,file_name,status,source_type,warehouse_id,currency_code,created_at,confirmed_at)
           VALUES ($1,$2,'CONFIRMED','DIRECT_STOCK_IMPORT',$3,'EGP','2026-12-10T10:00:00Z','2026-12-10T10:00:00Z') RETURNING id`,
          [co, fn, wh],
        ))[0].id as string;
      const mkRoll = async (bc: string, itemId: string, colorId: string, variantId: string, len = 50) =>
        (await q(
          `INSERT INTO fabric_rolls(company_id,barcode,roll_no,lot_no,item_id,color_id,variant_id,warehouse_id,length_m,actual_weight_kg,entry_basis,status,unit_cost,currency_code)
           VALUES ($1,$2,$2,'L1',$3,$4,$5,$6,$7,10,'LENGTH','AVAILABLE',15,'EGP') RETURNING id`,
          [co, bc, itemId, colorId, variantId, wh, len],
        ))[0].id as string;
      const linkImport = async (batchId: string, rowNo: number, rollId: string, itemName: string, itemCode: string, colorName: string, colorCode: string, itemId: string, colorId: string) =>
        q(
          `INSERT INTO purchase_import_rows(company_id,batch_id,row_no,status,raw_data,normalized_data,matched_item_id,matched_color_id,created_roll_id)
           VALUES ($1,$2,$3,'IMPORTED',$4::jsonb,$5::jsonb,$6,$7,$8)`,
          [
            co, batchId, rowNo,
            JSON.stringify({ itemName, itemCode, colorName, colorCode }),
            JSON.stringify({ item_name: itemName, item_code: itemCode, color_name: colorName, color_code: colorCode }),
            itemId, colorId, rollId,
          ],
        );

      const activeRowsOf = async (itemId: string) => {
        const tbl = await loadItemBulkColorTable(fakeClient, co, itemId);
        return {
          tbl,
          active: tbl.rows.filter((r) => !(r.sourceKind === 'EMPTY_VARIANT' && r.variantActive === false && !r.tree && !r.cartela)),
        };
      };

      // 1) Direct resolver check: Turkish-only still matches, Arabic+different name_tr does NOT match name_tr
      const itemDirect = await mkItem('مباشر', 'DIR-01');
      const cMismatched = await mkColor('رصاصي فاتح', 'بيج', 'V1');
      await ensureVariant(fakeClient, co, itemDirect, cMismatched, { allowReactivate: true });
      const resBeige = await resolveIsolatedColorForItem(fakeClient, {
        companyId: co, itemId: itemDirect, nameAr: 'بيج', colorCode: 'V1', allowCreate: true,
      });
      assert.notEqual(resBeige.id, cMismatched, 'Must NOT match record with name_ar=رصاصي فاتح via name_tr=بيج');
      assert.equal(resBeige.created, true);

      const cTrOnly = await mkColor('', 'Krem', 'K1');
      await ensureVariant(fakeClient, co, itemDirect, cTrOnly, { allowReactivate: true });
      const resTrOnly = await resolveIsolatedColorForItem(fakeClient, {
        companyId: co, itemId: itemDirect, nameAr: '', nameTr: 'Krem', colorCode: 'K1', allowCreate: true,
      });
      assert.equal(resTrOnly.id, cTrOnly, 'Turkish-only color (empty name_ar) must still match by name_tr');

      // 2) Helper to build a scenario where color has name_ar="رصاصي فاتح", name_tr="بيج", color_code="V1"
      const buildScenario = async (tag: string, shared: boolean) => {
        const cBad = await mkColor('رصاصي فاتح', 'بيج', 'V1');
        const item = await mkItem(`خامة ${tag}`, `IT-${tag}`);
        const vBad = await ensureVariant(fakeClient, co, item, cBad, { allowReactivate: true });
        const l1 = await mkCat(null, `G-${tag}`, `خامة ${tag}`);
        const l2 = await mkCat(l1, `IT-${tag}`, `IT-${tag}`);
        const l3 = await mkCat(l2, 'V1', 'بيج');
        await mkCat(l3, 'V1', 'V1');
        const cartela = await mkCartela(`91${tag}`, `خامة ${tag}`, `IT-${tag}`, item);
        const ccId = await mkCc(cartela, 1, 'بيج', 'V1', `91${tag}-V1`, cBad);
        const batch = await mkBatch(`${tag}.xlsx`);
        const rollIds: string[] = [];
        for (let i = 1; i <= 5; i++) {
          const rId = await mkRoll(`BC-${tag}-${i}`, item, cBad, vBad, 40 + i);
          rollIds.push(rId);
          await linkImport(batch, i, rId, `خامة ${tag}`, `IT-${tag}`, 'بيج', 'V1', item, cBad);
        }

        let otherItem: string | null = null;
        let otherCcId: string | null = null;
        if (shared) {
          otherItem = await mkItem(`مشاركة ${tag}`, `SH-${tag}`);
          const vOther = await ensureVariant(fakeClient, co, otherItem, cBad, { allowReactivate: true });
          const ol1 = await mkCat(null, `OG-${tag}`, `مشاركة ${tag}`);
          const ol2 = await mkCat(ol1, `SH-${tag}`, `SH-${tag}`);
          const ol3 = await mkCat(ol2, 'V1', 'رصاصي فاتح');
          await mkCat(ol3, 'V1', 'V1');
          const oCart = await mkCartela(`92${tag}`, `مشاركة ${tag}`, `SH-${tag}`, otherItem);
          otherCcId = await mkCc(oCart, 1, 'رصاصي فاتح', 'V1', `92${tag}-V1`, cBad);
          await mkRoll(`OBC-${tag}-1`, otherItem, cBad, vOther, 30);
        }
        return { cBad, item, vBad, ccId, rollIds, otherItem, otherCcId };
      };

      const verifyAppliedAndUndo = async (
        sc: Awaited<ReturnType<typeof buildScenario>>,
        opId: string,
        label: string,
      ) => {
        const { tbl, active } = await activeRowsOf(sc.item);
        assert.equal(active.length, 1, `${label}: expected 1 active row, got ${active.length}`);
        assert.equal(active[0].defaultTargetName, 'بيج', label);
        assert.equal(active[0].defaultTargetCode, 'V1', label);
        assert.equal(tbl.totals.conflicts, 0, `${label}: expected 0 conflicts`);

        const rollsAfter = await q(
          `SELECT r.color_id, fc.name_ar, fc.color_code FROM fabric_rolls r JOIN fabric_colors fc ON fc.id=r.color_id WHERE r.item_id=$1`,
          [sc.item],
        );
        assert.equal(rollsAfter.length, 5, label);
        for (const r of rollsAfter) {
          assert.notEqual(r.color_id, sc.cBad, `${label}: roll must move off cBad`);
          assert.equal(r.name_ar, 'بيج', label);
          assert.equal(r.color_code, 'V1', label);
        }

        const [ccAfter] = await q(`SELECT fabric_color_id, barcode_code, name_ar, color_code FROM cartela_label_colors WHERE id=$1`, [sc.ccId]);
        assert.equal(ccAfter.fabric_color_id, rollsAfter[0].color_id, label);
        assert.equal(ccAfter.name_ar, 'بيج', label);
        assert.equal(ccAfter.color_code, 'V1', label);

        if (sc.otherItem && sc.otherCcId) {
          const [cBadRow] = await q(`SELECT name_ar, name_tr, color_code FROM fabric_colors WHERE id=$1`, [sc.cBad]);
          assert.equal(cBadRow.name_ar, 'رصاصي فاتح', `${label}: shared color must stay untouched`);
          const oRolls = await q(`SELECT color_id FROM fabric_rolls WHERE item_id=$1`, [sc.otherItem]);
          assert.ok(oRolls.every((r) => r.color_id === sc.cBad), `${label}: other item rolls untouched`);
          const [oCc] = await q(`SELECT fabric_color_id FROM cartela_label_colors WHERE id=$1`, [sc.otherCcId]);
          assert.equal(oCc.fabric_color_id, sc.cBad, `${label}: other item cartela untouched`);
        }

        // Undo restores everything!
        await undoOperation(fakeClient, co, opId, adm);
        const rollsRestored = await q(`SELECT color_id FROM fabric_rolls WHERE item_id=$1`, [sc.item]);
        assert.ok(rollsRestored.every((r) => r.color_id === sc.cBad), `${label}: undo must restore all rolls to cBad`);
        const [vRestored] = await q(`SELECT is_active FROM fabric_item_variants WHERE id=$1`, [sc.vBad]);
        assert.equal(vRestored.is_active, true, `${label}: undo must reactivate old variant`);
        const [ccRestored] = await q(`SELECT fabric_color_id FROM cartela_label_colors WHERE id=$1`, [sc.ccId]);
        assert.equal(ccRestored.fabric_color_id, sc.cBad, `${label}: undo must restore cartela link`);
      };

      // 3) Run all 4 matrix combinations: (non-shared | shared) x (single | batch)
      for (const cfg of [
        { tag: 'NS', shared: false, mode: 'single' as const },
        { tag: 'NB', shared: false, mode: 'batch' as const },
        { tag: 'SS', shared: true, mode: 'single' as const },
        { tag: 'SB', shared: true, mode: 'batch' as const },
      ]) {
        const sc = await buildScenario(cfg.tag, cfg.shared);
        let opId = '';
        if (cfg.mode === 'single') {
          const tbl = await loadItemBulkColorTable(fakeClient, co, sc.item);
          const badRow = tbl.rows.find((r) => r.colorId === sc.cBad)!;
          const pv = await previewItemBulkColorCorrection(fakeClient, co, sc.item, {
            rows: [{ rowKey: badRow.rowKey, targetName: 'بيج', targetCode: 'V1', isolateShared: cfg.shared }],
            targets: { stock: true, tree: true, autoIsolateShared: true },
          });
          assert.equal(pv.ok, true, `${cfg.tag} preview failed: ${pv.blockers.join('; ')} ${pv.conflicts.join('; ')}`);
          const ap = await applyItemBulkColorCorrection(
            fakeClient,
            { companyId: co, userId: adm, itemId: sc.item, source: 'IMPORT_AUDIT' },
            {
              rows: [{ rowKey: badRow.rowKey, targetName: 'بيج', targetCode: 'V1', isolateShared: cfg.shared }],
              targets: { stock: true, tree: true, autoIsolateShared: true },
              previewToken: pv.previewToken,
              reason: `اختبار ${cfg.tag}`,
              requestKey: `n272-${cfg.tag}-${randomUUID()}`,
            },
          );
          assert.equal((ap.summary as any).rolls, 5, `${cfg.tag}: all 5 rolls must be moved`);
          opId = ap.operationId;
        } else {
          const scan = await scanImportAuditItems(fakeClient, co, {});
          const sRow = scan.items.find((i) => i.itemId === sc.item)!;
          assert.equal(sRow.canBatchCorrect, true, `${cfg.tag} scan excluded: ${sRow.batchExcludeReason}`);
          const bpv = await previewBatchImportAuditCorrection(fakeClient, co, [sc.item]);
          assert.equal(bpv.eligibleCount, 1, `${cfg.tag} batch preview excluded`);
          const bap = await applyBatchImportAuditCorrection(
            fakeClient,
            { companyId: co, userId: adm },
            {
              items: [{ itemId: sc.item, previewToken: bpv.items[0].previewToken }],
              reason: `جماعي ${cfg.tag}`,
              requestKey: `n272-${cfg.tag}-${randomUUID()}`,
            },
          );
          assert.equal(bap.applied.length, 1);
          assert.equal(bap.applied[0].rolls, 5, `${cfg.tag}: batch must move all 5 rolls`);
          opId = bap.applied[0].operationId;
        }
        await verifyAppliedAndUndo(sc, opId, cfg.tag);
      }

      // 4) editDefinition clears name_tr when name_ar changes and old name_tr == old name_ar, and undo restores it
      const itemEd = await mkItem('تعديل اسم', 'ED-01');
      const cEd = await mkColor('أزرق قديم', 'أزرق قديم', 'E1');
      await ensureVariant(fakeClient, co, itemEd, cEd, { allowReactivate: true });
      const edRes = await editDefinition(fakeClient, {
        companyId: co,
        entity: 'color',
        id: cEd,
        patch: { name_ar: 'أزرق جديد', name_tr: 'أزرق قديم' },
        reason: 'تغيير الاسم العربي فقط',
        requestKey: `ed-${randomUUID()}`,
        userId: adm,
      });
      assert.equal((await q(`SELECT name_ar, name_tr FROM fabric_colors WHERE id=$1`, [cEd]))[0].name_tr, '');
      await undoOperation(fakeClient, co, edRes.operationId!, adm);
      const [cEdRestored] = await q(`SELECT name_ar, name_tr FROM fabric_colors WHERE id=$1`, [cEd]);
      assert.equal(cEdRestored.name_ar, 'أزرق قديم');
      assert.equal(cEdRestored.name_tr, 'أزرق قديم');

      // 5) retargetItemColors (tree edit, non-shared) clears name_tr when equal to old name_ar, and undo restores it
      const itemTr = await mkItem('تعديل شجرة', 'TR-01');
      const cTr = await mkColor('أخضر قديم', 'أخضر قديم', 'T1');
      await ensureVariant(fakeClient, co, itemTr, cTr, { allowReactivate: true });
      const rt = await retargetItemColors(
        fakeClient,
        co,
        [itemTr],
        [cTr],
        { name: 'أخضر جديد', code: 'T1' },
        'تعديل اسم اللون من الشجرة',
        { userId: adm, requestKey: `rt-${randomUUID()}` },
      );
      const [cTrAfter] = await q(`SELECT name_ar, name_tr FROM fabric_colors WHERE id=$1`, [cTr]);
      assert.equal(cTrAfter.name_ar, 'أخضر جديد');
      assert.equal(cTrAfter.name_tr, '');
      assert.ok(rt.operationIds.length >= 1, 'Tree rename clearing name_tr must log an undoable operation');
      await undoOperation(fakeClient, co, rt.operationIds[0], adm);
      const [cTrRestored] = await q(`SELECT name_ar, name_tr FROM fabric_colors WHERE id=$1`, [cTr]);
      assert.equal(cTrRestored.name_ar, 'أخضر قديم');
      assert.equal(cTrRestored.name_tr, 'أخضر قديم');

      // 6) Manual correction rule:
      //    (a) Item affected by TREE_EDIT_DETACH (null user) + EDIT_COLOR where tree has ORIGINAL and NOT current -> ELIGIBLE!
      //    (b) Item with MOVE_ROLLS (even if a newer EDIT_COLOR exists!) -> EXCLUDED!
      //    (c) Item whose color AND tree were edited together (tree now has CURRENT, lacks ORIGINAL) -> EXCLUDED!
      const cRule1 = await mkColor('رصاصي معدل', '', 'R1');
      const itemRuleEligible = await mkItem('خامة مؤهلة بعد الاستعادة', 'RL-OK');
      const vRuleOk = await ensureVariant(fakeClient, co, itemRuleEligible, cRule1, { allowReactivate: true });
      const rl1 = await mkCat(null, 'G-RL1', 'خامة مؤهلة بعد الاستعادة');
      const rl2 = await mkCat(rl1, 'RL-OK', 'RL-OK');
      const rl3 = await mkCat(rl2, 'R1', 'بيج أصلي');
      await mkCat(rl3, 'R1', 'R1');
      const bRule = await mkBatch('rule.xlsx');
      const rOk1 = await mkRoll('RL-OK-1', itemRuleEligible, cRule1, vRuleOk, 25);
      await q(`UPDATE fabric_rolls SET created_at='2026-12-10T10:00:00Z' WHERE id=$1`, [rOk1]);
      await linkImport(bRule, 1, rOk1, 'خامة مؤهلة بعد الاستعادة', 'RL-OK', 'بيج أصلي', 'R1', itemRuleEligible, cRule1);
      // TREE_EDIT_DETACH (null user) on 2026-12-21 + EDIT_COLOR on 2026-12-22
      const opDetach = (await q(
        `INSERT INTO taxonomy_operations(company_id,op_type,request_key,status,reason,user_id,summary,created_at)
         VALUES ($1,'TREE_EDIT_DETACH',$2,'APPLIED','استعادة',NULL,'{}'::jsonb,'2026-12-21T10:00:00Z') RETURNING id`,
        [co, `det-${randomUUID()}`],
      ))[0].id;
      await q(
        `INSERT INTO taxonomy_operation_rolls(operation_id,roll_id,barcode,before_item_id,before_color_id,after_item_id,after_color_id)
         VALUES ($1,$2,'RL-OK-1',$3,$4,$3,$4)`,
        [opDetach, rOk1, itemRuleEligible, cRule1],
      );
      const opEdit = (await q(
        `INSERT INTO taxonomy_operations(company_id,op_type,request_key,status,reason,user_id,summary,created_at)
         VALUES ($1,'EDIT_COLOR',$2,'APPLIED','تعديل لون مشترك',$3,'{}'::jsonb,'2026-12-22T09:40:00Z') RETURNING id`,
        [co, `edr-${randomUUID()}`, adm],
      ))[0].id;
      await q(
        `INSERT INTO taxonomy_operation_changes(operation_id,entity_type,entity_id,before_data,after_data)
         VALUES ($1,'color',$2,'{"name_ar":"بيج أصلي"}'::jsonb,'{"name_ar":"رصاصي معدل"}'::jsonb)`,
        [opEdit, cRule1],
      );

      // (b) MOVE_ROLLS + newer EDIT_COLOR -> MUST be excluded!
      const itemRuleMove = await mkItem('خامة عليها نقل أتواب', 'RL-MV');
      const vRuleMv = await ensureVariant(fakeClient, co, itemRuleMove, cRule1, { allowReactivate: true });
      const rm1 = await mkCat(null, 'G-RM1', 'خامة عليها نقل أتواب');
      const rm2 = await mkCat(rm1, 'RL-MV', 'RL-MV');
      const rm3 = await mkCat(rm2, 'R1', 'بيج أصلي');
      await mkCat(rm3, 'R1', 'R1');
      const rMv1 = await mkRoll('RL-MV-1', itemRuleMove, cRule1, vRuleMv, 30);
      await q(`UPDATE fabric_rolls SET created_at='2026-12-10T10:00:00Z' WHERE id=$1`, [rMv1]);
      await linkImport(bRule, 2, rMv1, 'خامة عليها نقل أتواب', 'RL-MV', 'بيج أصلي', 'R1', itemRuleMove, cRule1);
      const opMove = (await q(
        `INSERT INTO taxonomy_operations(company_id,op_type,request_key,status,reason,user_id,summary,created_at)
         VALUES ($1,'MOVE_ROLLS',$2,'APPLIED','نقل يدوي',$3,'{}'::jsonb,'2026-12-20T09:00:00Z') RETURNING id`,
        [co, `mv-${randomUUID()}`, adm],
      ))[0].id;
      await q(
        `INSERT INTO taxonomy_operation_rolls(operation_id,roll_id,barcode,before_item_id,before_color_id,after_item_id,after_color_id)
         VALUES ($1,$2,'RL-MV-1',$3,$4,$3,$4)`,
        [opMove, rMv1, itemRuleMove, cRule1],
      );

      // (c) Tree AND color edited together (tree now says 'رصاصي معدل R1', NOT 'بيج أصلي R1') -> MUST be excluded!
      const itemRuleTreeBoth = await mkItem('خامة معدل لونها وشجرتها', 'RL-BT');
      const vRuleBt = await ensureVariant(fakeClient, co, itemRuleTreeBoth, cRule1, { allowReactivate: true });
      const rb1 = await mkCat(null, 'G-RB1', 'خامة معدل لونها وشجرتها');
      const rb2 = await mkCat(rb1, 'RL-BT', 'RL-BT');
      const rb3 = await mkCat(rb2, 'R1', 'رصاصي معدل');
      await mkCat(rb3, 'R1', 'R1');
      const rBt1 = await mkRoll('RL-BT-1', itemRuleTreeBoth, cRule1, vRuleBt, 35);
      await q(`UPDATE fabric_rolls SET created_at='2026-12-10T10:00:00Z' WHERE id=$1`, [rBt1]);
      await linkImport(bRule, 3, rBt1, 'خامة معدل لونها وشجرتها', 'RL-BT', 'بيج أصلي', 'R1', itemRuleTreeBoth, cRule1);

      const scanRule = await scanImportAuditItems(fakeClient, co, {});
      const sOk = scanRule.items.find((i) => i.itemId === itemRuleEligible)!;
      const sMv = scanRule.items.find((i) => i.itemId === itemRuleMove)!;
      const sBt = scanRule.items.find((i) => i.itemId === itemRuleTreeBoth)!;
      assert.equal(sOk.canBatchCorrect, true, `TREE_EDIT_DETACH+EDIT_COLOR with original in tree must be eligible: ${sOk.batchExcludeReason}`);
      assert.equal(sMv.canBatchCorrect, false, 'MOVE_ROLLS must be excluded even with newer EDIT_COLOR');
      assert.equal(sMv.batchExcludeKind, 'MANUAL_CORRECTED');
      assert.equal(sBt.canBatchCorrect, false, 'Color+tree edited together must be excluded');
      assert.equal(sBt.batchExcludeKind, 'MANUAL_CORRECTED');

      const tblOk = await loadItemBulkColorTable(fakeClient, co, itemRuleEligible);
      assert.equal(tblOk.rows.find((r) => r.colorId === cRule1)?.manualCorrection, null, 'Table must agree: eligible row has no manualCorrection');
      const tblMv = await loadItemBulkColorTable(fakeClient, co, itemRuleMove);
      assert.equal(tblMv.rows.find((r) => r.colorId === cRule1)?.manualCorrection?.opType, 'MOVE_ROLLS', 'Table must agree: MOVE_ROLLS protected');
      const tblBt = await loadItemBulkColorTable(fakeClient, co, itemRuleTreeBoth);
      assert.ok(tblBt.rows.find((r) => r.colorId === cRule1)?.manualCorrection, 'Table must agree: color+tree edited together protected');

      // 7) restoreRenamedSharedColors: preview, bad-fingerprint reject, apply, integrity, idempotent re-run, undo
      const cShared = await mkColor('رصاصي فاتح', '', 'V1');
      const targetSpec = [{ colorId: cShared, targetName: 'بيج', targetCode: 'V1' }];

      // Eligible item
      const rstOk = await mkItem('خامة ترجيع مؤهلة', 'RST-1');
      const vRstOk = await ensureVariant(fakeClient, co, rstOk, cShared, { allowReactivate: true });
      const st1 = await mkCat(null, 'G-RST1', 'خامة ترجيع مؤهلة');
      const st2 = await mkCat(st1, 'RST-1', 'RST-1');
      const st3 = await mkCat(st2, 'V1', 'بيج');
      await mkCat(st3, 'V1', 'V1');
      const cRstCart = await mkCartela('8801', 'خامة ترجيع مؤهلة', 'RST-1', rstOk);
      const ccRstId = await mkCc(cRstCart, 1, 'رصاصي قديم بالكارتيلة', 'V1', '8801-V1-FIXED', cShared);
      const rRst1 = await mkRoll('RST-R1', rstOk, cShared, vRstOk, 42);
      await q(`UPDATE fabric_rolls SET status='RESERVED', unit_cost=19.5 WHERE id=$1`, [rRst1]);

      // Needs decision: tree has duplicate V1 with another name
      const rstDup = await mkItem('خامة ترجيع مكرر', 'RST-2');
      const vRstDup = await ensureVariant(fakeClient, co, rstDup, cShared, { allowReactivate: true });
      const sd1 = await mkCat(null, 'G-RST2', 'خامة ترجيع مكرر');
      const sd2 = await mkCat(sd1, 'RST-2', 'RST-2');
      const sd3a = await mkCat(sd2, 'V1', 'بيج');
      await mkCat(sd3a, 'V1', 'V1');
      const sd3b = await mkCat(sd2, 'V1', 'كريمي');
      await mkCat(sd3b, 'V1', 'V1');
      await mkRoll('RST-DUP-1', rstDup, cShared, vRstDup, 20);

      // Needs decision: tree lacks بيج V1
      const rstNo = await mkItem('خامة ترجيع بلا أصل', 'RST-3');
      const vRstNo = await ensureVariant(fakeClient, co, rstNo, cShared, { allowReactivate: true });
      await mkRoll('RST-NO-1', rstNo, cShared, vRstNo, 18);

      const plan1 = await planRenamedSharedColorsRestore(fakeClient, co, targetSpec);
      assert.equal(plan1.eligible.length, 1);
      assert.equal(plan1.eligible[0].itemId, rstOk);
      assert.equal(plan1.needsDecision.length, 2);

      // --include allows rstDup (only blocker is duplicate code; target بيج V1 is in tree), refuses rstNo (lacks target in tree)
      const planInc = await planRenamedSharedColorsRestore(fakeClient, co, targetSpec, {
        includePairs: [`${cShared}:${rstDup}`, `${cShared}:${rstNo}`],
      });
      assert.equal(planInc.eligible.length, 2, '--include must add only rstDup, not rstNo');
      assert.equal(planInc.eligible.find((e) => e.itemId === rstDup)?.includedByFlag, true);
      assert.ok(planInc.needsDecision.some((e) => e.itemId === rstNo), 'rstNo lacking target in tree must stay NEEDS_DECISION even with --include');
      assert.notEqual(planInc.fingerprint, plan1.fingerprint, 'includePairs must affect preview fingerprint');

      // Reject wrong fingerprint
      await assert.rejects(
        () => applyRenamedSharedColorsRestore(fakeClient, {
          companyId: co, approval: 'موافقة بشير', expectedFingerprint: 'bad-fp', userId: adm, targets: targetSpec,
        }),
        /بصمة/,
      );

      // Apply with exact preview fingerprint
      const applied = await applyRenamedSharedColorsRestore(fakeClient, {
        companyId: co, approval: 'موافقة بشير التجريبية', expectedFingerprint: plan1.fingerprint, userId: adm, targets: targetSpec,
      });
      assert.equal(applied.appliedCount, 1);
      assert.equal(applied.appliedRolls, 1);
      assert.equal(applied.verified.sharedColorsUntouched, true);
      assert.equal(applied.verified.cartelaTextAndBarcodesUntouched, true);
      assert.equal(applied.verified.immutableFieldsMatch, true);

      // Verify cartela text & barcode UNCHANGED, only fabric_color_id updated!
      const [ccRstAfter] = await q(`SELECT name_ar, color_code, barcode_code, fabric_color_id FROM cartela_label_colors WHERE id=$1`, [ccRstId]);
      assert.equal(ccRstAfter.name_ar, 'رصاصي قديم بالكارتيلة');
      assert.equal(ccRstAfter.color_code, 'V1');
      assert.equal(ccRstAfter.barcode_code, '8801-V1-FIXED');
      assert.notEqual(ccRstAfter.fabric_color_id, cShared);

      // Verify roll moved to isolated بيج V1 and kept cost/status/length
      const [rRstAfter] = await q(
        `SELECT r.color_id, r.status, r.unit_cost::float AS cost, r.length_m::float AS len, fc.name_ar, fc.color_code
           FROM fabric_rolls r JOIN fabric_colors fc ON fc.id=r.color_id WHERE r.id=$1`,
        [rRst1],
      );
      assert.equal(rRstAfter.name_ar, 'بيج');
      assert.equal(rRstAfter.color_code, 'V1');
      assert.equal(rRstAfter.status, 'RESERVED');
      assert.equal(rRstAfter.cost, 19.5);
      assert.equal(rRstAfter.len, 42);

      // Shared record untouched!
      const [cSharedAfter] = await q(`SELECT name_ar, color_code FROM fabric_colors WHERE id=$1`, [cShared]);
      assert.equal(cSharedAfter.name_ar, 'رصاصي فاتح');
      assert.equal(cSharedAfter.color_code, 'V1');

      // Idempotent re-run: 0 eligible, 0 applied!
      const plan2 = await planRenamedSharedColorsRestore(fakeClient, co, targetSpec);
      assert.equal(plan2.eligible.length, 0);
      const rerun = await applyRenamedSharedColorsRestore(fakeClient, {
        companyId: co, approval: 'إعادة تشغيل', expectedFingerprint: plan2.fingerprint, userId: adm, targets: targetSpec,
      });
      assert.equal(rerun.appliedCount, 0);

      // Undo per item restores everything!
      for (const opId of applied.appliedOperations[0].operationIds) {
        await undoOperation(fakeClient, co, opId, adm);
      }
      assert.equal((await q(`SELECT color_id FROM fabric_rolls WHERE id=$1`, [rRst1]))[0].color_id, cShared);
      assert.equal((await q(`SELECT fabric_color_id FROM cartela_label_colors WHERE id=$1`, [ccRstId]))[0].fabric_color_id, cShared);

      // 8) n-0272 NO-GO follow-up tests:
      //    8a) Origin "بيج V4", tree "بيج V1" only, current "رصاصي فاتح V1" with chained EDIT_COLOR:
      //        بيج V1 -> بيج V1ü -> رصاصي فاتح V1
      //        Must be eligible in scanImportAuditItems, loadItemBulkColorTable, AND planRenamedSharedColorsRestore.
      const incidentTs = '2026-12-22T09:40:35.930105+00:00';
      const cChain = await mkColor('رصاصي فاتح', '', 'V1');
      const opCh1 = (await q(
        `INSERT INTO taxonomy_operations(company_id,op_type,request_key,status,reason,user_id,summary,created_at)
         VALUES ($1,'EDIT_COLOR',$2,'APPLIED','step1',$3,'{}'::jsonb,'2026-12-22T09:37:48.602545+00:00') RETURNING id`,
        [co, `ch1-${randomUUID()}`, adm],
      ))[0].id;
      await q(
        `INSERT INTO taxonomy_operation_changes(operation_id,entity_type,entity_id,before_data,after_data)
         VALUES ($1,'color',$2,'{"name_ar":"بيج","color_code":"V1"}'::jsonb,'{"name_ar":"بيج","color_code":"V1ü"}'::jsonb)`,
        [opCh1, cChain],
      );
      const opCh2 = (await q(
        `INSERT INTO taxonomy_operations(company_id,op_type,request_key,status,reason,user_id,summary,created_at)
         VALUES ($1,'EDIT_COLOR',$2,'APPLIED','step2',$3,'{}'::jsonb,$4) RETURNING id`,
        [co, `ch2-${randomUUID()}`, adm, incidentTs],
      ))[0].id;
      await q(
        `INSERT INTO taxonomy_operation_changes(operation_id,entity_type,entity_id,before_data,after_data)
         VALUES ($1,'color',$2,'{"name_ar":"بيج","color_code":"V1ü"}'::jsonb,'{"name_ar":"رصاصي فاتح","color_code":"V1"}'::jsonb)`,
        [opCh2, cChain],
      );

      const chainSpec = [{ colorId: cChain, targetName: 'بيج', targetCode: 'V1', incidentAt: incidentTs }];

      // Item A: origin بيج V4, tree بيج V1, old MERGE_ITEM (before incidentTs) -> ELIGIBLE in UI/scan AND CLI
      const itemChainA = await mkItem('سلسلة أ', 'CH-A');
      const vChainA = await ensureVariant(fakeClient, co, itemChainA, cChain, { allowReactivate: true });
      const ca1 = await mkCat(null, 'G-CHA', 'سلسلة أ');
      const ca2 = await mkCat(ca1, 'CH-A', 'CH-A');
      const ca3 = await mkCat(ca2, 'V1', 'بيج');
      await mkCat(ca3, 'V1', 'V1');
      const rChainA = await mkRoll('CH-A-1', itemChainA, cChain, vChainA, 25);
      await q(`UPDATE fabric_rolls SET created_at='2026-12-05T10:00:00Z' WHERE id=$1`, [rChainA]);
      const bChain = await mkBatch('chain.xlsx');
      await linkImport(bChain, 1, rChainA, 'سلسلة أ', 'CH-A', 'بيج', 'V4', itemChainA, cChain);
      // Old MERGE_ITEM on 2026-12-08 (strictly older than incidentTs) -> must NOT block CLI restore
      const opOldMerge = (await q(
        `INSERT INTO taxonomy_operations(company_id,op_type,request_key,status,reason,user_id,summary,created_at)
         VALUES ($1,'MERGE_ITEM',$2,'APPLIED','دمج قديم',$3,'{}'::jsonb,'2026-12-08T10:00:00Z') RETURNING id`,
        [co, `om-${randomUUID()}`, adm],
      ))[0].id;
      await q(
        `INSERT INTO taxonomy_operation_rolls(operation_id,roll_id,barcode,before_item_id,before_color_id,after_item_id,after_color_id)
         VALUES ($1,$2,'CH-A-1',$3,$4,$3,$4)`,
        [opOldMerge, rChainA, itemChainA, cChain],
      );

      // Item B: tree contains CURRENT color (رصاصي فاتح V1) -> remains PROTECTED in UI/scan AND CLI
      const itemChainB = await mkItem('سلسلة محمية', 'CH-B');
      const vChainB = await ensureVariant(fakeClient, co, itemChainB, cChain, { allowReactivate: true });
      const cb1 = await mkCat(null, 'G-CHB', 'سلسلة محمية');
      const cb2 = await mkCat(cb1, 'CH-B', 'CH-B');
      const cb3a = await mkCat(cb2, 'V1', 'بيج');
      await mkCat(cb3a, 'V1', 'V1');
      const cb3b = await mkCat(cb2, 'V1', 'رصاصي فاتح');
      await mkCat(cb3b, 'V1', 'V1');
      const rChainB = await mkRoll('CH-B-1', itemChainB, cChain, vChainB, 22);
      await q(`UPDATE fabric_rolls SET created_at='2026-12-05T10:00:00Z' WHERE id=$1`, [rChainB]);
      await linkImport(bChain, 2, rChainB, 'سلسلة محمية', 'CH-B', 'بيج', 'V4', itemChainB, cChain);

      // Item C: newer MERGE_ITEM (strictly AFTER incidentTs) -> must BLOCK CLI restore
      const itemChainC = await mkItem('سلسلة دمج لاحق', 'CH-C');
      const vChainC = await ensureVariant(fakeClient, co, itemChainC, cChain, { allowReactivate: true });
      const cc1 = await mkCat(null, 'G-CHC', 'سلسلة دمج لاحق');
      const cc2 = await mkCat(cc1, 'CH-C', 'CH-C');
      const cc3 = await mkCat(cc2, 'V1', 'بيج');
      await mkCat(cc3, 'V1', 'V1');
      const rChainC = await mkRoll('CH-C-1', itemChainC, cChain, vChainC, 19);
      await q(`UPDATE fabric_rolls SET created_at='2026-12-05T10:00:00Z' WHERE id=$1`, [rChainC]);
      await linkImport(bChain, 3, rChainC, 'سلسلة دمج لاحق', 'CH-C', 'بيج', 'V4', itemChainC, cChain);
      const opNewMerge = (await q(
        `INSERT INTO taxonomy_operations(company_id,op_type,request_key,status,reason,user_id,summary,created_at)
         VALUES ($1,'MERGE_ITEM',$2,'APPLIED','دمج لاحق',$3,'{}'::jsonb,'2026-12-23T10:00:00Z') RETURNING id`,
        [co, `nm-${randomUUID()}`, adm],
      ))[0].id;
      await q(
        `INSERT INTO taxonomy_operation_rolls(operation_id,roll_id,barcode,before_item_id,before_color_id,after_item_id,after_color_id)
         VALUES ($1,$2,'CH-C-1',$3,$4,$3,$4)`,
        [opNewMerge, rChainC, itemChainC, cChain],
      );

      // Test Item A (with no MERGE_ITEM) in UI/scan for chained EDIT_COLOR exemption
      const itemChainUi = await mkItem('سلسلة واجهة', 'CH-U');
      const vChainUi = await ensureVariant(fakeClient, co, itemChainUi, cChain, { allowReactivate: true });
      const cu1 = await mkCat(null, 'G-CHU', 'سلسلة واجهة');
      const cu2 = await mkCat(cu1, 'CH-U', 'CH-U');
      const cu3 = await mkCat(cu2, 'V1', 'بيج');
      await mkCat(cu3, 'V1', 'V1');
      const rChainUi = await mkRoll('CH-U-1', itemChainUi, cChain, vChainUi, 17);
      await q(`UPDATE fabric_rolls SET created_at='2026-12-05T10:00:00Z' WHERE id=$1`, [rChainUi]);
      await linkImport(bChain, 4, rChainUi, 'سلسلة واجهة', 'CH-U', 'بيج', 'V4', itemChainUi, cChain);

      const scanChain = await scanImportAuditItems(fakeClient, co, {});
      const sChainUi = scanChain.items.find((i) => i.itemId === itemChainUi)!;
      assert.notEqual(
        sChainUi.batchExcludeKind,
        'MANUAL_CORRECTED',
        `Chained EDIT_COLOR with before_data in tree (origin بيج V4, tree بيج V1) must NOT be excluded as MANUAL_CORRECTED: ${sChainUi.batchExcludeReason}`,
      );
      assert.equal(sChainUi.batchExcludeKind, 'CONFLICT', `Expected CONFLICT between V4 and V1, got ${sChainUi.batchExcludeKind}: ${sChainUi.batchExcludeReason}`);
      const tblChainUi = await loadItemBulkColorTable(fakeClient, co, itemChainUi);
      assert.equal(tblChainUi.rows.find((r) => r.colorId === cChain)?.manualCorrection, null, 'Table must exempt chained EDIT_COLOR when before_data is in tree');

      const sChainB = scanChain.items.find((i) => i.itemId === itemChainB)!;
      assert.equal(sChainB.canBatchCorrect, false, 'Tree containing current color must remain protected');
      assert.equal(sChainB.batchExcludeKind, 'MANUAL_CORRECTED');
      const tblChainB = await loadItemBulkColorTable(fakeClient, co, itemChainB);
      assert.equal(tblChainB.rows.find((r) => r.colorId === cChain)?.manualCorrection?.opType, 'EDIT_COLOR', 'Table must keep EDIT_COLOR protection when tree contains current color');

      const planChain = await planRenamedSharedColorsRestore(fakeClient, co, chainSpec);
      assert.ok(planChain.eligible.some((e) => e.itemId === itemChainA), 'CLI: old MERGE_ITEM (before incident) must NOT block');
      assert.ok(planChain.eligible.some((e) => e.itemId === itemChainUi), 'CLI: chained EDIT_COLOR item must be eligible');
      assert.ok(planChain.needsDecision.some((e) => e.itemId === itemChainB), 'CLI: tree with current color must be NEEDS_DECISION');
      assert.ok(planChain.needsDecision.some((e) => e.itemId === itemChainC && e.reason.includes('MERGE_ITEM')), 'CLI: newer MERGE_ITEM (after incident) must block');

      // 8b) ALL items using a shared color record are eligible (2 items, 4 rolls total):
      //     forceIsolate must isolate BOTH items (including the last one), leave shared record untouched,
      //     allow full undo, and re-run produces 0 eligible / 0 applied.
      const cAll = await mkColor('رصاصي مشترك كله', '', 'V1');
      const allSpec = [{ colorId: cAll, targetName: 'بيج', targetCode: 'V1', incidentAt: incidentTs }];

      const allItem1 = await mkItem('كلهم 1', 'ALL-1');
      const vAll1 = await ensureVariant(fakeClient, co, allItem1, cAll, { allowReactivate: true });
      const a11 = await mkCat(null, 'G-ALL1', 'كلهم 1');
      const a12 = await mkCat(a11, 'ALL-1', 'ALL-1');
      const a13 = await mkCat(a12, 'V1', 'بيج');
      await mkCat(a13, 'V1', 'V1');
      await mkRoll('ALL-1-R1', allItem1, cAll, vAll1, 20);
      await mkRoll('ALL-1-R2', allItem1, cAll, vAll1, 21);

      const allItem2 = await mkItem('كلهم 2', 'ALL-2');
      const vAll2 = await ensureVariant(fakeClient, co, allItem2, cAll, { allowReactivate: true });
      const a21 = await mkCat(null, 'G-ALL2', 'كلهم 2');
      const a22 = await mkCat(a21, 'ALL-2', 'ALL-2');
      const a23 = await mkCat(a22, 'V1', 'بيج');
      await mkCat(a23, 'V1', 'V1');
      await mkRoll('ALL-2-R1', allItem2, cAll, vAll2, 30);
      await mkRoll('ALL-2-R2', allItem2, cAll, vAll2, 31);
      await q(`UPDATE fabric_rolls SET created_at='2026-12-10T10:00:00Z' WHERE item_id = ANY($1::uuid[])`, [[allItem1, allItem2]]);

      const planAll = await planRenamedSharedColorsRestore(fakeClient, co, allSpec);
      assert.equal(planAll.eligible.length, 2, 'Both items on shared record must be eligible');
      assert.equal(planAll.totals.eligibleRolls, 4);

      const appliedAll = await applyRenamedSharedColorsRestore(fakeClient, {
        companyId: co,
        approval: 'اختبار آخر خامة',
        expectedFingerprint: planAll.fingerprint,
        userId: adm,
        targets: allSpec,
      });
      assert.equal(appliedAll.appliedCount, 2, 'Both items (including last item) must be isolated and applied');
      assert.equal(appliedAll.appliedRolls, 4);
      assert.equal(appliedAll.verified.sharedColorsUntouched, true);
      assert.equal(appliedAll.verified.immutableFieldsMatch, true);
      assert.equal(appliedAll.verified.categoriesUntouched, true);
      assert.equal(appliedAll.verified.itemsUntouched, true);

      const [cAllAfter] = await q(`SELECT name_ar, color_code FROM fabric_colors WHERE id=$1`, [cAll]);
      assert.equal(cAllAfter.name_ar, 'رصاصي مشترك كله', 'Shared record must remain completely untouched even when all items isolated');
      const allRollsAfter = await q(
        `SELECT r.item_id, r.color_id, fc.name_ar, fc.color_code
           FROM fabric_rolls r JOIN fabric_colors fc ON fc.id=r.color_id
          WHERE r.item_id = ANY($1::uuid[])`,
        [[allItem1, allItem2]],
      );
      assert.equal(allRollsAfter.length, 4);
      for (const r of allRollsAfter) {
        assert.notEqual(r.color_id, cAll, 'No roll may remain on shared record');
        assert.equal(r.name_ar, 'بيج');
        assert.equal(r.color_code, 'V1');
      }

      // Idempotent re-run before undo: 0 eligible, 0 applied
      const planAll2 = await planRenamedSharedColorsRestore(fakeClient, co, allSpec);
      assert.equal(planAll2.eligible.length, 0);
      const rerunAll = await applyRenamedSharedColorsRestore(fakeClient, {
        companyId: co,
        approval: 'إعادة تشغيل كلهم',
        expectedFingerprint: planAll2.fingerprint,
        userId: adm,
        targets: allSpec,
      });
      assert.equal(rerunAll.appliedCount, 0);

      // Undo ALL returned operationIds succeeds and restores all 4 rolls to cAll
      for (const itemOp of appliedAll.appliedOperations) {
        for (const opId of itemOp.operationIds) {
          await undoOperation(fakeClient, co, opId, adm);
        }
      }
      const allRollsUndone = await q(
        `SELECT color_id FROM fabric_rolls WHERE item_id = ANY($1::uuid[])`,
        [[allItem1, allItem2]],
      );
      assert.equal(allRollsUndone.length, 4);
      assert.ok(allRollsUndone.every((r) => r.color_id === cAll), 'Undo must restore all 4 rolls to shared record');

      // 9) n-0272 post-cea81431 audit requirements:
      //    9a) Post-incident roll origin gate:
      //        - origin === target -> ELIGIBLE
      //        - no origin OR different origin -> NEEDS_DECISION with count & barcodes, NOT bypassed by --include
      const cPost = await mkColor('رصاصي فاتح', '', 'V1');
      const postSpec = [{ colorId: cPost, targetName: 'بيج', targetCode: 'V1', incidentAt: incidentTs }];
      const bPost = await mkBatch('post.xlsx');

      const itemPostOk = await mkItem('بعد الحادثة مطابق', 'PO-OK');
      const vPostOk = await ensureVariant(fakeClient, co, itemPostOk, cPost, { allowReactivate: true });
      const p1l1 = await mkCat(null, 'G-PO1', 'بعد الحادثة مطابق');
      const p1l2 = await mkCat(p1l1, 'PO-OK', 'PO-OK');
      const p1l3 = await mkCat(p1l2, 'V1', 'بيج');
      await mkCat(p1l3, 'V1', 'V1');
      const rPoOld = await mkRoll('PO-OK-OLD', itemPostOk, cPost, vPostOk, 20);
      await q(`UPDATE fabric_rolls SET created_at='2026-12-10T10:00:00Z' WHERE id=$1`, [rPoOld]);
      const rPoNewOk = await mkRoll('PO-OK-NEW', itemPostOk, cPost, vPostOk, 22);
      await q(`UPDATE fabric_rolls SET created_at='2026-12-25T10:00:00Z' WHERE id=$1`, [rPoNewOk]);
      await linkImport(bPost, 1, rPoNewOk, 'بعد الحادثة مطابق', 'PO-OK', 'بيج', 'V1', itemPostOk, cPost);

      const itemPostBad = await mkItem('بعد الحادثة مختلف', 'PO-BAD');
      const vPostBad = await ensureVariant(fakeClient, co, itemPostBad, cPost, { allowReactivate: true });
      const p2l1 = await mkCat(null, 'G-PO2', 'بعد الحادثة مختلف');
      const p2l2 = await mkCat(p2l1, 'PO-BAD', 'PO-BAD');
      const p2l3 = await mkCat(p2l2, 'V1', 'بيج');
      await mkCat(p2l3, 'V1', 'V1');
      const p2l3dup = await mkCat(p2l2, 'V1', 'كريمي');
      await mkCat(p2l3dup, 'V1', 'V1');
      const rPoBadOld = await mkRoll('PO-BAD-OLD', itemPostBad, cPost, vPostBad, 20);
      await q(`UPDATE fabric_rolls SET created_at='2026-12-10T10:00:00Z' WHERE id=$1`, [rPoBadOld]);
      const rPoBadDiff = await mkRoll('PO-BAD-DIFF', itemPostBad, cPost, vPostBad, 21);
      await q(`UPDATE fabric_rolls SET created_at='2026-12-25T10:00:00Z' WHERE id=$1`, [rPoBadDiff]);
      await linkImport(bPost, 2, rPoBadDiff, 'بعد الحادثة مختلف', 'PO-BAD', 'رصاصي فاتح', 'V1', itemPostBad, cPost);
      const rPoBadNone = await mkRoll('PO-BAD-NONE', itemPostBad, cPost, vPostBad, 22);
      await q(`UPDATE fabric_rolls SET created_at='2026-12-26T10:00:00Z' WHERE id=$1`, [rPoBadNone]);

      const planPost = await planRenamedSharedColorsRestore(fakeClient, co, postSpec, {
        includePairs: [`${cPost}:${itemPostBad}`],
      });
      assert.ok(planPost.eligible.some((e) => e.itemId === itemPostOk), 'Post-incident roll with origin===target must be ELIGIBLE');
      const badEntry = planPost.needsDecision.find((e) => e.itemId === itemPostBad);
      assert.ok(badEntry, 'Post-incident rolls without origin or with different origin must be NEEDS_DECISION even with --include');
      assert.equal(badEntry.postIncidentBlockedRolls?.length, 2);
      assert.ok(badEntry.reason.includes('PO-BAD-DIFF') && badEntry.reason.includes('PO-BAD-NONE'), 'Reason must list blocked roll barcodes');
      assert.ok(badEntry.reason.includes('(2)'), 'Reason must include blocked roll count');

      // 9b) --exclude excludes pair, changes fingerprint, and apply skips it
      const planPostExcl = await planRenamedSharedColorsRestore(fakeClient, co, postSpec, {
        excludePairs: [`${cPost}:${itemPostOk}`],
      });
      assert.equal(planPostExcl.eligible.length, 0);
      assert.equal(planPostExcl.excluded.length, 1);
      assert.equal(planPostExcl.excluded[0].status, 'EXCLUDED');
      assert.ok(planPostExcl.excluded[0].reason.includes('مستثنى بقرار'));
      assert.notEqual(planPostExcl.fingerprint, planPost.fingerprint, '--exclude must change fingerprint');

      // 9c) New roll inserted between preview and apply -> rejected by fingerprint mismatch with ZERO writes
      const rPoSneaky = await mkRoll('PO-OK-SNEAKY', itemPostOk, cPost, vPostOk, 15);
      await q(`UPDATE fabric_rolls SET created_at='2026-12-26T12:00:00Z' WHERE id=$1`, [rPoSneaky]);
      await linkImport(bPost, 3, rPoSneaky, 'بعد الحادثة مطابق', 'PO-OK', 'بيج', 'V1', itemPostOk, cPost);
      await assert.rejects(
        () => applyRenamedSharedColorsRestore(fakeClient, {
          companyId: co,
          approval: 'اختبار رفض البصمة',
          expectedFingerprint: planPost.fingerprint,
          userId: adm,
          targets: postSpec,
          includePairs: [`${cPost}:${itemPostBad}`],
        }),
        /بصمة/,
      );
      assert.equal((await q(`SELECT color_id FROM fabric_rolls WHERE id=$1`, [rPoOld]))[0].color_id, cPost, 'Zero writes when fingerprint fails');

      // 9d) Tree & fabric_items integrity guard triggers full ROLLBACK if mutated during apply
      const planPostFresh = await planRenamedSharedColorsRestore(fakeClient, co, postSpec);
      await q(`
        CREATE OR REPLACE FUNCTION trg_test_mutate_cat() RETURNS trigger AS $$
        BEGIN
          IF NEW.barcode = 'PO-OK-OLD' AND NEW.color_id IS DISTINCT FROM OLD.color_id THEN
            UPDATE fabric_categories SET name = name || '_MUT' WHERE id = '${p1l3}';
          END IF;
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
        CREATE TRIGGER test_mutate_cat_trg AFTER UPDATE ON fabric_rolls FOR EACH ROW EXECUTE FUNCTION trg_test_mutate_cat();
      `);
      await assert.rejects(
        () => applyRenamedSharedColorsRestore(fakeClient, {
          companyId: co,
          approval: 'اختبار حارس الشجرة',
          expectedFingerprint: planPostFresh.fingerprint,
          userId: adm,
          targets: postSpec,
        }),
        /fabric_categories/,
      );
      assert.equal((await q(`SELECT color_id FROM fabric_rolls WHERE id=$1`, [rPoOld]))[0].color_id, cPost, 'Must ROLLBACK roll move when fabric_categories changed');
      assert.equal((await q(`SELECT name FROM fabric_categories WHERE id=$1`, [p1l3]))[0].name, 'بيج', 'Must ROLLBACK fabric_categories mutation');
      await q(`DROP TRIGGER test_mutate_cat_trg ON fabric_rolls; DROP FUNCTION trg_test_mutate_cat();`);

      await q(`
        CREATE OR REPLACE FUNCTION trg_test_mutate_item() RETURNS trigger AS $$
        BEGIN
          IF NEW.barcode = 'PO-OK-OLD' AND NEW.color_id IS DISTINCT FROM OLD.color_id THEN
            UPDATE fabric_items SET design_no = 'MUTATED' WHERE id = '${itemPostOk}';
          END IF;
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
        CREATE TRIGGER test_mutate_item_trg AFTER UPDATE ON fabric_rolls FOR EACH ROW EXECUTE FUNCTION trg_test_mutate_item();
      `);
      await assert.rejects(
        () => applyRenamedSharedColorsRestore(fakeClient, {
          companyId: co,
          approval: 'اختبار حارس الخامات',
          expectedFingerprint: planPostFresh.fingerprint,
          userId: adm,
          targets: postSpec,
        }),
        /fabric_items/,
      );
      assert.equal((await q(`SELECT color_id FROM fabric_rolls WHERE id=$1`, [rPoOld]))[0].color_id, cPost, 'Must ROLLBACK roll move when fabric_items changed');
      assert.equal((await q(`SELECT design_no FROM fabric_items WHERE id=$1`, [itemPostOk]))[0].design_no, '', 'Must ROLLBACK fabric_items mutation');
      await q(`DROP TRIGGER test_mutate_item_trg ON fabric_rolls; DROP FUNCTION trg_test_mutate_item();`);

      // 9e) Screen resolveEffectiveManualCorrection: TREE_EDIT_DETACH preceding EDIT_COLOR (origin بيج V4, tree بيج V1, current رصاصي فاتح V1)
      //     - Exempt in table & scan (NOT MANUAL_CORRECTED)
      //     - Protected counterpart when tree contains current color OR roll has MOVE_ROLLS
      const itemDetachChain = await mkItem('فصل قبل التعديل', 'DT-CH');
      const vDtCh = await ensureVariant(fakeClient, co, itemDetachChain, cChain, { allowReactivate: true });
      const dt1 = await mkCat(null, 'G-DTCH', 'فصل قبل التعديل');
      const dt2 = await mkCat(dt1, 'DT-CH', 'DT-CH');
      const dt3 = await mkCat(dt2, 'V1', 'بيج');
      await mkCat(dt3, 'V1', 'V1');
      const rDtCh = await mkRoll('DT-CH-1', itemDetachChain, cChain, vDtCh, 25);
      await q(`UPDATE fabric_rolls SET created_at='2026-12-05T10:00:00Z' WHERE id=$1`, [rDtCh]);
      await linkImport(bPost, 4, rDtCh, 'فصل قبل التعديل', 'DT-CH', 'بيج', 'V4', itemDetachChain, cChain);
      const opDtPrev = (await q(
        `INSERT INTO taxonomy_operations(company_id,op_type,request_key,status,reason,user_id,summary,created_at)
         VALUES ($1,'TREE_EDIT_DETACH',$2,'APPLIED','استعادة سابقة',NULL,'{}'::jsonb,'2026-12-21T10:00:00Z') RETURNING id`,
        [co, `dtprev-${randomUUID()}`],
      ))[0].id;
      await q(
        `INSERT INTO taxonomy_operation_rolls(operation_id,roll_id,barcode,before_item_id,before_color_id,after_item_id,after_color_id)
         VALUES ($1,$2,'DT-CH-1',$3,$4,$3,$4)`,
        [opDtPrev, rDtCh, itemDetachChain, cChain],
      );

      // Counterpart: same TREE_EDIT_DETACH + MOVE_ROLLS -> MUST stay protected!
      const itemDetachMove = await mkItem('فصل مع نقل', 'DT-MV');
      const vDtMv = await ensureVariant(fakeClient, co, itemDetachMove, cChain, { allowReactivate: true });
      const dm1 = await mkCat(null, 'G-DTMV', 'فصل مع نقل');
      const dm2 = await mkCat(dm1, 'DT-MV', 'DT-MV');
      const dm3 = await mkCat(dm2, 'V1', 'بيج');
      await mkCat(dm3, 'V1', 'V1');
      const rDtMv = await mkRoll('DT-MV-1', itemDetachMove, cChain, vDtMv, 25);
      await q(`UPDATE fabric_rolls SET created_at='2026-12-05T10:00:00Z' WHERE id=$1`, [rDtMv]);
      await linkImport(bPost, 5, rDtMv, 'فصل مع نقل', 'DT-MV', 'بيج', 'V4', itemDetachMove, cChain);
      await q(
        `INSERT INTO taxonomy_operation_rolls(operation_id,roll_id,barcode,before_item_id,before_color_id,after_item_id,after_color_id)
         VALUES ($1,$2,'DT-MV-1',$3,$4,$3,$4)`,
        [opDtPrev, rDtMv, itemDetachMove, cChain],
      );
      const opDtMv = (await q(
        `INSERT INTO taxonomy_operations(company_id,op_type,request_key,status,reason,user_id,summary,created_at)
         VALUES ($1,'MOVE_ROLLS',$2,'APPLIED','نقل يدوي',$3,'{}'::jsonb,'2026-12-19T10:00:00Z') RETURNING id`,
        [co, `dtmv-${randomUUID()}`, adm],
      ))[0].id;
      await q(
        `INSERT INTO taxonomy_operation_rolls(operation_id,roll_id,barcode,before_item_id,before_color_id,after_item_id,after_color_id)
         VALUES ($1,$2,'DT-MV-1',$3,$4,$3,$4)`,
        [opDtMv, rDtMv, itemDetachMove, cChain],
      );

      // Counterpart: TREE_EDIT_DETACH when tree contains CURRENT color -> MUST stay protected!
      const rDtCur = await mkRoll('CH-B-DT', itemChainB, cChain, vChainB, 14);
      await q(`UPDATE fabric_rolls SET created_at='2026-12-05T10:00:00Z' WHERE id=$1`, [rDtCur]);
      await q(
        `INSERT INTO taxonomy_operation_rolls(operation_id,roll_id,barcode,before_item_id,before_color_id,after_item_id,after_color_id)
         VALUES ($1,$2,'CH-B-DT',$3,$4,$3,$4)`,
        [opDtPrev, rDtCur, itemChainB, cChain],
      );

      const tblDtCh = await loadItemBulkColorTable(fakeClient, co, itemDetachChain);
      assert.equal(tblDtCh.rows.find((r) => r.colorId === cChain)?.manualCorrection, null, 'TREE_EDIT_DETACH preceding EDIT_COLOR must be exempt in bulk table');
      const scanDt = await scanImportAuditItems(fakeClient, co, {});
      assert.notEqual(scanDt.items.find((i) => i.itemId === itemDetachChain)?.batchExcludeKind, 'MANUAL_CORRECTED', 'TREE_EDIT_DETACH preceding EDIT_COLOR must NOT be MANUAL_CORRECTED in scan');
      assert.equal(scanDt.items.find((i) => i.itemId === itemDetachMove)?.batchExcludeKind, 'MANUAL_CORRECTED', 'MOVE_ROLLS must remain MANUAL_CORRECTED');
      assert.equal(scanDt.items.find((i) => i.itemId === itemChainB)?.batchExcludeKind, 'MANUAL_CORRECTED', 'Tree containing current color must remain MANUAL_CORRECTED even with TREE_EDIT_DETACH');

      await db.query('ROLLBACK');
    } finally {
      await db.end();
    }
  },
);
