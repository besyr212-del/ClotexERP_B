/**
 * استعادة ألوان الماستر المتضررة (الحالات المؤكدة فقط). الافتراضي: معاينة بلا أي كتابة.
 *   DATABASE_URL=... tsx server/src/cli/restoreSharedColors.ts --evidence <file.json> --company <uuid> [--apply --approved-by "<نص موافقة المالك>"]
 * ملف الدليل: [{ "colorId": "...", "oldCode": "V1", "source": "نسخة 2026-12-18" }, ...]
 * التنفيذ يتطلب --apply صريحاً، ويعمل في معاملة واحدة، ويطبع تقرير قبل/بعد. لا يعدّل بيانات إلا عبر retargetItemColors (عمليات قابلة للتراجع).
 */
import { readFile, writeFile } from 'node:fs/promises';
import pg from 'pg';
import { applySharedColorRestore, planSharedColorRestore, type RestoreEvidence } from '../services/sharedColorRestoreService.js';

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const flag = (n: string) => process.argv.includes(`--${n}`);

async function snapshot(db: pg.Client, companyId: string) {
  const rolls = (await db.query(
    `SELECT r.id, r.barcode, r.item_id, r.color_id, r.status, r.length_m::float AS m, coalesce(r.actual_weight_kg, r.calculated_weight_kg,0)::float AS kg, r.warehouse_id
       FROM fabric_rolls r WHERE r.company_id=$1 ORDER BY r.id`, [companyId])).rows;
  const colors = (await db.query(`SELECT id, name_ar, color_code, is_active FROM fabric_colors WHERE company_id=$1 ORDER BY id`, [companyId])).rows;
  return { rolls, colors };
}

async function main() {
  const url = process.env.DATABASE_URL; const evFile = arg('evidence'); const company = arg('company'); const out = arg('out');
  if (!url || !evFile || !company) throw new Error('DATABASE_URL و --evidence و --company مطلوبة');
  const evidence = JSON.parse(await readFile(evFile, 'utf8')) as RestoreEvidence[];
  const db = new pg.Client({ connectionString: url }); await db.connect();
  try {
    const plan = await planSharedColorRestore(db, company, evidence);
    const eligible = plan.reduce((s, k) => s + k.items.length, 0);
    const rolls = plan.reduce((s, k) => s + k.items.reduce((a, i) => a + i.rolls, 0), 0);
    const skipped = plan.flatMap((k) => k.skipped.map((s) => ({ color: k.colorName, ...s })));
    console.log(`خطة: ${plan.length} ماستر، ${eligible} (خامة/لون) مؤهلة، ${rolls} توباً، ${skipped.length} متخطّاة`);
    if (!flag('apply')) { if (out) await writeFile(out, JSON.stringify({ mode: 'plan', plan }, null, 1)); console.log('معاينة فقط — لا كتابة'); return; }
    const approved = arg('approved-by'); if (!approved) throw new Error('--approved-by مطلوب للتنفيذ (نص موافقة المالك)');
    const before = await snapshot(db, company);
    await db.query('BEGIN');
    try {
      const done = await applySharedColorRestore(db as never, company, plan, `موافقة: ${approved}`);
      await db.query('COMMIT');
      const after = await snapshot(db, company);
      const bById = new Map(before.rolls.map((r) => [r.id, r])); const moved = after.rolls.filter((r) => bById.get(r.id)?.color_id !== r.color_id);
      const planned = new Set(plan.flatMap((k) => k.items.map((i) => i.itemId + '|' + k.colorId)));
      const unexpected = moved.filter((r) => !planned.has(r.item_id + '|' + bById.get(r.id)!.color_id));
      const immut = after.rolls.filter((r) => { const b = bById.get(r.id)!; return b.barcode !== r.barcode || b.item_id !== r.item_id || b.status !== r.status || b.m !== r.m || b.kg !== r.kg || b.warehouse_id !== r.warehouse_id; });
      const report = { mode: 'apply', done, rollsBefore: before.rolls.length, rollsAfter: after.rolls.length, rollsMoved: moved.length, unexpectedMoves: unexpected.length, immutableFieldChanges: immut.length,
        colorsBefore: before.colors.length, colorsAfter: after.colors.length, skipped };
      console.log(JSON.stringify(report));
      if (out) await writeFile(out, JSON.stringify({ ...report, plan }, null, 1));
    } catch (e) { await db.query('ROLLBACK'); throw e; }
  } finally { await db.end(); }
}
main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
