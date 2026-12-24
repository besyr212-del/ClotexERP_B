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
  'N-0243 cartela relink without color matching: archive old barcodes, pull active tree/variant colors (incl 0-stock), barcode collision safety, tree sync, custody & returns, guards, audit & 3-branch isolation (EG/TR/SY)',
  { skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1' },
  async () => {
    const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL!);
    assert.equal(url.port, '55483');
    assert.ok(['localhost', '127.0.0.1'].includes(url.hostname));
    const schema = 'n243_' + randomUUID().replaceAll('-', '');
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
          { code: 'EG', currency: 'EGP', co: randomUUID() },
          { code: 'TR', currency: 'TRY', co: randomUUID() },
          { code: 'SY', currency: 'SYP', co: randomUUID() },
        ];
        const branchItems: Record<string, string> = {};

        const makeToken = (
          co: string,
          sub: string,
          username: string,
          role: 'admin' | 'viewer' | 'manager',
          matrix: string[] = [],
          customPerms = false,
        ) =>
          signAuthToken({
            sub,
            companyId: co,
            username,
            role,
            permissions: ['inventory.view'],
            isPlatformAdmin: false,
            ...(customPerms ? { customPerms: true, matrix } : {}),
          });

        const req = (
          method: 'GET' | 'POST' | 'PUT' | 'DELETE',
          path: string,
          token: string,
          payload?: unknown,
        ) =>
          app.inject({
            method,
            url: path,
            payload: payload as never,
            headers: { authorization: 'Bearer ' + token },
          });

        for (const b of branches) {
          const co = b.co;
          const admId = randomUUID();
          const viewerId = randomUUID();
          const whId = randomUUID();
          const custId = randomUUID();

          await pool.query(
            'INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,$2,$3,true,$4)',
            [co, b.code, `فرع ${b.code}`, b.currency],
          );
          await pool.query(
            `INSERT INTO users(id,company_id,username,password_hash,role)
             VALUES ($1,$2,$3,'x','admin'), ($4,$2,$5,'x','viewer')`,
            [admId, co, `adm_${b.code}`, viewerId, `vw_${b.code}`],
          );
          await setCompanyActivationStatus(pool as never, co, {
            planCode: 'T',
            activatedAt: new Date().toISOString(),
            keySuffix: 'T',
          } as never);
          await pool.query(
            `INSERT INTO warehouses(id,company_id,code,name,fabric_stage) VALUES ($1,$2,'W1','مستودع جاهز','FINISHED')`,
            [whId, co],
          );
          await pool.query(
            `INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل تجريبي')`,
            [custId, co],
          );

          const tAdm = makeToken(co, admId, `adm_${b.code}`, 'admin');
          const tViewer = makeToken(co, viewerId, `vw_${b.code}`, 'viewer', [], true);

          // Helper to create 4-level category node.
          const mkCat = async (
            parentId: string | null,
            name: string,
            code: string,
            isActive = true,
            stage: string | null = 'FINISHED',
          ) =>
            (
              await pool.query<{ id: string }>(
                `INSERT INTO fabric_categories(company_id,parent_id,name,code,is_active,fabric_stage)
                 VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
                [co, parentId, name, code, isActive, stage],
              )
            ).rows[0].id;

          // Source item (ALPHA / A100) + Cartela 0500 with 3 colors (V1, V2, OLD9).
          const srcL1 = await mkCat(null, 'ALPHA', '');
          const srcL2 = await mkCat(srcL1, '', 'A100');
          const srcL3V1 = await mkCat(srcL2, 'احمر قديم', '');
          await mkCat(srcL3V1, '', 'V1');
          const srcL3V2 = await mkCat(srcL2, 'ازرق قديم', '');
          await mkCat(srcL3V2, '', 'V2');
          const srcL3Old9 = await mkCat(srcL2, 'رمادي قديم', '');
          await mkCat(srcL3Old9, '', 'OLD9');

          const srcItem = (
            await pool.query<{ id: string }>(
              `INSERT INTO fabric_items(company_id,category_id,internal_code,supplier_code,name,fabric_stage)
               VALUES ($1,$2,'A100','A100','ALPHA','FINISHED') RETURNING id`,
              [co, srcL1],
            )
          ).rows[0].id;
          const fcOldV1 = (
            await pool.query<{ id: string }>(
              `INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code) VALUES ($1,'احمر قديم','','V1') RETURNING id`,
              [co],
            )
          ).rows[0].id;
          const fcOldV2 = (
            await pool.query<{ id: string }>(
              `INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code) VALUES ($1,'ازرق قديم','','V2') RETURNING id`,
              [co],
            )
          ).rows[0].id;
          const fcOld9 = (
            await pool.query<{ id: string }>(
              `INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code) VALUES ($1,'رمادي قديم','','OLD9') RETURNING id`,
              [co],
            )
          ).rows[0].id;
          for (const [fc, vc] of [
            [fcOldV1, 'A100-V1'],
            [fcOldV2, 'A100-V2'],
            [fcOld9, 'A100-OLD9'],
          ]) {
            await pool.query(
              `INSERT INTO fabric_item_variants(company_id,item_id,color_id,variant_code) VALUES ($1,$2,$3,$4)`,
              [co, srcItem, fc, vc],
            );
          }

          const genRes = await req('POST', '/api/cartela/generate', tAdm, {
            title: 'ALPHA',
            artCode: 'ALPHA',
            designNo: 'A100',
            serialNo: '0500',
            fabricItemId: srcItem,
          });
          assert.equal(genRes.statusCode, 201, genRes.body);
          const cartId = genRes.json().data.id as string;

          for (const [code, name, fc] of [
            ['V1', 'احمر قديم', fcOldV1],
            ['V2', 'ازرق قديم', fcOldV2],
            ['OLD9', 'رمادي قديم', fcOld9],
          ]) {
            const cRes = await req('POST', `/api/cartela/${cartId}/colors`, tAdm, {
              colorCode: code,
              nameAr: name,
              fabricColorId: fc,
            });
            assert.equal(cRes.statusCode, 201, cRes.body);
          }

          // Mark reconcile review approved before relinking; expect reset to false after relink.
          await pool.query(
            `INSERT INTO cartela_stock_reviews(cartela_id,company_id,approved,approved_keys) VALUES ($1,$2,true,'["V1"]'::jsonb)`,
            [cartId, co],
          );

          // Target item 1 (BETA / B200): 5 active tree colors (2 with rolls, 3 with 0 rolls / 0 variants) + 1 inactive color (V99).
          const tgt1L1 = await mkCat(null, 'BETA', '');
          const tgt1L2 = await mkCat(tgt1L1, '', 'B200');
          const t1V1L3 = await mkCat(tgt1L2, 'احمر جديد', '');
          await mkCat(t1V1L3, '', 'V1'); // overlaps old code V1 -> must issue 0500-V1-2
          const t1N3L3 = await mkCat(tgt1L2, 'اخضر', '');
          await mkCat(t1N3L3, '', 'N3'); // has roll
          const t1N4L3 = await mkCat(tgt1L2, 'اصفر', '');
          const t1N4L4 = await mkCat(t1N4L3, '', 'N4'); // 0-stock!
          const t1N5L3 = await mkCat(tgt1L2, 'بنفسجي', '');
          await mkCat(t1N5L3, '', 'N5'); // 0-stock!
          const t1N10L3 = await mkCat(tgt1L2, 'برتقالي', '');
          await mkCat(t1N10L3, '', 'N10'); // 0-stock!
          const t1InactL3 = await mkCat(tgt1L2, 'معطل', '', false);
          await mkCat(t1InactL3, '', 'V99', false);

          const tgt1Item = (
            await pool.query<{ id: string }>(
              `INSERT INTO fabric_items(company_id,category_id,internal_code,supplier_code,name,fabric_stage)
               VALUES ($1,$2,'B200','B200','BETA','FINISHED') RETURNING id`,
              [co, tgt1L1],
            )
          ).rows[0].id;
          branchItems[b.code] = tgt1Item;

          const fcT1V1 = (
            await pool.query<{ id: string }>(
              `INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code) VALUES ($1,'احمر جديد','','V1') RETURNING id`,
              [co],
            )
          ).rows[0].id;
          const fcT1N3 = (
            await pool.query<{ id: string }>(
              `INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code) VALUES ($1,'اخضر','','N3') RETURNING id`,
              [co],
            )
          ).rows[0].id;
          await pool.query(
            `INSERT INTO fabric_rolls(company_id,barcode,item_id,color_id,warehouse_id,length_m,status,entry_basis)
             VALUES ($1,$2,$3,$4,$5,50,'AVAILABLE','LENGTH'), ($1,$6,$3,$7,$5,60,'AVAILABLE','LENGTH')`,
            [co, `${b.code}-R1`, tgt1Item, fcT1V1, whId, `${b.code}-R2`, fcT1N3],
          );

          // Target 2: unmaterialized 0-stock L2 tree node (GAMMA / G300) with no fabric_items row yet.
          const tgt2L1 = await mkCat(null, 'GAMMA', '');
          const tgt2L2 = await mkCat(tgt2L1, '', 'G300');
          const t2V1L3 = await mkCat(tgt2L2, 'عنابي جاما', '');
          await mkCat(t2V1L3, '', 'V1'); // overlaps V1 again -> must issue 0500-V1-3
          const t2G8L3 = await mkCat(tgt2L2, 'كحلي جاما', '');
          await mkCat(t2G8L3, '', 'G8');

          // RAW target item (must be blocked for FINISHED cartela).
          const rawItem = (
            await pool.query<{ id: string }>(
              `INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage)
               VALUES ($1,'RAW1','RAW1','RAW_MAT','RAW') RETURNING id`,
              [co],
            )
          ).rows[0].id;

          // Custody setup BEFORE relinking:
          // - Cartela-level stock = 10, deliver 1 pool copy (KC...)
          // - Open loan on 0500-OLD9
          // - Historical returned loan on 0500-V2
          assert.equal(
            (await req('PUT', '/api/cartela-custody/stock', tAdm, { cartelaId: cartId, quantity: 10 })).statusCode,
            200,
          );
          const vPool = await req('POST', '/api/cartela-custody/vouchers', tAdm, {
            customerId: custId,
            deliveryDate: '2026-12-20',
            lines: [{ barcode: '0500', quantity: 1 }],
          });
          assert.equal(vPool.statusCode, 201, vPool.body);

          const vOld9 = await req('POST', '/api/cartela-custody/vouchers', tAdm, {
            customerId: custId,
            deliveryDate: '2026-12-20',
            lines: [{ barcode: '0500-OLD9', quantity: 1 }],
          });
          assert.equal(vOld9.statusCode, 201, vOld9.body);

          const vV2 = await req('POST', '/api/cartela-custody/vouchers', tAdm, {
            customerId: custId,
            deliveryDate: '2026-12-20',
            lines: [{ barcode: '0500-V2', quantity: 1 }],
          });
          assert.equal(vV2.statusCode, 201, vV2.body);
          const retV2 = await req('POST', '/api/cartela-custody/returns', tAdm, {
            customerId: custId,
            barcodes: ['0500-V2'],
            returnedOn: '2026-12-21',
          });
          assert.equal(retV2.statusCode, 200, retV2.body);

          // Permissions check: viewer without p:cartela.correct gets 403.
          assert.equal(
            (await req('POST', `/api/cartela/${cartId}/lifecycle/correct`, tViewer, { reason: 'ممنوع', item: tgt1Item }))
              .statusCode,
            403,
          );

          // Same-item no-op rejected with 409.
          assert.equal(
            (await req('POST', `/api/cartela/${cartId}/lifecycle/correct`, tAdm, { reason: 'نفس الخامة', item: srcItem }))
              .statusCode,
            409,
          );

          // Cross-stage FINISHED -> RAW rejected with 409.
          const rawErr = await req('POST', `/api/cartela/${cartId}/lifecycle/correct`, tAdm, {
            reason: 'مرحلة خطأ',
            item: rawItem,
          });
          assert.equal(rawErr.statusCode, 409);
          assert.match(rawErr.json().message, /مرحلة/);

          // Blocking guard: color-specific stock level (0 open custody) blocks relink cleanly with rollback.
          const oldV1SwatchId = (
            await pool.query<{ id: string }>(
              `SELECT id FROM cartela_label_colors WHERE company_id=$1 AND cartela_label_id=$2 AND color_code='V1'`,
              [co, cartId],
            )
          ).rows[0].id;
          await pool.query(
            `INSERT INTO cartela_stock_levels(company_id,cartela_label_id,color_id,quantity) VALUES ($1,$2,$3,4)`,
            [co, cartId, oldV1SwatchId],
          );
          const snapBeforeGuard = (
            await pool.query(`SELECT id,color_code,barcode_code FROM cartela_label_colors WHERE company_id=$1 AND cartela_label_id=$2 ORDER BY id`, [co, cartId])
          ).rows;
          const blkStock0 = await req('POST', `/api/cartela/${cartId}/lifecycle/correct`, tAdm, {
            reason: 'رصيد لون',
            item: tgt1Item,
          });
          assert.equal(blkStock0.statusCode, 409);
          assert.match(blkStock0.json().message, /رصيد مخزون عددي مسجّل على اللون/);
          assert.deepEqual(
            (await pool.query(`SELECT id,color_code,barcode_code FROM cartela_label_colors WHERE company_id=$1 AND cartela_label_id=$2 ORDER BY id`, [co, cartId])).rows,
            snapBeforeGuard,
          );

          // Blocking guard: color-specific stock level WITH open custody gives open-custody Arabic message.
          const v1CopyId = (
            await pool.query<{ id: string }>(
              `INSERT INTO cartela_copies(company_id,cartela_label_id,color_id,barcode) VALUES ($1,$2,$3,'KC990001') RETURNING id`,
              [co, cartId, oldV1SwatchId],
            )
          ).rows[0].id;
          const openVoucherId = (
            await pool.query<{ id: string }>(
              `INSERT INTO cartela_custody_vouchers(company_id,voucher_no,customer_id,delivery_date) VALUES ($1,'CV999001',$2,'2026-12-20') RETURNING id`,
              [co, custId],
            )
          ).rows[0].id;
          const openLineId = (
            await pool.query<{ id: string }>(
              `INSERT INTO cartela_custody_lines(company_id,voucher_id,customer_id,copy_id) VALUES ($1,$2,$3,$4) RETURNING id`,
              [co, openVoucherId, custId, v1CopyId],
            )
          ).rows[0].id;
          const blkStockOpen = await req('POST', `/api/cartela/${cartId}/lifecycle/correct`, tAdm, {
            reason: 'عهدة لون مفتوحة',
            item: tgt1Item,
          });
          assert.equal(blkStockOpen.statusCode, 409);
          assert.match(blkStockOpen.json().message, /عهدة مفتوحة/);
          await pool.query('DELETE FROM cartela_custody_lines WHERE id=$1', [openLineId]);
          await pool.query('DELETE FROM cartela_custody_vouchers WHERE id=$1', [openVoucherId]);
          await pool.query('DELETE FROM cartela_copies WHERE id=$1', [v1CopyId]);
          await pool.query(
            `DELETE FROM cartela_stock_levels WHERE company_id=$1 AND cartela_label_id=$2 AND color_id=$3`,
            [co, cartId, oldV1SwatchId],
          );

          // Roll count before relink (must stay unchanged — no rolls or movements created).
          const rollsBefore = Number(
            (await pool.query('SELECT count(*)::text n FROM fabric_rolls WHERE company_id=$1', [co])).rows[0].n,
          );
          const movesBefore = Number(
            (await pool.query('SELECT count(*)::text n FROM inventory_movements WHERE company_id=$1', [co])).rows[0].n,
          );

          // Wait: in setup above, cartela-level stock=10 exists, so pool copy KC0000001 was created for 0500 AND
          // vOld9/vV2 ALSO used cartela-level pool (stock level color_id IS NULL overrides individual copy unless barcode wasn't pool).
          // Verify actual custody copies exist before relinking!
          const copiesBefore = (
            await pool.query<{ barcode: string }>(
              'SELECT barcode FROM cartela_copies WHERE company_id=$1 AND cartela_label_id=$2 ORDER BY barcode',
              [co, cartId],
            )
          ).rows;
          assert.ok(copiesBefore.length >= 2);

          // Also seed a direct settled pre-310 copy '0500-V2' (no line snapshot row) to verify relink backfill for settled loans.
          const oldV2SwatchId = (
            await pool.query<{ id: string }>(
              `SELECT id FROM cartela_label_colors WHERE company_id=$1 AND cartela_label_id=$2 AND color_code='V2'`,
              [co, cartId],
            )
          ).rows[0].id;
          const directV2Copy = (
            await pool.query<{ id: string }>(
              `INSERT INTO cartela_copies(company_id,cartela_label_id,color_id,barcode) VALUES ($1,$2,$3,'0500-V2') RETURNING id`,
              [co, cartId, oldV2SwatchId],
            )
          ).rows[0].id;
          const vDirectV2 = (
            await pool.query<{ id: string }>(
              `INSERT INTO cartela_custody_vouchers(company_id,voucher_no,customer_id,delivery_date) VALUES ($1,'CV000999',$2,'2026-12-19') RETURNING id`,
              [co, custId],
            )
          ).rows[0].id;
          await pool.query(
            `INSERT INTO cartela_custody_lines(company_id,voucher_id,customer_id,copy_id,returned_on) VALUES ($1,$2,$3,$4,'2026-12-20')`,
            [co, vDirectV2, custId, directV2Copy],
          );

          // Note 2 setup: generate 2 KC... copies tied to old color V1 WITH NO color-level cartela_stock_levels row.
          const genKcRes = await req('POST', '/api/cartela-custody/copies/generate', tAdm, {
            cartelaId: cartId,
            colorId: oldV1SwatchId,
            count: 2,
          });
          assert.equal(genKcRes.statusCode, 201, genKcRes.body);
          const [kcOpen, kcFree] = genKcRes.json().data.barcodes as string[];
          assert.match(kcOpen, /^KC\d+$/);
          assert.match(kcFree, /^KC\d+$/);
          const vKcOpen = await req('POST', '/api/cartela-custody/vouchers', tAdm, {
            customerId: custId,
            deliveryDate: '2026-12-20',
            lines: [{ barcode: kcOpen, quantity: 1 }],
          });
          assert.equal(vKcOpen.statusCode, 201, vKcOpen.body);
          const vKcOpenId = vKcOpen.json().data.voucherId as string;
          const poolCopyBarcode = vPool.json().data.lines[0].barcode as string;
          const vPoolId = vPool.json().data.voucherId as string;

          // Delete cartela-level stock? No! Test pool stock = 10 preserved while direct '0500-OLD9' & KC copies exist.
          const old9SwatchId = (
            await pool.query<{ id: string }>(
              `SELECT id FROM cartela_label_colors WHERE company_id=$1 AND cartela_label_id=$2 AND color_code='OLD9'`,
              [co, cartId],
            )
          ).rows[0].id;
          const old9Copy = (
            await pool.query<{ id: string }>(
              `INSERT INTO cartela_copies(company_id,cartela_label_id,color_id,barcode) VALUES ($1,$2,$3,'0500-OLD9') RETURNING id`,
              [co, cartId, old9SwatchId],
            )
          ).rows[0].id;
          const vDirect = (
            await pool.query<{ id: string }>(
              `INSERT INTO cartela_custody_vouchers(company_id,voucher_no,customer_id,delivery_date) VALUES ($1,'CV999100',$2,'2026-12-20') RETURNING id`,
              [co, custId],
            )
          ).rows[0].id;
          await pool.query(
            `INSERT INTO cartela_custody_lines(company_id,voucher_id,customer_id,copy_id) VALUES ($1,$2,$3,$4)`,
            [co, vDirect, custId, old9Copy],
          );

          // Count open pool copies right before relink (vPool + vOld9 = 2 pool copies; vDirect & kcOpen have color_id != NULL).
          const poolStockBefore = (await req('GET', '/api/cartela-custody/stock?search=0500', tAdm)).json().data[0];
          assert.equal(poolStockBefore.quantity, 10);
          assert.equal(poolStockBefore.held, 2);

          // === PRIMARY RELINK: ALPHA/A100 (3 colors) -> BETA/B200 (5 active colors incl. 3 zero-stock, 1 inactive excluded) ===
          const relink1 = await req('POST', `/api/cartela/${cartId}/lifecycle/correct`, tAdm, {
            reason: 'تصحيح ربط إلى بيتا ب200',
            item: tgt1Item,
          });
          assert.equal(relink1.statusCode, 200, relink1.body);

          // Identity preserved, title updated from old art_code 'ALPHA' -> 'BETA', external_kind='TREE'.
          const lbl1 = (await req('GET', `/api/cartela/${cartId}`, tAdm)).json().data;
          assert.equal(lbl1.id, cartId);
          assert.equal(lbl1.serial_no, '0500');
          assert.equal(lbl1.fabric_item_id, tgt1Item);
          assert.equal(lbl1.fabric_variant_id, null);
          assert.equal(lbl1.art_code, 'BETA');
          assert.equal(lbl1.design_no, 'B200');
          assert.equal(lbl1.title, 'BETA');
          assert.equal(lbl1.external_kind, 'TREE');

          // Reconcile review sign-off reset.
          const revRow = (
            await pool.query<{ approved: boolean }>('SELECT approved FROM cartela_stock_reviews WHERE cartela_id=$1', [
              cartId,
            ])
          ).rows[0];
          assert.equal(revRow.approved, false);

          // Zero new rolls or movements created.
          assert.equal(
            Number((await pool.query('SELECT count(*)::text n FROM fabric_rolls WHERE company_id=$1', [co])).rows[0].n),
            rollsBefore,
          );
          assert.equal(
            Number(
              (await pool.query('SELECT count(*)::text n FROM inventory_movements WHERE company_id=$1', [co])).rows[0]
                .n,
            ),
            movesBefore,
          );

          // Exactly 5 active colors sorted naturally, V99 excluded, overlapping V1 issued as 0500-V1-2.
          const colors1 = (await req('GET', `/api/cartela/${cartId}/colors`, tAdm)).json().data as Array<{
            id: string;
            color_code: string;
            name_ar: string;
            barcode_code: string;
            fabric_color_id: string;
          }>;
          assert.equal(colors1.length, 5);
          assert.deepEqual(
            colors1.map((x) => [x.color_code, x.barcode_code]),
            [
              ['N3', '0500-N3'],
              ['N4', '0500-N4'],
              ['N5', '0500-N5'],
              ['N10', '0500-N10'],
              ['V1', '0500-V1-2'],
            ],
          );

          // Archived swatch barcode protection + leading-zero lookup + library search + recovery reserve block.
          for (const scan of ['0500-V1', '500-V1', '0500-OLD9', '500-OLD9', '0500-V2']) {
            const lk = await req('GET', `/api/cartela/lookup?scan=${encodeURIComponent(scan)}`, tAdm);
            assert.equal(lk.statusCode, 200, scan + ' ' + lk.body);
            assert.equal(lk.json().data.lifecycle, 'cancelled');
          }
          const libSearch = await req('GET', '/api/cartela?search=0500-OLD9', tAdm);
          assert.equal(libSearch.statusCode, 200);
          assert.ok(libSearch.json().data.some((r: { id: string }) => r.id === cartId));
          const resBlock = await req('POST', '/api/cartela/recovered-identities', tAdm, {
            operation: 'reserve',
            token: '0500-OLD9',
            evidence: 'backup test',
          });
          assert.equal(resBlock.statusCode, 409);

          // Custody checks after relink (Notes 1, 2, 3):
          // - Direct archived swatch copy '0500-OLD9' AND archived KC copy kcOpen MUST NOT inflate cartela-level held count (held=2).
          const poolStockAfter = (await req('GET', '/api/cartela-custody/stock?search=0500', tAdm)).json().data[0];
          assert.equal(poolStockAfter.quantity, 10);
          assert.equal(poolStockAfter.held, 2);
          assert.equal(poolStockAfter.available, 8);

          // - Note 2: free archived KC copy cannot be scanned/delivered directly and is never allocated from pool.
          assert.equal((await req('GET', `/api/cartela-custody/scan?barcode=${kcFree}`, tAdm)).statusCode, 400);
          const badKcFreeDel = await req('POST', '/api/cartela-custody/vouchers', tAdm, {
            customerId: custId,
            lines: [{ barcode: kcFree, quantity: 1 }],
          });
          assert.equal(badKcFreeDel.statusCode, 400);
          assert.match(badKcFreeDel.json().message, /مفصول ومؤرشف/);

          // - Allocate 1 new BETA pool unit; must issue a fresh KC barcode (never kcFree).
          const vBetaPool = await req('POST', '/api/cartela-custody/vouchers', tAdm, {
            customerId: custId,
            deliveryDate: '2026-12-22',
            lines: [{ barcode: '0500', quantity: 1 }],
          });
          assert.equal(vBetaPool.statusCode, 201, vBetaPool.body);
          const betaPoolBarcode = vBetaPool.json().data.lines[0].barcode as string;
          assert.notEqual(betaPoolBarcode, kcFree);
          assert.notEqual(betaPoolBarcode, kcOpen);

          // - Issue a real BETA KC copy tied to new swatch 0500-V1-2 for Note 3 tracking across relink #2.
          const betaV1SwatchId = colors1.find((c) => c.color_code === 'V1')!.id;
          const betaKcRes = await req('POST', '/api/cartela-custody/copies/generate', tAdm, {
            cartelaId: cartId,
            colorId: betaV1SwatchId,
            count: 1,
          });
          assert.equal(betaKcRes.statusCode, 201, betaKcRes.body);
          const betaKcOpen = betaKcRes.json().data.barcodes[0] as string;
          const vBetaKc = await req('POST', '/api/cartela-custody/vouchers', tAdm, {
            customerId: custId,
            deliveryDate: '2026-12-22',
            lines: [{ barcode: betaKcOpen, quantity: 1 }],
          });
          assert.equal(vBetaKc.statusCode, 201, vBetaKc.body);

          // - Custody rows still display historical ALPHA / A100 / OLD9 / رمادي قديم!
          const rowsRes = (await req('GET', '/api/cartela-custody/rows?search=0500-OLD9', tAdm)).json().data as Array<{
            barcode: string;
            cartelaTitle: string;
            artCode: string;
            colorCode: string;
            colorName: string;
            returnedOn: string | null;
          }>;
          assert.equal(rowsRes.length, 1);
          assert.equal(rowsRes[0].cartelaTitle, 'ALPHA');
          assert.equal(rowsRes[0].artCode, 'A100');
          assert.equal(rowsRes[0].colorCode, 'OLD9');
          assert.equal(rowsRes[0].colorName, 'رمادي قديم');
          assert.equal(rowsRes[0].returnedOn, null);

          // - New custody delivery on archived barcode rejected (400).
          const badDel = await req('POST', '/api/cartela-custody/vouchers', tAdm, {
            customerId: custId,
            lines: [{ barcode: '0500-V2', quantity: 1 }],
          });
          assert.equal(badDel.statusCode, 400);
          assert.match(badDel.json().message, /مفصول ومؤرشف/);

          // - Returning open loan on archived barcode '500-OLD9' (leading-zero stripped!) succeeds and settles original line.
          const retOld9 = await req('POST', '/api/cartela-custody/returns', tAdm, {
            customerId: custId,
            barcodes: ['500-OLD9'],
            returnedOn: '2026-12-22',
          });
          assert.equal(retOld9.statusCode, 200, retOld9.body);
          assert.equal(retOld9.json().data.returned[0].voucherNo, 'CV999100');

          // - Note 1: Repeat return in SEPARATE requests for already-returned '0500-OLD9', '500-OLD9', and never-delivered '0500-V1'
          //   while the same customer holds open pool copies (held=3) AND open betaKcOpen!
          const openBeforeRetry = Number(
            (
              await pool.query<{ n: string }>(
                `SELECT count(*)::text n FROM cartela_custody_lines WHERE company_id=$1 AND customer_id=$2 AND returned_on IS NULL`,
                [co, custId],
              )
            ).rows[0].n,
          );
          for (const repeatScan of ['0500-OLD9', '500-OLD9', '0500-V1']) {
            const retryRes = await req('POST', '/api/cartela-custody/returns', tAdm, {
              customerId: custId,
              barcodes: [repeatScan],
              returnedOn: '2026-12-22',
            });
            assert.equal(retryRes.statusCode, 409, `expected 409 for ${repeatScan}: ${retryRes.body}`);
          }
          const openAfterRetry = Number(
            (
              await pool.query<{ n: string }>(
                `SELECT count(*)::text n FROM cartela_custody_lines WHERE company_id=$1 AND customer_id=$2 AND returned_on IS NULL`,
                [co, custId],
              )
            ).rows[0].n,
          );
          assert.equal(openAfterRetry, openBeforeRetry);
          assert.equal((await req('GET', '/api/cartela-custody/stock?search=0500', tAdm)).json().data[0].held, 3);

          // - Note 2: archived open KC copy preserves ALPHA/A100/V1 identity, settles once, rejects repeat return (409) & re-delivery (400).
          const kcRowBefore = (await req('GET', `/api/cartela-custody/rows?search=${kcOpen}`, tAdm)).json().data[0];
          assert.equal(kcRowBefore.cartelaTitle, 'ALPHA');
          assert.equal(kcRowBefore.artCode, 'A100');
          assert.equal(kcRowBefore.colorCode, 'V1');
          assert.equal(kcRowBefore.colorName, 'احمر قديم');
          assert.equal(kcRowBefore.returnedOn, null);
          const retKcOpen = await req('POST', '/api/cartela-custody/returns', tAdm, {
            customerId: custId,
            barcodes: [kcOpen],
            returnedOn: '2026-12-22',
          });
          assert.equal(retKcOpen.statusCode, 200, retKcOpen.body);
          assert.equal(
            (
              await req('POST', '/api/cartela-custody/returns', tAdm, {
                customerId: custId,
                barcodes: [kcOpen],
                returnedOn: '2026-12-22',
              })
            ).statusCode,
            409,
          );
          assert.equal(
            (
              await req('POST', '/api/cartela-custody/vouchers', tAdm, {
                customerId: custId,
                lines: [{ barcode: kcOpen, quantity: 1 }],
              })
            ).statusCode,
            400,
          );
          assert.equal((await req('GET', '/api/cartela-custody/stock?search=0500', tAdm)).json().data[0].held, 3);

          // - New custody delivery on newly issued barcode 0500-V1-2 succeeds!
          const goodDel = await req('POST', '/api/cartela-custody/vouchers', tAdm, {
            customerId: custId,
            deliveryDate: '2026-12-22',
            lines: [{ barcode: '0500-V1-2', quantity: 1 }],
          });
          assert.equal(goodDel.statusCode, 201, goodDel.body);

          // === ONGOING TREE SYNC on 0-stock color N4 (rename L3 + change L4 code) ===
          const n4Before = colors1.find((c) => c.color_code === 'N4')!;
          const synName = await req('PUT', `/api/fabric/categories/${t1N4L3}`, tAdm, {
            parent_id: tgt1L2,
            name: 'اصفر ذهبي',
            code: '',
          });
          assert.equal(synName.statusCode, 200, synName.body);
          const synCode = await req('PUT', `/api/fabric/categories/${t1N4L4}`, tAdm, {
            parent_id: t1N4L3,
            name: '',
            code: 'N44',
          });
          assert.equal(synCode.statusCode, 200, synCode.body);

          const n4After = (await req('GET', `/api/cartela/${cartId}/colors`, tAdm)).json().data.find(
            (c: { barcode_code: string }) => c.barcode_code === '0500-N4',
          );
          assert.equal(n4After.name_ar, 'اصفر ذهبي');
          assert.equal(n4After.color_code, 'N44');
          assert.equal(n4After.barcode_code, '0500-N4'); // barcode preserved!
          const masterN4 = (
            await pool.query<{ name_ar: string; color_code: string }>(
              'SELECT name_ar, color_code FROM fabric_colors WHERE id=$1',
              [n4Before.fabric_color_id],
            )
          ).rows[0];
          assert.equal(masterN4.name_ar, 'اصفر ذهبي');
          assert.equal(masterN4.color_code, 'N44');

          // === UNMATERIALIZED 0-STOCK TREE-ONLY L2 NODE (GAMMA / G300) ===
          const pickerRes = await req('GET', '/api/cartela/lifecycle/items?q=G300', tAdm);
          assert.equal(pickerRes.statusCode, 200);
          assert.ok(pickerRes.json().data.some((x: { id: string; code: string }) => x.id === tgt2L2 && x.code === 'G300'));

          const relink2 = await req('POST', `/api/cartela/${cartId}/lifecycle/correct`, tAdm, {
            reason: 'ربط بعقدة شجرة بلا مخزون',
            item: tgt2L2,
          });
          assert.equal(relink2.statusCode, 200, relink2.body);
          const colors2 = (await req('GET', `/api/cartela/${cartId}/colors`, tAdm)).json().data as Array<{
            id: string;
            color_code: string;
            barcode_code: string;
          }>;
          assert.deepEqual(
            colors2.map((x) => [x.color_code, x.barcode_code]),
            [
              ['G8', '0500-G8'],
              ['V1', '0500-V1-3'],
            ],
          );
          // Both previous V1 barcodes stay archived.
          assert.equal((await req('GET', '/api/cartela/lookup?scan=0500-V1', tAdm)).json().data.lifecycle, 'cancelled');
          assert.equal((await req('GET', '/api/cartela/lookup?scan=0500-V1-2', tAdm)).json().data.lifecycle, 'cancelled');

          // === Note 3: verify historical custody identity across ALL open & settled loans after TWO relinks ===
          const gammaG8Id = colors2.find((c) => c.color_code === 'G8')!.id;
          const gammaKc = (
            await req('POST', '/api/cartela-custody/copies/generate', tAdm, {
              cartelaId: cartId,
              colorId: gammaG8Id,
              count: 1,
            })
          ).json().data.barcodes[0] as string;
          assert.equal(
            (
              await req('POST', '/api/cartela-custody/vouchers', tAdm, {
                customerId: custId,
                deliveryDate: '2026-12-23',
                lines: [{ barcode: gammaKc, quantity: 1 }],
              })
            ).statusCode,
            201,
          );

          const stmtRows = (await req('GET', `/api/cartela-custody/customers/${custId}/statement`, tAdm)).json().data
            .rows as Array<{
            voucherId: string;
            barcode: string;
            cartelaTitle: string;
            artCode: string;
            colorCode: string | null;
            colorName: string | null;
            returnedOn: string | null;
          }>;
          const byBc = (bc: string) => stmtRows.find((r) => r.barcode === bc)!;
          const byVoucher = (vid: string) => stmtRows.find((r) => r.voucherId === vid)!;
          const vOld9Id = vOld9.json().data.voucherId as string;
          const vBetaPoolId = vBetaPool.json().data.voucherId as string;
          // Settled pre-310 backfilled ALPHA loans
          assert.deepEqual(
            [byBc('0500-V2').cartelaTitle, byBc('0500-V2').artCode, byBc('0500-V2').colorCode, byBc('0500-V2').colorName],
            ['ALPHA', 'A100', 'V2', 'ازرق قديم'],
          );
          assert.deepEqual(
            [byBc('0500-OLD9').cartelaTitle, byBc('0500-OLD9').artCode, byBc('0500-OLD9').colorCode, byBc('0500-OLD9').colorName],
            ['ALPHA', 'A100', 'OLD9', 'رمادي قديم'],
          );
          // Settled archived KC copy from ALPHA
          assert.deepEqual(
            [byBc(kcOpen).cartelaTitle, byBc(kcOpen).artCode, byBc(kcOpen).colorCode, byBc(kcOpen).colorName],
            ['ALPHA', 'A100', 'V1', 'احمر قديم'],
          );
          // Settled ALPHA pool voucher (vPoolId) AND still-open ALPHA pool voucher (vOld9Id) AND reused BETA pool voucher (vBetaPoolId)
          // each keep their own independent frozen identity even if the same general KC copy was reused after return!
          assert.deepEqual(
            [byVoucher(vPoolId).cartelaTitle, byVoucher(vPoolId).artCode, byVoucher(vPoolId).returnedOn],
            ['ALPHA', 'A100', '2026-12-21'],
          );
          assert.deepEqual(
            [byVoucher(vOld9Id).cartelaTitle, byVoucher(vOld9Id).artCode, byVoucher(vOld9Id).returnedOn],
            ['ALPHA', 'A100', null],
          );
          assert.deepEqual(
            [byVoucher(vBetaPoolId).cartelaTitle, byVoucher(vBetaPoolId).artCode, byVoucher(vBetaPoolId).returnedOn],
            ['BETA', 'B200', null],
          );
          // Still-open BETA color KC loan (must NOT flip to GAMMA!)
          assert.deepEqual(
            [byBc(betaKcOpen).cartelaTitle, byBc(betaKcOpen).artCode, byBc(betaKcOpen).colorCode, byBc(betaKcOpen).colorName, byBc(betaKcOpen).returnedOn],
            ['BETA', 'B200', 'V1', 'احمر جديد', null],
          );
          // New GAMMA loan reflects GAMMA / G300 / G8
          assert.deepEqual(
            [byBc(gammaKc).cartelaTitle, byBc(gammaKc).artCode, byBc(gammaKc).colorCode, byBc(gammaKc).colorName],
            ['GAMMA', 'G300', 'G8', 'كحلي جاما'],
          );
          // Voucher detail endpoint and historical search also return frozen ALPHA / A100 identity.
          const vPoolDetail = (await req('GET', `/api/cartela-custody/vouchers/${vPoolId}`, tAdm)).json().data.lines[0];
          assert.equal(vPoolDetail.cartelaTitle, 'ALPHA');
          assert.equal(vPoolDetail.artCode, 'A100');
          const vKcDetail = (await req('GET', `/api/cartela-custody/vouchers/${vKcOpenId}`, tAdm)).json().data.lines[0];
          assert.equal(vKcDetail.cartelaTitle, 'ALPHA');
          assert.equal(vKcDetail.artCode, 'A100');
          assert.equal(vKcDetail.colorCode, 'V1');
          const alphaSearchRows = (await req('GET', '/api/cartela-custody/rows?search=ALPHA', tAdm)).json().data;
          assert.ok(alphaSearchRows.some((r: { barcode: string }) => r.barcode === poolCopyBarcode));
          assert.ok(alphaSearchRows.some((r: { barcode: string }) => r.barcode === '0500-OLD9'));
          assert.ok((await req('GET', '/api/cartela-custody/rows?search=A100', tAdm)).json().data.length >= 4);

          // === DUPLICATE PRIMARY CARTELA GUARD (active & paused block, cancelled allows) ===
          const dupSrc = (
            await req('POST', '/api/cartela/generate', tAdm, {
              title: 'ALPHA',
              artCode: 'ALPHA',
              designNo: 'A100',
              serialNo: '0501',
              fabricItemId: srcItem,
            })
          ).json().data;
          const dupBlk1 = await req('POST', `/api/cartela/${dupSrc.id}/lifecycle/correct`, tAdm, {
            reason: 'محاولة تكرار فعالة',
            item: tgt1Item,
          });
          assert.equal(dupBlk1.statusCode, 200, dupBlk1.body); // tgt1Item is now free after cartId moved to GAMMA!

          const dupSrc2 = (
            await req('POST', '/api/cartela/generate', tAdm, {
              title: 'DUP2',
              artCode: 'DUP2',
              designNo: 'D200',
              serialNo: '0502',
            })
          ).json().data;
          const dupBlkActive = await req('POST', `/api/cartela/${dupSrc2.id}/lifecycle/correct`, tAdm, {
            reason: 'تكرار مع 0501',
            item: tgt1Item,
          });
          assert.equal(dupBlkActive.statusCode, 409);
          assert.equal(dupBlkActive.json().code, 'CARTELA_DUPLICATE');
          assert.match(dupBlkActive.json().message, /0501/);

          assert.equal(
            (await req('POST', `/api/cartela/${dupSrc.id}/lifecycle/pause`, tAdm, { reason: 'إيقاف مؤقت' })).statusCode,
            200,
          );
          const dupBlkPaused = await req('POST', `/api/cartela/${dupSrc2.id}/lifecycle/correct`, tAdm, {
            reason: 'تكرار مع موقوفة',
            item: tgt1Item,
          });
          assert.equal(dupBlkPaused.statusCode, 409);
          assert.equal(dupBlkPaused.json().code, 'CARTELA_DUPLICATE');

          assert.equal(
            (await req('POST', `/api/cartela/${dupSrc.id}/lifecycle/restore`, tAdm, { reason: 'استعادة' })).statusCode,
            200,
          );
          assert.equal(
            (await req('POST', `/api/cartela/${dupSrc.id}/lifecycle/cancel`, tAdm, { reason: 'إلغاء' })).statusCode,
            200,
          );
          assert.equal(
            (await req('POST', `/api/cartela/${dupSrc2.id}/lifecycle/correct`, tAdm, {
              reason: 'مسموح بعد الإلغاء',
              item: tgt1Item,
            })).statusCode,
            200,
          );

          // === SINGLE-VARIANT CARTELA CONVERSION ===
          const svItem = (
            await pool.query<{ id: string }>(
              `INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage)
               VALUES ($1,'SV1','SV1','SINGLE_SRC','FINISHED') RETURNING id`,
              [co],
            )
          ).rows[0].id;
          const svColor = (
            await pool.query<{ id: string }>(
              `INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code) VALUES ($1,'ابيض','','W1') RETURNING id`,
              [co],
            )
          ).rows[0].id;
          const svVar = (
            await pool.query<{ id: string }>(
              `INSERT INTO fabric_item_variants(company_id,item_id,color_id,variant_code) VALUES ($1,$2,$3,'SV1-W1') RETURNING id`,
              [co, svItem, svColor],
            )
          ).rows[0].id;
          const svCart = (
            await req('POST', '/api/cartela/generate', tAdm, {
              title: 'SINGLE_SRC',
              artCode: 'SINGLE_SRC',
              designNo: 'SV1',
              serialNo: '0510',
              fabricItemId: svItem,
              fabricVariantId: svVar,
            })
          ).json().data;
          assert.equal(svCart.fabric_variant_id, svVar);
          // Relink svCart to a fresh variant-defined item (no tree L3 rows -> pulls from active variants!).
          const varOnlyItem = (
            await pool.query<{ id: string }>(
              `INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage)
               VALUES ($1,'VO1','VO1','VAR_ONLY','FINISHED') RETURNING id`,
              [co],
            )
          ).rows[0].id;
          const voFc1 = (
            await pool.query<{ id: string }>(
              `INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code) VALUES ($1,'اسود','','K1') RETURNING id`,
              [co],
            )
          ).rows[0].id;
          await pool.query(
            `INSERT INTO fabric_item_variants(company_id,item_id,color_id,variant_code) VALUES ($1,$2,$3,'VO1-K1')`,
            [co, varOnlyItem, voFc1],
          );
          const svRelink = await req('POST', `/api/cartela/${svCart.id}/lifecycle/correct`, tAdm, {
            reason: 'تحويل من لون مفرد إلى رئيسية',
            item: varOnlyItem,
          });
          assert.equal(svRelink.statusCode, 200, svRelink.body);
          const svAfter = (await req('GET', `/api/cartela/${svCart.id}`, tAdm)).json().data;
          assert.equal(svAfter.fabric_variant_id, null);
          assert.equal(svAfter.fabric_item_id, varOnlyItem);
          const svColors = (await req('GET', `/api/cartela/${svCart.id}/colors`, tAdm)).json().data;
          assert.equal(svColors.length, 1);
          assert.equal(svColors[0].color_code, 'K1');
          assert.equal(svColors[0].barcode_code, '0510-K1');

          // === BLOCKING GUARDS: replacement target & recovered token target/color ===
          const repSrc = (
            await req('POST', '/api/cartela/generate', tAdm, {
              title: 'REP_SRC',
              artCode: 'REP_SRC',
              designNo: 'R100',
              serialNo: '0520',
            })
          ).json().data;
          const repDst = (
            await req('POST', '/api/cartela/generate', tAdm, {
              title: 'REP_DST',
              artCode: 'REP_DST',
              designNo: 'R200',
              serialNo: '0521',
            })
          ).json().data;
          assert.equal((await req('POST', `/api/cartela/${repSrc.id}/colors`, tAdm, { colorCode: 'K1', nameAr: 'اسود' })).statusCode, 201);
          assert.equal((await req('POST', `/api/cartela/${repDst.id}/colors`, tAdm, { colorCode: 'K1', nameAr: 'اسود' })).statusCode, 201);
          assert.equal(
            (await req('POST', `/api/cartela/${repSrc.id}/lifecycle/substitute`, tAdm, { reason: 'استبدال', serial: '0521' }))
              .statusCode,
            200,
          );
          const blkRepTarget = await req('POST', `/api/cartela/${repDst.id}/lifecycle/correct`, tAdm, {
            reason: 'ممنوع بديل',
            item: srcItem,
          });
          assert.equal(blkRepTarget.statusCode, 409);
          assert.match(blkRepTarget.json().message, /بديلاً للكارتيلة السابقة/);

          const recDst = (
            await req('POST', '/api/cartela/generate', tAdm, {
              title: 'REC_DST',
              artCode: 'REC_DST',
              designNo: 'RC1',
              serialNo: '0530',
            })
          ).json().data;
          const recColor = (
            await req('POST', `/api/cartela/${recDst.id}/colors`, tAdm, { colorCode: 'K1', nameAr: 'اسود' })
          ).json().data;
          assert.equal(
            (await req('POST', '/api/cartela/recovered-identities', tAdm, { operation: 'reserve', token: '0499', evidence: 'ev' }))
              .statusCode,
            200,
          );
          assert.equal(
            (await req('POST', '/api/cartela/recovered-identities', tAdm, { operation: 'reserve', token: '0499-K1', evidence: 'ev' }))
              .statusCode,
            200,
          );
          assert.equal(
            (
              await req('POST', '/api/cartela/recovered-identities', tAdm, {
                operation: 'approve',
                token: '0499',
                targetId: recDst.id,
                reason: 'مطابقة',
              })
            ).statusCode,
            200,
          );
          assert.equal(
            (
              await req('POST', '/api/cartela/recovered-identities', tAdm, {
                operation: 'approve',
                token: '0499-K1',
                targetId: recDst.id,
                colorId: recColor.id,
                reason: 'مطابقة لون',
              })
            ).statusCode,
            200,
          );
          const blkRecTarget = await req('POST', `/api/cartela/${recDst.id}/lifecycle/correct`, tAdm, {
            reason: 'ممنوع مسترد',
            item: srcItem,
          });
          assert.equal(blkRecTarget.statusCode, 409);
          assert.match(blkRecTarget.json().message, /هوية تاريخية مستردة/);

          // Audit log verification on cartId.
          const hist = (await req('GET', `/api/cartela/${cartId}/lifecycle/history`, tAdm)).json().data as Array<{
            action: string;
            user_id: string;
            details: {
              reason?: string;
              previousLink?: { art_code: string; design_no: string };
              newLink?: { art_code: string; design_no: string };
              archivedColors?: Array<{ barcode_code: string }>;
              addedColors?: Array<{ barcode_code: string }>;
            };
          }>;
          const correctEvents = hist.filter((e) => e.action === 'correct');
          assert.equal(correctEvents.length, 2);
          const firstEvt = correctEvents.find((e) => e.details.newLink?.design_no === 'B200')!;
          assert.equal(firstEvt.user_id, admId);
          assert.equal(firstEvt.details.reason, 'تصحيح ربط إلى بيتا ب200');
          assert.equal(firstEvt.details.previousLink?.design_no, 'A100');
          assert.deepEqual(
            firstEvt.details.archivedColors?.map((c) => c.barcode_code).sort(),
            ['0500-OLD9', '0500-V1', '0500-V2'],
          );
          assert.deepEqual(
            firstEvt.details.addedColors?.map((c) => c.barcode_code).sort(),
            ['0500-N10', '0500-N3', '0500-N4', '0500-N5', '0500-V1-2'],
          );

          // Grant viewer p:cartela.correct only (without history) to verify custom permission scoping.
          await pool.query("UPDATE users SET perm_mode='CUSTOM' WHERE id=$1 AND company_id=$2", [viewerId, co]);
          await pool.query(
            "INSERT INTO user_permission_grants(user_id,company_id,permission_code) VALUES ($1,$2,'p:cartela.correct')",
            [viewerId, co],
          );
          const tCustom = makeToken(co, viewerId, `vw_${b.code}`, 'viewer', ['p:cartela.correct'], true);
          assert.equal(
            (await req('GET', `/api/cartela/${cartId}/lifecycle/history`, tCustom)).statusCode,
            403,
          );
          assert.equal((await req('GET', '/api/cartela/lifecycle/items?q=B200', tCustom)).statusCode, 200);
          void ALL_CARTELA_GRANTS;
        }

        // Cross-branch isolation: EG cartela cannot be relinked to TR or SY item!
        const egAdm = (
          await pool.query<{ id: string }>(`SELECT id FROM users WHERE company_id=$1 AND role='admin'`, [branches[0].co])
        ).rows[0].id;
        const tEg = makeToken(branches[0].co, egAdm, 'adm_EG', 'admin');
        const egCart = (
          await req('POST', '/api/cartela/generate', tEg, {
            title: 'ISO_EG',
            artCode: 'ISO_EG',
            designNo: 'IE1',
            serialNo: '0600',
          })
        ).json().data;
        assert.equal(
          (
            await req('POST', `/api/cartela/${egCart.id}/lifecycle/correct`, tEg, {
              reason: 'عبر الفروع',
              item: branchItems['TR'],
            })
          ).statusCode,
          409,
        );
        assert.equal(
          (
            await req('POST', `/api/cartela/${egCart.id}/lifecycle/correct`, tEg, {
              reason: 'عبر الفروع',
              item: branchItems['SY'],
            })
          ).statusCode,
          409,
        );
      } finally {
        await app.close();
      }
    } finally {
      setPoolOverrideForTests(null);
      await pool.query('DROP SCHEMA ' + schema + ' CASCADE');
      await pool.end();
    }
  },
);
