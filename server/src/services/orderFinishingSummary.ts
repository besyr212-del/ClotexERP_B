export interface FinishingJobRow { lineStatus: string; sentM: number | null; receivedM: number | null }
export interface FinishingSummary {
  sentM: number; receivedM: number; inTransitM: number; closedSentM: number; lossM: number; lossPct: number | null;
  plannedRawM: number; notYetSentM: number; targetM: number; securedM: number; needsToSecureM: number;
  expectedFromFinishingM: number | null; shortfallAfterFinishingM: number | null; yieldPct: number | null;
}
const r3 = (x: number) => Math.round(x * 1000) / 1000;

/**
 * ملخص مسار «يحتاج تجهيز» لبند طلبية: الخام المرسل مقابل الجاهز المستلم والفرق الفعلي (بلا محرك انكماش نظري).
 * لا يجمع الخام والجاهز الناتج عنه ككميتين مؤمنتين: «المؤمَّن» = المحجوز + المسلَّم فقط، والمتوقع من التجهيز تقدير من الفرق الفعلي السابق وحده.
 */
export function summarizeFinishing(rows: FinishingJobRow[], i: { plannedRawM: number; targetM: number; reservedM: number; deliveredM: number }): FinishingSummary {
  const active = rows.filter((x) => x.lineStatus !== 'CANCELLED');
  const sentM = active.reduce((a, x) => a + (x.sentM ?? 0), 0);
  const closed = active.filter((x) => x.receivedM != null);
  const closedSentM = closed.reduce((a, x) => a + (x.sentM ?? 0), 0);
  const receivedM = closed.reduce((a, x) => a + (x.receivedM ?? 0), 0);
  const inTransitM = sentM - closedSentM;
  const lossM = closedSentM - receivedM;
  const securedM = i.reservedM + i.deliveredM;
  const needsToSecureM = Math.max(0, i.targetM - securedM);
  const yieldPct = closedSentM > 0 ? (receivedM / closedSentM) * 100 : null;
  const expected = inTransitM > 0 && yieldPct != null ? inTransitM * (yieldPct / 100) : inTransitM > 0 ? null : 0;
  return {
    sentM: r3(sentM), receivedM: r3(receivedM), inTransitM: r3(inTransitM), closedSentM: r3(closedSentM), lossM: r3(lossM), lossPct: closedSentM > 0 ? r3((lossM / closedSentM) * 100) : null,
    plannedRawM: r3(i.plannedRawM), notYetSentM: r3(Math.max(0, i.plannedRawM - sentM)), targetM: r3(i.targetM), securedM: r3(securedM), needsToSecureM: r3(needsToSecureM),
    expectedFromFinishingM: expected == null ? null : r3(expected), shortfallAfterFinishingM: expected == null ? null : r3(Math.max(0, needsToSecureM - expected)), yieldPct: yieldPct == null ? null : r3(yieldPct),
  };
}
