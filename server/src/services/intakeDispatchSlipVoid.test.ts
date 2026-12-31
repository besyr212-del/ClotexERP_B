/**
 * اختبارات voidIntakeDispatchSlip — بلا قاعدة بيانات حقيقية، بنفس نمط
 * fake-db المعتمد بالمشروع (externalJobProcessing.test.ts). الإلغاء
 * يُخرج الأتواب المتاحة من المخزون (C-041) ويُعلِّم intake_operations.status='VOID'؛
 * الحالات المرفوضة هنا لا تصل إلى أي استعلام كتابة. السلوك الكامل على قاعدة
 * حقيقية في c041VoidIntakeSlip.http.test.ts.
 */
import assert from 'node:assert/strict';
import type { PoolClient } from 'pg';
import { voidIntakeDispatchSlip } from './intakeDispatchSlipService.js';

type Row = Record<string, unknown>;

const COMPANY_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const COMPANY_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SLIP_1 = '11111111-1111-4111-8111-111111111111';
const SLIP_PRICED = '11111111-1111-4111-8111-111111111112';
const SLIP_ALREADY_VOID = '11111111-1111-4111-8111-111111111113';
const OP_1 = '22222222-2222-4222-8222-222222222221';
const OP_PRICED = '22222222-2222-4222-8222-222222222222';
const OP_ALREADY_VOID = '22222222-2222-4222-8222-222222222223';

const INPUT = { userId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', reason: 'إدخال مكرر' };

function norm(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim().toLowerCase();
}

function createFakeDb() {
  const intakeOperations: Row[] = [
    { id: OP_1, company_id: COMPANY_A, status: 'COMPLETED' },
    { id: OP_PRICED, company_id: COMPANY_A, status: 'COMPLETED' },
    { id: OP_ALREADY_VOID, company_id: COMPANY_A, status: 'VOID' },
  ];
  const dispatchSlips: Row[] = [
    { id: SLIP_1, company_id: COMPANY_A, intake_operation_id: OP_1, purchase_invoice_id: null, slip_no: 'DS1', warehouse_id: 'w', movement_date: '2026-01-01' },
    { id: SLIP_PRICED, company_id: COMPANY_A, intake_operation_id: OP_PRICED, purchase_invoice_id: null, slip_no: 'DS1', warehouse_id: 'w', movement_date: '2026-01-01' },
    { id: SLIP_ALREADY_VOID, company_id: COMPANY_A, intake_operation_id: OP_ALREADY_VOID, purchase_invoice_id: null, slip_no: 'DS1', warehouse_id: 'w', movement_date: '2026-01-01' },
  ];
  const dispatchSlipLines: Row[] = [
    { id: 'line-1', slip_id: SLIP_1, unit_price: null },
    { id: 'line-2', slip_id: SLIP_PRICED, unit_price: '12.5000' },
  ];

  const rolls: Row[] = [
    { id: 'roll-1', company_id: COMPANY_A, intake_operation_id: OP_1, barcode: 'B1', status: 'AVAILABLE', entry_basis: 'LENGTH', length_m: '17', kg: null },
    { id: 'roll-2', company_id: COMPANY_A, intake_operation_id: OP_PRICED, barcode: 'B2', status: 'AVAILABLE', entry_basis: 'LENGTH', length_m: '5', kg: null },
  ];
  const movements: string[] = [];

  const query = async (text: string, params: unknown[] = []): Promise<{ rows: Row[] }> => {
    const sql = norm(text);

    if (sql.includes('from intake_dispatch_slips where id=$1 and company_id=$2 for update')) {
      const [id, companyId] = params as [string, string];
      const row = dispatchSlips.find((s) => s.id === id && s.company_id === companyId);
      return { rows: row ? [row] : [] };
    }
    if (sql.includes('from intake_operations where id=$1 and company_id=$2 for update')) {
      const [id, companyId] = params as [string, string];
      const row = intakeOperations.find((o) => o.id === id && o.company_id === companyId);
      return { rows: row ? [{ status: row.status }] : [] };
    }
    if (sql.includes('select 1 from intake_dispatch_slip_lines')) {
      const [slipId] = params as [string];
      const rows = dispatchSlipLines.filter((l) => l.slip_id === slipId && l.unit_price != null);
      return { rows: rows.length ? [{ '?column?': 1 }] : [] };
    }
    if (sql.startsWith("update intake_operations set status='void'")) {
      const [id] = params as [string];
      const row = intakeOperations.find((o) => o.id === id);
      if (row) row.status = 'VOID';
      return { rows: [] };
    }

    if (sql.includes('accounting_period') || sql.includes('from inventory_movements') || sql.includes('from pg_constraint')) return { rows: [] };
    if (sql.includes('from fabric_rolls')) return { rows: rolls.filter((r) => r.company_id === params[0] && r.intake_operation_id === params[1]) };
    if (sql.startsWith("update fabric_rolls set status='inactive'")) {
      for (const r of rolls) if ((params[1] as string[]).includes(r.id as string)) r.status = 'INACTIVE';
      return { rows: [] };
    }
    if (sql.startsWith('insert into inventory_movements')) { movements.push(...(params[1] as string[])); return { rows: [] }; }

    throw new Error(`Unhandled fake query: ${sql}`);
  };

  return {
    client: { query } as unknown as PoolClient,
    intakeOperations,
    rolls,
    movements,
  };
}

async function run() {
  // نجاح: إرسالية COMPLETED بلا أي تسعير — يُصبح status='VOID' وتخرج أتوابه وحدها.
  {
    const { client, intakeOperations, rolls, movements } = createFakeDb();
    await voidIntakeDispatchSlip(client, COMPANY_A, SLIP_1, INPUT);
    const op = intakeOperations.find((o) => o.id === OP_1);
    assert.equal(op?.status, 'VOID');
    assert.deepEqual(rolls.map((r) => r.status), ['INACTIVE', 'AVAILABLE']);
    assert.deepEqual(movements, ['roll-1']);
  }

  // رفض: بدأ التسعير على سطر واحد على الأقل.
  {
    const { client } = createFakeDb();
    await assert.rejects(
      () => voidIntakeDispatchSlip(client, COMPANY_A, SLIP_PRICED, INPUT),
      (err: unknown) => (err as { code?: string }).code === 'INVALID_STATE',
    );
  }

  // رفض: ملغاة مسبقاً.
  {
    const { client } = createFakeDb();
    await assert.rejects(
      () => voidIntakeDispatchSlip(client, COMPANY_A, SLIP_ALREADY_VOID, INPUT),
      (err: unknown) => (err as { code?: string }).code === 'INVALID_STATE',
    );
  }

  // رفض: إرسالية لا تنتمي لهذه الشركة.
  {
    const { client } = createFakeDb();
    await assert.rejects(
      () => voidIntakeDispatchSlip(client, COMPANY_B, SLIP_1, INPUT),
      (err: unknown) => (err as { code?: string }).code === 'NOT_FOUND',
    );
  }

  console.log('  ✓ voids a dispatch slip and marks the intake operation VOID');
  console.log('  ✓ rejects voiding once any line has been priced');
  console.log('  ✓ rejects voiding an already-voided operation');
  console.log('  ✓ rejects a slip belonging to another company');
  console.log('intakeDispatchSlipVoid.test.ts OK');
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
