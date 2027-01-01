import assert from 'node:assert/strict';
import test from 'node:test';
import i18n from './config.js';
import { localizeServerDraftTitle } from '../lib/serverDraftI18n.js';

const ARABIC_CHAR = /[\u0600-\u06FF]/;

test('C-055: serverDraft and hrEmployees translations resolve cleanly in Turkish without Arabic leakage', async () => {
  const prev = i18n.language;
  try {
    await i18n.changeLanguage('tr');

    const draftKeys = [
      'serverDraft.defaultLabel',
      'serverDraft.incompleteDrafts',
      'serverDraft.incompleteDraftsCount',
      'serverDraft.close',
      'serverDraft.linesCount',
      'serverDraft.openElsewhereShort',
      'serverDraft.resume',
      'serverDraft.discard',
      'serverDraft.confirmTakeOver',
      'serverDraft.unsavedLeaveConfirm',
      'serverDraft.saving',
      'serverDraft.offline',
      'serverDraft.failed',
      'serverDraft.syncedAt',
      'serverDraft.savedAt',
      'serverDraft.localIdle',
      'serverDraft.elsewhereConflict',
      'serverDraft.staleConflict',
      'serverDraft.takeOverHere',
      'serverDraft.keepMineReplaceServer',
      'serverDraft.loadServerCopy',
    ];
    for (const key of draftKeys) {
      const val = i18n.t(key, { ns: 'common', count: 3, at: '12:30' });
      assert.notEqual(val, key, `Missing Turkish translation for ${key}`);
      assert.ok(!ARABIC_CHAR.test(val), `Arabic leaked in Turkish translation for ${key}: ${val}`);
    }

    assert.equal(localizeServerDraftTitle('فاتورة بيع', 'Fatura Taslağı', 'tr'), 'Satış Faturası');
    assert.equal(localizeServerDraftTitle('فاتورة شراء', 'Fatura Taslağı', 'tr'), 'Alış Faturası');
    assert.equal(localizeServerDraftTitle(null, 'Fatura Taslağı', 'tr'), 'Fatura Taslağı');

    const hrKeys = [
      'table.gender',
      'modal.fields.gender',
      'gender.MALE',
      'gender.FEMALE',
      'modal.tabs.data',
      'modal.tabs.leave',
      'modal.recordWageChange',
      'wageChangeType.INITIAL',
      'wageChangeType.ANNUAL_INCREASE',
      'wageChangeType.ADJUSTMENT',
      'wageChangeType.IMPORT',
      'wageChangeType.OTHER',
      'modal.wageNotYetApplied',
    ];
    for (const key of hrKeys) {
      const val = i18n.t(key, { ns: 'hrEmployees' });
      assert.notEqual(val, key, `Missing Turkish translation for hrEmployees:${key}`);
      assert.ok(!ARABIC_CHAR.test(val), `Arabic leaked in Turkish translation for hrEmployees:${key}: ${val}`);
    }
    assert.equal(i18n.t('table.gender', { ns: 'hrEmployees' }), 'Cinsiyet');
    assert.equal(i18n.t('modal.fields.gender', { ns: 'hrEmployees' }), 'Cinsiyet');

    await i18n.changeLanguage('ar');
    assert.equal(i18n.t('serverDraft.incompleteDrafts', { ns: 'common' }), 'مسودات غير مكتملة');
    assert.equal(i18n.t('table.gender', { ns: 'hrEmployees' }), 'النوع');
    assert.equal(i18n.t('gender.MALE', { ns: 'hrEmployees' }), 'ذكر');
    assert.equal(i18n.t('gender.FEMALE', { ns: 'hrEmployees' }), 'أنثى');
  } finally {
    await i18n.changeLanguage(prev || 'ar');
  }
});
