import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// Point the tool at a throwaway data dir before any module reads config.
const TEST_DIR = mkdtempSync(join(tmpdir(), 'gws-test-'));
process.env.GWS_DATA_DIR = TEST_DIR;

let db, findDuplicates, getCleanPlan, markGroupReviewed, bulkMarkFolderDuplicates;

beforeAll(async () => {
  ({ getDb: db } = await import('../../../src/storage/db.js'));
  ({ findDuplicates } = await import('../../../src/analysis/duplicate-finder.js'));
  ({ getCleanPlan, markGroupReviewed, bulkMarkFolderDuplicates } = await import('../../../src/storage/duplicate-repo.js'));
});

const FOLDER = 'application/vnd.google-apps.folder';
const SHORTCUT = 'application/vnd.google-apps.shortcut';
const DOC = 'application/vnd.google-apps.document';
const PDF = 'application/pdf';
const EMPTY_MD5 = 'd41d8cd98f00b204e9800998ecf8427e';

function seed(files) {
  const d = db();
  // seed() deletes every row. Refuse to run against anything but the throwaway test DB.
  if (!d.name.startsWith(TEST_DIR)) {
    throw new Error(`Refusing to seed: database ${d.name} is not inside the test directory ${TEST_DIR}`);
  }
  d.exec('DELETE FROM duplicate_members; DELETE FROM duplicate_groups; DELETE FROM files; DELETE FROM scan_sessions;');
  const sessionId = d.prepare("INSERT INTO scan_sessions (drive_id, status) VALUES ('drive-1', 'completed')").run().lastInsertRowid;
  const stmt = d.prepare(`
    INSERT INTO files (id, scan_session_id, name, mime_type, size, md5_checksum, created_time, is_google_native, full_path)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const f of files) {
    stmt.run(f.id, sessionId, f.name, f.mime, f.size ?? null, f.md5 ?? null, f.created ?? '2026-01-01', f.mime.startsWith('application/vnd.google-apps.') ? 1 : 0, f.path ?? null);
  }
  return sessionId;
}

function membersByFile() {
  return Object.fromEntries(
    db().prepare('SELECT file_id, action FROM duplicate_members').all().map(r => [r.file_id, r.action]),
  );
}

describe('findDuplicates', () => {
  let sessionId;

  beforeEach(() => {
    sessionId = seed([
      // Same-named folders — the bug that marked 6.5k folders for deletion
      { id: 'fold1', name: 'z Archive', mime: FOLDER },
      { id: 'fold2', name: 'z Archive', mime: FOLDER },
      { id: 'fold3', name: 'z Archive', mime: FOLDER },
      // Same-named shortcuts
      { id: 'sc1', name: 'Link', mime: SHORTCUT },
      { id: 'sc2', name: 'Link', mime: SHORTCUT },
      // Real Google Doc duplicates (name + size)
      { id: 'doc1', name: 'Budget', mime: DOC, size: 2048, created: '2025-01-01' },
      { id: 'doc2', name: 'Budget', mime: DOC, size: 2048, created: '2025-06-01' },
      // Same name, different size -> not duplicates
      { id: 'doc3', name: 'Notes', mime: DOC, size: 100 },
      { id: 'doc4', name: 'Notes', mime: DOC, size: 200 },
      // Binary duplicates (md5)
      { id: 'pdf1', name: 'a.pdf', mime: PDF, size: 5000, md5: 'h1', created: '2024-01-01' },
      { id: 'pdf2', name: 'b.pdf', mime: PDF, size: 5000, md5: 'h1', created: '2025-01-01' },
      // Empty files: all share one md5 but are unrelated (size 0, or NULL from older scans)
      { id: 'empty1', name: 'Injury Form.pdf', mime: PDF, size: 0, md5: EMPTY_MD5 },
      { id: 'empty2', name: 'notes.txt', mime: 'text/plain', size: 0, md5: EMPTY_MD5 },
      { id: 'empty3', name: 'old.csv', mime: 'text/csv', size: null, md5: EMPTY_MD5 },
    ]);
  });

  it('never groups empty files', () => {
    findDuplicates(sessionId, { strategy: 'oldest-created' });
    const m = membersByFile();
    for (const id of ['empty1', 'empty2', 'empty3']) expect(m[id]).toBeUndefined();
  });

  it('never groups folders or shortcuts', () => {
    findDuplicates(sessionId, { strategy: 'oldest-created' });
    const m = membersByFile();
    for (const id of ['fold1', 'fold2', 'fold3', 'sc1', 'sc2']) {
      expect(m[id], `${id} should not be in any group`).toBeUndefined();
    }
  });

  it('auto-marks md5 groups but leaves name+size Docs pending', () => {
    findDuplicates(sessionId, { strategy: 'oldest-created' });
    const m = membersByFile();
    expect(m).toMatchObject({ doc1: 'pending', doc2: 'pending', pdf1: 'keep', pdf2: 'delete' });
    expect(m.doc3).toBeUndefined();
    expect(m.doc4).toBeUndefined();
  });

  it('records a non-zero recoverable size for name+size groups', () => {
    findDuplicates(sessionId, { strategy: 'oldest-created' });
    const g = db().prepare("SELECT recoverable_size FROM duplicate_groups WHERE match_type = 'name_size'").get();
    expect(g.recoverable_size).toBe(2048);
  });

  it('manual strategy leaves every member pending (never all-delete)', () => {
    findDuplicates(sessionId, { strategy: 'manual' });
    const actions = new Set(Object.values(membersByFile()));
    expect([...actions]).toEqual(['pending']);
  });
});

describe('getCleanPlan', () => {
  it('excludes unreviewed groups by default', () => {
    const sessionId = seed([
      { id: 'pdf1', name: 'a.pdf', mime: PDF, size: 5000, md5: 'h1', created: '2024-01-01' },
      { id: 'pdf2', name: 'b.pdf', mime: PDF, size: 5000, md5: 'h1', created: '2025-01-01' },
      { id: 'pdf3', name: 'c.pdf', mime: PDF, size: 10, md5: 'h2', created: '2024-01-01' },
      { id: 'pdf4', name: 'd.pdf', mime: PDF, size: 10, md5: 'h2', created: '2025-01-01' },
    ]);
    findDuplicates(sessionId, { strategy: 'oldest-created' });

    const first = getCleanPlan(sessionId);
    expect(first.plan).toHaveLength(0);
    expect(first.excludedUnreviewed).toEqual({ groups: 2, files: 2 });

    const groupId = db().prepare("SELECT group_id FROM duplicate_members WHERE file_id = 'pdf2'").get().group_id;
    markGroupReviewed(groupId);

    const second = getCleanPlan(sessionId);
    expect(second.plan).toHaveLength(1);
    expect(second.plan[0].keeps.map(k => k.file_id)).toEqual(['pdf1']);
    expect(second.plan[0].deletes.map(d => d.file_id)).toEqual(['pdf2']);

    expect(getCleanPlan(sessionId, { includeUnreviewed: true }).plan).toHaveLength(2);
  });

  it('ignores files from other scan sessions', () => {
    const sessionId = seed([
      { id: 'pdf1', name: 'a.pdf', mime: PDF, size: 5000, md5: 'h1', created: '2024-01-01' },
      { id: 'pdf2', name: 'b.pdf', mime: PDF, size: 5000, md5: 'h1', created: '2025-01-01' },
    ]);
    findDuplicates(sessionId, { strategy: 'oldest-created' });
    expect(getCleanPlan(sessionId + 1, { includeUnreviewed: true }).plan).toHaveLength(0);
  });
});

describe('bulkMarkFolderDuplicates', () => {
  const groupOf = id => db().prepare('SELECT g.reviewed FROM duplicate_groups g JOIN duplicate_members dm ON dm.group_id = g.id WHERE dm.file_id = ?').get(id);

  function seedFolders() {
    const sessionId = seed([
      // Group 1: copies only in A and B
      { id: 'a1', name: 'x.pdf', mime: PDF, size: 100, md5: 'g1', created: '2025-01-01', path: '/A' },
      { id: 'b1', name: 'x.pdf', mime: PDF, size: 100, md5: 'g1', created: '2024-01-01', path: '/B' },
      // Group 2: copies in A, B and a third folder C
      { id: 'a2', name: 'y.pdf', mime: PDF, size: 200, md5: 'g2', created: '2025-01-01', path: '/A' },
      { id: 'b2', name: 'y.pdf', mime: PDF, size: 200, md5: 'g2', created: '2024-01-01', path: '/B' },
      { id: 'c2', name: 'y.pdf', mime: PDF, size: 200, md5: 'g2', created: '2026-01-01', path: '/C' },
      // Name+size Doc group across A and B
      { id: 'a3', name: 'Doc', mime: DOC, size: 1024, path: '/A' },
      { id: 'b3', name: 'Doc', mime: DOC, size: 1024, path: '/B' },
    ]);
    findDuplicates(sessionId, { strategy: 'oldest-created' });
    return sessionId;
  }

  it('marks a group reviewed only when all copies are in the two folders', () => {
    const sessionId = seedFolders();
    const r = bulkMarkFolderDuplicates('/A', '/B');
    expect(r).toEqual({ groupsUpdated: 2, filesMarkedForDeletion: 2, groupsNeedingReview: 1 });

    const m = membersByFile();
    expect(m).toMatchObject({ a1: 'keep', b1: 'delete', a2: 'keep', b2: 'delete' });
    expect(groupOf('a1').reviewed).toBe(1);
    expect(groupOf('a2').reviewed).toBe(0); // copy in /C was never looked at

    // Only the fully-decided group is eligible for clean
    const { plan } = getCleanPlan(sessionId);
    expect(plan.flatMap(p => p.deletes.map(d => d.file_id))).toEqual(['b1']);
  });

  it('never touches name+size groups', () => {
    seedFolders();
    bulkMarkFolderDuplicates('/A', '/B');
    expect(membersByFile()).toMatchObject({ a3: 'pending', b3: 'pending' });
    expect(groupOf('a3').reviewed).toBe(0);
  });

  it('does nothing when both sides are the same path', () => {
    seedFolders();
    const before = membersByFile();
    expect(bulkMarkFolderDuplicates('/A', '/A')).toEqual({ groupsUpdated: 0, filesMarkedForDeletion: 0, groupsNeedingReview: 0 });
    expect(membersByFile()).toEqual(before);
  });
});
