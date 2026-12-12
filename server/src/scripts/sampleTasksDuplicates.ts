/**
 * فحص مسبق للترحيل 260: مهام العينات المفتوحة المكررة (نفس العينة + المرحلة + التفرع).
 *   npx tsx server/src/scripts/sampleTasksDuplicates.ts            → تقرير قراءة فقط (الافتراضي)
 *   npx tsx server/src/scripts/sampleTasksDuplicates.ts --apply    → معالجة آمنة بعد موافقة المالك
 * المعالجة: تبقى الأقدم إنشاءً مفتوحة كما هي، وكل مهمة مكررة أحدث تُحوَّل إلى «غير مطلوبة» (NOT_REQUIRED) مع ملاحظة تشير للمهمة المُبقاة،
 * وتُسجَّل في سجل العينة بحالتها القديمة كاملة. لا حذف ولا تعديل لمهام مكتملة، ولا لحالة العينة.
 */
import pg from 'pg';

const OPEN = `('PENDING_RECEIPT','IN_PROGRESS','NEEDS_REVISION','ON_HOLD')`;
const apply = process.argv.includes('--apply');
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
try {
  await db.query('BEGIN');
  const groups = (await db.query(
    `SELECT t.company_id, t.sample_id, s.sample_no, t.stage, t.branch_id, count(*)::int AS n
       FROM sample_tasks t JOIN sample_requests s ON s.id = t.sample_id
      WHERE t.state IN ${OPEN}
      GROUP BY t.company_id, t.sample_id, s.sample_no, t.stage, t.branch_id HAVING count(*) > 1 ORDER BY s.sample_no, t.stage`)).rows;
  if (!groups.length) console.log('لا توجد مهام مفتوحة مكررة — الترحيل 260 يمكن تشغيله.');
  let changed = 0;
  for (const g of groups) {
    const tasks = (await db.query(
      `SELECT id, state, title, assignee_user_id, created_at::text AS created_at, note FROM sample_tasks
        WHERE sample_id=$1 AND stage=$2 AND branch_id IS NOT DISTINCT FROM $3 AND state IN ${OPEN} ORDER BY created_at, id FOR UPDATE`, [g.sample_id, g.stage, g.branch_id])).rows;
    const [keep, ...dups] = tasks;
    console.log(`\n${g.sample_no} / ${g.stage}: ${tasks.length} مهام مفتوحة — تبقى ${keep.id} (${keep.created_at})`);
    for (const d of dups) {
      console.log(`   مكررة: ${d.id} حالة=${d.state} عنوان=${d.title} مسؤول=${d.assignee_user_id ?? '—'} أُنشئت=${d.created_at}`);
      if (!apply) continue;
      await db.query(`UPDATE sample_tasks SET state='NOT_REQUIRED', note=coalesce(note || E'\\n', '') || $2, updated_at=clock_timestamp() WHERE id=$1`, [d.id, `مهمة مكررة حُوِّلت إلى «غير مطلوبة» عند معالجة الترحيل 260؛ المهمة المُبقاة: ${keep.id}`]);
      await db.query(`INSERT INTO sample_events(company_id, sample_id, event_type, note, details) VALUES ($1,$2,'TASK_DUPLICATE_RESOLVED',$3,$4::jsonb)`,
        [g.company_id, g.sample_id, `تحويل مهمة مفتوحة مكررة (${g.stage}) إلى غير مطلوبة`, JSON.stringify({ taskId: d.id, previous: d, keptTaskId: keep.id })]);
      changed++;
    }
  }
  await db.query(apply ? 'COMMIT' : 'ROLLBACK');
  console.log(apply ? `\nنُفّذت المعالجة: ${changed} مهمة حُوّلت (مع سجل كامل).` : `\nتقرير فقط (لم يتغير شيء). مجموعات متعارضة: ${groups.length}`);
} catch (e) { await db.query('ROLLBACK').catch(() => undefined); console.error('فشل:', (e as Error).message); process.exitCode = 1; }
finally { await db.end(); }
