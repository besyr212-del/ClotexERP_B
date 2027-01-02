import type { Pool, PoolClient } from 'pg';

type Db = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

/** C-107: شاشات لها شكلان. مخطط مستقل عن parsePrefs الذي يخص owner وbranch. */
export const UI_SCREENS = ['ui_home', 'ui_hr', 'ui_warehouse', 'ui_accountant', 'ui_pricing'] as const;
export type UiScreen = (typeof UI_SCREENS)[number];
export type UiLayout = 'new' | 'old';

/** null = لم يختر بعد: الواجهة تعرض الجديد مع سطر التعريف، وإغلاق السطر يحفظ «new». */
export async function getUiLayouts(db: Db, userId: string): Promise<Record<UiScreen, UiLayout | null>> {
  const rows = (await db.query<{ scope: UiScreen; layout: unknown }>(
    `SELECT scope, prefs->>'layout' AS layout FROM dashboard_preferences WHERE user_id=$1 AND scope = ANY($2::text[])`, [userId, [...UI_SCREENS]])).rows;
  const saved = new Map(rows.map((r) => [r.scope, r.layout]));
  return Object.fromEntries(UI_SCREENS.map((s) => [s, saved.get(s) === 'new' || saved.get(s) === 'old' ? saved.get(s) : null])) as Record<UiScreen, UiLayout | null>;
}

export async function saveUiLayout(db: Db, userId: string, screen: UiScreen, layout: UiLayout): Promise<void> {
  await db.query(
    `INSERT INTO dashboard_preferences (user_id, scope, prefs, updated_at) VALUES ($1,$2,$3::jsonb,now())
     ON CONFLICT (user_id, scope) DO UPDATE SET prefs=EXCLUDED.prefs, updated_at=now()`, [userId, screen, JSON.stringify({ layout })]);
}
