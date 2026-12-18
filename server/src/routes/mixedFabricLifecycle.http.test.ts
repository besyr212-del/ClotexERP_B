import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/** دورة حياة فاتورة أقمشة مختلطة (متر + كيلو): حجز → تسعير → اعتماد → مرتجع جزئي وكامل، مع أرقام قبل/بعد. */
test('mixed meter/kg fabric invoice lifecycle: reservation, pricing, confirm, partial+full returns', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'ml_' + randomUUID().replaceAll('-', '');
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

    const co = randomUUID(), adm = randomUUID(), wh = randomUUID(), cust = randomUUID(), itM = randomUUID(), itK = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active) VALUES ($1,'A','فرع',true)", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [adm, co]);
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W1','الرئيسي')", [wh, co]);
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل')", [cust, co]);
    await q("INSERT INTO fabric_items(id,company_id,name,internal_code,unit,is_active) VALUES ($1,$3,'قطن م','M1','meter',true),($2,$3,'قطن ك','K1','kg',true)", [itM, itK, co]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const token = signAuthToken({ sub: adm, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, payload?: unknown) => app.inject({ method, url: path, headers: { authorization: `Bearer ${token}` }, payload: payload as never });
    const mk = async (body: Record<string, unknown>) => { const r = await call('POST', '/api/inventory/rolls', { warehouseId: wh, widthCm: 150, gsm: 150, unitCost: 2, ...body }); assert.equal(r.statusCode, 201, r.body); return r.json().data.id as string; };
    const rM1 = await mk({ itemId: itM, lengthM: 100, barcode: '0004001' });
    const rM2 = await mk({ itemId: itM, lengthM: 60, barcode: '0004002' });
    const rK1 = await mk({ itemId: itK, entryBasis: 'WEIGHT', lengthM: 40, actualWeightKg: 40, barcode: '0004003', unitCost: 3 });
    const rK2 = await mk({ itemId: itK, entryBasis: 'WEIGHT', lengthM: 18, actualWeightKg: 18, barcode: '0004004', unitCost: 3 });
    const rBad = await mk({ itemId: itM, entryBasis: 'WEIGHT', lengthM: 30, actualWeightKg: 30, barcode: '0004005' });
    const rNoW = await mk({ itemId: itK, lengthM: 25, widthCm: null, gsm: null, barcode: '0004006' });

    const snap = async (label: string, invId?: string) => {
      const rolls = await q('SELECT barcode, length_m::float AS len, status FROM fabric_rolls WHERE company_id=$1 AND barcode LIKE $2 ORDER BY barcode', [co, '00040%']);
      const gl = await q(`SELECT ga.system_key AS k, COALESCE(SUM(jl.debit),0)::float AS dr, COALESCE(SUM(jl.credit),0)::float AS cr FROM journal_lines jl JOIN gl_accounts ga ON ga.id=jl.gl_account_id WHERE jl.company_id=$1 GROUP BY ga.system_key ORDER BY ga.system_key`, [co]);
      const ar = Number((await q(`SELECT COALESCE(SUM(jl.debit-jl.credit),0) AS n FROM journal_lines jl JOIN gl_accounts ga ON ga.id=jl.gl_account_id WHERE jl.company_id=$1 AND ga.system_key='GL_AR' AND jl.party_id=$2`, [co, cust]))[0].n);
      const lines = invId ? await q('SELECT unit, quantity::float AS qty, unit_price::float AS price, line_total::float AS total, cost_unit_price::float AS cu, cost_total::float AS ct, cost_source FROM sales_invoice_lines WHERE invoice_id=$1 ORDER BY line_no', [invId]) : [];
      console.log(`\n=== ${label} ===`);
      console.log('rolls', JSON.stringify(rolls.map((r: { barcode: string; len: number; status: string }) => `${r.barcode}:${r.len}:${r.status}`)));
      console.log('GL', JSON.stringify(gl.map((g: { k: string; dr: number; cr: number }) => `${g.k} dr=${g.dr} cr=${g.cr}`)));
      console.log('رصيد العميل (GL_AR)', ar);
      if (lines.length) console.log('lines', JSON.stringify(lines));
      return { rolls, gl, ar, lines };
    };

    const tx = async <T>(fn: () => Promise<T>): Promise<T> => { await db.query('SAVEPOINT tx1'); try { const r = await fn(); await db.query('RELEASE SAVEPOINT tx1'); return r; } catch (e) { await db.query('ROLLBACK TO SAVEPOINT tx1'); throw e; } };
    // ───── 1) الحجز ثم التحويل لفاتورة: وحدة كل سطر من تعريف الخامة، والتعارض يُمنع ─────
    // التحويل لفاتورة (الإرسال للمحاسبة) يرفض التعارض ولا يبدّل الوحدة تلقائياً
    for (const [roll, why] of [[rBad, 'توب خامة بالمتر مُدخل بالوزن'], [rNoW, 'خامة كيلو وتوبها بالطول بلا وزن مسجّل']] as const) {
      const r0 = await tx(() => call('POST', '/api/stock-reservations', { customerId: cust, rollIds: [roll], confirm: true }));
      assert.ok(r0.statusCode >= 400, why + ' لا يُحجز: ' + r0.body);
      console.log('رفض (' + why + '):', JSON.parse(r0.body).message);
    }
    const cr = await call('POST', '/api/stock-reservations', { customerId: cust, rollIds: [rM1, rM2, rK1, rK2], confirm: true });
    assert.equal(cr.statusCode, 201, cr.body);
    const resId = cr.json().data.id as string;
    const sd = await call('POST', `/api/stock-reservations/send/${resId}`, {});
    assert.equal(sd.statusCode, 200, sd.body);
    const invId = (await q('SELECT sales_invoice_id AS i FROM stock_reservations WHERE id=$1', [resId]))[0].i as string;
    const dl = await q('SELECT id, unit, quantity::float AS qty, fabric_roll_id FROM sales_invoice_lines WHERE invoice_id=$1 ORDER BY line_no', [invId]);
    const byRoll = (id: string) => dl.find((l: { fabric_roll_id: string }) => l.fabric_roll_id === id) as { id: string; unit: string; qty: number };
    assert.deepEqual([byRoll(rM1).unit, byRoll(rM2).unit, byRoll(rK1).unit, byRoll(rK2).unit], ['meter', 'meter', 'kg', 'kg']);
    assert.deepEqual([byRoll(rM1).qty, byRoll(rM2).qty, byRoll(rK1).qty, byRoll(rK2).qty], [100, 60, 40, 18], 'الكيلو = الوزن الصافي، والمتر = الطول');
    const before = await snap('بعد الحجز (قبل الاعتماد)', invId);
    assert.deepEqual(before.rolls.map((r: { status: string }) => r.status), ['RESERVED', 'RESERVED', 'RESERVED', 'RESERVED', 'AVAILABLE', 'AVAILABLE']);
    assert.equal(before.ar, 0);

    // ───── 2) تسعير: متر × سعر المتر + كيلو × سعر الكيلو، إجمالي واحد ─────
    const pr = await call('PUT', `/api/sales-invoices/${invId}/draft-pricing`, { lines: [
      { lineId: byRoll(rM1).id, unitPrice: 4 }, { lineId: byRoll(rM2).id, unitPrice: 4 }, { lineId: byRoll(rK1).id, unitPrice: 10 }, { lineId: byRoll(rK2).id, unitPrice: 10 },
    ] });
    assert.equal(pr.statusCode, 200, pr.body);
    const total = 100 * 4 + 60 * 4 + 40 * 10 + 18 * 10; // 640 + 580 = 1220
    assert.equal(Number((await q('SELECT total_amount FROM sales_invoices WHERE id=$1', [invId]))[0].total_amount), total);

    // ───── 3) الاعتماد: خصم المخزون، التكلفة، القيود، رصيد العميل ─────
    const { confirmSalesInvoice } = await import('../services/salesInvoiceService.js');
    await confirmSalesInvoice(fakeClient as never, co, adm, invId);
    const after = await snap('بعد الاعتماد (البيع)', invId);
    assert.deepEqual(after.rolls.map((r: { len: number }) => r.len), [0, 0, 0, 0, 30, 25], 'الأتواب الأربعة بيعت كاملة؛ غير المباعة لم تتأثر');
    assert.equal(after.ar, total, 'رصيد العميل = إجمالي الفاتورة (متر + كيلو) مرة واحدة');
    // التكلفة: المتر × تكلفة المتر، والكيلو × تكلفة الكيلو (للتوب الواحد بوحدته)
    const costTotal = after.lines.reduce((s: number, l: { ct: number | null }) => s + Number(l.ct ?? 0), 0);
    console.log('إجمالي التكلفة المحفوظ', costTotal, 'الربح', total - costTotal);
    assert.ok(after.lines.every((l: { cost_source: string | null }) => l.cost_source !== null), 'لقطة تكلفة لكل سطر');
    // مدين الذمم = دائن الإيراد (قيد متوازن)
    const bal = await q('SELECT COALESCE(SUM(debit),0)::float AS d, COALESCE(SUM(credit),0)::float AS c FROM journal_lines WHERE company_id=$1', [co]);
    assert.equal(Math.round(bal[0].d * 100), Math.round(bal[0].c * 100), 'القيود متوازنة');

    // تقارير: الأرباح (متر وكيلو معاً) وتقرير المواد المباعة
    const pd = await call('GET', '/api/reports/financial/profit-details');
    assert.equal(pd.statusCode, 200, pd.body);
    console.log('profit-details', pd.body.slice(0, 900));
    const sm = await call('GET', '/api/inventory/rolls/sold-material-report');
    assert.equal(sm.statusCode, 200, sm.body);
    const smRows = sm.json().data as Array<{ unit: string; quantity: string; meters: string; kg: string; unit_price: string }>;
    console.log('sold-materials', JSON.stringify(smRows.map((r) => [r.unit, r.quantity, r.meters, r.kg, r.unit_price])));
    assert.equal(smRows.reduce((t, r) => t + Number(r.meters), 0), 160, 'الأمتار المباعة لا تشمل الكيلو');
    assert.equal(smRows.reduce((t, r) => t + Number(r.kg), 0), 58, 'الكيلوغرامات المباعة منفصلة');

    // ───── 4) مرتجع جزئي: 20 م من توب المتر و10 كغ من توب الكيلو ─────
    const sl = await q('SELECT id, fabric_roll_id, unit_price::float AS p FROM sales_invoice_lines WHERE invoice_id=$1', [invId]);
    const sline = (roll: string) => sl.find((l: { fabric_roll_id: string }) => l.fabric_roll_id === roll) as { id: string; p: number };
    const mkReturn = async (parts: Array<{ roll: string; qty: number; unit: 'meter' | 'kg'; item: string }>) => {
      const r = await call('POST', '/api/returns', { returnType: 'SALES_RETURN', customerId: cust, originalSalesInvoiceId: invId, currencyCode: 'USD', settlementType: 'CREDIT_BALANCE', lines: parts.map((p) => ({
        description: 'مرتجع', quantity: p.qty, unit: p.unit, unitPrice: sline(p.roll).p, fabricRollId: p.roll, fabricItemId: p.item, originalSalesInvoiceLineId: sline(p.roll).id })) });
      assert.equal(r.statusCode, 201, r.body);
      const id = (r.json().data.id ?? r.json().data.returnId) as string;
      const c = await call('PATCH', `/api/returns/${id}/confirm`, {});
      assert.equal(c.statusCode, 200, c.body);
      return id;
    };
    await mkReturn([{ roll: rM1, qty: 20, unit: 'meter', item: itM }, { roll: rK1, qty: 10, unit: 'kg', item: itK }]);
    const afterPartial = await snap('بعد المرتجع الجزئي (20 م + 10 كغ)', invId);
    assert.equal(afterPartial.ar, total - (20 * 4 + 10 * 10), 'رصيد العميل يُخفَّض بـ 80 (متر) + 100 (كيلو)');
    const rl = (b: string) => afterPartial.rolls.find((r: { barcode: string }) => r.barcode === b) as { len: number; status: string };
    assert.equal(rl('0004001').len, 20, 'المتر عاد بالمتر'); assert.equal(rl('0004003').len, 10, 'الكيلو عاد بالكيلو');

    // ───── 5) مرتجع كامل لما تبقّى (80 م، 60 م، 30 كغ، 18 كغ) ─────
    await mkReturn([{ roll: rM1, qty: 80, unit: 'meter', item: itM }, { roll: rM2, qty: 60, unit: 'meter', item: itM }, { roll: rK1, qty: 30, unit: 'kg', item: itK }, { roll: rK2, qty: 18, unit: 'kg', item: itK }]);
    const afterFull = await snap('بعد المرتجع الكامل', invId);
    assert.equal(afterFull.ar, 0, 'رصيد العميل صفر بعد إرجاع كل شيء');
    assert.equal(afterFull.rolls.find((r: { barcode: string }) => r.barcode === '0004001')!.len, 100);
    assert.equal(afterFull.rolls.find((r: { barcode: string }) => r.barcode === '0004003')!.len, 40);
    // ───── 6) خامة بالكيلو وتوبها مُدخل بالطول (60 م، وزنه 18 كغ، تكلفة المتر 3): يُباع كاملاً بوزنه، وتكلفة الكيلو = التكلفة الكلية ÷ الوزن ─────
    const rKL = await mk({ itemId: itK, lengthM: 60, actualWeightKg: 18, barcode: '0004007', unitCost: 3 });
    const cr2 = await call('POST', '/api/stock-reservations', { customerId: cust, rollIds: [rKL], confirm: true });
    assert.equal(cr2.statusCode, 201, cr2.body);
    assert.equal((await call('POST', `/api/stock-reservations/send/${cr2.json().data.id}`, {})).statusCode, 200);
    const inv2 = (await q('SELECT sales_invoice_id AS i FROM stock_reservations WHERE id=$1', [cr2.json().data.id]))[0].i as string;
    const l2 = (await q('SELECT id, unit, quantity::float AS qty FROM sales_invoice_lines WHERE invoice_id=$1', [inv2]))[0] as { id: string; unit: string; qty: number };
    assert.deepEqual([l2.unit, l2.qty], ['kg', 18], 'سطر كيلو بوزن التوب الفعلي');
    assert.equal((await call('PUT', `/api/sales-invoices/${inv2}/draft-pricing`, { lines: [{ lineId: l2.id, unitPrice: 10 }] })).statusCode, 200);
    // كمية لا تطابق وزن التوب المسجّل تُرفض (التوب يُباع كاملاً)
    await q('UPDATE sales_invoice_lines SET quantity=10, line_total=100 WHERE id=$1', [l2.id]);
    await assert.rejects(() => tx(() => confirmSalesInvoice(fakeClient as never, co, adm, inv2)), /لا تطابق وزنه المسجّل/);
    await q('UPDATE sales_invoice_lines SET quantity=18, line_total=180 WHERE id=$1', [l2.id]);
    await confirmSalesInvoice(fakeClient as never, co, adm, inv2);
    const sl2 = (await q('SELECT cost_unit_price::float AS cu, cost_total::float AS ct FROM sales_invoice_lines WHERE id=$1', [l2.id]))[0] as { cu: number; ct: number };
    console.log('kg-on-length-roll cost', JSON.stringify(sl2));
    assert.equal(sl2.ct, 180, 'تكلفة التوب الكاملة (60 م × 3)'); assert.equal(sl2.cu, 10, 'تكلفة الكيلو = 180 ÷ 18');
    assert.equal((await q("SELECT status, length_m::float AS l FROM fabric_rolls WHERE barcode='0004007'"))[0].status, 'SOLD');
    const mkReturn2 = async (qty: number) => {
      const r = await call('POST', '/api/returns', { returnType: 'SALES_RETURN', customerId: cust, originalSalesInvoiceId: inv2, currencyCode: 'USD', settlementType: 'CREDIT_BALANCE', lines: [{
        description: 'مرتجع', quantity: qty, unit: 'kg', unitPrice: 10, fabricRollId: rKL, fabricItemId: itK, originalSalesInvoiceLineId: l2.id }] });
      assert.equal(r.statusCode, 201, r.body);
      const c = await call('PATCH', `/api/returns/${r.json().data.id ?? r.json().data.returnId}/confirm`, {});
      assert.equal(c.statusCode, 200, c.body);
    };
    const glNet = async (k: string) => Number((await q(`SELECT COALESCE(SUM(jl.debit-jl.credit),0)::float AS n FROM journal_lines jl JOIN gl_accounts ga ON ga.id=jl.gl_account_id WHERE jl.company_id=$1 AND ga.system_key=$2`, [co, k]))[0].n);
    const cogsBefore = await glNet('GL_COGS');
    await mkReturn2(6); // ثلث الوزن ⇒ ثلث الطول (20 م) وثلث التكلفة (60)
    assert.equal(Number((await q("SELECT length_m FROM fabric_rolls WHERE barcode='0004007'"))[0].length_m), 20, 'استُعيد 20 م (تناسبياً) لا 6 م');
    assert.equal(Math.round((cogsBefore - (await glNet('GL_COGS'))) * 100) / 100, 60, 'عُكست تكلفة 60');
    await mkReturn2(12);
    assert.equal(Number((await q("SELECT length_m FROM fabric_rolls WHERE barcode='0004007'"))[0].length_m), 60, 'عاد التوب كاملاً 60 م');
    assert.equal(Math.round((cogsBefore - (await glNet('GL_COGS'))) * 100) / 100, 180, 'عُكست كامل التكلفة 180');
    console.log('after kg-on-length returns: roll 60 m, COGS reversed 180');

    // تجاوز المرتجع للمباع مرفوض لكل وحدة
    const over = await call('POST', '/api/returns', { returnType: 'SALES_RETURN', customerId: cust, originalSalesInvoiceId: invId, currencyCode: 'USD', lines: [{ description: 'زيادة', quantity: 1, unit: 'kg', unitPrice: 10, fabricRollId: rK1, fabricItemId: itK, originalSalesInvoiceLineId: sline(rK1).id }] });
    assert.ok(over.statusCode >= 400, 'لا مرتجع فوق المباع: ' + over.body);

    // ───── 7) إدخال الوزن الصافي لتوب الطول (خامة كيلو): لا يغيّر الباركود/الطول/التكلفة، ثم يصبح قابلاً للحجز والبيع ─────
    const before7 = (await q('SELECT barcode, length_m::float AS len, unit_cost::float AS uc, status FROM fabric_rolls WHERE id=$1', [rNoW]))[0];
    const w1 = await call('PATCH', `/api/inventory/rolls/${rNoW}/missing-fields`, { weightKg: 9.5 });
    assert.equal(w1.statusCode, 200, w1.body);
    const after7 = (await q('SELECT barcode, length_m::float AS len, unit_cost::float AS uc, status, actual_weight_kg::float AS w FROM fabric_rolls WHERE id=$1', [rNoW]))[0];
    assert.deepEqual([after7.barcode, after7.len, after7.uc, after7.status], [before7.barcode, before7.len, before7.uc, before7.status]);
    assert.equal(after7.w, 9.5);
    const w2 = await call('PATCH', `/api/inventory/rolls/${rNoW}/missing-fields`, { weightKg: 12 });
    assert.ok(w2.statusCode >= 400, 'لا استبدال لوزن مسجّل: ' + w2.body);
    assert.equal((await q("SELECT count(*)::int AS n FROM audit_logs WHERE entity_id=$1 AND action='ROLL_MISSING_FIELD_FILLED'", [rNoW]))[0].n, 1);
    const r7 = await call('POST', '/api/stock-reservations', { customerId: cust, rollIds: [rNoW], confirm: true });
    assert.equal(r7.statusCode, 201, r7.body);
    const s7 = await call('POST', `/api/stock-reservations/send/${r7.json().data.id}`, {});
    assert.equal(s7.statusCode, 200, s7.body);
    const l7 = (await q('SELECT unit, quantity::float AS qty FROM sales_invoice_lines WHERE invoice_id=(SELECT sales_invoice_id FROM stock_reservations WHERE id=$1)', [r7.json().data.id]))[0];
    assert.deepEqual([l7.unit, l7.qty], ['kg', 9.5], 'يُباع التوب بوزنه المسجّل بالكيلو');
  } finally {
    setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
