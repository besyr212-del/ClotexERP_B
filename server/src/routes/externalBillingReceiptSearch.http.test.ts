import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/**
 * اختبار البحث برقم مستند الاستلام (DS0000012 كاملاً أو 12 مختصراً) داخل مربع البحث الحالي
 * لشاشة «مصنعيات بانتظار التسعير والفوترة»، مع التحقق من عدم كسر خيارات البحث الحالية وعزل الشركات.
 */
test('external billing search: receipt_no full (DS0000012) & short (12) without breaking existing filters or tenant isolation', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'ebsrch_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
      await db.query(await readFile(new URL(file, dir), 'utf8'));
    }

    let sp = 0;
    const fakeClient = {
      query: (sql: string, params?: unknown[]) => {
        const t = String(sql).trim().toUpperCase();
        if (t === 'BEGIN' || t.startsWith('BEGIN ')) return db.query(`SAVEPOINT sp${++sp}`);
        if (t === 'COMMIT') return db.query(`RELEASE SAVEPOINT sp${sp--}`);
        if (t === 'ROLLBACK') return db.query(`ROLLBACK TO SAVEPOINT sp${sp--}`);
        return db.query(sql, params);
      },
      release: () => undefined,
      on: () => undefined,
    };
    setPoolOverrideForTests({
      connect: async () => fakeClient,
      query: (sql: string, params?: unknown[]) => db.query(sql, params),
      on: () => undefined,
    });
    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;

    const coA = randomUUID(), coB = randomUUID();
    const accA = randomUUID(), accB = randomUUID();
    const whA = randomUUID(), whB = randomUUID();
    const supA = randomUUID(), supB = randomUUID();
    const itCotton = randomUUID(), itLinen = randomUUID();

    await q("INSERT INTO companies(id,code,name,is_active) VALUES ($1,'A','شركة أ',true),($2,'B','شركة ب',true)", [coA, coB]);
    await q(
      "INSERT INTO users(id,company_id,username,password_hash,role,is_active,perm_mode) VALUES ($1,$3,'accA','x','accountant',true,'ROLE'),($2,$4,'accB','x','accountant',true,'ROLE')",
      [accA, accB, coA, coB],
    );
    await q("INSERT INTO warehouses(id,company_id,code,name,fabric_stage) VALUES ($1,$3,'WA','جاهز أ','FINISHED'),($2,$4,'WB','جاهز ب','FINISHED')", [whA, whB, coA, coB]);
    await q("INSERT INTO suppliers(id,company_id,code,name,is_active,is_processing_party) VALUES ($1,$3,'SA','مصبغة النور',true,true),($2,$4,'SB','مصبغة أخرى',true,true)", [supA, supB, coA, coB]);
    await q("INSERT INTO fabric_items(id,company_id,name,internal_code,design_code,is_active) VALUES ($1,$3,'قطن ممشط','CT1','D-1',true),($2,$3,'كتان فاخر','LN1','D-2',true)", [itCotton, itLinen, coA]);

    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, coA, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'A' } as never);
    await setCompanyActivationStatus(fakeClient as never, coB, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'B' } as never);

    const { signAuthToken } = await import('../middleware/auth.js');
    const tokA = signAuthToken({ sub: accA, companyId: coA, username: 'accA', role: 'accountant', permissions: [], isPlatformAdmin: false });

    const seedDoc = async (o: {
      co: string; sup: string; wh: string; item: string | null;
      jobNo: string; legacyDispatchNo?: string | null; dyePaperNo: string; slipNo: string;
    }) => {
      const jobId = randomUUID(), svcId = randomUUID(), batchId = randomUUID(), slipId = randomUUID(), lineId = randomUUID();
      await q(
        `INSERT INTO external_jobs(id,company_id,job_no,supplier_id,document_status,legacy_dispatch_no)
         VALUES ($1,$2,$3,$4,'CONFIRMED',$5)`,
        [jobId, o.co, o.jobNo, o.sup, o.legacyDispatchNo ?? null],
      );
      await q(
        `INSERT INTO external_job_services(id,company_id,job_id,name,quantity,basis)
         VALUES ($1,$2,$3,'صباغة',100,'METER')`,
        [svcId, o.co, jobId],
      );
      await q(
        `INSERT INTO external_job_return_batches(id,company_id,job_id,request_id,request_hash,dye_paper_no)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [batchId, o.co, jobId, randomUUID(), 'h-' + randomUUID(), o.dyePaperNo],
      );
      await q(
        `INSERT INTO intake_dispatch_slips(id,company_id,slip_no,slip_type,warehouse_id,supplier_id,external_job_id,return_batch_id)
         VALUES ($1,$2,$3,'STOCK',$4,$5,$6,$7)`,
        [slipId, o.co, o.slipNo, o.wh, o.sup, jobId, batchId],
      );
      await q(
        `INSERT INTO external_service_billing_lines(id,company_id,supplier_id,job_id,job_service_id,fabric_item_id,batch_id,pricing_unit,received_qty,accepted_qty,billable_qty,status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'METER',100,100,100,'PENDING')`,
        [lineId, o.co, o.sup, jobId, svcId, o.item, batchId],
      );
      return lineId;
    };

    await seedDoc({ co: coA, sup: supA, wh: whA, item: itCotton, jobNo: 'EX0000001', dyePaperNo: 'PAPER-ALPHA', legacyDispatchNo: 'LEG-555', slipNo: 'DS0000012' });
    await seedDoc({ co: coA, sup: supA, wh: whA, item: itLinen, jobNo: 'EX0000002', dyePaperNo: 'PAPER-BETA', slipNo: 'DS0000112' });
    await seedDoc({ co: coA, sup: supA, wh: whA, item: itLinen, jobNo: 'EX0000003', dyePaperNo: 'PAPER-GAMMA', slipNo: 'DS0000120' });
    await seedDoc({ co: coA, sup: supA, wh: whA, item: itLinen, jobNo: 'EX0000004', dyePaperNo: 'PAPER-DELTA', slipNo: 'DS0000021' });
    // Company B with the SAME receipt number DS0000012 (must never leak into Company A)
    await seedDoc({ co: coB, sup: supB, wh: whB, item: null, jobNo: 'EX0000099', dyePaperNo: 'PAPER-COB', slipNo: 'DS0000012' });

    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    await app.ready();

    const search = async (term: string) => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/external-billing/lines?${new URLSearchParams({ search: term })}`,
        headers: { Authorization: `Bearer ${tokA}` },
      });
      assert.equal(res.statusCode, 200, res.body);
      const body = JSON.parse(res.body) as { ok: boolean; data: Array<{ receipt_no: string; job_no: string }> };
      return body.data.map((r) => `${r.job_no}:${r.receipt_no}`).sort();
    };

    // Full receipt number & variations
    assert.deepEqual(await search('DS0000012'), ['EX0000001:DS0000012']);
    assert.deepEqual(await search('ds0000012'), ['EX0000001:DS0000012']);
    assert.deepEqual(await search('  DS0000012  '), ['EX0000001:DS0000012']);

    // Short receipt number without prefix/leading zeros (must NOT falsely match 112, 120, or 21)
    assert.deepEqual(await search('12'), ['EX0000001:DS0000012']);
    assert.deepEqual(await search('012'), ['EX0000001:DS0000012']);
    assert.deepEqual(await search('0000012'), ['EX0000001:DS0000012']);
    assert.deepEqual(await search('DS12'), ['EX0000001:DS0000012']);
    assert.deepEqual(await search('ds-12'), ['EX0000001:DS0000012']);
    assert.deepEqual(await search('DS 12'), ['EX0000001:DS0000012']);

    // Other receipt numbers and partial prefix
    assert.deepEqual(await search('112'), ['EX0000002:DS0000112']);
    assert.deepEqual(await search('120'), ['EX0000003:DS0000120']);
    assert.deepEqual(await search('DS000011'), ['EX0000002:DS0000112']);
    // '0' still matches existing j.job_no ILIKE '%0%' (EX0000001..4); non-existent receipt numbers return empty
    assert.equal((await search('0')).length, 4);
    assert.deepEqual(await search('DS0000000'), []);
    assert.deepEqual(await search('999'), []);
    assert.deepEqual(await search('DS0000999'), []);

    // All 5 existing search fields still work intact
    assert.deepEqual(await search('EX0000004'), ['EX0000004:DS0000021']);
    assert.deepEqual(await search('PAPER-BETA'), ['EX0000002:DS0000112']);
    assert.deepEqual(await search('LEG-555'), ['EX0000001:DS0000012']);
    assert.deepEqual(await search('قطن ممشط'), ['EX0000001:DS0000012']);
    assert.equal((await search('مصبغة النور')).length, 4);

    // Tenant isolation: Company B's DS0000012 / EX0000099 never appears
    assert.deepEqual(await search('EX0000099'), []);
    assert.deepEqual(await search('PAPER-COB'), []);

    await app.close();
  } finally {
    await db.query('ROLLBACK').catch(() => undefined);
    setPoolOverrideForTests(null);
    await db.end();
  }
});
