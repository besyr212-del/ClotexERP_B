import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
const __testDir = dirname(fileURLToPath(import.meta.url));
import pg from "pg";
import { buildApp } from "../app.js";
import { setPoolOverrideForTests } from "../db/pool.js";
import { signAuthToken } from "../middleware/auth.js";

const testDbUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || "postgresql://postgres@127.0.0.1:55483/clotex_ui_demo";

test("FINAL AUDIT: barcode lifecycle after SWAP_CODES/rename/reuse, historical doc immutability audit + draft 307, draft 306 with duplicates & legitimate variants", {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== "1",
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL || testDbUrl);
  assert.equal(url.port, "55483", "isolated local test PostgreSQL only");
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();

  const q = async (sql: string, p?: unknown[]) => (await db.query(sql, p)).rows as any[];
  let sp = 0;
  const fakeClient = {
    query: (sql: string, params?: unknown[]) => {
      const t = String(sql).trim().toUpperCase();
      if (t === "BEGIN" || t.startsWith("BEGIN ")) return db.query(`SAVEPOINT sp_fa_${++sp}`);
      if (t === "COMMIT") return db.query(`RELEASE SAVEPOINT sp_fa_${sp--}`);
      if (t === "ROLLBACK") return db.query(`ROLLBACK TO SAVEPOINT sp_fa_${sp--}`);
      return db.query(sql, params);
    },
    release: () => undefined,
    on: () => undefined,
  };
  const poolAdapter = {
    query: (sql: string, p?: unknown[]) => db.query(sql, p),
    connect: async () => fakeClient,
    on: () => undefined,
  };

  try {
    await db.query("BEGIN");
    setPoolOverrideForTests(poolAdapter as any);
    const app = await buildApp();

    const co = randomUUID();
    const admId = randomUUID();
    const wh = randomUUID();
    await q("INSERT INTO companies(id,name,code,is_active,default_currency_code) VALUES ($1,\x27FA-CO\x27,$2,true,\x27EGP\x27)", [co, `FA${co.slice(0, 6)}`]);
    const { setCompanyActivationStatus } = await import("../services/activationService.js");
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: "FULL", activatedAt: new Date().toISOString(), keySuffix: "FA" } as never);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,full_name) VALUES ($1,$2,\x27adm_fa\x27,\x27x\x27,\x27admin\x27,true,\x27مدير تدقيق\x27)", [admId, co]);
    await q("INSERT INTO warehouses(id,company_id,name,code,fabric_stage) VALUES ($1,$2,\x27مخزن جاهز\x27,\x27WFA\x27,\x27FINISHED\x27)", [wh, co]);

    const tok = signAuthToken({ sub: admId, companyId: co, username: "adm_fa", role: "admin", permissions: [], isPlatformAdmin: false });
    const adm = (method: string, path: string, payload?: unknown) =>
      app.inject({ method: method as any, url: path, headers: { authorization: `Bearer ${tok}` }, payload: payload as any });

    const cat = async (p: string | null, code: string, name: string, stage = "FINISHED") =>
      (await q("INSERT INTO fabric_categories(company_id,parent_id,code,name,fabric_stage,is_active) VALUES ($1,$2,$3,$4,$5,true) RETURNING id", [co, p, code, name, stage]))[0].id as string;
    const fc = async (n: string, c: string) =>
      (await q("INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES ($1,$2,\x27\x27,$3,true) RETURNING id", [co, n, c]))[0].id as string;

    // ── 1) BARCODE LIFECYCLE ON SHORT / 1101 ──
    const sItem = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,\x271101\x27,\x271101\x27,\x27SHORT\x27,\x27FINISHED\x27) RETURNING id", [co]))[0].id as string;
    const sm = await cat(null, "", "SHORT");
    const sd = await cat(sm, "1101", "");
    const sr3 = await cat(sd, "", "روز"); await cat(sr3, "V2", "");
    const sb3 = await cat(sd, "", "لبني"); await cat(sb3, "V3", "");
    const cRose = await fc("روز", "V2");
    const cBlue = await fc("لبني", "V3");

    await db.query("SET LOCAL app.taxonomy_bulk = \x27on\x27");
    const rRose = (await q("INSERT INTO fabric_rolls(company_id,warehouse_id,item_id,color_id,roll_no,barcode,length_m,status,entry_basis) VALUES ($1,$2,$3,$4,\x271\x27,\x27FA-R001\x27,50,\x27AVAILABLE\x27,\x27LENGTH\x27) RETURNING id,barcode", [co, wh, sItem, cRose]))[0];
    const rBlue = (await q("INSERT INTO fabric_rolls(company_id,warehouse_id,item_id,color_id,roll_no,barcode,length_m,status,entry_basis) VALUES ($1,$2,$3,$4,\x272\x27,\x27FA-R002\x27,60,\x27SOLD\x27,\x27LENGTH\x27) RETURNING id,barcode", [co, wh, sItem, cBlue]))[0];
    const rResv = (await q("INSERT INTO fabric_rolls(company_id,warehouse_id,item_id,color_id,roll_no,barcode,length_m,status,entry_basis) VALUES ($1,$2,$3,$4,\x273\x27,\x27FA-R003\x27,40,\x27RESERVED\x27,\x27LENGTH\x27) RETURNING id,barcode", [co, wh, sItem, cRose]))[0];
    await q("INSERT INTO fabric_rolls(company_id,warehouse_id,item_id,color_id,roll_no,barcode,length_m,status,entry_basis) VALUES ($1,$2,$3,$4,'4','FA-R004',30,'AVAILABLE','LENGTH')", [co, wh, sItem, cBlue]);
    await db.query("SET LOCAL app.taxonomy_bulk = \x27off\x27");

    // Linked cartela 1101
    const c1 = (await q("INSERT INTO cartela_labels(company_id,title,art_code,design_no,fabric_item_id,colour,serial_no) VALUES ($1,\x27SHORT\x27,\x27SHORT\x27,\x271101\x27,$2,\x27متعدد\x27,\x271101\x27) RETURNING id", [co, sItem]))[0].id as string;
    const swRose = (await q("INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,color_code,barcode_code,name_ar,sort_order,fabric_color_id) VALUES ($1,$2,1,\x27V2\x27,\x271101-V2\x27,\x27روز\x27,1,$3) RETURNING id", [co, c1, cRose]))[0].id as string;
    const swBlue = (await q("INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,color_code,barcode_code,name_ar,sort_order,fabric_color_id) VALUES ($1,$2,2,\x27V3\x27,\x271101-V3\x27,\x27لبني\x27,2,$3) RETURNING id", [co, c1, cBlue]))[0].id as string;

    // Pre-swap Sales invoice, Purchase invoice, Reservation, Transfer, Intake/Dispatch slip
    const custId = randomUUID();
    const suppId = randomUUID();
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,\x27CU-FA\x27,\x27عميل تدقيق\x27)", [custId, co]);
    await q("INSERT INTO suppliers(id,company_id,code,name) VALUES ($1,$2,\x27SU-FA\x27,\x27مورد تدقيق\x27)", [suppId, co]);
    const siId = randomUUID();
    await q("INSERT INTO sales_invoices(id,company_id,customer_id,invoice_no,invoice_date,subtotal,total_amount,currency_code) VALUES ($1,$2,$3,\x27SI-FA-1\x27,current_date,600,600,\x27USD\x27)", [siId, co, custId]);
    await q("INSERT INTO sales_invoice_lines(company_id,invoice_id,line_no,fabric_roll_id,fabric_item_id,description,quantity,unit,unit_price,line_total,metadata) VALUES ($1,$2,1,$3,$4,\x27SHORT لبني\x27,60,\x27meter\x27,10,600,\x27{}\x27::jsonb)", [co, siId, rBlue.id, sItem]);
    const piId = randomUUID();
    await q("INSERT INTO purchase_invoices(id,company_id,supplier_id,invoice_no,invoice_date,subtotal,total_amount,currency_code) VALUES ($1,$2,$3,\x27PI-FA-1\x27,current_date,500,500,\x27USD\x27)", [piId, co, suppId]);
    await q("INSERT INTO purchase_invoice_lines(company_id,invoice_id,line_no,fabric_roll_id,fabric_item_id,description,quantity,unit,unit_cost,line_total,metadata) VALUES ($1,$2,1,$3,$4,\x27SHORT روز\x27,50,\x27meter\x27,10,500,\x27{}\x27::jsonb)", [co, piId, rRose.id, sItem]);
    const resvId = randomUUID();
    await q("INSERT INTO stock_reservations(id,company_id,customer_id,reservation_no,status,expires_on) VALUES ($1,$2,$3,'RS-FA-1','DRAFT',current_date + 7)", [resvId, co, custId]);
    await q("INSERT INTO stock_reservation_rolls(company_id,reservation_id,roll_id,seq) VALUES ($1,$2,$3,1)", [co, resvId, rResv.id]);

    // Execute SWAP_CODES: روز V2 <-> لبني V3 (preserving 1101-V2 & 1101-V3!)
    const rec0 = (await adm("GET", `/api/cartela/${c1}/stock-reconcile`)).json().data;
    const roseRow = rec0.rows.find((r: any) => r.colorName === "روز");
    const blueRow = rec0.rows.find((r: any) => r.colorName === "لبني");
    const swapRes = await adm("POST", `/api/cartela/${c1}/stock-reconcile/resolve`, {
      action: "SWAP_CODES", rowKey: roseRow.key, swapWithRowKey: blueRow.key,
      updateTree: true, updateStock: true, selectedCartelaIds: [c1],
      reason: "تدقيق دورة الباركود بعد التبديل", requestKey: "fa-swap-001", preview: false,
    });
    assert.equal(swapRes.statusCode, 201, swapRes.body);
    const swapActionId = swapRes.json().data.actionId as string;

    // 1a) Scan old barcode 1101-V2 -> MUST open روز (now V3!) and keep barcode_code=1101-V2
    const scanOldRose = await adm("GET", "/api/cartela/lookup?scan=1101-V2");
    assert.equal(scanOldRose.statusCode, 200, scanOldRose.body);
    assert.equal(scanOldRose.json().data.color.name_ar, "روز");
    assert.equal(scanOldRose.json().data.color.color_code, "V3");
    assert.equal(scanOldRose.json().data.color.barcode_code, "1101-V2");

    // 1b) Scan old barcode 1101-V3 -> MUST open لبني (now V2!) and keep barcode_code=1101-V3
    const scanOldBlue = await adm("GET", "/api/cartela/lookup?scan=1101-V3");
    assert.equal(scanOldBlue.statusCode, 200, scanOldBlue.body);
    assert.equal(scanOldBlue.json().data.color.name_ar, "لبني");
    assert.equal(scanOldBlue.json().data.color.color_code, "V2");
    assert.equal(scanOldBlue.json().data.color.barcode_code, "1101-V3");

    // 1c) Strict barcode vs colorCode separation (NO confusion!)
    const strictBc = await adm("GET", "/api/cartela/lookup?barcode=1101-V2");
    assert.equal(strictBc.statusCode, 200);
    assert.equal(strictBc.json().data.color.name_ar, "روز");
    assert.equal((await adm("GET", "/api/cartela/lookup?barcode=V3")).statusCode, 404, "commercial code MUST NOT match strict barcode lookup");

    const byCodeV3 = await adm("GET", "/api/cartela/lookup?colorCode=V3&serialNo=1101");
    assert.equal(byCodeV3.statusCode, 200, byCodeV3.body);
    assert.equal(byCodeV3.json().data.color.name_ar, "روز");
    assert.equal(byCodeV3.json().data.color.barcode_code, "1101-V2");

    const byCodeV2 = await adm("GET", "/api/cartela/lookup?colorCode=V2&serialNo=1101");
    assert.equal(byCodeV2.statusCode, 200, byCodeV2.body);
    assert.equal(byCodeV2.json().data.color.name_ar, "لبني");
    assert.equal(byCodeV2.json().data.color.barcode_code, "1101-V3");

    // 1d) colors-index strict filters
    const ciBc = (await adm("GET", "/api/cartela/colors-index?barcode=1101-V2")).json().data;
    assert.equal(ciBc.length, 1); assert.equal(ciBc[0].name_ar, "روز"); assert.equal(ciBc[0].color_code, "V3");
    const ciCode = (await adm("GET", "/api/cartela/colors-index?colorCode=V3")).json().data;
    assert.equal(ciCode.length, 1); assert.equal(ciCode[0].name_ar, "روز"); assert.equal(ciCode[0].barcode_code, "1101-V2");

    // 1e) Label print payload has updated name + code + fixed barcode
    const printColors = (await adm("GET", `/api/cartela/${c1}/colors`)).json().data;
    assert.deepEqual(
      printColors.map((c: any) => `${c.name_ar}:${c.color_code}:${c.barcode_code}`).sort(),
      ["روز:V3:1101-V2", "لبني:V2:1101-V3"].sort(),
    );

    // 1f) Inventory rolls, Sales invoice snapshot, Purchase invoice snapshot, Reservation roll link intact!
    const siMeta = (await q("SELECT metadata FROM sales_invoice_lines WHERE invoice_id=$1", [siId]))[0].metadata;
    assert.equal(siMeta.colorName, "لبني");
    assert.equal(siMeta.colorCode, "V3", "sales invoice historical snapshot must keep pre-swap V3!");
    const piMeta = (await q("SELECT metadata FROM purchase_invoice_lines WHERE invoice_id=$1", [piId]))[0].metadata;
    assert.equal(piMeta.colorName, "روز");
    assert.equal(piMeta.colorCode, "V2", "purchase invoice historical snapshot must keep pre-swap V2!");
    const resvCheck = (await q("SELECT fc.name_ar, fc.color_code, fr.barcode FROM stock_reservation_rolls srr JOIN fabric_rolls fr ON fr.id=srr.roll_id JOIN fabric_colors fc ON fc.id=fr.color_id WHERE srr.reservation_id=$1", [resvId]))[0];
    assert.equal(resvCheck.barcode, "FA-R003");
    assert.equal(resvCheck.name_ar, "روز");
    assert.equal(resvCheck.color_code, "V3");

    // 1g) Rename روز V3->V9 properly via color-table apply (keeps printed barcode 1101-V2!) and verify scan 1101-V9 NEVER overwrites 1101-V2!
    const renRose = await adm("POST", "/api/inventory/taxonomy/color-table/apply", {
      itemId: sItem,
      rows: [{ colorId: (await q("SELECT color_id FROM fabric_rolls WHERE id=$1", [rRose.id]))[0].color_id, fromName: "روز", fromCode: "V3", name: "روز", code: "V9" }],
      reason: "اختبار تعديل يدوي مع حفظ الباركود",
      requestKey: "fa-ren-001",
      targets: { stock: true, tree: true, cartelaIds: [c1], preserveBarcodes: true },
    });
    assert.equal(renRose.statusCode, 200, renRose.body);
    const renOpId = renRose.json().data.operationId as string;
    assert.equal((await q("SELECT barcode_code FROM cartela_label_colors WHERE id=$1", [swRose]))[0].barcode_code, "1101-V2");
    const legacyScan = await adm("GET", "/api/cartela/lookup?scan=1101-V9");
    assert.equal(legacyScan.statusCode, 200);
    assert.equal((await q("SELECT barcode_code FROM cartela_label_colors WHERE id=$1", [swRose]))[0].barcode_code, "1101-V2", "scanning MUST NEVER silently overwrite printed barcode_code!");

    // 1h) Add a brand-new color reusing commercial code V3 (already held as barcode by لبني 1101-V3!)
    const sg3 = await cat(sd, "", "أخضر"); const sg4 = await cat(sg3, "V3", "");
    const addReuseRes = await adm("POST", `/api/cartela/${c1}/color-suggestions`, { categoryIds: [sg4] });
    assert.equal(addReuseRes.statusCode, 201, addReuseRes.body);
    const added = addReuseRes.json().data.created[0];
    assert.ok(added, `expected created color, got ${addReuseRes.body}`);
    assert.equal(added.barcodeCode, "1101-V3-2", "new color reusing commercial code V3 MUST receive non-colliding barcode!");
    assert.equal((await q("SELECT barcode_code FROM cartela_label_colors WHERE id=$1", [swBlue]))[0].barcode_code, "1101-V3", "existing printed barcode MUST remain untouched!");
    const addReuse = { json: () => ({ data: { id: added.id } }) };

    // 1i) Under N-0241, changing serial_no via PUT is rejected (409 CARTELA_IMMUTABLE); non-identity edits preserve barcodes.
    const updSerial = await adm("PUT", `/api/cartela/${c1}`, { title: "SHORT", artCode: "SHORT", designNo: "1101", colour: "متعدد", serialNo: "1199" });
    assert.equal(updSerial.statusCode, 409, updSerial.body);
    assert.equal(updSerial.json().code, "CARTELA_IMMUTABLE");
    assert.equal((await q("SELECT serial_no FROM cartela_labels WHERE id=$1", [c1]))[0].serial_no, "1101");
    const updSafe = await adm("PUT", `/api/cartela/${c1}`, { title: "SHORT", artCode: "SHORT", designNo: "1101", colour: "متعدد", serialNo: "1101" });
    assert.equal(updSafe.statusCode, 200, updSafe.body);
    assert.equal((await q("SELECT barcode_code FROM cartela_label_colors WHERE id=$1", [swRose]))[0].barcode_code, "1101-V2");

    // Raw DELETE without app.cartela_undo is rejected by cartela_protect_issue(); audited withdrawal archives the issued token.
    await q("SAVEPOINT sp_del_block");
    await assert.rejects(
      q("DELETE FROM cartela_label_colors WHERE id=$1", [addReuse.json().data.id]),
      /CARTELA_IMMUTABLE/,
    );
    await q("ROLLBACK TO SAVEPOINT sp_del_block");
    await q("SET LOCAL app.cartela_undo = 'on'");
    await q("DELETE FROM cartela_label_colors WHERE id=$1", [addReuse.json().data.id]);
    await q("SET LOCAL app.cartela_undo = 'off'");
    const withdrawnReuse = await q("SELECT token FROM cartela_withdrawn_swatches WHERE company_id=$1 AND token=cartela_token('1101-V3-2')", [co]);
    assert.equal(withdrawnReuse.length, 1, "withdrawn swatch token MUST stay archived!");
    assert.equal((await adm("POST", `/api/inventory/taxonomy/operations/${renOpId}/undo`, {})).statusCode, 200);

    // 1j) Full Undo restores everything!
    const undoRes = await adm("POST", `/api/cartela/${c1}/stock-reconcile/undo`, { actionId: swapActionId });
    assert.equal(undoRes.statusCode, 200, undoRes.body);
    const afterUndoColors = (await adm("GET", `/api/cartela/${c1}/colors`)).json().data;
    assert.deepEqual(
      afterUndoColors.map((c: any) => `${c.name_ar}:${c.color_code}:${c.barcode_code}`).sort(),
      ["روز:V2:1101-V2", "لبني:V3:1101-V3"].sort(),
    );

    // ── 2) DRAFT 307 VALIDATION (isolated schema syntax check) ──
    const draft307 = readFileSync(resolve(__testDir, "../../scripts/draft_migrations/307_document_taxonomy_snapshots.sql"), "utf8");
    await q(draft307);
    const c307 = await q("SELECT table_name FROM information_schema.columns WHERE table_schema=current_schema() AND column_name=\x27taxonomy_snapshot\x27");
    assert.ok(c307.length >= 7, `expected >=7 draft 307 columns, got ${c307.length}`);
    console.log("DRAFT_307_COLUMNS_OK:", c307.map((x) => x.table_name).sort());

    await app.close();
  } finally {
    await db.query("ROLLBACK").catch(() => undefined);
    setPoolOverrideForTests(null);
    await db.end();
  }
});

test("FINAL AUDIT Section 4: draft 306 explicitly reports skipped index on duplicates, blocks new dups on clean schema, allows differing width_cm/gsm/stage", {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== "1",
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL || testDbUrl);
  assert.equal(url.port, "55483");
  const draft306 = readFileSync(resolve(__testDir, "../../scripts/draft_migrations/306_taxonomy_uniqueness_constraints.sql"), "utf8");
  const migDir = resolve(__testDir, "../db/migrations") + "/";

  const runInFreshSchema = async (seedDups: boolean) => {
    const c = new pg.Client({ connectionString: url.href });
    const notices: string[] = [];
    c.on("notice", (m) => notices.push(String(m.message ?? "")));
    await c.connect();
    try {
      await c.query("BEGIN");
      const sch = "fa306_" + randomUUID().replaceAll("-", "");
      await c.query(`CREATE SCHEMA ${sch}`);
      await c.query(`SET LOCAL search_path TO ${sch},public`);
      for (const f of readdirSync(migDir).filter((x) => x.endsWith(".sql")).sort()) {
        await c.query(readFileSync(migDir + f, "utf8"));
      }
      const co = randomUUID();
      await c.query("INSERT INTO companies(id,name,code,is_active,default_currency_code) VALUES ($1,\x27C306\x27,\x27C306\x27,true,\x27EGP\x27)", [co]);
      const itFin = (await c.query("INSERT INTO fabric_items(company_id,internal_code,name,fabric_stage) VALUES ($1,\x27I-FIN\x27,\x27FAB\x27,\x27FINISHED\x27) RETURNING id", [co])).rows[0].id;
      const itRaw = (await c.query("INSERT INTO fabric_items(company_id,internal_code,name,fabric_stage) VALUES ($1,\x27I-RAW\x27,\x27FAB\x27,\x27RAW\x27) RETURNING id", [co])).rows[0].id;
      const col = (await c.query("INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES ($1,\x27أحمر\x27,\x27\x27,\x27V1\x27,true) RETURNING id", [co])).rows[0].id;

      if (seedDups) {
        // Seed TWO duplicate active variants (identical width_cm=150, gsm=180)
        await c.query("INSERT INTO fabric_item_variants(company_id,item_id,color_id,variant_code,width_cm,gsm,is_active) VALUES ($1,$2,$3,\x27DUP-1\x27,150,180,true),($1,$2,$3,\x27DUP-2\x27,150,180,true)", [co, itFin, col]);
        // Seed duplicate active color
        await c.query("INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES ($1,\x27أحمر\x27,\x27\x27,\x27V1\x27,true)", [co]);
      }

      await c.query(draft306);
      const idxs = (await c.query("SELECT indexname FROM pg_indexes WHERE schemaname=$1 AND indexname LIKE \x27%306%\x27 OR (schemaname=$1 AND indexname ~ \x27(uniq_active_variant|uniq_active_color|uniq_active_cat)\x27) ORDER BY indexname", [sch])).rows.map((r) => r.indexname);
      const allUniq = (await c.query("SELECT indexname FROM pg_indexes WHERE schemaname=$1 AND tablename IN (\x27fabric_item_variants\x27,\x27fabric_colors\x27,\x27fabric_categories\x27) AND indexdef LIKE \x27%UNIQUE%\x27 ORDER BY indexname", [sch])).rows.map((r) => r.indexname);

      if (!seedDups) {
        // Insert legitimate baseline variant (150, 180) on FINISHED
        await c.query("INSERT INTO fabric_item_variants(company_id,item_id,color_id,variant_code,width_cm,gsm,is_active) VALUES ($1,$2,$3,\x27BASE\x27,150,180,true)", [co, itFin, col]);
        // Duplicate exact spec MUST fail with 23505
        await c.query("SAVEPOINT sp_dup");
        await assert.rejects(
          c.query("INSERT INTO fabric_item_variants(company_id,item_id,color_id,variant_code,width_cm,gsm,is_active) VALUES ($1,$2,$3,\x27DUP-NEW\x27,150,180,true)", [co, itFin, col]),
          (e: any) => e?.code === "23505",
        );
        await c.query("ROLLBACK TO SAVEPOINT sp_dup");
        // Differing width_cm (180), differing gsm (220), and differing stage (RAW item) MUST ALL succeed!
        await c.query("INSERT INTO fabric_item_variants(company_id,item_id,color_id,variant_code,width_cm,gsm,is_active) VALUES ($1,$2,$3,\x27W180\x27,180,180,true)", [co, itFin, col]);
        await c.query("INSERT INTO fabric_item_variants(company_id,item_id,color_id,variant_code,width_cm,gsm,is_active) VALUES ($1,$2,$3,\x27G220\x27,150,220,true)", [co, itFin, col]);
        await c.query("INSERT INTO fabric_item_variants(company_id,item_id,color_id,variant_code,width_cm,gsm,is_active) VALUES ($1,$2,$3,\x27RAW-STAGE\x27,150,180,true)", [co, itRaw, col]);
      }
      await c.query("ROLLBACK");
      return { notices, idxs, allUniq };
    } finally {
      await c.query("ROLLBACK").catch(() => undefined);
      await c.end();
    }
  };

  const withDups = await runInFreshSchema(true);
  console.log("306_WITH_DUPS_NOTICES:", withDups.notices);
  console.log("306_WITH_DUPS_INDEXES:", withDups.allUniq);
  assert.ok(withDups.notices.some((n) => /skipped|skip|تخط|مكرر/i.test(n)), `Expected skip NOTICE on duplicates! Got: ${JSON.stringify(withDups.notices)}`);

  const clean = await runInFreshSchema(false);
  console.log("306_CLEAN_NOTICES:", clean.notices);
  console.log("306_CLEAN_INDEXES:", clean.allUniq);
  assert.ok(clean.allUniq.length > withDups.allUniq.length, "Clean schema must create more unique indexes than duplicate-blocked schema!");
});
