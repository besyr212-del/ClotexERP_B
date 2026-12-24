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
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
          const sql = await readFile(new URL(file, dir), 'utf8');
          if (file.startsWith('309_')) {
            await client.query('SAVEPOINT duplicates');
            await client.query("INSERT INTO companies(code,name) VALUES ('XX','test')");
            await client.query(
              "INSERT INTO cartela_labels(company_id,serial_no) SELECT id,s FROM companies CROSS JOIN (VALUES ('0147'),('147')) a(s) WHERE code='XX'",
            );
            await assert.rejects(client.query(sql), /Duplicate cartela/);
            await client.query('ROLLBACK TO duplicates');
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
          ['EG', 'EGP'],
          ['TR', 'TRY'],
          ['SY', 'SYP'],
        ]) {
          const co = randomUUID(),
            sub = randomUUID(),
            viewer = randomUUID();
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
          const relinked = await call('/lookup?scan=0180-C2');
          assert.equal(relinked.fabric_item_id, item);
          assert.equal(relinked.color.fabric_color_id, fc);
          assert.equal(relinked.color.barcode_code, '0180-C2');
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
