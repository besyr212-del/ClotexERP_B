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
  'N-0241 followups: leading-zero parity, custody return priority, replaced operational cycle, bulk/import-audit/undo compatibility, admin-only recovery (EG/TR/SY)',
  { skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1' },
  async () => {
    const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL!);
    assert.equal(url.port, '55483');
    assert.ok(['localhost', '127.0.0.1'].includes(url.hostname));
    const schema = 'n241f_' + randomUUID().replaceAll('-', '');
    const pool = new pg.Pool({
      connectionString: url.href,
      options: '-c search_path=' + schema + ',public',
    });
    await pool.query('CREATE SCHEMA ' + schema);
    setPoolOverrideForTests(pool);

    try {
      const dir = new URL('../db/migrations/', import.meta.url);
      const branches = [
        { code: 'EG', currency: 'EGP', co: randomUUID() },
        { code: 'TR', currency: 'TRY', co: randomUUID() },
        { code: 'SY', currency: 'SYP', co: randomUUID() },
      ];
      const legacyMeta: Record<string, { itemId: string; l1: string; l2: string; fc: string; colA: string; colB: string }> = {};

      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const files = (await readdir(dir))
          .filter((f) => f.endsWith('.sql') && !/^(306|307)_/.test(f))
          .sort();
        for (const file of files) {
          const sql = await readFile(new URL(file, dir), 'utf8');
          if (file.startsWith('309_')) {
            // Seed pre-309 colliding color barcodes '0190-V1' and '190-V1' in all 3 branches.
            for (const b of branches) {
              await client.query(
                'INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,$2,$3,true,$4)',
                [b.co, b.code, `فرع ${b.code}`, b.currency],
              );
              const fc = (
                await client.query(
                  "INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES ($1,'أزرق','','V1',true) RETURNING id",
                  [b.co],
                )
              ).rows[0].id as string;
              const itemId = (
                await client.query(
                  "INSERT INTO fabric_items(company_id,internal_code,supplier_code,design_no,name,fabric_stage,is_active) VALUES ($1,'LEG-190','LEG-190','D190','قماش تاريخي','FINISHED',true) RETURNING id",
                  [b.co],
                )
              ).rows[0].id as string;
              const l1 = (
                await client.query(
                  "INSERT INTO cartela_labels(company_id,serial_no,title,art_code,design_no,fabric_item_id,barcode_code) VALUES ($1,'0190','تاريخي 0190','قماش تاريخي','D190',$2,'CB-0190') RETURNING id",
                  [b.co, itemId],
                )
              ).rows[0].id as string;
              const l2 = (
                await client.query(
                  "INSERT INTO cartela_labels(company_id,serial_no,title,art_code,design_no,fabric_item_id,barcode_code) VALUES ($1,'190','تاريخي 190','قماش تاريخي 2','D191',NULL,'CB-190') RETURNING id",
                  [b.co],
                )
              ).rows[0].id as string;
              const colA = (
                await client.query(
                  "INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,color_code,barcode_code,name_ar,fabric_color_id) VALUES ($1,$2,1,'V1','0190-V1','أزرق',$3) RETURNING id",
                  [b.co, l1, fc],
                )
              ).rows[0].id as string;
              const colB = (
                await client.query(
                  "INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,color_code,barcode_code,name_ar,fabric_color_id) VALUES ($1,$2,1,'V1','190-V1','أزرق',$3) RETURNING id",
                  [b.co, l2, fc],
                )
              ).rows[0].id as string;
              // Second color on l1 to distinguish color_count in ambiguous candidate cards
              await client.query(
                "INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,color_code,barcode_code,name_ar,fabric_color_id) VALUES ($1,$2,2,'V2','0190-V2','أحمر',$3)",
                [b.co, l1, fc],
              );
              legacyMeta[b.code] = { itemId, l1, l2, fc, colA, colB };
            }
          }
          await client.query(sql);
        }
        for (const cur of ['USD', 'EGP', 'TRY', 'SYP']) {
          await client.query(
            "INSERT INTO currencies(code,name,symbol,is_active) VALUES ($1,$1,$1,true) ON CONFLICT (code) DO NOTHING",
            [cur],
          );
        }
        await client.query('COMMIT');
      } finally {
        client.release();
      }

      const { buildApp } = await import('../app.js');
      const app = await buildApp();

      try {
        for (const b of branches) {
          const co = b.co;
          const admId = randomUUID();
          const mgrId = randomUUID();
          const customId = randomUUID();
          const viewerId = randomUUID();
          const whId = randomUUID();
          const custA = randomUUID();
          const custB = randomUUID();

          await pool.query(
            `INSERT INTO users(id,company_id,username,password_hash,role,perm_mode,is_active,full_name) VALUES
              ($1,$5,$6,'x','admin','ROLE',true,'مدير فرع'),
              ($2,$5,$7,'x','manager','ROLE',true,'مدير عام'),
              ($3,$5,$8,'x','viewer','CUSTOM',true,'مخصص كل الصلاحيات'),
              ($4,$5,$9,'x','viewer','ROLE',true,'مشاهد')`,
            [
              admId,
              mgrId,
              customId,
              viewerId,
              co,
              `adm_${b.code}`,
              `mgr_${b.code}`,
              `cst_${b.code}`,
              `vw_${b.code}`,
            ],
          );
          for (const code of ALL_CARTELA_GRANTS) {
            await pool.query(
              'INSERT INTO user_permission_grants(user_id,company_id,permission_code) VALUES ($1,$2,$3)',
              [customId, co, code],
            );
          }
          await pool.query(
            "INSERT INTO warehouses(id,company_id,code,name,fabric_stage) VALUES ($1,$2,'W1','مستودع رئيسي','FINISHED')",
            [whId, co],
          );
          await pool.query(
            `INSERT INTO customers(id,company_id,code,name) VALUES
              ($1,$3,'C1','عميل أ'),
              ($2,$3,'C2','عميل ب')`,
            [custA, custB, co],
          );
          await setCompanyActivationStatus(pool as never, co, {
            planCode: 'T',
            activatedAt: new Date().toISOString(),
            keySuffix: 'T',
          } as never);

          const makeTok = (
            sub: string,
            role: 'admin' | 'manager' | 'viewer',
            permissions: string[] = [],
            customPerms = false,
            matrix?: string[],
          ) =>
            signAuthToken({
              sub,
              companyId: co,
              username: role + '_' + b.code,
              role,
              permissions,
              customPerms,
              matrix,
              isPlatformAdmin: false,
            } as never);

          const tAdm = makeTok(admId, 'admin', [
            'inventory.view',
            'inventory.manage',
            'customers.manage',
            'sales.invoices',
            'sales.orders',
          ]);
          const tMgr = makeTok(mgrId, 'manager', ['inventory.view', 'inventory.manage', 'customers.manage']);
          const tCustom = makeTok(customId, 'viewer', ['inventory.view'], true, ALL_CARTELA_GRANTS);
          const tViewer = makeTok(viewerId, 'viewer', ['inventory.view']);

          const req = async (
            method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
            path: string,
            payload?: Record<string, unknown>,
            token = tAdm,
          ) =>
            app.inject({
              method,
              url: path,
              headers: { authorization: 'Bearer ' + token },
              payload: payload as never,
            });

          const q = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows;

          // ── 1) Leading-zero collision on pre-309 color barcodes ('0190-V1' vs '190-V1') ──
          const rawLegacyRows = await q(
            'SELECT id, barcode_code FROM cartela_label_colors WHERE company_id=$1 AND id = ANY($2::uuid[]) ORDER BY barcode_code',
            [co, [legacyMeta[b.code].colA, legacyMeta[b.code].colB]],
          );
          assert.deepEqual(
            rawLegacyRows.map((r) => r.barcode_code),
            ['0190-V1', '190-V1'],
            `${b.code}: printed barcodes must remain unchanged after 309`,
          );
          const legacyOwners = await q(
            "SELECT owner_id FROM cartela_legacy_owners WHERE company_id=$1 AND token='190-V1'",
            [co],
          );
          assert.equal(legacyOwners.length, 2, `${b.code}: both legacy owners recorded for 190-V1`);

          for (const probe of ['0190-V1', '190-V1', '٠١٩٠-v1']) {
            const byScan = await req('GET', `/api/cartela/lookup?scan=${encodeURIComponent(probe)}`);
            assert.equal(byScan.statusCode, 409, `${b.code} scan=${probe}: ${byScan.body}`);
            assert.equal(byScan.json().code, 'CARTELA_AMBIGUOUS');
            const matches = byScan.json().data as any[];
            assert.equal(matches.length, 2);
            const m1 = matches.find((m) => m.id === legacyMeta[b.code].l1);
            const m2 = matches.find((m) => m.id === legacyMeta[b.code].l2);
            assert.ok(m1 && m2);
            assert.equal(m1.color_count, 2);
            assert.equal(m1.lifecycle, 'active');
            assert.equal(m1.linked, true);
            assert.equal(m1.linked_item_name, 'قماش تاريخي');
            assert.equal(m1.linked_item_code, 'LEG-190');
            assert.equal(m1.linked_item_stage, 'FINISHED');
            assert.ok(m1.created_at);
            assert.equal(m2.color_count, 1);
            assert.equal(m2.linked, false);

            const byBarcode = await req('GET', `/api/cartela/lookup?barcode=${encodeURIComponent(probe)}`);
            assert.equal(byBarcode.statusCode, 409);
            assert.equal(byBarcode.json().code, 'CARTELA_AMBIGUOUS');
          }

          // ── 2) Recovery RBAC (strictly branch admin only) + leading-zero recovery parity ──
          const reservePayload = (token: string) => ({
            operation: 'reserve',
            token,
            evidence: 'backup-check',
          });
          assert.equal((await req('POST', '/api/cartela/recovered-identities', reservePayload('0147'), tViewer)).statusCode, 403);
          assert.equal((await req('POST', '/api/cartela/recovered-identities', reservePayload('0147'), tMgr)).statusCode, 403);
          assert.equal((await req('POST', '/api/cartela/recovered-identities', reservePayload('0147'), tCustom)).statusCode, 403);
          assert.equal((await req('POST', '/api/cartela/recovered-identities', reservePayload('0147'), tAdm)).statusCode, 200);
          assert.equal((await req('POST', '/api/cartela/recovered-identities', reservePayload('0147-V1'), tAdm)).statusCode, 200);
          assert.equal((await req('POST', '/api/cartela/recovered-identities', reservePayload('147-V1'), tAdm)).statusCode, 409);

          for (const probe of ['0147', '147', '0147-V1', '147-V1', '٠١٤٧-v1']) {
            const res = await req('GET', `/api/cartela/lookup?scan=${encodeURIComponent(probe)}`);
            assert.equal(res.statusCode, 409, `${b.code} reserved ${probe}`);
            assert.equal(res.json().code, 'CARTELA_RESERVED');
          }
          // Create target 0173 and approve recovered 0147 -> 0173 & 0147-V1 -> 0173-V1
          const c0173 = (
            await req('POST', '/api/cartela', {
              title: 'مستبدلة 0173',
              artCode: 'ART-173',
              designNo: 'D173',
              serialNo: '0173',
            })
          ).json().data;
          const col0173V1 = (
            await req('POST', `/api/cartela/${c0173.id}/colors`, { colorCode: 'V1', nameAr: 'أزرق' })
          ).json().data;
          const col0173Num = (
            await req('POST', `/api/cartela/${c0173.id}/colors`, { colorCode: '01', nameAr: 'أحمر' })
          ).json().data;
          assert.equal(
            (
              await req('POST', '/api/cartela/recovered-identities', {
                operation: 'approve',
                token: '0147',
                targetId: c0173.id,
                reason: 'test match',
              })
            ).statusCode,
            200,
          );
          assert.equal(
            (
              await req('POST', '/api/cartela/recovered-identities', {
                operation: 'approve',
                token: '0147-V1',
                targetId: c0173.id,
                colorId: col0173V1.id,
                reason: 'test color match',
              })
            ).statusCode,
            200,
          );
          // Also verify numeric suffix 0173-01 vs 173-01 (prefix leading zero stripped, suffix preserved!)
          for (const qStr of [
            'scan=0147',
            'scan=147',
            'serialNo=147',
            'barcode=0147',
            'barcode=147',
          ]) {
            const r = await req('GET', `/api/cartela/lookup?${qStr}`);
            assert.equal(r.statusCode, 200, `${b.code} ${qStr}: ${r.body}`);
            assert.equal(r.json().data.id, c0173.id);
            assert.equal(r.json().data.original_serial, '0147');
            assert.equal(r.json().data.original_lifecycle, 'historical');
          }
          for (const qStr of [
            'scan=0147-V1',
            'scan=147-V1',
            `scan=${encodeURIComponent('٠١٤٧-v1')}`,
            'barcode=147-V1',
            'colorCode=V1&serialNo=147',
          ]) {
            const r = await req('GET', `/api/cartela/lookup?${qStr}`);
            assert.equal(r.statusCode, 200, `${b.code} ${qStr}: ${r.body}`);
            assert.equal(r.json().data.id, c0173.id);
            assert.equal(r.json().data.color.id, col0173V1.id);
            assert.equal(r.json().data.original_serial, '0147');
            assert.equal(r.json().data.recovered_token, qStr.startsWith('colorCode=') ? '0147' : '0147-V1');
            assert.equal(r.json().data.original_lifecycle, 'historical');
          }
          for (const qStr of ['scan=0173-01', 'scan=173-01', 'barcode=173-01']) {
            const r = await req('GET', `/api/cartela/lookup?${qStr}`);
            assert.equal(r.statusCode, 200, `${b.code} ${qStr}: ${r.body}`);
            assert.equal(r.json().data.color.id, col0173Num.id);
          }
          const idxByBarcode = await req('GET', '/api/cartela/colors-index?barcode=173-V1');
          assert.equal(idxByBarcode.statusCode, 200);
          assert.equal(idxByBarcode.json().data[0].id, col0173V1.id);
          const idxBySearch = await req('GET', '/api/cartela/colors-index?search=173-01');
          assert.equal(idxBySearch.statusCode, 200);
          assert.equal(idxBySearch.json().data[0].id, col0173Num.id);

          // ── 3) Custody return priority & safety (single-copy AND pool mode) ──
          // Single-copy mode: 0148 -> 0174
          const sOrig = (await req('POST', '/api/cartela', { title: 'أصل 0148', artCode: 'A148', designNo: 'D1', serialNo: '0148' })).json().data;
          await req('POST', `/api/cartela/${sOrig.id}/colors`, { colorCode: 'V1', nameAr: 'أزرق' });
          const sRepl = (await req('POST', '/api/cartela', { title: 'بديل 0174', artCode: 'A174', designNo: 'D1', serialNo: '0174' })).json().data;
          await req('POST', `/api/cartela/${sRepl.id}/colors`, { colorCode: 'V1', nameAr: 'أزرق' });

          // Deliver original 0148-V1 to custA before substitution
          const v1 = await req('POST', '/api/cartela-custody/vouchers', {
            customerId: custA,
            lines: [{ barcode: '0148-V1' }],
          });
          assert.equal(v1.statusCode, 201, v1.body);
          const origLineId = v1.json().data.lines[0].lineId as string;

          // Substitute 0148 -> 0174
          assert.equal(
            (await req('POST', `/api/cartela/${sOrig.id}/lifecycle/substitute`, { reason: 'استبدال', serial: '0174' })).statusCode,
            200,
          );

          // Deliver replacement 0174-V1 to BOTH custA and custB (pool on 0174? No, use another copy barcode? In single-copy mode 0174-V1 can only be held by one customer at a time!)
          const v2 = await req('POST', '/api/cartela-custody/vouchers', {
            customerId: custA,
            lines: [{ barcode: '0174-V1' }],
          });
          assert.equal(v2.statusCode, 201, v2.body);
          const replLineId = v2.json().data.lines[0].lineId as string;

          // Returning ['0148-V1', '148-V1'] in one batch settles original ONCE, leaving 0174-V1 open!
          const retBatch = await req('POST', '/api/cartela-custody/returns', {
            customerId: custA,
            barcodes: ['0148-V1', '148-V1'],
          });
          assert.equal(retBatch.statusCode, 200, retBatch.body);
          assert.equal(retBatch.json().data.returned.length, 1);
          assert.equal(retBatch.json().data.returned[0].lineId, origLineId);
          assert.equal((await q('SELECT returned_on FROM cartela_custody_lines WHERE id=$1', [replLineId]))[0].returned_on, null);

          // Repeating return with 0148-V1 / 148-V1 rejects 409 and never touches 0174-V1
          for (const bad of ['0148-V1', '148-V1']) {
            const retry = await req('POST', '/api/cartela-custody/returns', { customerId: custA, barcodes: [bad] });
            assert.equal(retry.statusCode, 409, `${b.code} repeat ${bad}: ${retry.body}`);
          }
          assert.equal((await q('SELECT returned_on FROM cartela_custody_lines WHERE id=$1', [replLineId]))[0].returned_on, null);

          // Customer B holds ONLY 0173-V1 (replacement target of recovered 0147-V1)
          const vB = await req('POST', '/api/cartela-custody/vouchers', { customerId: custB, lines: [{ barcode: '0173-V1' }] });
          assert.equal(vB.statusCode, 201, vB.body);
          const custBLineId = vB.json().data.lines[0].lineId as string;
          for (const bad of ['0147', '147', '0147-V1', '147-V1']) {
            const r = await req('POST', '/api/cartela-custody/returns', { customerId: custB, barcodes: [bad] });
            assert.equal(r.statusCode, 409, `${b.code} recovered return ${bad}: ${r.body}`);
          }
          assert.equal((await q('SELECT returned_on FROM cartela_custody_lines WHERE id=$1', [custBLineId]))[0].returned_on, null);

          // Customer B tries returning 0174-V1? Also test customer A with ONLY 0174-V1 returning 0148/148:
          const retOrigSerial = await req('POST', '/api/cartela-custody/returns', { customerId: custA, barcodes: ['148'] });
          assert.equal(retOrigSerial.statusCode, 409, retOrigSerial.body);
          assert.equal((await q('SELECT returned_on FROM cartela_custody_lines WHERE id=$1', [replLineId]))[0].returned_on, null);

          // Pool mode custody return priority: 0150 -> 0151
          const pOrig = (await req('POST', '/api/cartela', { title: 'مخزون 0150', artCode: 'P150', designNo: 'D2', serialNo: '0150' })).json().data;
          await req('POST', `/api/cartela/${pOrig.id}/colors`, { colorCode: 'V1', nameAr: 'أزرق' });
          const pRepl = (await req('POST', '/api/cartela', { title: 'مخزون 0151', artCode: 'P151', designNo: 'D2', serialNo: '0151' })).json().data;
          await req('POST', `/api/cartela/${pRepl.id}/colors`, { colorCode: 'V1', nameAr: 'أزرق' });
          await q('INSERT INTO cartela_stock_levels(company_id,cartela_label_id,quantity) VALUES ($1,$2,5),($1,$3,5)', [co, pOrig.id, pRepl.id]);
          const pv1 = await req('POST', '/api/cartela-custody/vouchers', { customerId: custA, lines: [{ barcode: '0150-V1' }] });
          assert.equal(pv1.statusCode, 201, pv1.body);
          const pOrigLine = pv1.json().data.lines[0].lineId as string;
          assert.equal(
            (await req('POST', `/api/cartela/${pOrig.id}/lifecycle/substitute`, { reason: 'استبدال', serial: '0151' })).statusCode,
            200,
          );
          const pv2 = await req('POST', '/api/cartela-custody/vouchers', { customerId: custA, lines: [{ barcode: '0151-V1' }] });
          assert.equal(pv2.statusCode, 201, pv2.body);
          const pReplLine = pv2.json().data.lines[0].lineId as string;

          const pRet = await req('POST', '/api/cartela-custody/returns', { customerId: custA, barcodes: ['150-V1'] });
          assert.equal(pRet.statusCode, 200, pRet.body);
          assert.equal(pRet.json().data.returned[0].lineId, pOrigLine);
          assert.equal((await q('SELECT returned_on FROM cartela_custody_lines WHERE id=$1', [pReplLine]))[0].returned_on, null);
          const pRetAgain = await req('POST', '/api/cartela-custody/returns', { customerId: custA, barcodes: ['150-V1'] });
          assert.equal(pRetAgain.statusCode, 409, pRetAgain.body);
          assert.equal((await q('SELECT returned_on FROM cartela_custody_lines WHERE id=$1', [pReplLine]))[0].returned_on, null);

          // ── 4) Full operational cycle for replaced cartela: scan -> rolls -> order -> sales invoice + confirm ──
          const itemMain = (
            await q(
              "INSERT INTO fabric_items(company_id,internal_code,supplier_code,design_no,name,fabric_stage,is_active) VALUES ($1,'OP-247','OP-247','D247','كريب عملي','FINISHED',true) RETURNING id",
              [co],
            )
          )[0].id as string;
          const itemSibling = (
            await q(
              "INSERT INTO fabric_items(company_id,internal_code,supplier_code,design_no,name,fabric_stage,is_active) VALUES ($1,'SIB-999','SIB-999','D999','ساتان شقيق','FINISHED',true) RETURNING id",
              [co],
            )
          )[0].id as string;
          const sharedBlue = (
            await q(
              "INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES ($1,'أزرق بحري','','V1',true) RETURNING id",
              [co],
            )
          )[0].id as string;
          const otherGreen = (
            await q(
              "INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES ($1,'أخضر زمردي','','V2',true) RETURNING id",
              [co],
            )
          )[0].id as string;
          const varMainBlue = (
            await q(
              "INSERT INTO fabric_item_variants(company_id,item_id,color_id,variant_code,is_active) VALUES ($1,$2,$3,'OP-247-V1',true) RETURNING id",
              [co, itemMain, sharedBlue],
            )
          )[0].id as string;
          await q(
            "INSERT INTO fabric_item_variants(company_id,item_id,color_id,variant_code,is_active) VALUES ($1,$2,$3,'OP-247-V2',true),($1,$4,$5,'SIB-999-V1',true)",
            [co, itemMain, otherGreen, itemSibling, sharedBlue],
          );
          const batchId = (
            await q("INSERT INTO purchase_import_batches(company_id,file_name,status) VALUES ($1,'imp.xls','CONFIRMED') RETURNING id", [co])
          )[0].id as string;
          const rollSell = (
            await q(
              `INSERT INTO fabric_rolls(company_id,barcode,roll_no,lot_no,item_id,color_id,warehouse_id,length_m,entry_basis,status,unit_cost,currency_code,import_batch_id)
               VALUES ($1,$2,'R1','L1',$3,$4,$5,100,'LENGTH','AVAILABLE',5,$6,$7) RETURNING id`,
              [co, `BC-SELL-${b.code}`, itemMain, sharedBlue, whId, b.currency, batchId],
            )
          )[0].id as string;
          const rollGreen = (
            await q(
              `INSERT INTO fabric_rolls(company_id,barcode,roll_no,lot_no,item_id,color_id,warehouse_id,length_m,entry_basis,status,unit_cost,currency_code)
               VALUES ($1,$2,'R2','L1',$3,$4,$5,50,'LENGTH','AVAILABLE',5,$6) RETURNING id`,
              [co, `BC-GRN-${b.code}`, itemMain, otherGreen, whId, b.currency],
            )
          )[0].id as string;
          const rollSibling = (
            await q(
              `INSERT INTO fabric_rolls(company_id,barcode,roll_no,lot_no,item_id,color_id,warehouse_id,length_m,entry_basis,status,unit_cost,currency_code)
               VALUES ($1,$2,'R3','L1',$3,$4,$5,75,'LENGTH','AVAILABLE',5,$6) RETURNING id`,
              [co, `BC-SIB-${b.code}`, itemSibling, sharedBlue, whId, b.currency],
            )
          )[0].id as string;
          await q(
            `INSERT INTO purchase_import_rows(company_id,batch_id,row_no,raw_data,normalized_data,status,created_roll_id)
             VALUES ($1,$2,1,$3::jsonb,$3::jsonb,'IMPORTED',$4)`,
            [co, batchId, JSON.stringify({ colorName: 'أزرق بحري', colorCode: 'V1', itemName: 'كريب عملي', itemCode: 'OP-247' }), rollSell],
          );

          // Category tree for itemMain
          const l1 = (await q("INSERT INTO fabric_categories(company_id,parent_id,code,name,fabric_stage,is_active) VALUES ($1,NULL,'OP','كريب عملي','FINISHED',true) RETURNING id", [co]))[0].id as string;
          const l2 = (await q("INSERT INTO fabric_categories(company_id,parent_id,code,name,fabric_stage,is_active) VALUES ($1,$2,'OP-247','D247','FINISHED',true) RETURNING id", [co, l1]))[0].id as string;
          const l3 = (await q("INSERT INTO fabric_categories(company_id,parent_id,code,name,fabric_stage,is_active) VALUES ($1,$2,'C-OP','ألوان','FINISHED',true) RETURNING id", [co, l2]))[0].id as string;
          await q("INSERT INTO fabric_categories(company_id,parent_id,code,name,fabric_stage,is_active) VALUES ($1,$2,'V1','أزرق بحري','FINISHED',true)", [co, l3]);

          // Create cancel+reissue cartela pair on a dedicated item (same commercialItemCode)
          const itemCancel = (
            await q(
              "INSERT INTO fabric_items(company_id,internal_code,supplier_code,design_no,name,fabric_stage,is_active) VALUES ($1,'OP-247C','OP-247C','OP-247C','كريب ملغي','FINISHED',true) RETURNING id",
              [co],
            )
          )[0].id as string;
          const cTempRes = await req('POST', '/api/cartela/generate', {
            title: 'كريب ملغي',
            artCode: 'كريب ملغي',
            designNo: 'OP-247C',
            serialNo: '0249',
            fabricItemId: itemCancel,
          });
          assert.equal(cTempRes.statusCode, 201, cTempRes.body);
          const cTemp = cTempRes.json().data;
          assert.equal(
            (await req('POST', `/api/cartela/${cTemp.id}/lifecycle/cancel`, { reason: 'خطأ مطبعي' })).statusCode,
            200,
          );
          const cReissue = await req('POST', '/api/cartela/generate', {
            title: 'كريب معاد',
            artCode: 'كريب ملغي',
            designNo: 'OP-247C',
            serialNo: '0250',
            fabricItemId: itemCancel,
          });
          assert.equal(cReissue.statusCode, 201, cReissue.body);
          assert.equal(cReissue.json().data.fabric_item_id, itemCancel);

          // Older cartela 0247 (external, sharedBlue) substituted by new tree-linked cartela 0273 (itemMain, OP-247)
          const c0247Res = await req('POST', '/api/cartela/generate', {
            title: 'كريب 0247',
            artCode: 'كريب قديم',
            designNo: 'OLD-247',
            serialNo: '0247',
          });
          assert.equal(c0247Res.statusCode, 201, c0247Res.body);
          const c0247 = c0247Res.json().data;
          await req('POST', `/api/cartela/${c0247.id}/colors`, {
            colorCode: 'V1',
            nameAr: 'أزرق بحري',
            fabricColorId: sharedBlue,
          });

          const c0273Res = await req('POST', '/api/cartela/generate', {
            title: 'كريب 0273',
            artCode: 'كريب عملي',
            designNo: 'OP-247',
            serialNo: '0273',
            fabricItemId: itemMain,
          });
          assert.equal(c0273Res.statusCode, 201, c0273Res.body);
          const c0273 = c0273Res.json().data;
          assert.equal(c0273.fabric_item_id, itemMain);
          const c0273Blue = (
            await req('POST', `/api/cartela/${c0273.id}/colors`, {
              colorCode: 'V1',
              nameAr: 'أزرق بحري',
              fabricColorId: sharedBlue,
            })
          ).json().data;

          // Substitute 0247 -> 0273
          assert.equal(
            (await req('POST', `/api/cartela/${c0247.id}/lifecycle/substitute`, { reason: 'استبدال تشغيلي', serial: '0273' })).statusCode,
            200,
          );

          // Scan 247-V1 -> resolves to 0273 with original_serial 0247
          const scan247 = await req('GET', '/api/cartela/lookup?scan=247-V1');
          assert.equal(scan247.statusCode, 200, scan247.body);
          const resolved = scan247.json().data;
          assert.equal(resolved.id, c0273.id);
          assert.equal(resolved.serial_no, '0273');
          assert.equal(resolved.original_serial, '0247');
          assert.equal(resolved.fabric_item_id, itemMain);
          assert.equal(resolved.color.fabric_color_id, sharedBlue);

          // Query available rolls
          const rollsRes = await req(
            'GET',
            `/api/inventory/rolls?itemId=${resolved.fabric_item_id}&colorId=${resolved.color.fabric_color_id}&onlyAvailable=true`,
          );
          assert.equal(rollsRes.statusCode, 200, rollsRes.body);
          const foundRolls = rollsRes.json().data as any[];
          assert.equal(foundRolls.length, 1);
          assert.equal(foundRolls[0].id, rollSell);

          // Create customer order referencing replaced barcode 247-V1 -> cartelaDraftsCreated === 0
          const ordRes = await req('POST', '/api/customer-orders', {
            date: '2026-12-24',
            customerId: custA,
            currency: b.currency,
            status: 'draft',
            items: [
              {
                materialName: resolved.art_code,
                dsamNumber: resolved.design_no,
                colorCode: resolved.color.color_code,
                colorName: resolved.color.name_ar,
                length: 100,
                unitType: 'meter',
                price: 10,
                referenceBarcode: '247-V1',
              },
            ],
          });
          assert.equal(ordRes.statusCode, 201, ordRes.body);
          assert.equal(ordRes.json().cartelaDraftsCreated, 0);

          // Create and confirm sales invoice for the 100m roll
          const invRes = await req('POST', '/api/sales-invoices', {
            invoiceNo: 'AUTO',
            invoiceDate: '2026-12-24',
            customerId: custA,
            warehouseId: whId,
            currencyCode: b.currency,
            convertToUsd: false,
            subtotal: 1000,
            totalAmount: 1000,
            remainingAmount: 1000,
            confirm: false,
            lines: [
              {
                fabricRollId: rollSell,
                commodityType: 'FABRIC',
                fabricItemId: resolved.fabric_item_id,
                variantId: varMainBlue,
                warehouseId: whId,
                description: 'كريب عملي أزرق بحري',
                quantity: 100,
                unit: 'meter',
                unitPrice: 10,
                lineTotal: 1000,
              },
            ],
          });
          assert.equal(invRes.statusCode, 201, invRes.body);
          const invId = invRes.json().data.id as string;
          const confRes = await req('POST', `/api/sales-invoices/${invId}/confirm`, {});
          assert.equal(confRes.statusCode, 200, confRes.body);

          const soldRoll = (await q('SELECT status, length_m FROM fabric_rolls WHERE id=$1', [rollSell]))[0];
          assert.equal(soldRoll.status, 'SOLD');
          const invLine = (await q('SELECT fabric_item_id, fabric_roll_id FROM sales_invoice_lines WHERE invoice_id=$1', [invId]))[0];
          assert.equal(invLine.fabric_item_id, itemMain);
          assert.equal(invLine.fabric_roll_id, rollSell);
          assert.equal((await q('SELECT status FROM fabric_rolls WHERE id=$1', [rollGreen]))[0].status, 'AVAILABLE');
          assert.equal((await q('SELECT status FROM fabric_rolls WHERE id=$1', [rollSibling]))[0].status, 'AVAILABLE');

          // ── 5) Compatibility: N-0231 bulk color & N-0235/N-0237 import audit bulk sync + shared-color auto-isolation + undo ──
          // Active 0273 (referenced by replaced 0247!) shares sharedBlue with itemSibling.
          const bulkTblRes = await req('GET', `/api/cartela/${c0273.id}/stock-reconcile/bulk-table`);
          assert.equal(bulkTblRes.statusCode, 200, bulkTblRes.body);
          const blueRow = (bulkTblRes.json().data.rows as any[]).find((r) => r.colorId === sharedBlue);
          assert.ok(blueRow, 'blue row present in bulk table');
          assert.equal(blueRow.isShared, true);

          const pvBulk = await req('POST', `/api/cartela/${c0273.id}/stock-reconcile/bulk-preview`, {
            rows: [{ rowKey: blueRow.rowKey, targetName: 'أزرق سماوي', targetCode: 'V9', isolateShared: true }],
            targets: { stock: true, tree: true, cartelaIds: [c0273.id], preserveBarcodes: true },
          });
          assert.equal(pvBulk.statusCode, 200, pvBulk.body);
          assert.equal(pvBulk.json().data.ok, true, pvBulk.body);
          const apBulk = await req('POST', `/api/cartela/${c0273.id}/stock-reconcile/bulk-apply`, {
            rows: [{ rowKey: blueRow.rowKey, targetName: 'أزرق سماوي', targetCode: 'V9', isolateShared: true }],
            targets: { stock: true, tree: true, cartelaIds: [c0273.id], preserveBarcodes: true },
            previewToken: pvBulk.json().data.previewToken,
            reason: 'تصحيح وعزل مشترك مع وجود مستبدلة',
            requestKey: randomUUID(),
          });
          assert.equal(apBulk.statusCode, 201, apBulk.body);
          const bulkOpId = apBulk.json().data.operationId as string;

          // Active 0273 updated its swatch name/code & isolated fabric_color_id, while keeping barcode_code immutable!
          const activeAfter = (await q('SELECT color_code, name_ar, barcode_code, fabric_color_id FROM cartela_label_colors WHERE id=$1', [c0273Blue.id]))[0];
          assert.equal(activeAfter.color_code, 'V9');
          assert.equal(activeAfter.name_ar, 'أزرق سماوي');
          assert.equal(activeAfter.barcode_code, '0273-V1');
          assert.notEqual(activeAfter.fabric_color_id, sharedBlue, 'shared color must be isolated');

          // Replaced 0247 and sibling item untouched!
          const replacedAfter = (await q('SELECT color_code, name_ar, barcode_code, fabric_color_id FROM cartela_label_colors WHERE cartela_label_id=$1', [c0247.id]))[0];
          assert.equal(replacedAfter.color_code, 'V1');
          assert.equal(replacedAfter.name_ar, 'أزرق بحري');
          assert.equal(replacedAfter.barcode_code, '0247-V1');
          assert.equal(replacedAfter.fabric_color_id, sharedBlue);
          const siblingRollAfter = (await q('SELECT color_id FROM fabric_rolls WHERE id=$1', [rollSibling]))[0];
          assert.equal(siblingRollAfter.color_id, sharedBlue);

          // Undo succeeds cleanly on active 0273 without changing printed barcodes or touching 0247
          const undoBulk = await req('POST', `/api/inventory/taxonomy/operations/${bulkOpId}/undo`, {});
          assert.equal(undoBulk.statusCode, 200, undoBulk.body);
          const activeUndone = (await q('SELECT color_code, name_ar, barcode_code, fabric_color_id FROM cartela_label_colors WHERE id=$1', [c0273Blue.id]))[0];
          assert.equal(activeUndone.color_code, 'V1');
          assert.equal(activeUndone.name_ar, 'أزرق بحري');
          assert.equal(activeUndone.barcode_code, '0273-V1');
          assert.equal(activeUndone.fabric_color_id, sharedBlue);

          // Import Audit (N-0235/N-0237) header sync + undo leaves replaced 0247 untouched & keeps barcodes immutable
          const pvImp = await req('POST', `/api/inventory/taxonomy/import-audit/items/${itemMain}/bulk-preview`, {
            rows: [],
            itemPatch: { name: 'كريب محدث', code: 'OP-247B', designNo: 'D247B' },
            targets: { stock: true, tree: true, cartelaIds: [c0273.id], preserveBarcodes: true },
          });
          assert.equal(pvImp.statusCode, 200, pvImp.body);
          const apImp = await req('POST', `/api/inventory/taxonomy/import-audit/items/${itemMain}/bulk-apply`, {
            rows: [],
            itemPatch: { name: 'كريب محدث', code: 'OP-247B', designNo: 'D247B' },
            targets: { stock: true, tree: true, cartelaIds: [c0273.id], preserveBarcodes: true },
            previewToken: pvImp.json().data.previewToken,
            reason: 'مزامنة ترويسة من تدقيق الاستيراد',
            requestKey: randomUUID(),
          });
          assert.equal(apImp.statusCode, 200, apImp.body);
          const impOpId = apImp.json().data.operationId as string;

          const hdr0273 = (await q('SELECT title, art_code, design_no, serial_no, barcode_code FROM cartela_labels WHERE id=$1', [c0273.id]))[0];
          assert.equal(hdr0273.art_code, 'كريب محدث');
          assert.equal(hdr0273.design_no, 'D247B');
          assert.equal(hdr0273.title, 'كريب 0273');
          assert.equal(hdr0273.serial_no, '0273');
          const hdr0247 = (await q('SELECT title, art_code, design_no, serial_no, lifecycle FROM cartela_labels WHERE id=$1', [c0247.id]))[0];
          assert.equal(hdr0247.title, 'كريب 0247');
          assert.equal(hdr0247.art_code, 'كريب قديم');
          assert.equal(hdr0247.design_no, 'OLD-247');
          assert.equal(hdr0247.lifecycle, 'replaced');

          const undoImp = await req('POST', `/api/inventory/taxonomy/operations/${impOpId}/undo`, {});
          assert.equal(undoImp.statusCode, 200, undoImp.body);
          const hdr0273Undone = (await q('SELECT title, art_code, design_no FROM cartela_labels WHERE id=$1', [c0273.id]))[0];
          assert.equal(hdr0273Undone.title, 'كريب 0273');
          assert.equal(hdr0273Undone.art_code, 'كريب عملي');
          assert.equal(hdr0273Undone.design_no, 'OP-247');
        }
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
