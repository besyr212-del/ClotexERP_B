import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { ROLL_TAXONOMY_MESSAGES } from '../services/rollSearchTaxonomyStatusService.js';

test('N-0232: unified rolls search across inventory, taxonomy tree, movements log & 3 branches', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'n0232_' + randomUUID().replaceAll('-', '');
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
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');

    // 3 branches: Egypt, Turkey, Syria
    const eg = randomUUID(), tr = randomUUID(), sy = randomUUID();
    const egAdmin = randomUUID(), egRestricted = randomUUID(), trAdmin = randomUUID(), syAdmin = randomUUID();
    for (const [cid, code, name, uid, uname] of [
      [eg, 'EG', 'مصر', egAdmin, 'eg_adm'],
      [tr, 'TR', 'تركيا', trAdmin, 'tr_adm'],
      [sy, 'SY', 'سوريا', syAdmin, 'sy_adm'],
    ] as const) {
      await q('INSERT INTO companies(id,code,name,is_active) VALUES ($1,$2,$3,true)', [cid, code, name]);
      await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,$3,'x','admin',true)", [uid, cid, uname]);
      await setCompanyActivationStatus(fakeClient as never, cid, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    }

    // Warehouses in Egypt (wh1 authorized, wh2 unauthorized for egRestricted)
    const egWh1 = randomUUID(), egWh2 = randomUUID(), trWh = randomUUID(), syWh = randomUUID();
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W1','مستودع مصر الرئيسي'),($3,$2,'W2','مستودع مصر الثانوي')", [egWh1, eg, egWh2]);
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'TW','مستودع تركيا')", [trWh, tr]);
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'SW','مستودع سوريا')", [syWh, sy]);

    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,perm_mode) VALUES ($1,$2,'eg_lim','x','viewer',true,'CUSTOM')", [egRestricted, eg]);
    await q('INSERT INTO user_warehouses(user_id,warehouse_id,company_id) VALUES ($1,$2,$3)', [egRestricted, egWh1, eg]);
    for (const code of ['p:inventory.rolls.view', 'p:inventory.items.view', 'p:inventory.movements.view']) {
      await q('INSERT INTO user_permission_grants(user_id,company_id,permission_code) VALUES ($1,$2,$3)', [egRestricted, eg, code]);
    }

    // Pattern for filter test
    const patId = randomUUID();
    await q("INSERT INTO fabric_patterns(id,company_id,name) VALUES ($1,$2,'مقلم')", [patId, eg]);

    // Egypt Taxonomy Tree + Items covering all states
    // 1) OUT_OF_STOCK: 266000 (FINISHED), sold roll + movement history + exhausted variant + tree color
    const catL1Vel = randomUUID(), catL2Out = randomUUID(), catL3Out = randomUUID(), catL4Out = randomUUID();
    await q("INSERT INTO fabric_categories(id,company_id,code,name,fabric_stage,is_active) VALUES ($1,$2,'SV','مخمل صيفي','FINISHED',true)", [catL1Vel, eg]);
    await q("INSERT INTO fabric_categories(id,company_id,parent_id,code,name,fabric_stage,is_active) VALUES ($1,$2,$3,'266000','266000','FINISHED',true)", [catL2Out, eg, catL1Vel]);
    await q("INSERT INTO fabric_categories(id,company_id,parent_id,code,name,fabric_stage,is_active) VALUES ($1,$2,$3,'','أزرق سماوي','FINISHED',true)", [catL3Out, eg, catL2Out]);
    await q("INSERT INTO fabric_categories(id,company_id,parent_id,code,name,fabric_stage,is_active) VALUES ($1,$2,$3,'V7','V7','FINISHED',true)", [catL4Out, eg, catL3Out]);

    const itemOut = randomUUID(), colRed = randomUUID(), colRose = randomUUID(), colBlue = randomUUID();
    await q("INSERT INTO fabric_items(id,company_id,internal_code,supplier_code,design_code,name,category_id,fabric_stage,season,pattern_id,is_active) VALUES ($1,$2,'SV-266000','266000','266000','مخمل صيفي',$3,'FINISHED','SUMMER',$4,true)", [itemOut, eg, catL2Out, patId]);
    await q("INSERT INTO fabric_colors(id,company_id,color_code,name_ar,hex_color,is_active) VALUES ($1,$2,'V1','أحمر','#dc2626',true),($3,$2,'V2','روز','#ec4899',true),($4,$2,'V3','لبني','#38bdf8',true)", [colRed, eg, colRose, colBlue]);
    await q("INSERT INTO fabric_item_variants(company_id,item_id,color_id,variant_code,is_active) VALUES ($1,$2,$3,'VAR-SV-V1',true)", [eg, itemOut, colRed]);

    const soldRoll = randomUUID();
    await q("INSERT INTO fabric_rolls(id,company_id,barcode,item_id,color_id,warehouse_id,length_m,status,entry_basis) VALUES ($1,$2,'BC-OUT-1',$3,$4,$5,0,'SOLD','LENGTH')", [soldRoll, eg, itemOut, colRose, egWh1]);
    await q("INSERT INTO inventory_movements(company_id,roll_id,movement_type,from_warehouse_id,reference_type,reference_no,length_delta_m,notes,created_at) VALUES ($1,$2,'SALE',$3,'SALES_INVOICE','INV-900',-50,'بيع كامل','2026-12-20T10:30:00Z')", [eg, soldRoll, egWh1]);

    // 2) Same name & code as RAW (separate item_id!) -> AVAILABLE in egWh1 (verifies independent dual-stage cards!)
    const itemAvailRaw = randomUUID();
    await q("INSERT INTO fabric_items(id,company_id,internal_code,supplier_code,design_code,name,category_id,fabric_stage,season,is_active) VALUES ($1,$2,'SV-266000-RAW','266000','266000','مخمل صيفي',$3,'RAW','WINTER',true)", [itemAvailRaw, eg, catL1Vel]);
    await q("INSERT INTO fabric_rolls(company_id,barcode,item_id,color_id,warehouse_id,length_m,status,entry_basis,lot_no) VALUES ($1,'BC-RAW-1',$2,$3,$4,120,'AVAILABLE','LENGTH','LOT-77')", [eg, itemAvailRaw, colBlue, egWh1]);
    // Also add an L2 child under catL1Vel that must NOT appear as a color of itemAvailRaw!
    const catL2Trap = randomUUID();
    await q("INSERT INTO fabric_categories(id,company_id,parent_id,code,name,fabric_stage,is_active) VALUES ($1,$2,$3,'TRAP-999','TRAP-999','RAW',true)", [catL2Trap, eg, catL1Vel]);

    // 3) DEFINED_NO_HISTORY (fabric_item with zero rolls/movements)
    const itemNoHist = randomUUID();
    await q("INSERT INTO fabric_items(id,company_id,internal_code,supplier_code,name,fabric_stage,is_active) VALUES ($1,$2,'NH-266001','266001','خامة بلا حركات','FINISHED',true)", [itemNoHist, eg]);

    // 4) DEFINED_NO_HISTORY (CATEGORY_TREE only, no fabric_item row!)
    const catTreeL1 = randomUUID(), catTreeL2 = randomUUID(), catTreeL3 = randomUUID(), catTreeL4 = randomUUID();
    await q("INSERT INTO fabric_categories(id,company_id,code,name,fabric_stage,is_active) VALUES ($1,$2,'SHJ','شجرة صافية','FINISHED',true)", [catTreeL1, eg]);
    await q("INSERT INTO fabric_categories(id,company_id,parent_id,code,name,fabric_stage,is_active) VALUES ($1,$2,$3,'266002','266002','FINISHED',true)", [catTreeL2, eg, catTreeL1]);
    await q("INSERT INTO fabric_categories(id,company_id,parent_id,code,name,fabric_stage,is_active) VALUES ($1,$2,$3,'','أخضر','FINISHED',true)", [catTreeL3, eg, catTreeL2]);
    await q("INSERT INTO fabric_categories(id,company_id,parent_id,code,name,fabric_stage,is_active) VALUES ($1,$2,$3,'V9','V9','FINISHED',true)", [catTreeL4, eg, catTreeL3]);

    // 5) FULLY_RESERVED (weight roll + length roll)
    const itemRes = randomUUID();
    await q("INSERT INTO fabric_items(id,company_id,internal_code,supplier_code,name,fabric_stage,is_active) VALUES ($1,$2,'RES-266003','266003','ساتان محجوز','FINISHED',true)", [itemRes, eg]);
    await q("INSERT INTO fabric_rolls(company_id,barcode,item_id,color_id,warehouse_id,length_m,status,entry_basis) VALUES ($1,'BC-RES-1',$2,$3,$4,80,'RESERVED','LENGTH'),($1,'BC-RES-2',$2,$3,$4,15,'RESERVED','WEIGHT')", [eg, itemRes, colRed, egWh1]);

    // 6) UNAVAILABLE_BALANCE (AT_EXTERNAL_JOB)
    const itemExt = randomUUID();
    await q("INSERT INTO fabric_items(id,company_id,internal_code,supplier_code,name,fabric_stage,is_active) VALUES ($1,$2,'EXT-266004','266004','كتان مصنعية','RAW',true)", [itemExt, eg]);
    await q("INSERT INTO fabric_rolls(company_id,barcode,item_id,color_id,warehouse_id,length_m,status,entry_basis) VALUES ($1,'BC-EXT-1',$2,$3,$4,95,'AT_EXTERNAL_JOB','LENGTH')", [eg, itemExt, colBlue, egWh1]);

    // 7) Other-warehouse item: stock & movement ONLY in egWh2 (tests authorized other-WH notice AND unauthorized zero-leak!)
    const itemWh2 = randomUUID(), rollWh2 = randomUUID();
    await q("INSERT INTO fabric_items(id,company_id,internal_code,supplier_code,name,fabric_stage,is_active) VALUES ($1,$2,'WH2-266005','266005','تول المستودع الثاني','FINISHED',true)", [itemWh2, eg]);
    await q("INSERT INTO fabric_rolls(id,company_id,barcode,item_id,color_id,warehouse_id,length_m,status,entry_basis) VALUES ($1,$2,'BC-WH2-1',$3,$4,$5,60,'AVAILABLE','LENGTH')", [rollWh2, eg, itemWh2, colRed, egWh2]);
    await q("INSERT INTO inventory_movements(company_id,roll_id,movement_type,to_warehouse_id,reference_type,reference_no,length_delta_m,notes) VALUES ($1,$2,'MANUAL_CREATE',$3,'INTAKE_OPERATION','IN-WH2',60,'إدخال ثانوي')", [eg, rollWh2, egWh2]);

    // 8) Special LIKE characters literal test
    const itemPct = randomUUID();
    await q("INSERT INTO fabric_items(id,company_id,internal_code,supplier_code,name,fabric_stage,is_active) VALUES ($1,$2,'PCT_100%','PCT_100%','قطن_خاص','FINISHED',true)", [itemPct, eg]);

    // Turkey & Syria identical item name/code (266000) with DIFFERENT statuses!
    const trItem = randomUUID(), syItem = randomUUID();
    await q("INSERT INTO fabric_items(id,company_id,internal_code,supplier_code,name,fabric_stage,is_active) VALUES ($1,$2,'266000','266000','مخمل صيفي','FINISHED',true)", [trItem, tr]);
    const trSold = randomUUID();
    await q("INSERT INTO fabric_rolls(id,company_id,barcode,item_id,warehouse_id,length_m,status,entry_basis) VALUES ($1,$2,'TR-S1',$3,$4,0,'SOLD','LENGTH')", [trSold, tr, trItem, trWh]);
    await q("INSERT INTO inventory_movements(company_id,roll_id,movement_type,from_warehouse_id,reference_type,reference_no,length_delta_m) VALUES ($1,$2,'SALE',$3,'SALES_INVOICE','TR-INV-1',-40)", [tr, trSold, trWh]);

    await q("INSERT INTO fabric_items(id,company_id,internal_code,supplier_code,name,fabric_stage,is_active) VALUES ($1,$2,'266000','266000','مخمل صيفي','FINISHED',true)", [syItem, sy]);
    void syWh;

    const egTok = signAuthToken({ sub: egAdmin, companyId: eg, username: 'eg_adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const egLimTok = signAuthToken({ sub: egRestricted, companyId: eg, username: 'eg_lim', role: 'viewer', permissions: [], isPlatformAdmin: false });
    const trTok = signAuthToken({ sub: trAdmin, companyId: tr, username: 'tr_adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const syTok = signAuthToken({ sub: syAdmin, companyId: sy, username: 'sy_adm', role: 'admin', permissions: [], isPlatformAdmin: false });

    const app = await buildApp();
    try {
      // Snapshot counts before searches (prove read-only!)
      const snap = async () => ({
        items: (await q('SELECT COUNT(*)::int AS c FROM fabric_items'))[0].c,
        cats: (await q('SELECT COUNT(*)::int AS c FROM fabric_categories'))[0].c,
        rolls: (await q('SELECT COUNT(*)::int AS c FROM fabric_rolls'))[0].c,
        movs: (await q('SELECT COUNT(*)::int AS c FROM inventory_movements'))[0].c,
        je: (await q('SELECT COUNT(*)::int AS c FROM journal_entries'))[0].c,
      });
      const beforeSnap = await snap();

      // A) Exact search for 266000 in Egypt returns BOTH RAW (AVAILABLE) and FINISHED (OUT_OF_STOCK) independently!
      const t0 = Date.now();
      const res266 = await app.inject({
        method: 'GET',
        url: '/api/inventory/rolls/taxonomy-search-status?search=266000&scope=available',
        headers: { authorization: `Bearer ${egTok}` },
      });
      const elapsedMs = Date.now() - t0;
      assert.equal(res266.statusCode, 200);
      assert.ok(elapsedMs < 1500, `search latency too high: ${elapsedMs}ms`);
      const body266 = res266.json().data;
      assert.equal(body266.totalMatched, 2, 'must return both RAW and FINISHED items independently');
      const rawCard = body266.items.find((x: any) => x.stage === 'RAW');
      const finCard = body266.items.find((x: any) => x.stage === 'FINISHED');
      assert.equal(rawCard.status, 'AVAILABLE');
      assert.equal(rawCard.balance.availableRolls, 1);
      // L1 category_id must NOT expose L2 child TRAP-999 as a color!
      assert.ok(!rawCard.colors.some((c: any) => c.name === 'TRAP-999' || c.code === 'TRAP-999'), 'L2 design must not leak as color of L1 item');
      assert.equal(finCard.status, 'OUT_OF_STOCK');
      assert.equal(finCard.message, ROLL_TAXONOMY_MESSAGES.OUT_OF_STOCK);
      assert.ok(finCard.history.lastMovementAt, 'must expose last movement timestamp');
      assert.equal(finCard.categoryNodeId, catL2Out);
      // Exhausted colors from VARIANT (V1), SOLD ROLL (V2), and TREE (V7) all appear with rollCount === 0!
      const finCodes = finCard.colors.map((c: any) => c.code);
      assert.ok(finCodes.includes('V1'), 'variant exhausted color missing');
      assert.ok(finCodes.includes('V2'), 'sold roll exhausted color missing');
      assert.ok(finCodes.includes('V7'), 'tree exhausted color missing');
      assert.ok(finCard.colors.every((c: any) => c.rollCount === 0));

      // B) Partial search "2660" finds ALL 7 Egypt items (incl. tree-only 266002, RESERVED 266003, AT_EXTERNAL_JOB 266004, WH2 266005)
      const resPartial = (await app.inject({
        method: 'GET',
        url: '/api/inventory/rolls/taxonomy-search-status?search=2660&scope=available',
        headers: { authorization: `Bearer ${egTok}` },
      })).json().data;
      assert.equal(resPartial.items.find((x: any) => x.commercialCode === '266001').status, 'DEFINED_NO_HISTORY');
      assert.equal(resPartial.items.find((x: any) => x.commercialCode === '266001').message, ROLL_TAXONOMY_MESSAGES.DEFINED_NO_HISTORY);
      const treeOnly = resPartial.items.find((x: any) => x.commercialCode === '266002');
      assert.equal(treeOnly.source, 'CATEGORY_TREE');
      assert.equal(treeOnly.status, 'DEFINED_NO_HISTORY');
      assert.equal(treeOnly.categoryNodeId, catTreeL2);
      assert.ok(treeOnly.colors.some((c: any) => c.code === 'V9'));
      const resCard = resPartial.items.find((x: any) => x.commercialCode === '266003');
      assert.equal(resCard.status, 'FULLY_RESERVED');
      assert.equal(resCard.balance.reservedRolls, 2);
      assert.equal(resCard.balance.reservedMeters, 80);
      assert.equal(resCard.balance.reservedKg, 15);
      const extCard = resPartial.items.find((x: any) => x.commercialCode === '266004');
      assert.equal(extCard.status, 'UNAVAILABLE_BALANCE');
      assert.equal(extCard.balance.externalJobRolls, 1);
      assert.ok(extCard.hiddenReasons.some((h: string) => h.includes('المصنعية')));

      // C) UNDEFINED item
      const resUndef = (await app.inject({
        method: 'GET',
        url: '/api/inventory/rolls/taxonomy-search-status?search=ZZZZ-999999',
        headers: { authorization: `Bearer ${egTok}` },
      })).json().data;
      assert.equal(resUndef.totalMatched, 0);
      assert.equal(resUndef.emptyMessage, ROLL_TAXONOMY_MESSAGES.UNDEFINED);

      // D) Authorized other warehouse warning (admin filters by WH1 for item stored in WH2)
      const resOtherWh = (await app.inject({
        method: 'GET',
        url: `/api/inventory/rolls/taxonomy-search-status?search=266005&warehouseId=${egWh1}&scope=available`,
        headers: { authorization: `Bearer ${egTok}` },
      })).json().data;
      const wh2CardAdmin = resOtherWh.items[0];
      assert.equal(wh2CardAdmin.status, 'AVAILABLE', 'must NOT mark item OUT_OF_STOCK when balance exists in another authorized WH');
      assert.equal(wh2CardAdmin.visibleUnderFilters.rolls, 0);
      assert.equal(wh2CardAdmin.otherAuthorizedWarehouses.length, 1);
      assert.ok(wh2CardAdmin.hiddenReasons.some((h: string) => h.includes('مستودع مصر الثانوي')));

      // E) Unauthorized warehouse isolation (egRestricted only has egWh1 -> ZERO leak of egWh2!)
      const resLim = (await app.inject({
        method: 'GET',
        url: '/api/inventory/rolls/taxonomy-search-status?search=266005&scope=available',
        headers: { authorization: `Bearer ${egLimTok}` },
      })).json().data;
      const wh2CardLim = resLim.items[0];
      assert.equal(wh2CardLim.status, 'DEFINED_NO_HISTORY', 'must NOT leak stock/history from unauthorized warehouse');
      assert.equal(wh2CardLim.balance.totalPhysicalRolls, 0);
      assert.equal(wh2CardLim.otherAuthorizedWarehouses.length, 0);
      assert.equal(wh2CardLim.history.movementCount, 0);
      assert.ok(!JSON.stringify(wh2CardLim).includes('مستودع مصر الثانوي'));

      // F) Hidden by active filters (stage, color, lot, season, pattern, scope)
      const resStageHide = (await app.inject({
        method: 'GET',
        url: '/api/inventory/rolls/taxonomy-search-status?search=266000&stage=FINISHED&scope=available',
        headers: { authorization: `Bearer ${egTok}` },
      })).json().data;
      assert.ok(resStageHide.items.find((x: any) => x.stage === 'RAW').hiddenReasons.some((h: string) => h.includes('المرحلة')));

      const resLotHide = (await app.inject({
        method: 'GET',
        url: `/api/inventory/rolls/taxonomy-search-status?search=266000&lotNo=OTHER&colorId=${colRed}&season=SUMMER&patternId=${patId}&scope=available`,
        headers: { authorization: `Bearer ${egTok}` },
      })).json().data;
      const rawHidden = resLotHide.items.find((x: any) => x.stage === 'RAW').hiddenReasons.join(' | ');
      assert.ok(rawHidden.includes('الموسم') && rawHidden.includes('النمط') && rawHidden.includes('اللون') && rawHidden.includes('اللوط'));

      // G) Escaped LIKE wildcards: searching "100%" or "_" must NOT match unrelated items!
      const resPct = (await app.inject({
        method: 'GET',
        url: `/api/inventory/rolls/taxonomy-search-status?search=${encodeURIComponent('PCT_100%')}`,
        headers: { authorization: `Bearer ${egTok}` },
      })).json().data;
      assert.equal(resPct.totalMatched, 1);
      assert.equal(resPct.items[0].commercialCode, 'PCT_100%');
      const resOnlyPct = (await app.inject({
        method: 'GET',
        url: `/api/inventory/rolls/taxonomy-search-status?search=${encodeURIComponent('%%')}`,
        headers: { authorization: `Bearer ${egTok}` },
      })).json().data;
      assert.equal(resOnlyPct.totalMatched, 0, 'literal %% must not act as wildcard');

      // H) 3-branch isolation (EG / TR / SY all have 266000 with different statuses!)
      const trRes = (await app.inject({
        method: 'GET',
        url: '/api/inventory/rolls/taxonomy-search-status?search=266000',
        headers: { authorization: `Bearer ${trTok}` },
      })).json().data;
      assert.equal(trRes.totalMatched, 1);
      assert.equal(trRes.items[0].status, 'OUT_OF_STOCK');
      assert.equal(trRes.items[0].itemId, trItem);

      const syRes = (await app.inject({
        method: 'GET',
        url: '/api/inventory/rolls/taxonomy-search-status?search=266000',
        headers: { authorization: `Bearer ${syTok}` },
      })).json().data;
      assert.equal(syRes.totalMatched, 1);
      assert.equal(syRes.items[0].status, 'DEFINED_NO_HISTORY');
      assert.equal(syRes.items[0].itemId, syItem);

      // I) Default GET /api/inventory/rolls MUST NOT include OUT_OF_STOCK or tree-only items
      const rollsDefault = (await app.inject({
        method: 'GET',
        url: '/api/inventory/rolls?onlyAvailable=true&search=266000',
        headers: { authorization: `Bearer ${egTok}` },
      })).json();
      assert.equal(rollsDefault.total, 1);
      assert.equal(rollsDefault.data[0].barcode, 'BC-RAW-1');

      // J) Movements log itemId filter & warehouse scope guard
      const mvOut = (await app.inject({
        method: 'GET',
        url: `/api/inventory-movements-log?itemId=${itemOut}`,
        headers: { authorization: `Bearer ${egTok}` },
      })).json();
      assert.equal(mvOut.total, 1);
      assert.equal(mvOut.rows[0].reference_no, 'INV-900');

      const mvWh2Lim = (await app.inject({
        method: 'GET',
        url: `/api/inventory-movements-log?itemId=${itemWh2}`,
        headers: { authorization: `Bearer ${egLimTok}` },
      })).json();
      assert.equal(mvWh2Lim.total, 0, 'restricted user must not see movements from unauthorized WH');

      const mvDocsWh2Lim = (await app.inject({
        method: 'GET',
        url: `/api/inventory-movements-log/documents?itemId=${itemWh2}`,
        headers: { authorization: `Bearer ${egLimTok}` },
      })).json();
      assert.equal(mvDocsWh2Lim.total, 0, 'restricted user must not see movement documents from unauthorized WH');

      const mvBad = await app.inject({
        method: 'GET',
        url: '/api/inventory-movements-log?itemId=not-a-uuid',
        headers: { authorization: `Bearer ${egTok}` },
      });
      assert.equal(mvBad.statusCode, 400);

      // K) Zero DB mutations anywhere!
      assert.deepEqual(await snap(), beforeSnap, 'search must not mutate any database table');
    } finally {
      await app.close();
    }
  } finally {
    await db.query('ROLLBACK').catch(() => {});
    await db.end();
  }
});
