import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { setPoolOverrideForTests } from '../db/pool.js';
import { resolveScan } from '../services/cartelaCustodyService.js';
import { signAuthToken } from '../middleware/auth.js';
import { setCompanyActivationStatus } from '../services/activationService.js';

test(
  'N-0241 permanent issues, atomic mapping and branch isolation',
  { skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1' },
  async () => {
    const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL!);
    assert.equal(url.port, '55483');
    assert.ok(['localhost', '127.0.0.1'].includes(url.hostname));
    const schema = 'n241_' + randomUUID().replaceAll('-', '');
    const pool = new pg.Pool({ connectionString: url.href, options: '-c search_path=' + schema + ',public' });
    await pool.query('CREATE SCHEMA ' + schema);
    setPoolOverrideForTests(pool);
    try {
      const dir = new URL('../db/migrations/', import.meta.url);
      const legacy = randomUUID();
      const snapshot = `SELECT
        (SELECT jsonb_agg(to_jsonb(f) ORDER BY id) FROM fabric_colors f WHERE company_id=$1) colors,
        (SELECT jsonb_agg(to_jsonb(f) ORDER BY id) FROM fabric_categories f WHERE company_id=$1) categories,
        (SELECT jsonb_agg(to_jsonb(f) ORDER BY id) FROM cartela_copies f WHERE company_id=$1) copies,
        (SELECT jsonb_agg(to_jsonb(f) ORDER BY id) FROM cartela_stock_levels f WHERE company_id=$1) stock,
        (SELECT jsonb_agg(to_jsonb(f) ORDER BY id) FROM fabric_rolls f WHERE company_id=$1) rolls,
        (SELECT jsonb_agg(jsonb_build_array(id,serial_no,barcode_code) ORDER BY id) FROM cartela_labels WHERE company_id=$1) labels,
        (SELECT jsonb_agg(jsonb_build_array(id,cartela_label_id,barcode_code,fabric_color_id) ORDER BY id) FROM cartela_label_colors WHERE company_id=$1) swatches`;
      let original: unknown;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
          const sql = await readFile(new URL(file, dir), 'utf8');
          if (file.startsWith('309_')) {
            await client.query(
              "INSERT INTO companies(id,code,name,default_currency_code) VALUES ($1,'XX','test','TRY')",
              [legacy],
            );
            const fc = (
              await client.query(
                "INSERT INTO fabric_colors(company_id,name_ar,color_code) VALUES ($1,'أزرق','V1') RETURNING id",
                [legacy],
              )
            ).rows[0].id;
            await client.query("INSERT INTO fabric_categories(company_id,code,name) VALUES ($1,'M','قطن')", [
              legacy,
            ]);
            const item = (
              await client.query(
                "INSERT INTO fabric_items(company_id,internal_code,name) VALUES ($1,'M','قطن') RETURNING id",
                [legacy],
              )
            ).rows[0].id;
            const wh = (
              await client.query(
                "INSERT INTO warehouses(company_id,code,name,fabric_stage) VALUES ($1,'W','مستودع','FINISHED') RETURNING id",
                [legacy],
              )
            ).rows[0].id;
            await client.query(
              "INSERT INTO fabric_rolls(company_id,barcode,item_id,color_id,warehouse_id,length_m,status,entry_basis) VALUES ($1,'0010001',$2,$3,$4,10,'AVAILABLE','LENGTH')",
              [legacy, item, fc, wh],
            );
            for (const serial of ['0145', '0175', '0176', '0033', '0173']) {
              for (const n of ['0033', '0173'].includes(serial) ? [1] : [1, 2]) {
                const name = serial + '-' + n;
                const id = (
                  await client.query(
                    'INSERT INTO cartela_labels(company_id,serial_no,title,art_code) VALUES ($1,$2,$3,$3) RETURNING id',
                    [legacy, serial, name],
                  )
                ).rows[0].id;
                await client.query(
                  "INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,color_code,barcode_code,name_ar,fabric_color_id) VALUES ($1,$2,1,'V1',$3,'أزرق',$4)",
                  [legacy, id, name + '-V1', fc],
                );
                await client.query(
                  'INSERT INTO cartela_copies(company_id,cartela_label_id,barcode) VALUES ($1,$2,$3)',
                  [legacy, id, 'KC' + name],
                );
                await client.query(
                  'INSERT INTO cartela_stock_levels(company_id,cartela_label_id,quantity) VALUES ($1,$2,5)',
                  [legacy, id],
                );
              }
            }
            original = (await client.query(snapshot, [legacy])).rows;
          }
          await client.query(sql);
        }
        await client.query('COMMIT');
      } finally {
        client.release();
      }
      const { buildApp } = await import('../app.js');
      const app = await buildApp();
      try {
        for (const [branch, currency] of [
          ['XX', 'TRY'],
          ['EG', 'EGP'],
          ['TR', 'TRY'],
          ['SY', 'SYP'],
        ]) {
          const co = branch === 'XX' ? legacy : randomUUID(),
            sub = randomUUID(),
            viewer = randomUUID();
          if (branch !== 'XX')
            await pool.query('INSERT INTO companies(id,code,name,default_currency_code) VALUES ($1,$2,$2,$3)', [
              co,
              branch,
              currency,
            ]);
          await pool.query(
            "INSERT INTO users(id,company_id,username,password_hash,role) VALUES ($1,$2,$3,'x','admin'),($4,$2,$5,'x','viewer')",
            [sub, co, branch, viewer, 'v' + branch],
          );
          await setCompanyActivationStatus(pool as never, co, {
            planCode: 'T',
            activatedAt: new Date().toISOString(),
            keySuffix: 'T',
          } as never);
          const call = async (
            path: string,
            payload?: Record<string, unknown>,
            status = 200,
            limited = false,
            method: 'GET' | 'POST' | 'DELETE' | 'PUT' = payload ? 'POST' : 'GET',
          ) => {
            const token = signAuthToken({
              sub: limited ? viewer : sub,
              companyId: co,
              username: branch,
              role: limited ? 'viewer' : 'admin',
              permissions: ['inventory.view'],
              isPlatformAdmin: false,
            });
            const res = await app.inject({
              method,
              url: '/api/cartela' + path,
              payload: payload as never,
              headers: { authorization: 'Bearer ' + token },
            });
            assert.equal(res.statusCode, status, path + ' ' + res.body.slice(0, 350));
            return res.json().data;
          };
          const create = (serialNo: string, title: string, status = 201) =>
            call('', { title, artCode: title, designNo: 'D1', serialNo }, status);
          if (branch === 'XX') {
            assert.deepEqual((await pool.query(snapshot, [legacy])).rows, original);
            for (const no of ['0145', '0175', '0176']) {
              const hits = await call('/lookup?scan=' + no, undefined, 409);
              assert.equal(hits.length, 2);
              for (const query of ['serialNo=', 'colorCode=V1&serialNo=', 'barcode=']) {
                assert.equal((await call('/lookup?' + query + no, undefined, 409)).length, 2);
              }
              assert.equal((await call('?search=' + no)).length, 2);
              for (const hit of hits) {
                const byColor = await call('/lookup?barcode=' + hit.title + '-V1');
                assert.equal(byColor.id, hit.id);
                assert.equal((await call('/lookup?scan=' + hit.title + '-V1')).id, hit.id);
              }
              await create(no, 'third', 409);
              await create(String(Number(no)), 'normalized', 409);
              await assert.rejects(resolveScan(pool, co, sub, no, false), /مكرر/);
            }
            const path = '/recovered-identities';
            const reserve = (token: string) => ({ operation: 'reserve', token, evidence: 'demo backup' });
            await call(path, reserve('0147'), 403, true);
            await call(path, reserve('0145-1-V1'), 409);
            for (const token of ['0033', '0147', '0147-V1', '0177']) await call(path, reserve(token));
            assert.equal((await call('/lookup?scan=0033', undefined, 409)).length, 2);
            await call('/lookup?scan=0147', undefined, 409);
            await create('0147', 'forbidden', 409);
            const dest = await call('/lookup?scan=0173-1-V1');
            const approve = { operation: 'approve', targetId: dest.id, reason: 'demo match' };
            const swatch = { ...approve, token: '0147-V1', colorId: dest.color.id };
            await call(path, swatch, 409);
            await call(path, { ...approve, token: '0147' });
            await call(path, { ...swatch, colorId: randomUUID() }, 409);
            await call(path, swatch);
            await call(path, swatch, 409);
            assert.equal((await call('/lookup?scan=0147')).id, dest.id);
            assert.equal((await call('/lookup?scan=0147-V1')).color.id, dest.color.id);
            assert.equal((await call('?search=0147'))[0].id, dest.id);
            assert.equal((await resolveScan(pool, co, sub, '0147-V1', false)).stock?.available, 5);
            assert.deepEqual((await pool.query(snapshot, [legacy])).rows, original);
            assert.equal((await create('', 'Auto')).serial_no, '0178');
            continue;
          }
          const a = await create('0147', 'Old'),
            b = await create('0173', 'New');
          const c = await create('0180', 'Other');
          const url = '/' + a.id + '/lifecycle/';
          const reason = 'test';
          const add = (id: string, colorCode: string) =>
            call('/' + id + '/colors', { colorCode, nameAr: 'أزرق' }, 201);
          await add(a.id, 'B1');
          await call(url + 'substitute', { reason, serial: '0173' }, 409);
          await add(b.id, 'B1');
          await call('/' + a.id, undefined, 404, false, 'DELETE');
          await call('/' + a.id, { artCode: 'Old', designNo: 'D1', serialNo: '9999' }, 409, false, 'PUT');
          await assert.rejects(
            pool.query(
              "UPDATE cartela_label_colors SET barcode_code='new' WHERE cartela_label_id=$1 AND company_id=$2",
              [a.id, co],
            ),
            /IMMUTABLE/,
          );
          for (const action of ['pause', 'cancel', 'correct', 'restore', 'substitute', 'history']) {
            await call(url + action, action === 'history' ? undefined : { reason }, 403, true);
          }
          await pool.query("UPDATE users SET perm_mode='CUSTOM' WHERE id=$1 AND company_id=$2", [viewer, co]);
          await pool.query(
            "INSERT INTO user_permission_grants(user_id,company_id,permission_code) VALUES ($1,$2,'p:cartela.pause')",
            [viewer, co],
          );
          await call('/' + c.id + '/lifecycle/pause', { reason }, 200, true);
          await call('/' + c.id + '/lifecycle/restore', { reason }, 403, true);
          await call('/' + c.id + '/lifecycle/restore', { reason });
          const item = (
            await pool.query(
              "INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,'M1','M1','قطن','FINISHED') RETURNING id",
              [co],
            )
          ).rows[0].id;
          const fc = (
            await pool.query(
              "INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code) VALUES ($1,'أزرق','','X1') RETURNING id",
              [co],
            )
          ).rows[0].id;
          await pool.query(
            "INSERT INTO fabric_item_variants(company_id,item_id,color_id,variant_code) VALUES ($1,$2,$3,'M1-X1')",
            [co, item, fc],
          );
          await add(c.id, 'C2');
          await call('/' + c.id + '/lifecycle/correct', { reason, item });
          const archivedOld = await call('/lookup?scan=0180-C2');
          assert.equal(archivedOld.lifecycle, 'cancelled');
          assert.equal(archivedOld.color.barcode_code, '0180-C2');
          assert.equal(archivedOld.color.color_code, 'C2');
          const relinked = await call('/lookup?scan=0180-X1');
          assert.equal(relinked.fabric_item_id, item);
          assert.equal(relinked.color.fabric_color_id, fc);
          assert.equal(relinked.color.barcode_code, '0180-X1');
          assert.equal(relinked.color.color_code, 'X1');
          const raw = (
            await pool.query(
              "INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,'M2','M2','قطن','RAW') RETURNING id",
              [co],
            )
          ).rows[0].id;
          await call('/' + c.id + '/lifecycle/correct', { reason, item: raw }, 409);
          assert.equal(
            (await pool.query('SELECT count(*) FROM fabric_rolls WHERE company_id=$1', [co])).rows[0].count,
            '0',
          );
          await call(url + 'correct', { material: 'مخمل', design: 'D2', reason });
          await call(url + 'print', { reason });
          for (const [act, state] of [
            ['pause', 'paused'],
            ['cancel', 'cancelled'],
          ]) {
            await call(url + act, { reason });
            assert.equal((await call('/lookup?scan=0147-B1')).lifecycle, state);
            assert.equal((await call('/lookup?barcode=0147')).lifecycle_reason, reason);
            await create('147', 'Duplicate', 409);
            await call(url + 'restore', { reason });
          }
          const stock = async () =>
            (
              await pool.query(
                'SELECT cartela_label_id, quantity FROM cartela_stock_levels WHERE company_id=$1 ORDER BY cartela_label_id',
                [co],
              )
            ).rows;
          await pool.query(
            'INSERT INTO cartela_stock_levels(company_id,cartela_label_id,quantity) VALUES ($1,$2,5)',
            [co, b.id],
          );
          const stockBefore = await stock();
          await call(url + 'substitute', { reason, serial: '0173' });
          const hit = await call('/lookup?scan=0147-B1');
          assert.equal(hit.original_serial, '0147');
          assert.equal(hit.serial_no, '0173');
          const copy = await resolveScan(pool, co, sub, '0147-B1', false);
          assert.equal(copy.originalSerial, '0147');
          assert.equal(copy.serialNo, '0173');
          assert.equal(copy.barcode, '0173-B1');
          assert.equal(copy.stock?.available, 5);
          assert.deepEqual(await stock(), stockBefore);
          assert.equal((await call('?search=0147-B1'))[0].id, a.id);
          assert.equal(hit.color.barcode_code, '0173-B1');
          assert.equal((await call('/lookup?barcode=0147')).id, b.id);
          assert.equal((await call('?status=replaced'))[0].id, a.id);
          assert.ok(!(await call('')).some((r: { id: string }) => r.id === a.id));
          await call('/' + b.id + '/lifecycle/substitute', { reason, serial: '0147' }, 409);
          await call('/' + b.id + '/lifecycle/cancel', { reason }, 409);
          await create('0147', 'Duplicate', 409);
          const history = await call(url + 'history');
          for (const action of ['create', 'correct', 'pause', 'cancel', 'restore', 'substitute', 'print'])
            assert.ok(
              history.some((e: { action: string; user_id: string }) => e.action === action && e.user_id === sub),
              action,
            );
          const generated = await Promise.all([create('', 'Auto1'), create('', 'Auto2')]);
          assert.notEqual(generated[0].serial_no, generated[1].serial_no);
          const race = await Promise.allSettled([create('0888', 'Race1'), create('0888', 'Race2')]);
          assert.equal(race.filter((x) => x.status === 'fulfilled').length, 1);
          assert.equal(
            (
              await pool.query("SELECT count(*) FROM cartela_labels WHERE company_id=$1 AND serial_no='0888'", [
                co,
              ])
            ).rows[0].count,
            '1',
          );
          if (branch === 'EG') await create('0900', 'EG only');
          else await call('/' + c.id + '/lifecycle/substitute', { reason, serial: '0900' }, 409);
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
