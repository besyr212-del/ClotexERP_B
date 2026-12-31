import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/** C-031: رفض مفهوم بدل «خطأ في الخادم» في استلام المصنعية والبيع والقص، وباركودات الخيط بلا تكرار (اتصالات حقيقية متوازية). */
test('C-031: clear refusals and yarn barcodes', { skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1' }, async (t) => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '55483');
  const schema = 'c031_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  const pool = new pg.Pool({ connectionString: url.href, max: 6, options: `-c search_path=${schema},public` });
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  const { buildApp } = await import('../app.js');
  const app = await buildApp();
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await admin.query(`SET search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const f of (await readdir(dir)).filter((x) => x.endsWith('.sql')).sort()) await admin.query(await readFile(new URL(f, dir), 'utf8'));
    const q = async (sql: string, p: unknown[] = []) => (await admin.query(sql, p)).rows;
    const id = async (sql: string, p: unknown[]) => (await q(`${sql} RETURNING id`, p))[0].id as string;

    const co = await id("INSERT INTO companies(code,name,is_active) VALUES ('TR','فرع',true)", []);
    const user = await id("INSERT INTO users(company_id,username,password_hash,role,is_active) VALUES ($1,'adm','x','admin',true)", [co]);
    const raw = await id("INSERT INTO warehouses(company_id,code,name,fabric_stage) VALUES ($1,'W1','خام','RAW')", [co]);
    const fin = await id("INSERT INTO warehouses(company_id,code,name,fabric_stage) VALUES ($1,'W2','جاهز','FINISHED')", [co]);
    const sup = await id("INSERT INTO suppliers(company_id,code,name,is_processing_party) VALUES ($1,'S1','مصبغة',true)", [co]);
    const cust = await id("INSERT INTO customers(company_id,code,name) VALUES ($1,'C1','عميل')", [co]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(admin as never, co, { planCode: 'FULL', activatedAt: new Date().toISOString(), keySuffix: 'C031' } as never);
    setPoolOverrideForTests(pool as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const headers = { authorization: `Bearer ${signAuthToken({ sub: user, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false })}` };
    const post = async (path: string, payload: unknown) => { const r = await app.inject({ method: 'POST', url: path, headers, payload: payload as never }); return { status: r.statusCode, raw: r.body, ...r.json() } as { status: number; raw: string; code: string; message: string; conflict: Record<string, unknown>; data: Record<string, string> & { rollIds: string[] } }; };
    const count = async (table: string) => Number((await q(`SELECT count(*) AS n FROM ${table} WHERE company_id=$1`, [co]))[0].n);

    // خامتان: لكل منهما شجرة تصنيف بلون معتمد واحد
    const fabric = async (code: string, name: string, color: string, colorCode: string) => {
      const cat = (parent: string | null, c: string, n: string) => id("INSERT INTO fabric_categories(company_id,parent_id,code,name,fabric_stage) VALUES ($1,$2,$3,$4,'FINISHED')", [co, parent, c, n]);
      await cat(await cat(await cat(await cat(null, '', name), code, ''), '', color), colorCode, colorCode);
      return id("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,$2,$2,$3,'FINISHED')", [co, code, name]);
    };
    const itA = await fabric('303', 'TOKYO', 'بيج', 'V4'), itB = await fabric('404', 'OSAKA', 'أسود', 'K1');
    const svc = await id("INSERT INTO external_job_preparation_types(company_id,name,sort_order,domain) VALUES ($1,'صباغة',1,'FABRIC')", [co]);
    await q('INSERT INTO supplier_external_services(company_id,supplier_id,service_id) VALUES ($1,$2,$3)', [co, sup, svc]);
    let n = 0;
    const sent = async (item: string) => id("INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,actual_weight_kg,status) VALUES ($1,$2,$3,$4,100,40,'AVAILABLE')", [co, `R${++n}`, item, raw]);
    const newJob = async () => {
      const r = await post('/api/external-jobs/processing', { supplierId: sup, fabricStage: 'RAW', sourceWarehouseId: raw, rollIds: [await sent(itA), await sent(itA), await sent(itB), await sent(itB)], services: [{ serviceId: svc, quantity: 400, basis: 'METER' }] });
      assert.equal(r.status, 201, r.raw);
      return { id: r.data.id, svc: (await q('SELECT id FROM external_job_services WHERE job_id=$1', [r.data.id]))[0].id as string };
    };
    const lines = (secondCode: string) => [
      { itemId: itB, lengthM: 90, weightKg: 36, barcode: `${++n}C`, colorName: 'أسود', colorCode: 'K1' },
      { itemId: itA, lengthM: 90, weightKg: 36, barcode: `${n}B`, colorName: 'بيج', colorCode: secondCode },
      { itemId: itA, lengthM: 90, weightKg: 36, barcode: `${n}A`, colorName: 'بيج', colorCode: 'V4' },
      { itemId: itB, lengthM: 90, weightKg: 36, barcode: `${n}D`, colorName: 'أسود', colorCode: 'K1', defective: true, defectReason: 'DYE_HOUSE', responsibleParty: 'المصبغة' },
    ];
    const receive = (job: { id: string; svc: string }, body: unknown[]) => post(`/api/external-jobs/${job.id}/lifecycle/returns`, { requestId: randomUUID(), destinationWarehouseId: fin, dyePaperNo: 'P1', completedServiceIds: [job.svc], lines: body });

    const job = await newJob();
    await t.test('لون يخالف الشجرة في التوب الثاني: 409 برسالته ورقم التوب، ولا يُحفظ أي توب', async () => {
      const before = [await count('fabric_rolls'), await count('external_job_return_batches'), await count('inventory_movements')];
      const r = await receive(job, lines('V9'));
      assert.equal(r.status, 409, r.raw);
      assert.equal(r.code, 'CLASSIFICATION_CONFLICT');
      assert.match(r.message, /^تعارض تصنيف: .*بيج/);
      assert.equal(r.conflict.line, 2);
      assert.match(String(r.conflict.barcode), /B$/);
      assert.deepEqual([r.conflict.kind, String(r.conflict.colorCode).toLowerCase(), r.conflict.treeCodes], ['TREE', 'v9', 'v4']);
      assert.deepEqual([await count('fabric_rolls'), await count('external_job_return_batches'), await count('inventory_movements')], before);
    });

    await t.test('خامتان و4 أتواب أحدها معيب بألوان صحيحة: يُحفظ الاستلام، وبعده لون يخالف المخزون يُرفض بوضوح', async () => {
      const r = await receive(job, lines('V4'));
      assert.equal(r.status, 200, r.raw);
      assert.equal(r.data.rollIds.length, 4);
      const other = await receive(await newJob(), lines('K1'));
      assert.deepEqual([other.status, other.code, other.conflict.line], [409, 'CLASSIFICATION_CONFLICT', 2], other.raw);
    });

    await t.test('الاستلام المرحّل من البرنامج القديم: الرسالة نفسها ورقم التوب', async () => {
      await q('INSERT INTO external_mfg_settings(company_id,legacy_receipt_enabled) VALUES ($1,true)', [co]);
      const r = await post('/api/supplier-external/legacy-receipt', { requestId: randomUUID(), supplierId: sup, serviceIds: [svc], supplierReceiptNo: 'L1', billingStatus: 'UNBILLED', destinationWarehouseId: fin,
        lines: lines('V9').map((l) => ({ ...l, entryBasis: 'LENGTH' })) });
      assert.deepEqual([r.status, r.code, r.conflict?.line], [409, 'CLASSIFICATION_CONFLICT', 2], r.raw);
    });

    await t.test('خطأ غير متوقع: 500 برقم متابعة يطابق السجل، بلا نص داخلي', async () => {
      await q(`CREATE FUNCTION c031_boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'internal secret'; END $$`);
      await q('CREATE TRIGGER c031_boom BEFORE INSERT ON external_job_return_batches FOR EACH ROW EXECUTE FUNCTION c031_boom()');
      const r = await receive(await newJob().catch(() => job), lines('V4'));
      await q('DROP TRIGGER c031_boom ON external_job_return_batches');
      assert.equal(r.status, 500, r.raw);
      assert.match(r.message, /رقم المتابعة req-/);
      assert.doesNotMatch(r.raw, /secret/);
    });

    await t.test('منع بيع وحجز وقص توب إنتاج قبل اعتماد تكلفته: 409 بالسبب لا «خطأ في الخادم»', async () => {
      const reason = 'يجب اعتماد تكلفة أمر الإنتاج قبل حجز أو بيع الرولات';
      const roll = await id("INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,actual_weight_kg,status) VALUES ($1,'PROD1',$2,$3,50,10,'AVAILABLE')", [co, itA, fin]);
      // الحارس نفسه بشرط مبسّط: أمر إنتاج كامل خارج نطاق هذا الاختبار
      const [{ def }] = await q("SELECT pg_get_functiondef('guard_manufacturing_uncosted_sale'::regproc) AS def");
      assert.ok(String(def).includes(reason) && /ERRCODE\s*=\s*'23514'/.test(String(def)), 'نص الحارس ورمزه كما هما في القاعدة');
      await q(`CREATE FUNCTION c031_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF OLD.barcode='PROD1' THEN RAISE EXCEPTION '${reason}' USING ERRCODE='23514'; END IF; RETURN NEW; END $$`);
      await q('CREATE TRIGGER c031_guard BEFORE UPDATE ON fabric_rolls FOR EACH ROW EXECUTE FUNCTION c031_guard()');
      const sale = await post('/api/sales-invoices', { invoiceNo: 'AUTO', invoiceDate: '2026-12-30', customerId: cust, warehouseId: fin, currencyCode: 'USD', subtotal: 100, discountTotal: 0, taxTotal: 0, totalAmount: 100, paidAmount: 0, remainingAmount: 100, paymentStatus: 'unpaid', confirm: true,
        lines: [{ fabricRollId: roll, fabricItemId: itA, warehouseId: fin, description: 'بيع', quantity: 50, unit: 'meter', unitPrice: 2, lineTotal: 100 }] });
      const cut = await post('/api/inventory/rolls/cut', { originalRollId: roll, cutLengthM: 5, customerId: cust, deferPricing: true, currencyCode: 'USD' });
      const hold = await post('/api/stock-reservations', { customerId: cust, rollIds: [roll] });
      await q('DROP TRIGGER c031_guard ON fabric_rolls');
      for (const [name, r] of Object.entries({ sale, cut, hold })) assert.deepEqual([name, r.status, r.message], [name, 409, reason], r.raw);
    });

    const yarnInvoice = (tag: string) => post('/api/purchase-invoices', { invoiceNo: 'AUTO', invoiceDate: '2026-12-30', supplierId: sup, warehouseId: raw, currencyCode: 'USD', subtotal: 160, discountTotal: 0, taxTotal: 0, totalAmount: 160, paidAmount: 0, remainingAmount: 160, paymentStatus: 'unpaid', confirm: true,
      lines: ['سداء', 'لحمة'].map((name) => ({ description: `${name} ${tag}`, materialKind: 'YARN', warehouseId: raw, quantity: 20, unit: 'kg', unitPrice: 4, lineTotal: 80, metadata: { materialName: `${name} ${tag}`, designCode: `${name}-${tag}` } })) });
    await t.test('فاتورة شراء بخيطين: باركودان مختلفان', async () => {
      const r = await yarnInvoice('1');
      assert.equal(r.status, 201, r.raw);
      const lots = await q('SELECT barcode, weight_kg::float AS kg FROM yarn_lots WHERE company_id=$1', [co]);
      assert.deepEqual([lots.length, new Set(lots.map((l) => l.barcode)).size, lots.map((l) => l.kg)], [2, 2, [20, 20]]);
    });
    await t.test('ثلاث فواتير خيط في اللحظة نفسها: كلها تُحفظ وستة باركودات مختلفة', async () => {
      const all = await Promise.all(['2', '3', '3'].map(yarnInvoice));
      for (const r of all) assert.equal(r.status, 201, r.raw);
      const lots = await q('SELECT barcode FROM yarn_lots WHERE company_id=$1', [co]);
      assert.equal(new Set(lots.map((l) => l.barcode)).size, 8);
    });
  } finally {
    await app.close();
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
    await admin.end();
  }
});
