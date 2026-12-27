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
import { retargetItemColors, syncCategoryUpdateToMasterData } from '../services/syncCategoryToMasterData.js';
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

      // ─── 8) Non-shared color «بيج V1» (empty name_tr): tree NAME edit logs EDIT_COLOR (name_ar/name_tr/color_code),
      //        no-op logs nothing, same requestKey does not duplicate, batch is blocked, unsafe undo rejects atomically,
      //        and safe undo restores color + tree + cartela + rolls together.
      const cTreeN = (await q(
        `INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES ($1,'بيج','','V1',true) RETURNING id`,
        [co],
      ))[0].id as string;
      const itemTreeN = await mkItem('شجرة اسم غير مشترك', 'TR-NM');
      const vTreeN = await ensureVariant(fakeClient, co, itemTreeN, cTreeN);
      const tn1 = await mkCat(null, 'G-TRN', 'شجرة اسم غير مشترك');
      const tn2 = await mkCat(tn1, 'TR-NM', 'TR-NM');
      const tn3 = await mkCat(tn2, 'V1', 'بيج');
      await mkCat(tn3, 'V1', 'V1');
      const cartTreeN = await mkCartela('9908', 'شجرة اسم غير مشترك', 'TR-NM', itemTreeN);
      const ccTreeN = await mkCc(cartTreeN, 1, 'بيج', 'V1', '9908-V1', cTreeN);
      const rTreeN = await mkRoll('TR-NM-R1', itemTreeN, cTreeN, vTreeN, 40, 10);
      await q(`UPDATE fabric_rolls SET created_at='2026-12-10T10:00:00Z' WHERE id=$1`, [rTreeN]);
      await linkImport(batch, 80, rTreeN, 'شجرة اسم غير مشترك', 'TR-NM', 'بيج', 'V1', itemTreeN, cTreeN);
      const treeNBefore = await snapshotItemState(itemTreeN);

      // No actual change -> NO op logged
      const opsCntBeforeNoop = Number((await q(`SELECT count(*)::int n FROM taxonomy_operations WHERE company_id=$1`, [co]))[0].n);
      const noopRes = await retargetItemColors(fakeClient, co, [itemTreeN], [cTreeN], { name: 'بيج', code: 'V1' }, 'بلا تغيير', { userId: adm, requestKey: `noop-${randomUUID()}` });
      assert.equal(noopRes.operationIds.length, 0, 'no-op retargetItemColors must not log an operation');
      assert.equal(Number((await q(`SELECT count(*)::int n FROM taxonomy_operations WHERE company_id=$1`, [co]))[0].n), opsCntBeforeNoop);

      // Rename from tree: بيج -> بيج جديد
      const reqKeyTreeN = `trn-${randomUUID()}`;
      await q(`UPDATE fabric_categories SET name='بيج جديد' WHERE id=$1`, [tn3]);
      const syncNameRes = await syncCategoryUpdateToMasterData(
        fakeClient, co,
        { id: tn3, parent_id: tn2, code: 'V1', name: 'بيج' },
        { id: tn3, parent_id: tn2, code: 'V1', name: 'بيج جديد' },
        { preserveBarcodes: true, updateStock: true, updateCartelas: true, userId: adm, requestKey: reqKeyTreeN },
      );
      assert.equal(syncNameRes.detachOperationIds?.length, 1, 'non-shared tree rename must log EDIT_COLOR');
      const opTreeNId = syncNameRes.detachOperationIds![0];
      const [opTreeN] = await q(`SELECT op_type, summary FROM taxonomy_operations WHERE id=$1`, [opTreeNId]);
      assert.equal(opTreeN.op_type, 'EDIT_COLOR');
      const treeNChanges = await q(`SELECT entity_type, entity_id, before_data, after_data FROM taxonomy_operation_changes WHERE operation_id=$1`, [opTreeNId]);
      const chColorN = treeNChanges.find((c: any) => c.entity_type === 'color' && c.entity_id === cTreeN);
      assert.ok(chColorN, 'EDIT_COLOR must log color change');
      assert.deepEqual(chColorN.before_data, { name_ar: 'بيج', name_tr: '', color_code: 'V1' });
      assert.deepEqual(chColorN.after_data, { name_ar: 'بيج جديد', name_tr: '', color_code: 'V1' });
      const chCatN = treeNChanges.find((c: any) => c.entity_type === 'category' && c.entity_id === tn3);
      assert.ok(chCatN, 'EDIT_COLOR must log category change');
      assert.equal(opTreeN.summary?.cartelaChanges?.length, 1, 'EDIT_COLOR must record cartelaChanges');

      // Re-running with same requestKey must NOT create a duplicate operation
      const opsCntBeforeDup = Number((await q(`SELECT count(*)::int n FROM taxonomy_operations WHERE company_id=$1`, [co]))[0].n);
      await syncCategoryUpdateToMasterData(
        fakeClient, co,
        { id: tn3, parent_id: tn2, code: 'V1', name: 'بيج' },
        { id: tn3, parent_id: tn2, code: 'V1', name: 'بيج جديد' },
        { preserveBarcodes: true, updateStock: true, updateCartelas: true, userId: adm, requestKey: reqKeyTreeN },
      );
      assert.equal(Number((await q(`SELECT count(*)::int n FROM taxonomy_operations WHERE company_id=$1`, [co]))[0].n), opsCntBeforeDup, 'duplicate requestKey on syncCategoryUpdateToMasterData must not create second op');
      const rtDup = await retargetItemColors(
        fakeClient, co, [itemTreeN], [cTreeN], { name: 'بيج ثالث' }, 'إعادة نفس المفتاح',
        { userId: adm, requestKey: reqKeyTreeN },
      );
      assert.equal(Number((await q(`SELECT count(*)::int n FROM taxonomy_operations WHERE company_id=$1`, [co]))[0].n), opsCntBeforeDup, 'duplicate requestKey on retargetItemColors must not create second op');
      assert.deepEqual(rtDup.operationIds, [opTreeNId]);
      assert.deepEqual(rtDup.duplicateOperationIds, [opTreeNId]);
      assert.equal((await q(`SELECT name_ar FROM fabric_colors WHERE id=$1`, [cTreeN]))[0].name_ar, 'بيج جديد', 'duplicate requestKey must not re-apply color edit');

      // Batch must see item as NOT eligible (MANUAL_CORRECTED) and color stays «بيج جديد»
      const scanTreeN = await scanImportAuditItems(fakeClient, co, {});
      const rowTreeN = scanTreeN.items.find((x) => x.itemId === itemTreeN);
      assert.ok(rowTreeN);
      assert.equal(rowTreeN.canBatchCorrect, false, 'tree-edited non-shared color must be blocked from batch');
      assert.equal(rowTreeN.batchExcludeKind, 'MANUAL_CORRECTED');
      const pvTreeN = await previewBatchImportAuditCorrection(fakeClient, co, [itemTreeN]);
      assert.equal(pvTreeN.items[0].eligible, false);
      assert.equal(pvTreeN.items[0].skipKind, 'MANUAL_CORRECTED');
      assert.equal((await q(`SELECT name_ar FROM fabric_colors WHERE id=$1`, [cTreeN]))[0].name_ar, 'بيج جديد');

      // Unsafe undo (cartela text modified afterward) must reject with NO partial change
      await q(`SET LOCAL app.cartela_actor = ''`);
      await db.query(`SELECT set_config('app.cartela_bulk_guard', 'on', true)`);
      await q(`UPDATE cartela_label_colors SET name_ar='بيج متغيّر' WHERE id=$1`, [ccTreeN]);
      await db.query(`SELECT set_config('app.cartela_bulk_guard', 'off', true)`);
      await assert.rejects(
        () => undoOperation(fakeClient, co, opTreeNId, adm),
        /لا يمكن التراجع/,
      );
      assert.equal((await q(`SELECT name_ar FROM fabric_colors WHERE id=$1`, [cTreeN]))[0].name_ar, 'بيج جديد', 'failed undo must not revert color');
      assert.equal((await q(`SELECT name FROM fabric_categories WHERE id=$1`, [tn3]))[0].name, 'بيج جديد', 'failed undo must not revert tree');
      assert.equal((await q(`SELECT name_ar FROM cartela_label_colors WHERE id=$1`, [ccTreeN]))[0].name_ar, 'بيج متغيّر', 'failed undo must not revert cartela');

      // Restore cartela to post-op state -> undo restores color + tree + cartela + rolls together
      await db.query(`SELECT set_config('app.cartela_bulk_guard', 'on', true)`);
      await q(`UPDATE cartela_label_colors SET name_ar='بيج جديد' WHERE id=$1`, [ccTreeN]);
      await db.query(`SELECT set_config('app.cartela_bulk_guard', 'off', true)`);
      await undoOperation(fakeClient, co, opTreeNId, adm);
      assert.equal((await q(`SELECT name_ar, name_tr, color_code FROM fabric_colors WHERE id=$1`, [cTreeN]))[0].name_ar, 'بيج');
      assert.equal((await q(`SELECT name FROM fabric_categories WHERE id=$1`, [tn3]))[0].name, 'بيج');
      assert.equal((await q(`SELECT name_ar, color_code, barcode_code FROM cartela_label_colors WHERE id=$1`, [ccTreeN]))[0].name_ar, 'بيج');
      assert.equal((await q(`SELECT barcode_code FROM cartela_label_colors WHERE id=$1`, [ccTreeN]))[0].barcode_code, '9908-V1');
      assert.deepEqual(await snapshotItemState(itemTreeN), treeNBefore, 'undo of tree name edit must restore exact state');

      // ─── 9) Non-shared color «بيج V1» (empty name_tr): tree CODE edit (V1 -> V2) logs EDIT_COLOR, blocks batch, undo restores all
      const cTreeC = (await q(
        `INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES ($1,'بيج','','V1',true) RETURNING id`,
        [co],
      ))[0].id as string;
      const itemTreeC = await mkItem('شجرة كود غير مشترك', 'TR-CD');
      const vTreeC = await ensureVariant(fakeClient, co, itemTreeC, cTreeC);
      const tc1 = await mkCat(null, 'G-TRC', 'شجرة كود غير مشترك');
      const tc2 = await mkCat(tc1, 'TR-CD', 'TR-CD');
      const tc3 = await mkCat(tc2, 'بيج', 'بيج');
      const tc4 = await mkCat(tc3, 'V1', 'V1');
      const cartTreeC = await mkCartela('9909', 'شجرة كود غير مشترك', 'TR-CD', itemTreeC);
      const ccTreeC = await mkCc(cartTreeC, 1, 'بيج', 'V1', '9909-V1', cTreeC);
      const rTreeC = await mkRoll('TR-CD-R1', itemTreeC, cTreeC, vTreeC, 42, 11);
      await q(`UPDATE fabric_rolls SET created_at='2026-12-10T10:00:00Z' WHERE id=$1`, [rTreeC]);
      await linkImport(batch, 81, rTreeC, 'شجرة كود غير مشترك', 'TR-CD', 'بيج', 'V1', itemTreeC, cTreeC);
      const treeCBefore = await snapshotItemState(itemTreeC);

      await q(`UPDATE fabric_categories SET code='V2', name='V2' WHERE id=$1`, [tc4]);
      const syncCodeRes = await syncCategoryUpdateToMasterData(
        fakeClient, co,
        { id: tc4, parent_id: tc3, code: 'V1', name: 'V1' },
        { id: tc4, parent_id: tc3, code: 'V2', name: 'V2' },
        { preserveBarcodes: true, updateStock: true, updateCartelas: true, userId: adm, requestKey: `trc-${randomUUID()}` },
      );
      assert.equal(syncCodeRes.detachOperationIds?.length, 1, 'non-shared tree code edit must log EDIT_COLOR');
      const opTreeCId = syncCodeRes.detachOperationIds![0];
      const chColorC = (await q(`SELECT before_data, after_data FROM taxonomy_operation_changes WHERE operation_id=$1 AND entity_type='color'`, [opTreeCId]))[0];
      assert.deepEqual(chColorC.before_data, { name_ar: 'بيج', name_tr: '', color_code: 'V1' });
      assert.deepEqual(chColorC.after_data, { name_ar: 'بيج', name_tr: '', color_code: 'V2' });

      const scanTreeC = await scanImportAuditItems(fakeClient, co, {});
      const rowTreeC = scanTreeC.items.find((x) => x.itemId === itemTreeC);
      assert.ok(rowTreeC);
      assert.equal(rowTreeC.canBatchCorrect, false, 'tree-edited code must be blocked from batch');
      assert.equal(rowTreeC.batchExcludeKind, 'MANUAL_CORRECTED');
      assert.equal((await q(`SELECT color_code FROM fabric_colors WHERE id=$1`, [cTreeC]))[0].color_code, 'V2');

      await undoOperation(fakeClient, co, opTreeCId, adm);
      assert.equal((await q(`SELECT color_code FROM fabric_colors WHERE id=$1`, [cTreeC]))[0].color_code, 'V1');
      assert.equal((await q(`SELECT code, name FROM fabric_categories WHERE id=$1`, [tc4]))[0].code, 'V1');
      assert.equal((await q(`SELECT color_code, barcode_code FROM cartela_label_colors WHERE id=$1`, [ccTreeC]))[0].color_code, 'V1');
      assert.equal((await q(`SELECT barcode_code FROM cartela_label_colors WHERE id=$1`, [ccTreeC]))[0].barcode_code, '9909-V1');
      assert.deepEqual(await snapshotItemState(itemTreeC), treeCBefore, 'undo of tree code edit must restore exact state');

      // ─── 10) Zero-move confirmed decision (سكري V7 on origin بيج V1, addToCartela only):
      //         protects item from batch (also after new roll arrives -> REOPENED); undo lifts protection.
      //         Confirming color matching origin -> NO protection.
      const cSok = await mkColor('سكري', 'V7');
      const itemZm = await mkItem('قرار صفر نقل', 'ZM-01');
      const vSok = await ensureVariant(fakeClient, co, itemZm, cSok);
      const zm1 = await mkCat(null, 'G-ZM', 'قرار صفر نقل');
      const zm2 = await mkCat(zm1, 'ZM-01', 'ZM-01');
      const zm3 = await mkCat(zm2, 'V7', 'سكري');
      await mkCat(zm3, 'V7', 'V7');
      const cartZm = await mkCartela('9910', 'قرار صفر نقل', 'ZM-01', itemZm);
      const rZm1 = await mkRoll('ZM-01-R1', itemZm, cSok, vSok, 30, 7);
      await q(`UPDATE fabric_rolls SET created_at='2026-12-10T10:00:00Z' WHERE id=$1`, [rZm1]);
      await linkImport(batch, 90, rZm1, 'قرار صفر نقل', 'ZM-01', 'بيج', 'V1', itemZm, cSok);

      const tblZm = await loadItemBulkColorTable(fakeClient, co, itemZm);
      const rowSok = tblZm.rows.find((r) => (r.stock?.rolls ?? 0) > 0)!;
      const pvZm = await previewItemBulkColorCorrection(fakeClient, co, itemZm, {
        rows: [{ rowKey: rowSok.rowKey, targetName: 'سكري', targetCode: 'V7', addToCartela: true }],
        targets: { stock: true, tree: true, autoIsolateShared: true, preserveBarcodes: true },
      });
      assert.equal(pvZm.ok, true);
      const apZm = await applyItemBulkColorCorrection(
        fakeClient,
        { companyId: co, userId: adm, itemId: itemZm, source: 'IMPORT_AUDIT' },
        {
          rows: [{ rowKey: rowSok.rowKey, targetName: 'سكري', targetCode: 'V7', addToCartela: true }],
          targets: { stock: true, tree: true, autoIsolateShared: true, preserveBarcodes: true },
          previewToken: pvZm.previewToken,
          reason: 'تأكيد سكري V7 مع إضافته للكارتيلة',
          requestKey: `zm-${randomUUID()}`,
        },
      );
      assert.equal((apZm.summary as any).rolls, 0, 'zero rolls moved');
      assert.equal((apZm.summary as any).cartelaColorsAdded, 1, 'added سكري V7 to cartela');

      // Direct previewBatch MUST block as MANUAL_CORRECTED
      const pvZmAfter = await previewBatchImportAuditCorrection(fakeClient, co, [itemZm]);
      assert.equal(pvZmAfter.items[0].eligible, false);
      assert.equal(pvZmAfter.items[0].skipKind, 'MANUAL_CORRECTED');

      // New roll arrives -> REOPENED -> STILL MANUAL_CORRECTED
      const rZm2 = await mkRoll('ZM-01-R2', itemZm, cSok, vSok, 22, 6);
      await q(`UPDATE fabric_rolls SET created_at='2026-12-28T10:00:00Z' WHERE id=$1`, [rZm2]);
      await linkImport(batch, 91, rZm2, 'قرار صفر نقل', 'ZM-01', 'بيج', 'V1', itemZm, cSok);
      const scanZmReopen = await scanImportAuditItems(fakeClient, co, {});
      const rowZmReopen = scanZmReopen.items.find((x) => x.itemId === itemZm);
      assert.ok(rowZmReopen);
      assert.equal(rowZmReopen.auditStatus, 'REOPENED');
      assert.equal(rowZmReopen.canBatchCorrect, false, 'zero-move confirmed decision must stay protected after REOPENED');
      assert.equal(rowZmReopen.batchExcludeKind, 'MANUAL_CORRECTED');
      const pvZmReopen = await previewBatchImportAuditCorrection(fakeClient, co, [itemZm]);
      assert.equal(pvZmReopen.items[0].eligible, false);
      assert.equal(pvZmReopen.items[0].skipKind, 'MANUAL_CORRECTED');

      // Undo decision -> cartela color removed + item becomes eligible again
      await undoOperation(fakeClient, co, apZm.operationId, adm);
      assert.equal((await q(`SELECT count(*)::int n FROM cartela_label_colors WHERE cartela_label_id=$1`, [cartZm]))[0].n, 0, 'undo must remove added cartela color');
      const scanZmUndone = await scanImportAuditItems(fakeClient, co, {});
      const rowZmUndone = scanZmUndone.items.find((x) => x.itemId === itemZm);
      assert.ok(rowZmUndone);
      assert.equal(rowZmUndone.canBatchCorrect, true, 'undo must lift zero-move protection');
      const pvZmUndone = await previewBatchImportAuditCorrection(fakeClient, co, [itemZm]);
      assert.equal(pvZmUndone.items[0].eligible, true);

      // Confirming color MATCHING origin (بيج V1 on origin بيج V1, addToCartela only) -> NO protection
      const cMatch = await mkColor('بيج مطابق', 'BM1');
      const itemMatch = await mkItem('مطابق للأصل', 'MT-01');
      const vMatch = await ensureVariant(fakeClient, co, itemMatch, cMatch);
      const mt1 = await mkCat(null, 'G-MT', 'مطابق للأصل');
      const mt2 = await mkCat(mt1, 'MT-01', 'MT-01');
      const mt3 = await mkCat(mt2, 'BM1', 'بيج مطابق');
      await mkCat(mt3, 'BM1', 'BM1');
      await mkCartela('9911', 'مطابق للأصل', 'MT-01', itemMatch);
      const rMt1 = await mkRoll('MT-01-R1', itemMatch, cMatch, vMatch, 20, 5);
      await q(`UPDATE fabric_rolls SET created_at='2026-12-10T10:00:00Z' WHERE id=$1`, [rMt1]);
      await linkImport(batch, 92, rMt1, 'مطابق للأصل', 'MT-01', 'بيج مطابق', 'BM1', itemMatch, cMatch);
      const tblMt = await loadItemBulkColorTable(fakeClient, co, itemMatch);
      const rowMt = tblMt.rows.find((r) => (r.stock?.rolls ?? 0) > 0)!;
      const apMt = await applyItemBulkColorCorrection(
        fakeClient,
        { companyId: co, userId: adm, itemId: itemMatch, source: 'IMPORT_AUDIT' },
        {
          rows: [{ rowKey: rowMt.rowKey, targetName: 'بيج مطابق', targetCode: 'BM1', addToCartela: true }],
          targets: { stock: true, tree: true, autoIsolateShared: true, preserveBarcodes: true },
          reason: 'إضافة نفس لون الأصل للكارتيلة',
          requestKey: `mt-${randomUUID()}`,
        },
      );
      assert.equal((apMt.summary as any).rolls, 0);
      assert.equal((apMt.summary as any).approvedDecision?.differsFromImportOriginal, false);
      const rMt2 = await mkRoll('MT-01-R2', itemMatch, cMatch, vMatch, 15, 4);
      await q(`UPDATE fabric_rolls SET created_at='2026-12-28T10:00:00Z' WHERE id=$1`, [rMt2]);
      await linkImport(batch, 93, rMt2, 'مطابق للأصل', 'MT-01', 'بيج مطابق', 'BM1', itemMatch, cMatch);
      const scanMt = await scanImportAuditItems(fakeClient, co, {});
      const rowMtAfter = scanMt.items.find((x) => x.itemId === itemMatch);
      assert.ok(rowMtAfter);
      assert.notEqual(rowMtAfter.batchExcludeKind, 'MANUAL_CORRECTED', 'confirming origin-matching color must NOT protect item');

      // ─── 11) Automated batch correction itself does NOT count as a manual correction
      const cAutoOrig = await mkColor('أزرق آلي', 'AU1');
      const cAutoWrong = await mkColor('أحمر آلي', 'AU9');
      const itemAuto = await mkItem('دفعة آلية لا تحمي', 'AU-01');
      const vAuto = await ensureVariant(fakeClient, co, itemAuto, cAutoWrong);
      const rAu1 = await mkRoll('AU-01-R1', itemAuto, cAutoWrong, vAuto, 25, 6);
      await q(`UPDATE fabric_rolls SET created_at='2026-12-10T10:00:00Z' WHERE id=$1`, [rAu1]);
      await linkImport(batch, 94, rAu1, 'دفعة آلية لا تحمي', 'AU-01', 'أزرق آلي', 'AU1', itemAuto, cAutoOrig);
      const auRes = await applyBatchImportAuditCorrection(
        fakeClient,
        { companyId: co, userId: adm },
        { items: [{ itemId: itemAuto }], reason: 'تشغيل دفعة آلية', requestKey: `au-${randomUUID()}` },
      );
      assert.equal(auRes.applied.length, 1);
      const [auOp] = await q(`SELECT summary FROM taxonomy_operations WHERE id=$1`, [auRes.applied[0].operationId]);
      assert.equal(auOp.summary?.isAutomatedBatch, true, 'automated batch op must be flagged isAutomatedBatch=true');
      // Add new roll with wrong color (differs from origin) -> automated batch op must NOT mark MANUAL_CORRECTED
      const rAu2 = await mkRoll('AU-01-R2', itemAuto, cAutoWrong, vAuto, 18, 4);
      await q(`UPDATE fabric_rolls SET created_at='2026-12-28T10:00:00Z' WHERE id=$1`, [rAu2]);
      await linkImport(batch, 95, rAu2, 'دفعة آلية لا تحمي', 'AU-01', 'أزرق آلي', 'AU1', itemAuto, cAutoWrong);
      const scanAu = await scanImportAuditItems(fakeClient, co, {});
      const rowAu = scanAu.items.find((x) => x.itemId === itemAuto);
      assert.ok(rowAu);
      assert.notEqual(rowAu.batchExcludeKind, 'MANUAL_CORRECTED', 'automated batch op must NOT count as manual correction');

      // ─── 12) One color name with several codes (V1 non-shared with rolls + V2 shared, no rolls): one tree rename logs several
      //         operations; undoing any of them restores the whole edit, and a conflict in one leaves nothing half undone.
      const cMultiOwn = await mkColor('نيلي متعدد', 'V1');
      const cMultiShared = await mkColor('نيلي متعدد', 'V2');
      const itemMulti = await mkItem('اسم بعدة أكواد', 'MC-01');
      const itemMultiOther = await mkItem('خامة تشارك اللون', 'MC-02');
      const vMultiOwn = await ensureVariant(fakeClient, co, itemMulti, cMultiOwn);
      await ensureVariant(fakeClient, co, itemMulti, cMultiShared);
      const vMultiOther = await ensureVariant(fakeClient, co, itemMultiOther, cMultiShared);
      const mc1 = await mkCat(null, 'G-MC', 'اسم بعدة أكواد');
      const mc2 = await mkCat(mc1, 'MC-01', 'MC-01');
      const mc3 = await mkCat(mc2, 'نيلي متعدد', 'نيلي متعدد');
      await mkCat(mc3, 'V1', 'V1');
      await mkCat(mc3, 'V2', 'V2');
      const cartMulti = await mkCartela('9912', 'اسم بعدة أكواد', 'MC-01', itemMulti);
      await mkCc(cartMulti, 1, 'نيلي متعدد', 'V1', '9912-V1', cMultiOwn);
      const ccMultiShared = await mkCc(cartMulti, 2, 'نيلي متعدد', 'V2', '9912-V2', cMultiShared);
      await mkRoll('MC-01-R1', itemMulti, cMultiOwn, vMultiOwn, 30, 7);
      await mkRoll('MC-02-R1', itemMultiOther, cMultiShared, vMultiOther, 32, 9);

      const snapshotMulti = async () => ({
        item: await snapshotItemState(itemMulti),
        other: await snapshotItemState(itemMultiOther),
        colorCount: (await q(`SELECT count(*)::int n FROM fabric_colors WHERE company_id=$1`, [co]))[0].n,
        tree: await q(`SELECT id, name, code, is_active FROM fabric_categories WHERE company_id=$1 AND (id=$2 OR parent_id=$2) ORDER BY id`, [co, mc3]),
        cartela: await q(
          `SELECT id, name_ar, color_code, barcode_code, fabric_color_id FROM cartela_label_colors WHERE cartela_label_id=$1 ORDER BY id`,
          [cartMulti],
        ),
      });
      const renameMulti = async () => {
        await q(`UPDATE fabric_categories SET name='نيلي مصحح', code='نيلي مصحح' WHERE id=$1`, [mc3]);
        return syncCategoryUpdateToMasterData(
          fakeClient, co,
          { id: mc3, parent_id: mc2, code: 'نيلي متعدد', name: 'نيلي متعدد' },
          { id: mc3, parent_id: mc2, code: 'نيلي مصحح', name: 'نيلي مصحح' },
          { preserveBarcodes: true, updateStock: true, updateCartelas: true, userId: adm },
        );
      };
      const multiBefore = await snapshotMulti();
      for (const pick of [0, 1]) {
        const res = await renameMulti();
        const ids = res.detachOperationIds ?? [];
        assert.equal(ids.length, 2, 'one operation per color code');
        assert.notDeepEqual(await snapshotMulti(), multiBefore);
        const undo = await undoOperation(fakeClient, co, ids[pick], adm);
        assert.deepEqual([...undo.operationIds].sort(), [...ids].sort(), 'undoing one operation undoes the whole tree edit');
        assert.deepEqual(await snapshotMulti(), multiBefore, 'color, tree, cartela and rolls must all be restored');
        assert.equal((await q(`SELECT count(*)::int n FROM taxonomy_operations WHERE id = ANY($1::uuid[]) AND status='UNDONE'`, [ids]))[0].n, 2);
        await assert.rejects(() => undoOperation(fakeClient, co, ids[1 - pick], adm), /متراجَع عنها مسبقاً/);
      }
      const multiRes = await renameMulti();
      await db.query(`SELECT set_config('app.cartela_bulk_guard', 'on', true)`);
      await q(`UPDATE cartela_label_colors SET fabric_color_id=$2 WHERE id=$1`, [ccMultiShared, cMultiOwn]);
      await db.query(`SELECT set_config('app.cartela_bulk_guard', 'off', true)`);
      const multiChanged = await snapshotMulti();
      for (const id of multiRes.detachOperationIds ?? []) {
        await db.query('SAVEPOINT multi_conflict');
        await assert.rejects(() => undoOperation(fakeClient, co, id, adm), /لا يمكن التراجع/);
        await db.query('ROLLBACK TO SAVEPOINT multi_conflict');
        assert.deepEqual(await snapshotMulti(), multiChanged, 'a conflict in one operation must leave the whole edit untouched');
      }

      // ─── 13) Two shared master colors with the same name and code: no operation is an EDIT_COLOR and the first one creates the
      //         new color, so it must be undone last; otherwise the new color and its variant stay behind as active orphans.
      const cTwinA = await mkColor('زيتي توأم', 'V1');
      const cTwinB = await mkColor('زيتي توأم', 'V1');
      const itemTwin = await mkItem('خامة لونين توأم', 'TW-01');
      const itemTwinOther = await mkItem('خامة تشارك التوأم', 'TW-02');
      const tw1 = await mkCat(null, 'G-TW', 'خامة لونين توأم');
      const tw2 = await mkCat(tw1, 'TW-01', 'TW-01');
      const tw3 = await mkCat(tw2, 'زيتي توأم', 'زيتي توأم');
      const tw4 = await mkCat(tw3, 'V1', 'V1');
      for (const [i, color] of [cTwinA, cTwinB].entries()) {
        await mkRoll(`TW-01-R${i}`, itemTwin, color, await ensureVariant(fakeClient, co, itemTwin, color), 20, 5);
        await mkRoll(`TW-02-R${i}`, itemTwinOther, color, await ensureVariant(fakeClient, co, itemTwinOther, color), 21, 6);
      }
      const snapshotTwin = async () => ({
        item: await snapshotItemState(itemTwin),
        other: await snapshotItemState(itemTwinOther),
        activeColors: await q(`SELECT id, name_ar, color_code FROM fabric_colors WHERE company_id=$1 AND is_active ORDER BY id`, [co]),
        activeVariants: await q(`SELECT id, item_id, color_id FROM fabric_item_variants WHERE company_id=$1 AND is_active ORDER BY id`, [co]),
        tree: await q(`SELECT id, name, code, is_active FROM fabric_categories WHERE company_id=$1 AND id = ANY($2::uuid[]) ORDER BY id`, [co, [tw3, tw4]]),
      });
      const twinBefore = await snapshotTwin();
      const twinEdits = [
        { id: tw3, parent_id: tw2, from: 'زيتي توأم', to: 'زيتي مصحح' },
        { id: tw4, parent_id: tw3, from: 'V1', to: 'V9' },
      ];
      for (const edit of twinEdits) {
        for (const pick of [0, 1]) {
          await q(`UPDATE fabric_categories SET name=$2, code=$2 WHERE id=$1`, [edit.id, edit.to]);
          const res = await syncCategoryUpdateToMasterData(
            fakeClient, co,
            { id: edit.id, parent_id: edit.parent_id, code: edit.from, name: edit.from },
            { id: edit.id, parent_id: edit.parent_id, code: edit.to, name: edit.to },
            { preserveBarcodes: true, updateStock: true, updateCartelas: true, userId: adm },
          );
          const ids = res.detachOperationIds ?? [];
          assert.equal(ids.length, 2, 'one operation per twin color');
          const types = await q(`SELECT op_type FROM taxonomy_operations WHERE id = ANY($1::uuid[])`, [ids]);
          assert.ok(types.every((r) => r.op_type !== 'EDIT_COLOR'), 'both twins are shared, so neither is edited in place');
          assert.notDeepEqual(await snapshotTwin(), twinBefore);
          await undoOperation(fakeClient, co, ids[pick], adm);
          assert.deepEqual(await snapshotTwin(), twinBefore, 'no active orphan color or variant may remain after the undo');
        }
      }

      await db.query('ROLLBACK');
    } finally {
      await db.end();
    }
  },
);
