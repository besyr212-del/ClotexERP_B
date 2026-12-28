import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import type { Decisions } from './fixColorsFromList.js';

test('colour fix list: moves listed rolls, swaps cartela and tree codes, refuses surprises, and undoes per item', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href, connectionTimeoutMillis: 3000 });
  await db.connect();
  try {
    await db.query('BEGIN');
    const schema = 'fc_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const f of (await readdir(dir)).filter((x) => x.endsWith('.sql')).sort()) await db.query(await readFile(new URL(f, dir), 'utf8'));
    const { planColorFixes, applyColorFixes } = await import('./fixColorsFromList.js');
    const { undoOperation } = await import('../services/fabricTaxonomyService.js');
    // معاملة الأداة تصبح نقطة حفظ داخل معاملة الاختبار
    const client = { query: (sql: string, p?: unknown[]) => db.query(
      sql.startsWith('BEGIN') ? 'SAVEPOINT fx' : sql === 'COMMIT' ? 'RELEASE SAVEPOINT fx' : sql === 'ROLLBACK' ? 'ROLLBACK TO SAVEPOINT fx' : sql, p) } as unknown as pg.PoolClient;
    const q = async (s: string, p: unknown[] = []) => (await db.query(s, p)).rows;
    const id = async (s: string, p: unknown[]) => (await q(s + ' RETURNING id', p))[0].id as string;
    const co = randomUUID();
    await q("INSERT INTO companies(id,code,name) VALUES ($1,'E','مصر')", [co]);
    const wh = await id("INSERT INTO warehouses(company_id,code,name) VALUES ($1,'W','W')", [co]);
    const item = (name: string, code: string) => id("INSERT INTO fabric_items(company_id,name,internal_code,supplier_code,fabric_stage) VALUES ($1,$2,$3,$3,'FINISHED')", [co, name, code]);
    const color = (name: string, code: string) => id('INSERT INTO fabric_colors(company_id,name_ar,color_code) VALUES ($1,$2,$3)', [co, name, code]);
    let n = 0;
    const rolls = async (itemId: string, colorId: string, count: number, status = 'AVAILABLE') => {
      const out: string[] = [];
      for (let i = 0; i < count; i += 1) { out.push(`R${++n}`); await id('INSERT INTO fabric_rolls(company_id,barcode,item_id,color_id,warehouse_id,length_m,status) VALUES ($1,$2,$3,$4,$5,10,$6)', [co, `R${n}`, itemId, colorId, wh, status]); }
      return out;
    };
    const node = (parent: string | null, name: string, code = name) => id('INSERT INTO fabric_categories(company_id,parent_id,code,name) VALUES ($1,$2,$3,$4)', [co, parent, code, name]);
    const shade = async (parent: string, name: string, label: string, code = label) => { const c = await node(parent, name, ''); return { color: c, code: await node(c, label, code) }; };

    await q("SET LOCAL app.taxonomy_bulk = 'on'");
    // UDINE: أكواد متبادلة بين لونين، ولون مشترك مع خامة أخرى
    const u = await item('UDINE', '265900'), other = await item('OTHER', '1');
    const uCode = await node(await node(null, 'UDINE'), '265900');
    const tBeige = await shade(uCode, 'بيج', 'V1'), tRaw = await shade(uCode, 'بيج خامي', 'V30'), tOlive = await shade(uCode, 'زيتي', 'V4');
    const beige = await color('بيج', 'V1'), raw = await color('بيج خامي', 'V30'), olive = await color('زيتي', 'V4');
    const rBeige = await rolls(u, beige, 2), rRaw = await rolls(u, raw, 2, 'RESERVED'), rOlive = await rolls(u, olive, 1), rOther = await rolls(other, olive, 1);
    // GOLDEN: لون موزع على لونين، اسم مكرر بالشجرة، ولون جديد غير موجود بالشجرة
    const g = await item('GOLDEN', '263105');
    const gCode = await node(await node(null, 'GOLDEN'), '263105');
    const tBrown = await shade(gCode, 'بني', 'V29', 'V60'), tWine = await shade(gCode, 'عنابي', '', 'V29'), tDup = await shade(gCode, 'بني غامق', 'V50'), tStripe = await shade(gCode, 'منت مقلم', 'V40');
    const brown = await color('بني', 'V29');
    const stripe = await color('منت مقلم', 'V40');
    const rBrown = await rolls(g, brown, 5), rStripe = await rolls(g, stripe, 1);
    let no = 0;
    const label = (title: string, itemId: string, serial: string) => id('INSERT INTO cartela_labels(company_id,title,fabric_item_id,serial_no) VALUES ($1,$2,$3,$4)', [co, title, itemId, serial]);
    const card = (labelId: string, barcode: string, name: string, code: string, colorId: string | null) =>
      id('INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,color_code,barcode_code,name_ar,fabric_color_id) VALUES ($1,$2,$3,$4,$5,$6,$7)', [co, labelId, ++no, code, barcode, name, colorId]);
    const uLabel = await label('UDINE', u, '0006'), gLabel = await label('GOLDEN', g, '0026');
    await card(uLabel, '0006-V1', 'بيج', 'V1', beige); await card(uLabel, '0006-V4', 'بيج خامي', 'V4', raw); await card(uLabel, '0006-V2', 'زيتي', 'V2', olive);
    await card(gLabel, '0026-V60', 'بني', 'V60', brown); await card(gLabel, '0026-V29', 'عنابي', 'V29', null); await card(gLabel, '0026-V4', 'فراني', 'V4', brown); await card(gLabel, '0026-V40', 'منت مقلم', 'V40', stripe);
    await q("SET LOCAL app.taxonomy_bulk = 'off'");

    const k = (name: string, code: string) => ({ name, code });
    const d: Decisions = { companyId: co, items: [
      { itemId: u, label: 'UDINE / 265900',
        rolls: [{ barcodes: rBeige, from: k('بيج', 'V1'), to: k('بيج', 'V4') }, { barcodes: rRaw, from: k('بيج خامي', 'V30'), to: k('بيج خامي', 'V1') }, { barcodes: rOlive, from: k('زيتي', 'V4'), to: k('زيتي', 'V2') }],
        cartela: [{ barcode: '0006-V1', from: k('بيج', 'V1'), to: k('بيج', 'V4') }, { barcode: '0006-V4', from: k('بيج خامي', 'V4'), to: k('بيج خامي', 'V1') }, { barcode: '0006-V2', from: k('زيتي', 'V2'), to: k('زيتي', 'V2') }],
        tree: [{ action: 'SET_CODE', codeNodeId: tBeige.code, color: 'بيج', from: 'V1', to: 'V4' }, { action: 'SET_CODE', codeNodeId: tRaw.code, color: 'بيج خامي', from: 'V30', to: 'V1' }, { action: 'SET_CODE', codeNodeId: tOlive.code, color: 'زيتي', from: 'V4', to: 'V2' }] },
      { itemId: g, label: 'GOLDEN / 263105',
        rolls: [{ barcodes: rBrown.slice(0, 2), from: k('بني', 'V29'), to: k('بني', 'V34') }, { barcodes: rBrown.slice(2), from: k('بني', 'V29'), to: k('عنابي', 'V29') }, { barcodes: rStripe, from: k('منت مقلم', 'V40'), to: k('منت قلم رفيع', 'V40') }],
        cartela: [{ barcode: '0026-V60', from: k('بني', 'V60'), to: k('بني', 'V34') }, { barcode: '0026-V29', from: k('عنابي', 'V29'), to: k('عنابي', 'V29') }, { barcode: '0026-V4', from: k('فراني', 'V4'), to: k('فراني', 'V4') }, { barcode: '0026-V40', from: k('منت مقلم', 'V40'), to: k('منت قلم رفيع', 'V40') }],
        tree: [{ action: 'RENAME', colorNodeId: tStripe.color, from: 'منت مقلم', to: 'منت قلم رفيع' }, { action: 'SET_CODE', codeNodeId: tBrown.code, color: 'بني', from: 'V60', to: 'V34' }, { action: 'SET_CODE', codeNodeId: tWine.code, color: 'عنابي', from: 'V29', to: 'V29' },
          { action: 'DEACTIVATE', colorNodeId: tDup.color, color: 'بني غامق' }, { action: 'ADD', color: 'فراني', code: 'V4' }] },
    ] };
    const plan = await planColorFixes(db, d);
    assert.equal(plan.blocked, 0, JSON.stringify(plan.items.map((p) => p.problems)));
    assert.equal(plan.totals['rolls.TODO'], 11);
    assert.equal(plan.totals['rolls.meters'], 110);

    // أي شيء غير متوقع يوقف كل شيء
    const variant = (f: (x: Decisions) => void) => { const x = structuredClone(d); f(x); return x; };
    const reasons = async (x: Decisions) => { const p = await planColorFixes(db, x); assert.ok(p.blocked > 0); return JSON.stringify(p.items); };
    assert.match(await reasons(variant((x) => { x.items[0].rolls![0].barcodes = [...rBeige, rOther[0]]; })), /ليست في هذه الخامة/);
    assert.match(await reasons(variant((x) => { x.items[0].rolls![0].from.code = 'V9'; })), /لونها الآن ليس/);
    assert.match(await reasons(variant((x) => { x.items[0].cartela![0].from.code = 'V9'; })), /المكتوب الآن/);
    assert.match(await reasons(variant((x) => { x.items[0].tree!.splice(0, 1); })), /يتعارض|غير موجود في الشجرة/, 'الشجرة يجب أن تطابق');
    assert.match(await reasons(variant((x) => { x.items[0].rolls!.splice(1, 1); })), /في الأتواب/, 'توب متروك بكود قديم');
    assert.match(await reasons(variant((x) => { x.items[1].rolls![0].to = k('عنابي', 'V34'); })), /في الأتواب/);
    assert.match(await reasons(variant((x) => { x.items[0].cartela!.splice(1, 1); })), /مكرر داخل الكارتيلة|في الكارتيلة/);
    assert.match(await reasons(variant((x) => { x.items[0].tree!.push({ action: 'DEACTIVATE', colorNodeId: tWine.color, color: 'عنابي' }); })), /ليست لوناً لهذه الخامة/);
    assert.match(await reasons(variant((x) => { x.items[1].rolls!.splice(2, 1); })), /يترك «منت مقلم V40» بلا عقدة|في الأتواب/, 'تغيير اسم مع توب متروك');
    await assert.rejects(planColorFixes(db, variant((x) => { x.items[1].tree!.push({ action: 'ADD', color: 'فراني', code: 'V4' }); })), /مكرر في الملف/);

    // ملاحظات التدقيق: كل حالة تُزرع وحدها ثم تُلغى
    const planted = async (setup: () => Promise<unknown>, expected: RegExp, change: (x: Decisions) => void = () => {}) => {
      await db.query('SAVEPOINT planted'); await q("SET LOCAL app.taxonomy_bulk = 'on'"); await setup(); await q("SET LOCAL app.taxonomy_bulk = 'off'");
      assert.match(await reasons(variant(change)), expected);
      await db.query('ROLLBACK TO SAVEPOINT planted');
    };
    await planted(() => rolls(u, beige, 1, 'INACTIVE'), /يتعارض مع «بيج V1» في الأتواب/);
    await planted(async () => rolls(u, await color('بيج', ''), 1), /يتعارض مع «بيج» في الأتواب/);
    await planted(async () => rolls(u, await id("INSERT INTO fabric_colors(company_id,name_ar,supplier_color_code) VALUES ($1,'بيج',$2)", [co, 'V1']), 1), /يتعارض مع «بيج V1» في الأتواب/);
    await planted(async () => { await shade(gCode, 'بني', 'V50'); await rolls(g, await color('بني غامق', 'V50'), 1); }, /يترك «بني غامق V50» بلا عقدة: عليه أتواب/);
    let extra = '';
    await planted(async () => { extra = (await shade(gCode, 'كموني', 'V70')).color; await shade(gCode, 'كموني', 'V71'); await rolls(g, await color('كموني', 'V70'), 1); }, /يترك «كموني V70» بلا عقدة/,
      (x) => { x.items[1].tree!.push({ action: 'DEACTIVATE', colorNodeId: extra, color: 'كموني' }); });
    await planted(async () => {
      const twin = await id("INSERT INTO fabric_items(company_id,name,internal_code,supplier_code,fabric_stage) VALUES ($1,'UDINE','265900-FIN2','265900','FINISHED')", [co]);
      await rolls(twin, await color('بيج', 'V1'), 1);
    }, /يترك «بيج V1» بلا عقدة: عليه خامة أخرى/);
    await planted(() => q("INSERT INTO fabric_categories(company_id,parent_id,code,name,fabric_stage) VALUES ($1,$2,'V51','V51','RAW')", [co, tDup.color]), /لمرحلة أخرى/);
    await assert.rejects(planColorFixes(db, variant((x) => { x.companyId = randomUUID(); })), /غير موجودة/);

    const input = { decisions: d, approval: 'موافق على التصليح', fingerprint: plan.fingerprint, userId: null };
    await assert.rejects(applyColorFixes(client, { ...input, approval: '' }), /موافقة/);
    await assert.rejects(applyColorFixes(client, { ...input, fingerprint: 'x' }), /البصمة/);
    const state = async () => JSON.stringify({
      r: await q('SELECT id,item_id,color_id,variant_id,length_m,status,barcode FROM fabric_rolls ORDER BY id'),
      c: await q('SELECT id,name_ar,color_code,barcode_code,fabric_color_id FROM cartela_label_colors ORDER BY id'),
      t: await q('SELECT id,name,code,is_active FROM fabric_categories ORDER BY id'),
      f: await q('SELECT * FROM fabric_colors ORDER BY id'), v: await q('SELECT id,is_active FROM fabric_item_variants ORDER BY id'),
    });
    // المكتوب قبل التصليح بفراغ زائد يرجع كما كان، وفاتورة الشراء والكارتيلة المتوقفة تظهر كملاحظة
    await q("SET LOCAL app.taxonomy_bulk = 'on'");
    await q("UPDATE cartela_label_colors SET name_ar='زيتي ' WHERE barcode_code='0006-V2'");
    await q("SET LOCAL app.taxonomy_bulk = 'off'");
    const supplier = await id("INSERT INTO suppliers(company_id,code,name) VALUES ($1,'S','S')", [co]);
    const invoice = await id("INSERT INTO purchase_invoices(company_id,invoice_no,document_status,supplier_id) VALUES ($1,'PI-77','CONFIRMED',$2)", [co, supplier]);
    await q("INSERT INTO purchase_invoice_lines(company_id,invoice_id,line_no,fabric_roll_id) SELECT $1,$2,1,id FROM fabric_rolls WHERE barcode=$3", [co, invoice, rBeige[0]]);
    const noted = await planColorFixes(db, d);
    assert.equal(noted.blocked, 0);
    assert.match(noted.items[0].notes.join(), /PI-77/);
    await db.query('SAVEPOINT paused');
    await q("UPDATE cartela_labels SET lifecycle='paused', lifecycle_reason='اختبار' WHERE id=$1", [gLabel]);
    const paused = await planColorFixes(db, variant((x) => { x.items[1].cartela = []; }));
    assert.equal(paused.blocked, 0);
    assert.match(paused.items[1].notes.join(), /متوقفة 0026: «بني V60»/);
    await db.query('ROLLBACK TO SAVEPOINT paused');
    input.fingerprint = noted.fingerprint;
    const start = await state();
    const r = await applyColorFixes(client, input);
    assert.deepEqual([r.rolls, r.cartelaColors, r.operations.length], [11, 7, 2]);

    const colorOf = async (b: string) => { const x = (await q('SELECT f.name_ar, f.color_code FROM fabric_rolls r JOIN fabric_colors f ON f.id=r.color_id WHERE r.barcode=$1', [b]))[0]; return `${x.name_ar} ${x.color_code}`; };
    assert.equal(await colorOf(rBeige[0]), 'بيج V4');
    assert.equal(await colorOf(rRaw[1]), 'بيج خامي V1');
    assert.equal(await colorOf(rOlive[0]), 'زيتي V2');
    assert.equal(await colorOf(rOther[0]), 'زيتي V4', 'الخامة الأخرى لا تتأثر');
    assert.equal(await colorOf(rBrown[1]), 'بني V34');
    assert.equal(await colorOf(rBrown[4]), 'عنابي V29');
    assert.equal(await colorOf(rStripe[0]), 'منت قلم رفيع V40');
    const mismatch = await q(`SELECT c.barcode_code FROM cartela_label_colors c JOIN cartela_labels l ON l.id=c.cartela_label_id JOIN fabric_colors f ON f.id=c.fabric_color_id
      WHERE f.name_ar<>c.name_ar OR f.color_code<>c.color_code
         OR EXISTS (SELECT 1 FROM fabric_rolls r JOIN fabric_colors x ON x.id=r.color_id WHERE r.item_id=l.fabric_item_id AND x.name_ar=c.name_ar AND r.color_id<>c.fabric_color_id)`);
    assert.deepEqual(mismatch, [], 'الكارتيلة مربوطة بنفس سجل لون الأتواب');
    const again = await planColorFixes(db, d);
    assert.equal(again.blocked, 0);
    assert.ok(!Object.keys(again.totals).some((x) => x.endsWith('.TODO')));
    await assert.rejects(applyColorFixes(client, { ...input, fingerprint: again.fingerprint }), /لا يوجد ما يُصحَّح/);

    for (const o of [...r.operations].reverse()) await undoOperation(db as never, co, o.operationIds[0], null);
    assert.equal(await state(), start, 'التراجع يعيد كل شيء كما كان');

    // خامة جاهزة اسمها معطّل في الشجرة، وبجانبها فرع خام فعّال بالاسم نفسه
    await q("SET LOCAL app.taxonomy_bulk = 'on'");
    const suit = await item('SUIT', '261800');
    const suitRoot = await node(null, 'SUIT'), rawRoot = await node(null, 'SUIT');
    await q("UPDATE fabric_categories SET fabric_stage='RAW' WHERE id=$1", [rawRoot]);
    const suitCode = await node(suitRoot, '261800'); await node(suitRoot, '261800/N');
    const tSilver = await shade(suitCode, 'فضي', 'V51'), tBlack = await shade(suitCode, 'أسود', 'V7');
    await q('UPDATE fabric_categories SET is_active=false WHERE id=$1', [suitRoot]);
    const rSilver = await rolls(suit, await color('فضي', 'V51'), 2);
    await rolls(suit, await color('أسود', 'V7'), 1);
    await q("SET LOCAL app.taxonomy_bulk = 'off'");
    const entry = (tree: NonNullable<Decisions['items'][0]['tree']>): Decisions => ({ companyId: co, items: [{ itemId: suit, label: 'SUIT / 261800',
      rolls: [{ barcodes: rSilver, from: k('فضي', 'V51'), to: k('فضي', 'V6') }],
      tree: [{ action: 'SET_CODE', codeNodeId: tSilver.code, color: 'فضي', from: 'V51', to: 'V6' }, ...tree] }] });
    const first = async (x: Decisions) => (await planColorFixes(db, x)).items[0];
    assert.match((await first(entry([]))).problems.join(), /كود الخامة غير موجود في الشجرة/);
    assert.equal((await first(entry([{ action: 'ACTIVATE', nodeId: rawRoot, name: 'SUIT' }]))).tree[1].state, 'BLOCKED', 'فرع الخام لا يخص الخامة الجاهزة');
    assert.equal((await first(entry([{ action: 'ACTIVATE', nodeId: tBlack.color, name: 'أسود' }]))).tree[1].state, 'BLOCKED', 'لا يُفعَّل لون بهذه الطريقة');
    const activate = entry([{ action: 'ACTIVATE', nodeId: suitRoot, name: 'SUIT' }]);
    const ready = await planColorFixes(db, activate);
    assert.equal(ready.blocked, 0, ready.items[0].problems.join());
    assert.match(ready.items[0].notes.join(), /261800\/N/);
    await db.query('SAVEPOINT stale');
    await q("UPDATE fabric_categories SET code='V9' WHERE id=$1", [tBlack.code]);
    assert.match((await first(activate)).problems.join(), /بعد التفعيل «أسود V7» يخالف كود الشجرة/);
    await db.query('ROLLBACK TO SAVEPOINT stale');
    const off = await state();
    const done = await applyColorFixes(client, { decisions: activate, approval: 'موافق على التصليح', fingerprint: ready.fingerprint, userId: null });
    assert.equal(done.totalsAfter['tree.ACTIVATE.DONE'], 1);
    assert.equal(await colorOf(rSilver[0]), 'فضي V6');
    assert.equal((await q('SELECT is_active FROM fabric_categories WHERE id=$1', [suitRoot]))[0].is_active, true);
    await undoOperation(db as never, co, done.operations[0].operationIds[0], null);
    assert.equal(await state(), off);

    // كود الخامة مكرر في الشجرة: يبقى الفرع الكامل ويُعطَّل الزائد، وتوب بلا لون يأخذ لونه، وكود بلا خامة يُعطَّل بألوانه
    await q("SET LOCAL app.taxonomy_bulk = 'on'");
    const royal = await item('ROYAL', '1657');
    const royalRoot = await node(null, 'ROYAL'), full = await node(royalRoot, '1657'), twin = await node(royalRoot, '1657');
    await q("UPDATE fabric_categories SET fabric_stage='FINISHED' WHERE id=$1", [twin]);
    const tNavy = await shade(full, 'كحلي', 'V2'); await shade(full, 'زيتي', 'V8');
    await shade(twin, 'اخضر', 'V2'); await shade(twin, 'زيتي', 'V8');
    const rGreen = await rolls(royal, await color('اخضر', 'V2'), 2); await rolls(royal, await color('زيتي', 'V8'), 1);
    const bare = `R${++n}`;
    await id("INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,status) VALUES ($1,$2,$3,$4,10,'AVAILABLE')", [co, bare, royal, wh]);
    const orphan = await node(royalRoot, 'IMP-ROYAL-9'); await shade(orphan, 'بيج', 'V1');
    await q("SET LOCAL app.taxonomy_bulk = 'off'");
    const dup: Decisions = { companyId: co, branches: [{ nodeId: orphan, label: 'ROYAL / IMP-ROYAL-9' }], items: [{ itemId: royal, label: 'ROYAL / 1657',
      rolls: [{ barcodes: rGreen, from: k('اخضر', 'V2'), to: k('كحلي', 'V2') }, { barcodes: [bare], from: k('', ''), to: k('كحلي', 'V2') }],
      tree: [{ action: 'HIDE_BRANCH', nodeId: twin, name: '1657' }] }] };
    const change = (f: (x: Decisions) => void) => { const x = structuredClone(dup); f(x); return planColorFixes(db, x); };
    assert.match(JSON.stringify((await change((x) => { x.items[0].tree = []; })).items), /كود الخامة مكرر في الشجرة/);
    assert.match(JSON.stringify((await change((x) => { x.items[0].tree = [{ action: 'HIDE_BRANCH', nodeId: full, name: '1657' }]; })).items), /مرحلة أخرى/);
    assert.match(JSON.stringify((await change((x) => { x.items[0].rolls = []; })).items), /يترك «اخضر V2» بلا عقدة: عليه أتواب/);
    assert.match(JSON.stringify((await change((x) => { x.items[0].tree!.push({ action: 'DEACTIVATE', colorNodeId: tNavy.color, color: 'كحلي' }); })).items), /كحلي V2» غير موجود في الشجرة/);
    assert.match(JSON.stringify((await change((x) => { x.items = []; x.branches = [{ nodeId: twin, label: 'ROYAL / 1657' }]; })).branches), /توجد خامة/);
    assert.equal((await change((x) => { x.branches![0].label = 'ROYAL / 9'; })).branches[0].state, 'BLOCKED');
    const dupPlan = await planColorFixes(db, dup);
    assert.equal(dupPlan.blocked, 0, dupPlan.items[0].problems.join());
    const preDup = await state();
    const dupDone = await applyColorFixes(client, { decisions: dup, approval: 'موافق على التصليح', fingerprint: dupPlan.fingerprint, userId: null });
    assert.deepEqual([dupDone.totalsAfter['branches.DONE'], dupDone.totalsAfter['tree.HIDE_BRANCH.DONE'], await colorOf(bare), await colorOf(rGreen[1])], [1, 1, 'كحلي V2', 'كحلي V2']);
    assert.equal((await q('SELECT count(*)::int c FROM fabric_categories WHERE is_active AND (id = ANY($1::uuid[]) OR parent_id = ANY($1::uuid[]))', [[twin, orphan]]))[0].c, 0);
    for (const o of [...dupDone.operations].reverse()) await undoOperation(db as never, co, o.operationIds[0], null);
    assert.equal(await state(), preDup);
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});
