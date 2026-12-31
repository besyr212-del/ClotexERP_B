import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/** C-047: فاتورة شراء خيط مؤكدة: إلغاؤها يُخرج الدفعة، وتعديلها يغيّر الدفعة نفسها، وكلاهما يُرفض كله إن استُعمل الخيط. */
test('C-047: voiding or editing a confirmed yarn purchase keeps the yarn lot, stock and supplier balance in step', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'c47_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) await db.query(await readFile(new URL(file, dir), 'utf8'));
    let sp = 0;
    const fakeClient = {
      query: (sql: string, params?: unknown[]) => {
        const t = String(sql).trim().toUpperCase();
        if (t === 'BEGIN' || t.startsWith('BEGIN ')) return db.query(`SAVEPOINT sp${++sp}`);
        if (t === 'COMMIT') return db.query(`RELEASE SAVEPOINT sp${sp--}`);
        if (t === 'ROLLBACK') return db.query(`ROLLBACK TO SAVEPOINT sp${sp--}`);
        return db.query(sql, params);
      },
      release: () => undefined, on: () => undefined,
    };
    setPoolOverrideForTests({ connect: async () => fakeClient, query: (sql: string, params?: unknown[]) => db.query(sql, params), on: () => undefined });
    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;

    const co = randomUUID(), adm = randomUUID(), wh = randomUUID(), it = randomUUID(), cu = randomUUID(), su = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active) VALUES ($1,'A','فرع',true)", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [adm, co]);
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W1','الرئيسي')", [wh, co]);
    await q("INSERT INTO fabric_items(id,company_id,name,internal_code,is_active) VALUES ($1,$2,'خامة أ','A1',true)", [it, co]);
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل')", [cu, co]);
    await q("INSERT INTO suppliers(id,company_id,code,name) VALUES ($1,$2,'S1','مورد')", [su, co]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const admin = signAuthToken({ sub: adm, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const opWh = randomUUID(), cat = randomUUID();
    await q("INSERT INTO operating_warehouses(id,company_id,name) VALUES ($1,$2,'مواد البوش')", [opWh, co]);
    await q("INSERT INTO purchase_catalog_items(id,company_id,material_kind,name,default_unit,operating_warehouse_id) VALUES ($1,$2,'OTHER','نشا','kg',$3)", [cat, co, opWh]);
    const call = async (method: 'GET' | 'POST' | 'PUT', path: string, payload?: unknown, expected?: number) => {
      const r = await app.inject({ method, url: path, headers: { authorization: `Bearer ${admin}` }, payload: payload as never });
      if (expected) assert.equal(r.statusCode, expected, `${path}: ${r.body}`); else assert.ok(r.statusCode < 300, `${path}: ${r.body}`);
      return r.json();
    };
    type L = Record<string, unknown> & { quantity: number; unitPrice: number };
    const body = (lines: L[]) => {
      const ls = lines.map((l) => ({ lineDiscount: 0, lineTax: 0, lineTotal: Math.round(l.quantity * l.unitPrice * 100) / 100, ...l }));
      const total = ls.reduce((n, l) => n + (l.lineTotal as number), 0);
      return { invoiceNo: 'x', invoiceDate: '2026-12-09', supplierId: su, warehouseId: wh, currencyCode: 'USD', subtotal: total, discountTotal: 0, taxTotal: 0, totalAmount: total, paidAmount: 0, remainingAmount: total, lines: ls };
    };
    const yarn = (quantity: number, unitPrice: number, name = 'قطن 30'): L => ({ description: name, quantity, unit: 'kg', unitPrice, materialKind: 'YARN', commodityType: 'YARN', metadata: { materialName: name } });
    const cloth = (quantity: number, unitPrice: number): L => ({ description: 'كتان', quantity, unit: 'meter', unitPrice, metadata: { materialName: 'كتان', designCode: 'LN-7' } });
    const starch = (quantity: number, unitPrice: number): L => ({ description: 'نشا', quantity, unit: 'kg', unitPrice, materialKind: 'OTHER', catalogItemId: cat, metadata: { materialName: 'نشا', operatingWarehouseId: opWh } });
    const box = (quantity: number, unitPrice: number): L => ({ description: 'كرتون', quantity, unit: 'package', unitPrice, materialKind: 'OTHER', metadata: { materialName: 'كرتون' } });
    const buy = async (lines: L[]) => {
      const inv = (await call('POST', '/api/purchase-invoices', body(lines))).data.id as string;
      await call('POST', `/api/purchase-invoices/${inv}/confirm`, {});
      return inv;
    };
    /** كما ترسل شاشة التعديل: رقم السطر المحفوظ ومعرّف الدفعة/التوب، ووحدة الطرد تصل «متر» بلا نوع المادة. */
    const formLines = async (inv: string, change: (l: L, i: number) => L | null) => (await q('SELECT * FROM purchase_invoice_lines WHERE invoice_id=$1 ORDER BY line_no', [inv]))
      .map((l, i) => {
        const id = (l.yarn_lot_id ?? l.fabric_roll_id) as string | null;
        return change({ lineId: l.id, fabricRollId: l.fabric_roll_id, yarnLotId: null, description: l.description, quantity: Number(l.quantity), unitPrice: Number(l.unit_cost), unit: l.unit === 'kg' ? 'kg' : 'meter',
          commodityType: l.unit === 'kg' ? 'YARN' : undefined, metadata: { materialName: l.metadata.materialName, designCode: l.metadata.designCode, internalRollId: id ?? undefined } } as unknown as L, i);
      }).filter((x): x is L => !!x);
    const edit = async (inv: string, change: (l: L, i: number) => L | null, extra: L[] = [], expected?: number) => call('PUT', `/api/purchase-invoices/${inv}/confirmed`, body([...await formLines(inv, change), ...extra]), expected);
    const state = async () => ({
      lots: (await q('SELECT weight_kg::float8 kg, status, unit_cost::float8 c FROM yarn_lots WHERE company_id=$1 ORDER BY barcode', [co])).map((r) => [r.kg, r.status, r.c]),
      rolls: (await q("SELECT length_m::float8 m FROM fabric_rolls WHERE company_id=$1 AND status='AVAILABLE' ORDER BY barcode", [co])).map((r) => r.m),
      op: Number((await q('SELECT COALESCE(SUM(quantity),0) n FROM operating_stock WHERE company_id=$1', [co]))[0].n),
      supplier: Number((await q("SELECT COALESCE(SUM(credit-debit),0) n FROM journal_lines jl JOIN journal_entries je ON je.id=jl.entry_id WHERE jl.company_id=$1 AND jl.party_id=$2 AND je.status='POSTED'", [co, su]))[0].n),
      moved: Number((await q('SELECT COALESCE(SUM(weight_delta_kg),0) n FROM yarn_lot_movements WHERE company_id=$1', [co]))[0].n),
    });
    const counts = async () => (await q(`SELECT (SELECT count(*)::int FROM yarn_lots) lots, (SELECT count(*)::int FROM yarn_lot_movements) moves, (SELECT count(*)::int FROM fabric_rolls) rolls,
      (SELECT count(*)::int FROM inventory_movements) rmoves, (SELECT count(*)::int FROM operating_stock_movements) omoves, (SELECT count(*)::int FROM journal_entries) j`))[0];
    const empty = { lots: [], rolls: [], op: 0, supplier: 0, moved: 0 };
    assert.deepEqual(await state(), empty);

    // 1) إلغاء: الدفعة تخرج بحركة عكسية، والمورد والمخزون كما كانا قبل الشراء
    const a = await buy([yarn(3, 5)]);
    assert.deepEqual(await state(), { lots: [[3, 'AVAILABLE', 5]], rolls: [], op: 0, supplier: 15, moved: 3 });
    await call('POST', `/api/purchase-invoices/${a}/void`, {});
    assert.deepEqual(await state(), { ...empty, lots: [[0, 'INACTIVE', 5]] }, 'لا يبقى خيط متاح ولا ذمة');
    assert.deepEqual((await q('SELECT movement_type t, weight_delta_kg::float8 d FROM yarn_lot_movements ORDER BY created_at, movement_type DESC')).map((r) => [r.t, r.d]).sort(), [['PURCHASE_RECEIPT', 3], ['PURCHASE_VOID', -3]]);
    await q('DELETE FROM yarn_lot_movements'); await q('UPDATE purchase_invoice_lines SET yarn_lot_id=NULL'); await q('DELETE FROM yarn_lots');

    // 2) فاتورة فيها خيط وقماش ومادة تشغيلية وطرود: التعديل على الدفعة نفسها، ولا توب قماش جديد
    const m = await buy([yarn(10, 5), cloth(50, 2), starch(20, 1), box(3, 4)]);
    assert.deepEqual(await state(), { lots: [[10, 'AVAILABLE', 5]], rolls: [50], op: 20, supplier: 182, moved: 10 });
    const lot = (await q('SELECT id, barcode FROM yarn_lots'))[0];
    const next = [{ quantity: 12.5, unitPrice: 6 }, { quantity: 50, unitPrice: 2 }, { quantity: 15, unitPrice: 2 }, { quantity: 5, unitPrice: 4 }];
    await edit(m, (l, i) => ({ ...l, ...next[i] }));
    assert.deepEqual(await state(), { lots: [[12.5, 'AVAILABLE', 6]], rolls: [50], op: 15, supplier: 225, moved: 12.5 });
    assert.deepEqual((await q('SELECT id, barcode FROM yarn_lots'))[0], lot, 'الدفعة نفسها بباركودها');
    const kept = await q('SELECT unit, material_kind k, yarn_lot_id IS NOT NULL y, fabric_roll_id IS NOT NULL r, catalog_item_id IS NOT NULL c FROM purchase_invoice_lines WHERE invoice_id=$1 ORDER BY line_no', [m]);
    assert.deepEqual(kept.map((r) => [r.unit, r.k, r.y, r.r, r.c]), [['kg', 'YARN', true, false, false], ['meter', null, false, true, false], ['kg', 'OTHER', false, false, true], ['package', 'OTHER', false, false, false]]);
    // سعر فقط: لا حركة مخزون؛ ونسخة شاشة قديمة لا ترسل رقم السطر
    const quiet = await counts();
    await edit(m, (l, i) => ({ ...l, lineId: undefined, unitPrice: [7, 2, 2, 4][i] }));
    assert.deepEqual(await counts(), quiet, 'تغيير السعر وحده بلا حركات');
    assert.deepEqual((await state()).lots, [[12.5, 'AVAILABLE', 7]]);
    // إضافة خيط وحذف خيط
    await edit(m, (l, i) => (i === 0 ? null : l), [yarn(4, 3, 'بوليستر')]);
    assert.deepEqual(await state(), { lots: [[0, 'INACTIVE', 7], [4, 'AVAILABLE', 3]], rolls: [50], op: 15, supplier: 162, moved: 4 });
    // مادة مستلَمة لا تُحذف من الفاتورة، ولا تتغير الفاتورة جزئياً
    const before = { s: await state(), c: await counts() };
    assert.match((await edit(m, (l) => (l.description === 'نشا' ? null : { ...l, quantity: l.quantity + 1 }), [], 400)).message, /مستلَم في المخزن/);
    assert.deepEqual({ s: await state(), c: await counts() }, before);
    // صُرف من المادة: لا إنقاص تحت المصروف
    await q('UPDATE operating_stock SET quantity=2');
    assert.match((await edit(m, (l) => (l.description === 'نشا' ? { ...l, quantity: 10 } : l), [], 400)).message, /صُرف من المستودع التشغيلي/);
    await q('UPDATE operating_stock SET quantity=15');
    await call('POST', `/api/purchase-invoices/${m}/void`, {});
    assert.deepEqual(await state(), { ...empty, lots: [[0, 'INACTIVE', 7], [0, 'INACTIVE', 3]] }, 'إلغاء فاتورة مختلطة');

    // 3) خيط استُعمل: الإلغاء والتعديل يُرفضان كلهما
    const use: Array<[string, (id: string) => Promise<unknown>]> = [
      ['بيع جزئي', async (id) => { await q("UPDATE yarn_lots SET weight_kg=weight_kg-1 WHERE id=$1", [id]); await q("INSERT INTO yarn_lot_movements(company_id,yarn_lot_id,movement_type,weight_delta_kg,reference_type,reference_id) VALUES ($1,$2,'SALE',-1,'SALES_INVOICE',$3)", [co, id, randomUUID()]); }],
      ['تعديل وزن عاد إلى أصله', (id) => q("INSERT INTO yarn_lot_movements(company_id,yarn_lot_id,movement_type,weight_delta_kg,reference_type,reference_id) VALUES ($1,$2,'ADJUST',0,'APPROVED_YARN_ADJUSTMENT',$3)", [co, id, randomUUID()])],
      ['محجوز', (id) => q("UPDATE yarn_lots SET status='RESERVED' WHERE id=$1", [id])],
      ['نُقل جزء منه', (id) => q("INSERT INTO yarn_lots(company_id,barcode,item_id,warehouse_id,weight_kg,parent_yarn_lot_id) SELECT company_id, barcode||'T', item_id, warehouse_id, 1, id FROM yarn_lots WHERE id=$1", [id])],
    ];
    for (const [name, act] of use) {
      const inv = await buy([yarn(8, 5)]);
      const y = (await q('SELECT yl.id, yl.barcode FROM yarn_lots yl JOIN purchase_invoice_lines pil ON pil.yarn_lot_id=yl.id WHERE pil.invoice_id=$1', [inv]))[0];
      await act(y.id);
      const was = { s: await state(), c: await counts() };
      for (const r of [await call('POST', `/api/purchase-invoices/${inv}/void`, {}, 400), await edit(inv, (l) => ({ ...l, quantity: 9 }), [], 400)]) {
        assert.ok(r.message.includes(y.barcode) && /دفعة خيط صُرف منها/.test(r.message), `${name}: ${r.message}`);
      }
      assert.deepEqual({ s: await state(), c: await counts() }, was, `${name}: لا تغيير جزئي`);
      assert.equal((await call('GET', `/api/purchase-invoices/${inv}/edit-eligibility`)).data.editable, false);
    }
    setPoolOverrideForTests(null);
  } finally {
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
