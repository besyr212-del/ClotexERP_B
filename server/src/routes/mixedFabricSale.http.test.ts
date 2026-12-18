import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/** فاتورة بيع أقمشة واحدة بأسطر بالمتر وأسطر بالكيلو: وحدة كل سطر من تعريف خامته، محاسبياً ومخزنياً. */
test('mixed meter/kg fabric sale: per-line unit from item definition, stock + totals correct, mismatches rejected', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'mx_' + randomUUID().replaceAll('-', '');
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

    const co = randomUUID(), adm = randomUUID(), wh = randomUUID(), cust = randomUUID(), itM = randomUUID(), itMA = randomUUID(), itK = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active) VALUES ($1,'A','فرع',true)", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [adm, co]);
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W1','الرئيسي')", [wh, co]);
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل')", [cust, co]);
    // وحدات بصيغ غير موحّدة كما في بيانات الإنتاج: 'meter' و'متر' و'kg'
    await q("INSERT INTO fabric_items(id,company_id,name,internal_code,unit,is_active) VALUES ($1,$4,'قطن م','M1','meter',true),($2,$4,'قطن عربي','M2','متر',true),($3,$4,'قطن ك','K1','kg',true)", [itM, itMA, itK, co]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const token = signAuthToken({ sub: adm, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const call = (method: 'GET' | 'POST', path: string, payload?: unknown) => app.inject({ method, url: path, headers: { authorization: `Bearer ${token}` }, payload: payload as never });
    const mk = async (body: Record<string, unknown>) => { const r = await call('POST', '/api/inventory/rolls', { warehouseId: wh, widthCm: 150, gsm: 150, unitCost: 2, ...body }); assert.equal(r.statusCode, 201, r.body); return r.json().data.id as string; };
    const rM = await mk({ itemId: itM, lengthM: 100, barcode: '0003001' });
    const rMA = await mk({ itemId: itMA, lengthM: 50, barcode: '0003002' });
    const rKw = await mk({ itemId: itK, entryBasis: 'WEIGHT', lengthM: 40, actualWeightKg: 40, barcode: '0003003' });
    const rKl = await mk({ itemId: itK, entryBasis: 'WEIGHT', lengthM: 18.2, actualWeightKg: 18.2, barcode: '0003004' });
    const rMw = await mk({ itemId: itM, entryBasis: 'WEIGHT', lengthM: 30, actualWeightKg: 30, barcode: '0003005' }); // خامة بالمتر وتوبها بالوزن: تعارض
    const rKm = await mk({ itemId: itK, lengthM: 20, barcode: '0003006' }); // خامة بالكيلو وتوبها بالطول: بيعه بالمتر مرفوض
    const st = async (id: string) => (await q('SELECT length_m::float AS len, status FROM fabric_rolls WHERE id=$1', [id]))[0] as { len: number; status: string };

    // واجهة الأتواب تُرجع وحدة الخامة المعرّفة (دون تغيير الخامة)
    const dto = (await call('GET', `/api/inventory/rolls/${rKw}`)).json().data;
    assert.equal(dto.item_unit, 'kg'); assert.equal(dto.entry_basis, 'WEIGHT');
    assert.equal((await call('GET', `/api/inventory/rolls/${rMA}`)).json().data.item_unit, 'متر');
    assert.equal((await q('SELECT unit FROM fabric_items WHERE id=$1', [itMA]))[0].unit, 'متر', 'وحدات الخامات لم تتغيّر');

    const { createSalesInvoice, confirmSalesInvoice } = await import('../services/salesInvoiceService.js');
    const today = new Date().toISOString().slice(0, 10);
    const inv = (lines: unknown[], total: number) => createSalesInvoice(fakeClient as never, co, adm, {
      invoiceNo: 'x', invoiceDate: today, customerId: cust, currencyCode: 'EGP', convertToUsd: false,
      subtotal: total, discountTotal: 0, taxTotal: 0, totalAmount: total, paidAmount: 0, remainingAmount: total, confirm: false, lines,
    } as never);
    // الخدمة لا تفتح معاملة بنفسها (المسار يفعل)، فنعزل كل محاولة بنقطة حفظ كما يفعل المسار
    const tx = async <T>(fn: () => Promise<T>): Promise<T> => { await db.query('SAVEPOINT tx1'); try { const r = await fn(); await db.query('RELEASE SAVEPOINT tx1'); return r; } catch (e) { await db.query('ROLLBACK TO SAVEPOINT tx1'); throw e; } };
    const line = (rollId: string, itemId: string, quantity: number, unit: 'meter' | 'kg', unitPrice: number) => ({
      fabricRollId: rollId, fabricItemId: itemId, description: 'قماش', quantity, unit, ...(unit === 'kg' ? { commodityType: 'FABRIC' } : {}),
      unitPrice, lineDiscount: 0, lineTax: 0, lineTotal: Math.round(quantity * unitPrice * 100) / 100,
    });

    // 1) تعارض الوحدة مرفوض عند الحفظ: خامة بالكيلو بالمتر، وخامة بالمتر بالكيلو
    await assert.rejects(() => tx(() => inv([line(rKm, itK, 20, 'meter', 5)], 100)), /الكيلو/);
    await assert.rejects(() => tx(() => inv([line(rM, itM, 40, 'kg', 5)], 200)), /المتر/);
    assert.equal((await q('SELECT count(*)::int AS n FROM sales_invoices WHERE company_id=$1', [co]))[0].n, 0, 'لا فاتورة جزئية بعد الرفض');

    // 2) فاتورة مختلطة: متر (م + 'متر') + كيلو (توب وزن جزئي، وتوب طول بوزنه) — إجمالي مالي واحد
    const lines = [
      line(rM, itM, 100, 'meter', 4),     // 400
      line(rMA, itMA, 50, 'meter', 3.5),  // 175
      line(rKw, itK, 25, 'kg', 10),       // 250 (بيع جزئي بالكيلو)
      line(rKl, itK, 18.2, 'kg', 8),      // 145.6 (التوب بالوزن يُباع كاملاً)
    ];
    const total = 400 + 175 + 250 + 145.6;
    const created = await inv(lines, total);
    const header = (await q('SELECT total_amount::float AS t, document_status FROM sales_invoices WHERE id=$1', [created.id]))[0];
    assert.equal(header.t, total); assert.equal(header.document_status, 'DRAFT');
    const saved = await q('SELECT unit, commodity_type, quantity::float AS qty, line_total::float AS lt FROM sales_invoice_lines WHERE invoice_id=$1 ORDER BY line_no', [created.id]);
    assert.deepEqual(saved.map((l: { unit: string }) => l.unit), ['meter', 'meter', 'kg', 'kg']);
    assert.deepEqual(saved.map((l: { commodity_type: string | null }) => l.commodity_type), [null, null, 'FABRIC', 'FABRIC']);
    assert.equal(saved.reduce((s: number, l: { lt: number }) => s + l.lt, 0), total, 'مجموع الأسطر = الإجمالي الواحد');

    await confirmSalesInvoice(fakeClient as never, co, adm, created.id);
    assert.equal((await q('SELECT document_status FROM sales_invoices WHERE id=$1', [created.id]))[0].document_status, 'CONFIRMED');
    // المخزون: المتر يُخصم بالمتر، توب الوزن يُخصم منه المباع بالكيلو، وتوب الطول المباع بوزنه يُباع كاملاً
    assert.deepEqual(await st(rM), { len: 0, status: 'SOLD' });
    assert.deepEqual(await st(rMA), { len: 0, status: 'SOLD' });
    assert.deepEqual(await st(rKw), { len: 15, status: 'AVAILABLE' });
    assert.deepEqual(await st(rKl), { len: 0, status: 'SOLD' });
    assert.deepEqual([(await st(rMw)).len, (await st(rKm)).len], [30, 20], 'الأتواب غير المباعة لم تتأثر');
    const mv = await q("SELECT count(*)::int AS n FROM inventory_movements WHERE company_id=$1 AND movement_type='SALE'", [co]);
    assert.equal(mv[0].n, 4, 'حركة بيع لكل سطر');

    // 3) منع تكرار البيع: نفس التوب لا يُباع مرتين، والتوب المباع بالكيلو جزئياً يبقى رصيده
    await assert.rejects(() => tx(async () => confirmSalesInvoice(fakeClient as never, co, adm, (await inv([line(rM, itM, 10, 'meter', 4)], 40)).id)), /غير متاح|رصيد|الثوب/);
    assert.deepEqual(await st(rM), { len: 0, status: 'SOLD' });

    // 4) تعارض التوب مع خامته (خامة بالمتر وتوب بالوزن) يمنعه التأكيد/الحفظ دون تبديل وحدة تلقائي
    await assert.rejects(() => tx(() => inv([line(rMw, itM, 30, 'kg', 5)], 150)), /المتر/);
    assert.equal((await st(rMw)).len, 30);

    // 5) الفاتورة التاريخية بلا ارتباط بتوب (أسطر كيلو/متر قديمة) لا تتأثر بالحارس
    const hist = await inv([{ description: 'سطر تاريخي', quantity: 10, unit: 'kg', commodityType: 'FABRIC', unitPrice: 5, lineDiscount: 0, lineTax: 0, lineTotal: 50 }], 50).catch((e: unknown) => e);
    assert.ok(!(hist instanceof Error) || !/وحدة بيع/.test(hist.message), 'الحارس لا يمسّ أسطراً بلا توب');
  } finally {
    setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
