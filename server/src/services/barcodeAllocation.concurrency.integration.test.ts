import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/**
 * تخصيص الباركود المركزي تحت تزامن حقيقي (اتصالات منفصلة وCOMMIT فعلي):
 * - عدة موظفين/شاشات يطلبون «الباركود التالي» معاً ⇒ أرقام مختلفة كلها، محجوزة بقاعدة البيانات.
 * - خام وجاهز/استلام وقص يولّدون باركودات داخل معاملات متزامنة ⇒ لا تكرار ولا خرق لفهرس التفرد.
 * - الحجز دائم: لا يُعاد منحه ولو مرّت ساعات أو أُلغيت العملية.
 */
test('barcode allocation: concurrent screens and writers never share a barcode', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const schema = 'bc_' + randomUUID().replaceAll('-', '');
  let pool: pg.Pool | null = null;
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  const mk = async () => { const c = new pg.Client({ connectionString: url.href }); await c.connect(); await c.query(`SET search_path TO ${schema},public`); return c; };
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await admin.query(`SET search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const f of (await readdir(dir)).filter((x) => x.endsWith('.sql')).sort()) await admin.query(await readFile(new URL(f, dir), 'utf8'));
    const { reserveNextBarcode, generateBarcode } = await import('../utils/rollHelpers.js');
    pool = new pg.Pool({ connectionString: url.href, max: 25, options: `-c search_path=${schema},public` });
    const q = async (s: string, p: unknown[] = []) => (await admin.query(s, p)).rows;
    const co = randomUUID(), wh = randomUUID(), item = randomUUID();
    const users = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await q("INSERT INTO companies(id,code,name,default_currency_code) VALUES ($1,'T1','مصر','EGP')", [co]);
    for (const [i, u] of users.entries()) await q("INSERT INTO users(id,company_id,username,password_hash,role,full_name) VALUES ($1,$2,$3,'x','warehouse','م')", [u, co, 'u' + i]);
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W','مستودع')", [wh, co]);
    await q("INSERT INTO fabric_items(id,company_id,internal_code,name) VALUES ($1,$2,'D1','LA PERLA')", [item, co]);
    await q("INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,status) VALUES ($1,'0012700',$2,$3,50,'AVAILABLE')", [co, item, wh]);

    // A) 4 موظفين × 15 طلباً «الباركود التالي» في اللحظة نفسها (شاشات متعددة)
    const screens = await Promise.all(users.flatMap((u) => Array.from({ length: 15 }, async () => { return await reserveNextBarcode(pool as pg.Pool, co, u); })));
    assert.equal(new Set(screens).size, 60, 'كل الحجوزات أرقام مختلفة');
    assert.ok(screens.every((b) => Number(b) > 12700 && /^0\d{6}$/.test(b)));
    assert.equal((await q('SELECT count(*)::int n FROM roll_barcode_reservations WHERE company_id=$1', [co]))[0].n, 60, 'كلها محجوزة في قاعدة البيانات فوراً');

    // B) استلام/إدخال/قص: معاملات متزامنة تولّد باركوداً وتدرج التوب (COMMIT فعلي) بالتوازي مع طلبات الشاشات
    const writers = Array.from({ length: 30 }, async () => {
      const c = await mk();
      try {
        await c.query('BEGIN');
        const bc = await generateBarcode(c as never, co);
        await c.query("INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,status) VALUES ($1,$2,$3,$4,10,'AVAILABLE')", [co, bc, item, wh]);
        await c.query('COMMIT');
        return bc;
      } catch (e) { await c.query('ROLLBACK').catch(() => undefined); throw e; } finally { await c.end(); }
    });
    const more = Array.from({ length: 20 }, async () => { return await reserveNextBarcode(pool as pg.Pool, co, users[0]); });
    const [written, reserved2] = await Promise.all([Promise.all(writers), Promise.all(more)]);
    const all = [...screens, ...written, ...reserved2];
    assert.equal(new Set(all).size, all.length, 'لا باركود مشترك بين أي عمليتين');
    assert.ok(written.every((b) => !screens.includes(b)), 'الكتّاب لم يأخذوا رقماً محجوزاً لشاشة');

    // C) الحجز دائم: بعد ساعتين وبعد «إلغاء» الشاشة لا يُعاد منحه لأحد
    await q("UPDATE roll_barcode_reservations SET reserved_at = now() - interval '5 hours' WHERE company_id=$1", [co]);
    const later = await Promise.all(Array.from({ length: 10 }, async () => { return await reserveNextBarcode(pool as pg.Pool, co, users[1]); }));
    assert.ok(later.every((b) => !all.includes(b)), 'لا يُعاد منح أي باركود حُجز من قبل');
    // D) الباركودات الحالية لم تتغير
    assert.equal((await q("SELECT barcode FROM fabric_rolls WHERE company_id=$1 AND length_m=50", [co]))[0].barcode, '0012700');
  } finally {
    await admin.query('SET search_path TO public');
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
    await pool?.end();
    await admin.end();
  }
});
