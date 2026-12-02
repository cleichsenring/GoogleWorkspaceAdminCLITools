import { describe, it, expect } from 'vitest';
import { verifyGroup } from '../../../src/drive/verify.js';

const DRIVE = 'drive-1';
const MD5 = 'abc123';
const md5Group = { match_type: 'md5', match_key: MD5 };
const nsGroup = { match_type: 'name_size', match_key: 'Budget|2048' };

const liveFile = (id, over = {}) => ({
  id, name: 'report.pdf', mimeType: 'application/pdf', md5Checksum: MD5,
  size: '1000', modifiedTime: '2026-01-01T00:00:00.000Z', trashed: false, driveId: DRIVE, ...over,
});
const member = (id, over = {}) => ({
  file_id: id, file_name: 'report.pdf', name: 'report.pdf', size: 1000,
  mime_type: 'application/pdf', modified_time: '2026-01-01T00:00:00.000Z', ...over,
});

function run({ group = md5Group, keeps = [member('k')], deletes = [member('d')], live }) {
  return verifyGroup({ group, keeps, deletes, live: new Map(Object.entries(live)), driveId: DRIVE });
}

describe('verifyGroup — keep copy checks', () => {
  it('approves deletion when keep and duplicate both match', () => {
    const r = run({ live: { k: liveFile('k'), d: liveFile('d') } });
    expect(r.keepOk).toBe(true);
    expect(r.decisions[0].action).toBe('delete');
  });

  it('skips the whole group when there is no keep member', () => {
    const r = run({ keeps: [], live: { d: liveFile('d') } });
    expect(r.keepOk).toBe(false);
    expect(r.decisions.every(d => d.action === 'skip')).toBe(true);
  });

  it.each([
    ['missing', null],
    ['trashed', liveFile('k', { trashed: true })],
    ['moved to another drive', liveFile('k', { driveId: 'other' })],
    ['content changed', liveFile('k', { md5Checksum: 'different' })],
    ['now a folder', liveFile('k', { mimeType: 'application/vnd.google-apps.folder' })],
  ])('skips the whole group when the keep copy is %s', (_label, keepLive) => {
    const r = run({ live: { k: keepLive, d: liveFile('d') } });
    expect(r.keepOk).toBe(false);
    expect(r.decisions[0].action).toBe('skip');
  });

  it('is satisfied by any one verified keep among several', () => {
    const r = run({
      keeps: [member('k1'), member('k2')],
      live: { k1: null, k2: liveFile('k2'), d: liveFile('d') },
    });
    expect(r.keepOk).toBe(true);
    expect(r.decisions[0].action).toBe('delete');
  });
});

describe('verifyGroup — duplicate checks', () => {
  it('never deletes a folder, even if scan data says so', () => {
    const folder = member('d', { mime_type: 'application/vnd.google-apps.folder' });
    const r = run({ deletes: [folder], live: { k: liveFile('k'), d: liveFile('d') } });
    expect(r.decisions[0].action).toBe('skip');
  });

  it('never deletes a file that is a folder/shortcut live', () => {
    const r = run({
      live: { k: liveFile('k'), d: liveFile('d', { mimeType: 'application/vnd.google-apps.shortcut' }) },
    });
    expect(r.decisions[0].action).toBe('skip');
  });

  it('skips a duplicate whose content changed', () => {
    const r = run({ live: { k: liveFile('k'), d: liveFile('d', { md5Checksum: 'zzz' }) } });
    expect(r.decisions[0]).toMatchObject({ action: 'skip', reason: 'content changed since scan' });
  });

  it('skips a duplicate that no longer exists', () => {
    const r = run({ live: { k: liveFile('k'), d: null } });
    expect(r.decisions[0].action).toBe('skip');
  });

  it('reports already-trashed duplicates without deleting', () => {
    const r = run({ live: { k: liveFile('k'), d: liveFile('d', { trashed: true }) } });
    expect(r.decisions[0].action).toBe('already_trashed');
  });

  it('skips a duplicate that moved to another drive', () => {
    const r = run({ live: { k: liveFile('k'), d: liveFile('d', { driveId: 'other' }) } });
    expect(r.decisions[0].action).toBe('skip');
  });

  it('refuses to delete a file that is also the keep', () => {
    const r = run({ keeps: [member('k')], deletes: [member('k')], live: { k: liveFile('k') } });
    expect(r.decisions[0].action).toBe('skip');
  });
});

describe('verifyGroup — name_size (Google-native) groups', () => {
  const doc = (id, over = {}) => liveFile(id, {
    name: 'Budget', mimeType: 'application/vnd.google-apps.document', md5Checksum: undefined, size: '2048', ...over,
  });
  const docMember = (id, over = {}) => member(id, {
    name: 'Budget', file_name: 'Budget', size: 2048, mime_type: 'application/vnd.google-apps.document', ...over,
  });

  it('approves when name, size and modifiedTime are unchanged', () => {
    const r = run({ group: nsGroup, keeps: [docMember('k')], deletes: [docMember('d')], live: { k: doc('k'), d: doc('d') } });
    expect(r.decisions[0].action).toBe('delete');
  });

  it('skips a doc edited since the scan', () => {
    const r = run({
      group: nsGroup, keeps: [docMember('k')], deletes: [docMember('d')],
      live: { k: doc('k'), d: doc('d', { modifiedTime: '2026-06-01T00:00:00.000Z' }) },
    });
    expect(r.decisions[0]).toMatchObject({ action: 'skip', reason: 'modified since scan' });
  });

  it('skips when the size changed', () => {
    const r = run({
      group: nsGroup, keeps: [docMember('k')], deletes: [docMember('d')],
      live: { k: doc('k'), d: doc('d', { size: '4096' }) },
    });
    expect(r.decisions[0].action).toBe('skip');
  });
});
