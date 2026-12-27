import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import {
  applyItemBulkColorCorrection,
  loadItemBulkColorTable,
  previewItemBulkColorCorrection,
} from '../services/cartelaBulkColorService.js';
import {
  applyBatchImportAuditCorrection,
  previewBatchImportAuditCorrection,
  scanImportAuditItems,
} from '../services/importAuditBulkService.js';
import {
  applyRelink,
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
  'n-0272 manual-protect & undo leftovers: bulk op guard, origin return unblocked, REOPENED persistence, displayOnly no-origin badge, undo cleanup + re-apply, in-use preservation, shared isolation, old-op compat, immutable roll fields',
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
        if (t === 'BEGIN' || t.startsWith('BEGIN ')) return db.query(`SAVEPOINT sp_mp_${++sp}`);
        if (t === 'COMMIT') return db.query(`RELEASE SAVEPOINT sp_mp_${sp--}`);
        if (t === 'ROLLBACK') return db.query(`ROLLBACK TO SAVEPOINT sp_mp_${sp--}`);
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
        `INSERT INTO companies(id,name,code,is_active,default_currency_code) VALUES ($1,'n-0272 mp',$2,true,'EGP')`,
        [co, `MP${co.slice(0, 4)}`],
      );
      await setCompanyActivationStatus(fakeClient, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
      await q(
        `INSERT INTO users(id,company_id,username,password_hash,role,is_active,full_name) VALUES ($1,$2,'adm_mp','x','admin',true,'بشير الاختبار')`,
        [adm, co],
      );
      await q(`INSERT INTO warehouses(id,company_id,name,code) VALUES ($1,$2,'مستودع','WMP')`, [wh, co]);

      const mkCat = async (parentId: string | null, code: string, name: string, stage = 'FINISHED') =>
        (await q(
          `INSERT INTO fabric_categories(company_id,parent_id,code,name,fabric_stage,is_active) VALUES ($1,$2,$3,$4,$5,true) RETURNING id`,
          [co, parentId, code, name, stage],
        ))[0].id as string;
      const mkColor = async (nameAr: string, code: string) =>
        (await q(
          `INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES ($1,$2,'',$3,true) RETURNING id`,
          [co, nameAr, code],
        ))[0].id as string;
      const mkItem = async (name: string, code: string) =>
        (await q(
          `INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage,is_active) VALUES ($1,$2,$2,$3,'FINISHED',true) RETURNING id`,
          [co, code, name],
        ))[0].id as string;
      const mkCartela = async (serialNo: string, title: string, code: string, itemId: string) =>
        (await q(
          `INSERT INTO cartela_labels(company_id,serial_no,title,art_code,design_no,fabric_item_id,lifecycle)
           VALUES ($1,$2,$3,$4,$4,$5,'active') RETURNING id`,
          [co, serialNo, title, code, itemId],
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
      const mkRoll = async (bc: string, itemId: string, colorId: string, variantId: string, len = 50, kg = 12.5) =>
        (await q(
          `INSERT INTO fabric_rolls(company_id,barcode,roll_no,lot_no,item_id,color_id,variant_id,warehouse_id,length_m,actual_weight_kg,entry_basis,status,unit_cost,currency_code,created_at)
           VALUES ($1,$2,$2,'L1',$3,$4,$5,$6,$7,$8,'LENGTH','AVAILABLE',15,'EGP','2026-12-10T10:00:00Z') RETURNING id`,
          [co, bc, itemId, colorId, variantId, wh, len, kg],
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

      const snapshotItemState = async (itemId: string) => {
        const rolls = await q(
          `SELECT id, barcode, item_id, color_id, variant_id, length_m::text AS len, actual_weight_kg::text AS kg, status
             FROM fabric_rolls WHERE company_id=$1 AND item_id=$2 ORDER BY id`,
          [co, itemId],
        );
        const variants = await q(
          `SELECT id, color_id, is_active FROM fabric_item_variants WHERE company_id=$1 AND item_id=$2 ORDER BY id`,
          [co, itemId],
        );
        const colors = await q(
          `SELECT DISTINCT fc.id, fc.name_ar, fc.color_code, fc.is_active
             FROM fabric_colors fc
            WHERE fc.company_id=$1 AND (
              fc.id IN (SELECT color_id FROM fabric_rolls WHERE company_id=$1 AND item_id=$2)
              OR fc.id IN (SELECT color_id FROM fabric_item_variants WHERE company_id=$1 AND item_id=$2)
            )
            ORDER BY fc.id`,
          [co, itemId],
        );
        return { rolls, variants, colors };
      };

      const batch = await mkBatch('mp.xlsx');

      // ─── 1) Manual correction via «مراجعة وتصحيح» (بيج V1 -> بيج جديد V9) -> protected from batch, even after REOPENED!
      const itemMan = await mkItem('يدوي محمي', 'MP-1');
      const cBeigeV1 = await mkColor('بيج', 'V1');
      const vMan1 = await ensureVariant(fakeClient, co, itemMan, cBeigeV1);
      const m1 = await mkCat(null, 'G-MP1', 'يدوي محمي');
      const m2 = await mkCat(m1, 'MP-1', 'MP-1');
      const m3 = await mkCat(m2, 'V1', 'بيج');
      await mkCat(m3, 'V1', 'V1');
      const rMan1 = await mkRoll('MP-1-R1', itemMan, cBeigeV1, vMan1, 44.5, 11.2);
      await linkImport(batch, 1, rMan1, 'يدوي محمي', 'MP-1', 'بيج', 'V1', itemMan, cBeigeV1);

      // Snapshot BEFORE manual correction (also tests undo leftovers later!)
      const beforeManState = await snapshotItemState(itemMan);
      const tblMan0 = await loadItemBulkColorTable(fakeClient, co, itemMan);
      const rowMan0 = tblMan0.rows.find((r) => r.colorId === cBeigeV1)!;
      const pvMan = await previewItemBulkColorCorrection(fakeClient, co, itemMan, {
        rows: [{ rowKey: rowMan0.rowKey, targetName: 'بيج جديد', targetCode: 'V9' }],
        targets: { stock: true, tree: true, autoIsolateShared: true },
      });
      assert.equal(pvMan.ok, true);
      const apMan = await applyItemBulkColorCorrection(
        fakeClient,
        { companyId: co, userId: adm, itemId: itemMan, source: 'IMPORT_AUDIT' },
        {
          rows: [{ rowKey: rowMan0.rowKey, targetName: 'بيج جديد', targetCode: 'V9' }],
          targets: { stock: true, tree: true, autoIsolateShared: true },
          previewToken: pvMan.previewToken,
          reason: 'تصحيح يدوي إلى بيج جديد V9',
          requestKey: `mp-man-${randomUUID()}`,
        },
      );
      const manSum = apMan.summary as any;
      assert.ok(manSum.createdColorIds?.length === 1, 'must record createdColorIds');
      assert.ok(manSum.createdVariantIds?.length === 1, 'must record createdVariantIds');
      const cV9Id = manSum.createdColorIds[0] as string;

      // Scan & batch preview MUST block as MANUAL_CORRECTED with date & user name
      const scan1 = await scanImportAuditItems(fakeClient, co, { status: 'ALL' });
      const sMan1 = scan1.items.find((i) => i.itemId === itemMan)!;
      assert.equal(sMan1.auditStatus, 'APPROVED_RESOLVED');
      assert.equal(sMan1.canBatchCorrect, false);
      assert.equal(sMan1.manualCorrectionInfo?.opType, 'IMPORT_AUDIT_BULK_CORRECTION');
      assert.equal(sMan1.manualCorrectionInfo?.userName, 'بشير الاختبار');
      assert.ok(!sMan1.manualCorrectionInfo?.displayOnly, 'must be blocking manual protection');

      const bpv1 = await previewBatchImportAuditCorrection(fakeClient, co, [itemMan]);
      assert.equal(bpv1.eligibleCount, 0);
      assert.equal(bpv1.items[0].skipKind, 'MANUAL_CORRECTED');
      assert.ok(bpv1.items[0].skipReason?.includes('سبق تصحيحها يدوياً'));
      await assert.rejects(
        () => applyBatchImportAuditCorrection(
          fakeClient,
          { companyId: co, userId: adm },
          { items: [{ itemId: itemMan }], reason: 'محاولة جماعي', requestKey: `mp-b1-${randomUUID()}` },
        ),
        /سبق تصحيحها يدوياً/,
      );
      assert.equal((await q(`SELECT color_id FROM fabric_rolls WHERE id=$1`, [rMan1]))[0].color_id, cV9Id, 'color must stay V9');

      // Insert a NEW roll so the item becomes REOPENED -> protection MUST STILL HOLD!
      const rMan2 = await mkRoll('MP-1-R2', itemMan, cBeigeV1, vMan1, 20, 5);
      await q(`UPDATE fabric_rolls SET created_at='2026-12-27T12:00:00Z' WHERE id=$1`, [rMan2]);
      await linkImport(batch, 2, rMan2, 'يدوي محمي', 'MP-1', 'بيج', 'V1', itemMan, cBeigeV1);
      const scanReopen = await scanImportAuditItems(fakeClient, co, { status: 'ALL' });
      const sReopen = scanReopen.items.find((i) => i.itemId === itemMan)!;
      assert.equal(sReopen.auditStatus, 'REOPENED', 'new roll must reopen item');
      assert.equal(sReopen.canBatchCorrect, false);
      assert.equal(sReopen.batchExcludeKind, 'MANUAL_CORRECTED');
      const bpvReopen = await previewBatchImportAuditCorrection(fakeClient, co, [itemMan]);
      assert.equal(bpvReopen.eligibleCount, 0);
      assert.equal(bpvReopen.items[0].skipKind, 'MANUAL_CORRECTED');
      assert.equal((await q(`SELECT color_id FROM fabric_rolls WHERE id=$1`, [rMan1]))[0].color_id, cV9Id, 'rMan1 must stay V9 after REOPENED');

      // Clean up rMan2 then verify UNDO -> EXACT MATCH -> RE-APPLY -> UNDO!
      await q(`DELETE FROM purchase_import_rows WHERE created_roll_id=$1`, [rMan2]);
      await q(`DELETE FROM fabric_rolls WHERE id=$1`, [rMan2]);
      await undoOperation(fakeClient, co, apMan.operationId, adm);
      const afterUndoState = await snapshotItemState(itemMan);
      assert.deepEqual(afterUndoState, beforeManState, 'undo must restore rolls, variants, and colors identically');
      assert.equal((await q(`SELECT count(*)::int n FROM fabric_colors WHERE id=$1`, [cV9Id]))[0].n, 0, 'created color deleted on undo');
      assert.equal((await q(`SELECT count(*)::int n FROM fabric_item_variants WHERE id=$1`, [manSum.createdVariantIds[0]]))[0].n, 0, 'created variant deleted on undo');

      // Re-apply same correction after undo -> succeeds with NO "معطّل" error!
      const tblManRe = await loadItemBulkColorTable(fakeClient, co, itemMan);
      const rowManRe = tblManRe.rows.find((r) => r.colorId === cBeigeV1)!;
      const pvManRe = await previewItemBulkColorCorrection(fakeClient, co, itemMan, {
        rows: [{ rowKey: rowManRe.rowKey, targetName: 'بيج جديد', targetCode: 'V9' }],
        targets: { stock: true, tree: true, autoIsolateShared: true },
      });
      const apManRe = await applyItemBulkColorCorrection(
        fakeClient,
        { companyId: co, userId: adm, itemId: itemMan, source: 'IMPORT_AUDIT' },
        {
          rows: [{ rowKey: rowManRe.rowKey, targetName: 'بيج جديد', targetCode: 'V9' }],
          targets: { stock: true, tree: true, autoIsolateShared: true },
          previewToken: pvManRe.previewToken,
          reason: 'إعادة التصحيح بعد التراجع',
          requestKey: `mp-man-re-${randomUUID()}`,
        },
      );
      await undoOperation(fakeClient, co, apManRe.operationId, adm);
      assert.deepEqual(await snapshotItemState(itemMan), beforeManState, 'second undo must restore identically');

      // ─── 2) Bulk correction that returned roll TO ITS ORIGIN -> NOT protected!
      const itemBack = await mkItem('مرجع للأصل', 'MP-2');
      const cWrong = await mkColor('رصاصي خطأ', 'W1');
      const vBackW = await ensureVariant(fakeClient, co, itemBack, cWrong);
      const b1 = await mkCat(null, 'G-MP2', 'مرجع للأصل');
      const b2 = await mkCat(b1, 'MP-2', 'MP-2');
      const b3 = await mkCat(b2, 'V1', 'بيج');
      await mkCat(b3, 'V1', 'V1');
      const rBack = await mkRoll('MP-2-R1', itemBack, cWrong, vBackW, 30, 7.5);
      await linkImport(batch, 3, rBack, 'مرجع للأصل', 'MP-2', 'بيج', 'V1', itemBack, cWrong);
      const tblBack0 = await loadItemBulkColorTable(fakeClient, co, itemBack);
      const rowBack0 = tblBack0.rows.find((r) => r.colorId === cWrong)!;
      const pvBack = await previewItemBulkColorCorrection(fakeClient, co, itemBack, {
        rows: [{ rowKey: rowBack0.rowKey, targetName: 'بيج', targetCode: 'V1' }],
        targets: { stock: true, tree: true, autoIsolateShared: true },
      });
      await applyItemBulkColorCorrection(
        fakeClient,
        { companyId: co, userId: adm, itemId: itemBack, source: 'IMPORT_AUDIT' },
        {
          rows: [{ rowKey: rowBack0.rowKey, targetName: 'بيج', targetCode: 'V1' }],
          targets: { stock: true, tree: true, autoIsolateShared: true },
          previewToken: pvBack.previewToken,
          reason: 'تصحيح جماعي للأصل',
          requestKey: `mp-back-${randomUUID()}`,
        },
      );
      // Confirm roll is now on origin (بيج V1) and has NO blocking manualCorrection!
      const tblBackAfter = await loadItemBulkColorTable(fakeClient, co, itemBack);
      assert.equal(tblBackAfter.rows.find((r) => (r.stock?.rolls ?? 0) > 0)?.manualCorrection, null, 'correction returning roll to origin must NOT protect it');
      // Add a new conflicting roll -> item becomes eligible (NOT blocked by MANUAL_CORRECTED)!
      const rBackNew = await mkRoll('MP-2-R2', itemBack, cWrong, vBackW, 18, 4.5);
      await q(`UPDATE fabric_rolls SET created_at='2026-12-27T12:00:00Z' WHERE id=$1`, [rBackNew]);
      await linkImport(batch, 4, rBackNew, 'مرجع للأصل', 'MP-2', 'بيج', 'V1', itemBack, cWrong);
      const scanBack = await scanImportAuditItems(fakeClient, co, { status: 'ALL' });
      const sBack = scanBack.items.find((i) => i.itemId === itemBack)!;
      assert.equal(sBack.canBatchCorrect, true, `item returned to origin must stay eligible: ${sBack.batchExcludeReason}`);
      assert.notEqual(sBack.batchExcludeKind, 'MANUAL_CORRECTED');

      // ─── 3) Roll WITHOUT import reference + bulk correction -> displayOnly badge, does NOT block eligibility!
      const itemNoRef = await mkItem('بلا مرجع', 'MP-3');
      const cNoRef1 = await mkColor('أحمر قديم', 'R1');
      const vNoRef1 = await ensureVariant(fakeClient, co, itemNoRef, cNoRef1);
      const n1 = await mkCat(null, 'G-MP3', 'بلا مرجع');
      const n2 = await mkCat(n1, 'MP-3', 'MP-3');
      const n3 = await mkCat(n2, 'R1', 'أحمر قديم');
      await mkCat(n3, 'R1', 'R1');
      const rNoRef = await mkRoll('MP-3-R1', itemNoRef, cNoRef1, vNoRef1, 25, 6);
      const tblNoRef0 = await loadItemBulkColorTable(fakeClient, co, itemNoRef);
      const rowNoRef0 = tblNoRef0.rows.find((r) => r.colorId === cNoRef1)!;
      const pvNoRef = await previewItemBulkColorCorrection(fakeClient, co, itemNoRef, {
        rows: [{ rowKey: rowNoRef0.rowKey, targetName: 'أحمر جديد', targetCode: 'R2' }],
        targets: { stock: true, tree: true, autoIsolateShared: true },
      });
      await applyItemBulkColorCorrection(
        fakeClient,
        { companyId: co, userId: adm, itemId: itemNoRef, source: 'IMPORT_AUDIT' },
        {
          rows: [{ rowKey: rowNoRef0.rowKey, targetName: 'أحمر جديد', targetCode: 'R2' }],
          targets: { stock: true, tree: true, autoIsolateShared: true },
          previewToken: pvNoRef.previewToken,
          reason: 'تصحيح بلا مرجع استيراد',
          requestKey: `mp-noref-${randomUUID()}`,
        },
      );
      const tblNoRefAfter = await loadItemBulkColorTable(fakeClient, co, itemNoRef);
      const mcNoRef = tblNoRefAfter.rows.find((r) => (r.stock?.rolls ?? 0) > 0)?.manualCorrection;
      assert.ok(mcNoRef, 'displayOnly badge must appear for roll without import reference');
      assert.equal(mcNoRef.displayOnly, true);
      assert.equal(mcNoRef.userName, 'بشير الاختبار');
      const scanNoRef = await scanImportAuditItems(fakeClient, co, { status: 'ALL' });
      const sNoRef = scanNoRef.items.find((i) => i.itemId === itemNoRef)!;
      assert.notEqual(sNoRef.batchExcludeKind, 'MANUAL_CORRECTED', 'displayOnly must NOT block eligibility');

      // ─── 4) Created color later used by another roll OR cartela -> undo MUST keep it!
      const itemKeep = await mkItem('لون مستعمل', 'MP-4');
      const cKeepSrc = await mkColor('أصفر قديم', 'Y1');
      const vKeepSrc = await ensureVariant(fakeClient, co, itemKeep, cKeepSrc);
      const k1 = await mkCat(null, 'G-MP4', 'لون مستعمل');
      const k2 = await mkCat(k1, 'MP-4', 'MP-4');
      const k3 = await mkCat(k2, 'Y1', 'أصفر قديم');
      await mkCat(k3, 'Y1', 'Y1');
      const rKeep = await mkRoll('MP-4-R1', itemKeep, cKeepSrc, vKeepSrc, 19, 4.8);
      const tblKeep0 = await loadItemBulkColorTable(fakeClient, co, itemKeep);
      const pvKeep = await previewItemBulkColorCorrection(fakeClient, co, itemKeep, {
        rows: [{ rowKey: tblKeep0.rows[0].rowKey, targetName: 'أصفر محفوظ', targetCode: 'Y9' }],
        targets: { stock: true, tree: true, autoIsolateShared: true },
      });
      const apKeep = await applyItemBulkColorCorrection(
        fakeClient,
        { companyId: co, userId: adm, itemId: itemKeep, source: 'IMPORT_AUDIT' },
        {
          rows: [{ rowKey: tblKeep0.rows[0].rowKey, targetName: 'أصفر محفوظ', targetCode: 'Y9' }],
          targets: { stock: true, tree: true, autoIsolateShared: true },
          previewToken: pvKeep.previewToken,
          reason: 'اختبار إبقاء لون مستعمل',
          requestKey: `mp-keep-${randomUUID()}`,
        },
      );
      const cKeepNew = (apKeep.summary as any).createdColorIds[0] as string;
      const cartKeep = await mkCartela('9904', 'لون مستعمل', 'MP-4', itemKeep);
      await mkCc(cartKeep, 1, 'أصفر محفوظ', 'Y9', '9904-Y9', cKeepNew);
      await undoOperation(fakeClient, co, apKeep.operationId, adm);
      assert.equal((await q(`SELECT count(*)::int n FROM fabric_colors WHERE id=$1`, [cKeepNew]))[0].n, 1, 'color referenced by cartela must NOT be deleted on undo');
      assert.equal((await q(`SELECT color_id FROM fabric_rolls WHERE id=$1`, [rKeep]))[0].color_id, cKeepSrc);

      // ─── 5) Shared color across A and B -> retarget A does NOT change B; undo deletes unused color+variant; re-apply works!
      const cShared = await mkColor('مشترك', 'S1');
      const itemA = await mkItem('مشترك أ', 'SH-A');
      const itemB = await mkItem('مشترك ب', 'SH-B');
      const vA = await ensureVariant(fakeClient, co, itemA, cShared);
      const vB = await ensureVariant(fakeClient, co, itemB, cShared);
      const rA = await mkRoll('SH-A-R1', itemA, cShared, vA, 55, 13);
      const rB = await mkRoll('SH-B-R1', itemB, cShared, vB, 60, 14);
      const beforeB = await snapshotItemState(itemB);
      const beforeA = await snapshotItemState(itemA);
      const rtA = await retargetItemColors(
        fakeClient,
        co,
        [itemA],
        [cShared],
        { name: 'معزول أ', code: 'SA1' },
        'عزل أ',
        { userId: adm, requestKey: `mp-rta-${randomUUID()}`, forceIsolate: true },
      );
      assert.deepEqual(await snapshotItemState(itemB), beforeB, 'correcting A must NOT affect B');
      const opRtA = rtA.operationIds[0];
      const rtSum = (await q(`SELECT summary FROM taxonomy_operations WHERE id=$1`, [opRtA]))[0].summary;
      assert.ok(rtSum.createdColorIds?.length === 1, 'retargetItemColors must record createdColorIds');
      assert.ok(rtSum.createdVariantIds?.length === 1, 'retargetItemColors must record createdVariantIds');
      await undoOperation(fakeClient, co, opRtA, adm);
      assert.deepEqual(await snapshotItemState(itemA), beforeA, 'retarget undo must restore item A cleanly');
      assert.equal((await q(`SELECT count(*)::int n FROM fabric_colors WHERE id=$1`, [rtSum.createdColorIds[0]]))[0].n, 0, 'retarget undo must delete unused color');
      assert.equal((await q(`SELECT count(*)::int n FROM fabric_item_variants WHERE id=$1`, [rtSum.createdVariantIds[0]]))[0].n, 0, 'retarget undo must delete unused variant');

      // ─── 6) applyRelink tracks reactivatedVariantIds & undo sets it back to inactive; old ops without fields still undo!
      const cRe = await mkColor('مُعاد', 'RE1');
      const itemRe = await mkItem('تفعيل متغير', 'MP-6');
      const vReInact = await ensureVariant(fakeClient, co, itemRe, cRe);
      await q(`UPDATE fabric_item_variants SET is_active=false WHERE id=$1`, [vReInact]);
      const cReSrc = await mkColor('مصدر', 'RE0');
      const vReSrc = await ensureVariant(fakeClient, co, itemRe, cReSrc);
      const rRe = await mkRoll('MP-6-R1', itemRe, cReSrc, vReSrc, 33, 8);
      const rl = await applyRelink(fakeClient, {
        companyId: co,
        userId: adm,
        rollIds: [rRe],
        targetItemId: itemRe,
        targetColorId: cRe,
        reason: 'اختبار إعادة تفعيل متغير',
        requestKey: `mp-rl-${randomUUID()}`,
        reactivateInactive: true,
      });
      assert.deepEqual((rl.summary as any).reactivatedVariantIds, [vReInact]);
      await undoOperation(fakeClient, co, rl.operationId, adm);
      assert.equal((await q(`SELECT is_active FROM fabric_item_variants WHERE id=$1`, [vReInact]))[0].is_active, false, 'reactivated variant must revert to inactive on undo');

      // Old operation without createdVariantIds/createdColorIds/reactivatedVariantIds
      const rlOld = await applyRelink(fakeClient, {
        companyId: co,
        userId: adm,
        rollIds: [rRe],
        targetItemId: itemRe,
        targetColorId: cRe,
        reason: 'عملية قديمة',
        requestKey: `mp-old-${randomUUID()}`,
        reactivateInactive: true,
      });
      await q(`UPDATE taxonomy_operations SET summary = summary - 'createdVariantIds' - 'reactivatedVariantIds' - 'createdColorIds' WHERE id=$1`, [rlOld.operationId]);
      await undoOperation(fakeClient, co, rlOld.operationId, adm);
      assert.equal((await q(`SELECT color_id FROM fabric_rolls WHERE id=$1`, [rRe]))[0].color_id, cReSrc, 'old op undo must still succeed');

      // ─── 7) Reservations & roll immutable fields untouched
      assert.equal(Number((await q(`SELECT length_m::float AS l FROM fabric_rolls WHERE id=$1`, [rA]))[0].l), 55);
      assert.equal(Number((await q(`SELECT actual_weight_kg::float AS k FROM fabric_rolls WHERE id=$1`, [rA]))[0].k), 13);
      assert.equal((await q(`SELECT barcode FROM fabric_rolls WHERE id=$1`, [rA]))[0].barcode, 'SH-A-R1');

      await db.query('ROLLBACK');
    } finally {
      await db.end();
    }
  },
);
