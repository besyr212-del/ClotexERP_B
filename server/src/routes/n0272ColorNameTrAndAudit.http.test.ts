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

      await db.query('ROLLBACK');
    } finally {
      await db.end();
    }
  },
);
