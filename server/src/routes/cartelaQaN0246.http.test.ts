import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { setPoolOverrideForTests } from '../db/pool.js';
import { signAuthToken } from '../middleware/auth.js';
import { setCompanyActivationStatus } from '../services/activationService.js';

const ALL_CARTELA_GRANTS = [
  'p:cartela.correct',
  'p:cartela.pause',
  'p:cartela.cancel',
  'p:cartela.restore',
  'p:cartela.substitute',
  'p:cartela.history',
  'p:cartela.print',
];

test(
  'N-0246 QA fixes: 01 colors-index/print guard, 03 clear stale COLOUR, 05 designNo in custody scan, 06 cross-branch audit user & cartela_label events, 07 archived swatch true parent lifecycle, EG/TR/SY isolation',
  { skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1' },
  async () => {
    const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL!);
    assert.equal(url.port, '55483');
    assert.ok(['localhost', '127.0.0.1'].includes(url.hostname));
    const schema = 'n246_' + randomUUID().replaceAll('-', '');
    const pool = new pg.Pool({
      connectionString: url.href,
      options: '-c search_path=' + schema + ',public',
    });
    await pool.query('CREATE SCHEMA ' + schema);
    setPoolOverrideForTests(pool);

    try {
      const dir = new URL('../db/migrations/', import.meta.url);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const files = (await readdir(dir))
          .filter((f) => f.endsWith('.sql') && !/^(306|307)_/.test(f))
          .sort();
        for (const file of files) {
          const sql = await readFile(new URL(file, dir), 'utf8');
          await client.query(sql);
        }
        await client.query('COMMIT');
      } finally {
        client.release();
      }

      const { buildApp } = await import('../app.js');
      const app = await buildApp();

      try {
        const branches = [
          { code: 'EG', currency: 'EGP', co: randomUUID(), userId: randomUUID() },
          { code: 'TR', currency: 'TRY', co: randomUUID(), userId: randomUUID() },
          { code: 'SY', currency: 'SYP', co: randomUUID(), userId: randomUUID() },
        ];

        for (const b of branches) {
          await pool.query(
            `INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,$2,$3,true,$4)`,
            [b.co, `BR-${b.code}`, `Branch ${b.code}`, b.currency],
          );
          await setCompanyActivationStatus(pool as never, b.co, {
            planCode: 'T',
            activatedAt: new Date().toISOString(),
            keySuffix: 'T',
          } as never);
          await pool.query(
            `INSERT INTO users(id,company_id,username,full_name,password_hash,role,is_active,is_platform_admin)
             VALUES ($1,$2,$3,$4,'x','admin',true,$5)`,
            [b.userId, b.co, `admin_${b.code.toLowerCase()}`, `Admin ${b.code}`, b.code === 'EG'],
          );
        }

        const eg = branches[0];
        const tr = branches[1];
        const sy = branches[2];

        const makeToken = (co: string, sub: string, username: string, isPlatformAdmin = false) =>
          signAuthToken({
            sub,
            companyId: co,
            username,
            role: 'admin',
            permissions: ['inventory.view', 'inventory.manage', 'customers.manage'],
            isPlatformAdmin,
            customPerms: true,
            matrix: ALL_CARTELA_GRANTS,
          });

        const trToken = makeToken(tr.co, tr.userId, 'admin_tr', false);
        const egCrossToken = makeToken(tr.co, eg.userId, 'admin_eg', true);
        const syToken = makeToken(sy.co, sy.userId, 'admin_sy', false);

        const mkCat = async (parentId: string | null, name: string, code: string) =>
          (
            await pool.query<{ id: string }>(
              `INSERT INTO fabric_categories(company_id,parent_id,name,code,is_active,fabric_stage)
               VALUES ($1,$2,$3,$4,true,'FINISHED') RETURNING id`,
              [tr.co, parentId, name, code],
            )
          ).rows[0].id;

        const catA1 = await mkCat(null, 'ALPHA', '');
        const catA2 = await mkCat(catA1, '', 'A100');
        const catA3 = await mkCat(catA2, 'أزرق', '');
        await mkCat(catA3, '', '101');

        const catB1 = await mkCat(null, 'BETA', '');
        const catB2 = await mkCat(catB1, '', 'B200');
        const catB3 = await mkCat(catB2, 'أسود', '');
        await mkCat(catB3, '', '201');

        const catC1 = await mkCat(null, 'GAMMA', '');
        const catC2 = await mkCat(catC1, '', 'C300');
        const catC3 = await mkCat(catC2, 'أخضر', '');
        await mkCat(catC3, '', '301');

        const itemA = (
          await pool.query<{ id: string }>(
            `INSERT INTO fabric_items(company_id,category_id,internal_code,supplier_code,name,fabric_stage)
             VALUES ($1,$2,'A100','A100','ALPHA','FINISHED') RETURNING id`,
            [tr.co, catA1],
          )
        ).rows[0].id;
        const itemB = (
          await pool.query<{ id: string }>(
            `INSERT INTO fabric_items(company_id,category_id,internal_code,supplier_code,name,fabric_stage)
             VALUES ($1,$2,'B200','B200','BETA','FINISHED') RETURNING id`,
            [tr.co, catB1],
          )
        ).rows[0].id;
        const itemC = (
          await pool.query<{ id: string }>(
            `INSERT INTO fabric_items(company_id,category_id,internal_code,supplier_code,name,fabric_stage)
             VALUES ($1,$2,'C300','C300','GAMMA','FINISHED') RETURNING id`,
            [tr.co, catC1],
          )
        ).rows[0].id;

        const fcA = (
          await pool.query<{ id: string }>(
            `INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code) VALUES ($1,'أزرق','MAVI','101') RETURNING id`,
            [tr.co],
          )
        ).rows[0].id;
        const fcB = (
          await pool.query<{ id: string }>(
            `INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code) VALUES ($1,'أسود','SIYAH','201') RETURNING id`,
            [tr.co],
          )
        ).rows[0].id;
        const fcC = (
          await pool.query<{ id: string }>(
            `INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code) VALUES ($1,'أخضر','YESIL','301') RETURNING id`,
            [tr.co],
          )
        ).rows[0].id;
        await pool.query(
          `INSERT INTO fabric_item_variants(company_id,item_id,color_id,variant_code)
           VALUES ($1,$2,$3,'A100-101'), ($1,$4,$5,'B200-201'), ($1,$6,$7,'C300-301')`,
          [tr.co, itemA, fcA, itemB, fcB, itemC, fcC],
        );

        const mkCartela = async (payload: Record<string, unknown>) => {
          const res = await app.inject({
            method: 'POST',
            url: '/api/cartela/generate',
            headers: { authorization: `Bearer ${trToken}` },
            payload,
          });
          assert.equal(res.statusCode, 201, res.body);
          return res.json().data as { id: string; serial_no: string; barcode_code?: string };
        };

        // Cartela 1: active, will be relinked from itemA -> itemB
        const c1 = await mkCartela({
          title: 'DOT-TEST ALPHA',
          artCode: 'ALPHA-MAT',
          designNo: 'A100',
          colour: 'DOT-TEST MINT',
          fabricItemId: itemA,
          widthValue: '150',
          widthUnit: 'cm',
          weightValue: '200',
          weightUnit: 'gsm',
          composition: '100% Cotton',
        });
        const c1ColorOld = await pool.query(
          `INSERT INTO cartela_label_colors (company_id, cartela_label_id, color_no, color_code, barcode_code, name_ar, name_tr, fabric_color_id, sort_order)
           VALUES ($1,$2,1,'101',$3,'أزرق','MAVI',$4,1) RETURNING id, barcode_code`,
          [tr.co, c1.id, `${c1.serial_no}-101-OLD`, fcA],
        );
        const oldColorId = c1ColorOld.rows[0].id as string;
        const oldBarcode = c1ColorOld.rows[0].barcode_code as string;

        // Cartela 2 (replacement target) & Cartela 3 (will be replaced)
        const cTarget = await mkCartela({
          title: 'TARGET CARTELA',
          artCode: 'TGT-MAT',
          designNo: 'B200',
          colour: 'BLACK',
          fabricItemId: itemB,
          widthValue: '150',
          widthUnit: 'cm',
          weightValue: '200',
          weightUnit: 'gsm',
          composition: '100% Cotton',
        });
        const cReplaced = await mkCartela({
          title: 'OLD REPLACED',
          artCode: 'OLD-MAT',
          designNo: 'DSN-8888',
          colour: 'BLUE',
          widthValue: '150',
          widthUnit: 'cm',
          weightValue: '200',
          weightUnit: 'gsm',
          composition: '100% Cotton',
        });
        await pool.query(
          `INSERT INTO cartela_label_colors (company_id, cartela_label_id, color_no, color_code, barcode_code, name_ar, name_tr, sort_order)
           VALUES ($1,$2,1,'101',$3,'أزرق','MAVI',1)`,
          [tr.co, cTarget.id, `${cTarget.serial_no}-101-TGT`],
        );
        await pool.query(
          `INSERT INTO cartela_label_colors (company_id, cartela_label_id, color_no, color_code, barcode_code, name_ar, name_tr, sort_order)
           VALUES ($1,$2,1,'101',$3,'أزرق','MAVI',1)`,
          [tr.co, cReplaced.id, `${cReplaced.serial_no}-101-REP`],
        );

        const subRes = await app.inject({
          method: 'POST',
          url: `/api/cartela/${cReplaced.id}/lifecycle/substitute`,
          headers: { authorization: `Bearer ${trToken}` },
          payload: { serial: cTarget.serial_no, reason: 'استبدال اختباري' },
        });
        assert.equal(subRes.statusCode, 200, subRes.body);

        // 01: colors-index excludes replaced cartela by default, includes with ?includeInactive=1
        const idxDefault = await app.inject({
          method: 'GET',
          url: '/api/cartela/colors-index',
          headers: { authorization: `Bearer ${trToken}` },
        });
        assert.equal(idxDefault.statusCode, 200, idxDefault.body);
        const defaultRows = idxDefault.json().data as Array<{ cartela_label_id: string; cartela_lifecycle?: string }>;
        assert.ok(defaultRows.some((r) => r.cartela_label_id === c1.id), 'active cartela color should be visible');
        assert.ok(!defaultRows.some((r) => r.cartela_label_id === cReplaced.id), 'replaced cartela color must be excluded');

        const idxAll = await app.inject({
          method: 'GET',
          url: '/api/cartela/colors-index?includeInactive=1',
          headers: { authorization: `Bearer ${trToken}` },
        });
        assert.equal(idxAll.statusCode, 200, idxAll.body);
        const allRows = idxAll.json().data as Array<{ cartela_label_id: string; cartela_lifecycle?: string }>;
        const repRow = allRows.find((r) => r.cartela_label_id === cReplaced.id);
        assert.ok(repRow, 'replaced cartela color visible with includeInactive=1');
        assert.equal(repRow.cartela_lifecycle, 'replaced');

        // 01: SY branch cannot see TR colors
        const idxSy = await app.inject({
          method: 'GET',
          url: '/api/cartela/colors-index',
          headers: { authorization: `Bearer ${syToken}` },
        });
        assert.equal(idxSy.statusCode, 200);
        assert.equal((idxSy.json().data as unknown[]).length, 0);

        // 05: custody scan exposes designNo distinct from artCode (material code)
        await pool.query(
          `INSERT INTO cartela_stock_levels (company_id, cartela_label_id, quantity) VALUES ($1,$2,5)`,
          [tr.co, c1.id],
        );
        const scanRes = await app.inject({
          method: 'GET',
          url: `/api/cartela-custody/scan?barcode=${encodeURIComponent(c1.serial_no)}`,
          headers: { authorization: `Bearer ${trToken}` },
        });
        assert.equal(scanRes.statusCode, 200, scanRes.body);
        assert.equal(scanRes.json().data.designNo, 'A100');

        // 03 + 06: cross-branch platform admin (EG user acting on TR) relinks c1 -> itemB
        const relinkRes = await app.inject({
          method: 'POST',
          url: `/api/cartela/${c1.id}/lifecycle/correct`,
          headers: { authorization: `Bearer ${egCrossToken}` },
          payload: { item: itemC, reason: 'تصحيح ارتباط لاختبار N-0246' },
        });
        assert.equal(relinkRes.statusCode, 200, relinkRes.body);

        const c1After = await app.inject({
          method: 'GET',
          url: `/api/cartela/${c1.id}`,
          headers: { authorization: `Bearer ${trToken}` },
        });
        assert.equal(c1After.statusCode, 200);
        assert.equal(c1After.json().data.colour, '', 'stale COLOUR must be cleared when absent in new taxonomy');

        // 01: print guard rejects stale colorId / barcode after relink
        const stalePrintId = await app.inject({
          method: 'POST',
          url: `/api/cartela/${c1.id}/lifecycle/print`,
          headers: { authorization: `Bearer ${trToken}` },
          payload: { reason: 'محاولة طباعة قديمة', colorIds: [oldColorId] },
        });
        assert.equal(stalePrintId.statusCode, 409, stalePrintId.body);

        const stalePrintBc = await app.inject({
          method: 'POST',
          url: `/api/cartela/${c1.id}/lifecycle/print`,
          headers: { authorization: `Bearer ${trToken}` },
          payload: { reason: 'محاولة طباعة باركود قديم', colorBarcodes: [oldBarcode] },
        });
        assert.equal(stalePrintBc.statusCode, 409, stalePrintBc.body);

        // 07: archived swatch lookup keeps parent cartela TRUE lifecycle='active' and sets color_archived=true
        const archLookup = await app.inject({
          method: 'GET',
          url: `/api/cartela/lookup?scan=${encodeURIComponent(oldBarcode)}`,
          headers: { authorization: `Bearer ${trToken}` },
        });
        assert.equal(archLookup.statusCode, 200, archLookup.body);
        const archData = archLookup.json().data;
        assert.equal(archData.color_archived, true);
        assert.equal(archData.lifecycle, 'active', 'parent cartela must NOT be mislabeled cancelled');
        assert.match(String(archData.color_archive_reason || ''), /باركود لون مؤرشف/);

        // 06: insert a cartela_label audit event and verify history includes both + real cross-branch username
        await pool.query(
          `INSERT INTO audit_logs (company_id, user_id, action, entity_type, entity_id, details)
           VALUES ($1, $2, 'CARTELA_CONVERTED_TO_TREE', 'cartela_label', $3, $4::jsonb)`,
          [tr.co, eg.userId, c1.id, JSON.stringify({ reason: 'تحويل اختباري' })],
        );

        const histRes = await app.inject({
          method: 'GET',
          url: `/api/cartela/${c1.id}/lifecycle/history`,
          headers: { authorization: `Bearer ${trToken}` },
        });
        assert.equal(histRes.statusCode, 200, histRes.body);
        const events = histRes.json().data as Array<{
          action: string;
          username: string | null;
          details: { before?: { colour?: string } };
        }>;
        const correctEv = events.find((e) => e.action === 'correct');
        assert.ok(correctEv, 'correct event must appear in history');
        assert.equal(correctEv.username, 'Admin EG', 'cross-branch platform admin name must resolve');
        assert.equal(correctEv.details?.before?.colour, 'DOT-TEST MINT', 'old COLOUR must be preserved in audit before');
        assert.ok(events.some((e) => e.action === 'CARTELA_CONVERTED_TO_TREE'), 'cartela_label event must appear');

        // N-0247: editing a color in the taxonomy tree attributes trigger audit_logs row to real employee (not null)
        const { syncCategoryUpdateToMasterData } = await import('../services/syncCategoryToMasterData.js');
        const treeClient = await pool.connect();
        try {
          await treeClient.query('BEGIN');
          await syncCategoryUpdateToMasterData(
            treeClient,
            tr.co,
            { id: catC3, parent_id: catC2, name: 'أخضر', code: '' },
            { id: catC3, parent_id: catC2, name: 'أخضر معدل', code: '' },
            { preserveBarcodes: true, updateStock: true, updateCartelas: true, userId: tr.userId },
          );
          await treeClient.query('COMMIT');
        } finally {
          treeClient.release();
        }
        const histAfterTree = await app.inject({
          method: 'GET',
          url: `/api/cartela/${c1.id}/lifecycle/history`,
          headers: { authorization: `Bearer ${trToken}` },
        });
        assert.equal(histAfterTree.statusCode, 200);
        const treeEditEv = (histAfterTree.json().data as Array<{
          action: string;
          username: string | null;
          details: { after?: { name_ar?: string } };
        }>).find((e) => e.action === 'edit' && e.details?.after?.name_ar === 'أخضر معدل');
        assert.ok(treeEditEv, 'tree color edit trigger event must be recorded');
        assert.equal(treeEditEv.username, 'Admin TR', 'tree edit must be attributed to real employee, not null/system');
      } finally {
        await app.close();
      }
    } finally {
      await pool.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
      await pool.end();
      setPoolOverrideForTests(null);
    }
  },
);
