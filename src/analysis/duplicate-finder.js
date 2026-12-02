import { getDb } from '../storage/db.js';
import { clearGroups, insertGroup } from '../storage/duplicate-repo.js';
import { getLogger } from '../utils/logger.js';
import { applyStrategy } from './keep-strategy.js';
import { COMPARABLE_NATIVE_MIMES, FOLDER_MIME, SHORTCUT_MIME } from '../drive/mime-types.js';

const NATIVE_PLACEHOLDERS = COMPARABLE_NATIVE_MIMES.map(() => '?').join(', ');

export function findDuplicates(sessionId, options = {}) {
  const db = getDb();
  const logger = getLogger();
  const { strategy = 'oldest-created', minSize = 0, includeNative = true, onProgress } = options;

  // Clear previous analysis
  clearGroups();

  let totalGroups = 0;
  let totalDuplicateFiles = 0;

  // Phase 1: MD5-based duplicates (binary files only; folders/shortcuts never carry an md5,
  // but exclude them explicitly so they can never enter a group).
  // Empty files are excluded (size > 0): every 0-byte file shares one md5, so unrelated
  // failed uploads/placeholders would all look like copies of each other. Older scans
  // stored 0 bytes as NULL, which size > 0 also excludes.
  logger.info('Phase 1: Finding MD5-based duplicates...');
  const md5Groups = db.prepare(`
    SELECT md5_checksum, COUNT(*) as cnt, SUM(size) as total_size
    FROM files
    WHERE md5_checksum IS NOT NULL
      AND mime_type NOT IN (?, ?)
      AND size > 0
      AND trashed = 0
      AND scan_session_id = ?
      AND (size >= ? OR ? = 0)
    GROUP BY md5_checksum
    HAVING COUNT(*) > 1
    ORDER BY SUM(size) DESC
  `).all(FOLDER_MIME, SHORTCUT_MIME, sessionId, minSize, minSize);

  if (onProgress) onProgress({ phase: 'md5', current: 0, total: md5Groups.length });

  const md5MembersStmt = db.prepare(`
    SELECT id, name, size, created_time, modified_time, full_path
    FROM files
    WHERE md5_checksum = ? AND scan_session_id = ? AND trashed = 0
      AND mime_type NOT IN (?, ?)
      AND size > 0
      AND (size >= ? OR ? = 0)
    ORDER BY created_time ASC
  `);

  for (let i = 0; i < md5Groups.length; i++) {
    const group = md5Groups[i];
    const files = md5MembersStmt.all(group.md5_checksum, sessionId, FOLDER_MIME, SHORTCUT_MIME, minSize, minSize);

    const keepFileId = applyStrategy(strategy, files);
    insertGroup('md5', group.md5_checksum, files.map(f => f.id), keepFileId, group.total_size);
    totalGroups++;
    totalDuplicateFiles += files.length;
    if (onProgress) onProgress({ phase: 'md5', current: i + 1, total: md5Groups.length });
  }

  logger.info(`MD5 phase: ${md5Groups.length} duplicate groups found`);

  // Phase 2: Name+Size for Google-native content files (Docs, Sheets, Slides, Forms, Drawings).
  // Folders, shortcuts and other size-less native types are excluded: grouping them by name
  // alone would mark whole folder trees for deletion.
  // These are candidates only: name + size cannot prove two Docs have the same content
  // (every near-empty Doc reports the same size), so members are always left 'pending'
  // and need an explicit per-group decision in review.
  if (includeNative) {
    logger.info('Phase 2: Finding name+size duplicates for Google native files...');
    const nameSizeGroups = db.prepare(`
      SELECT name, size, COUNT(*) as cnt, SUM(size) as total_size
      FROM files
      WHERE mime_type IN (${NATIVE_PLACEHOLDERS})
        AND md5_checksum IS NULL
        AND size IS NOT NULL
        AND trashed = 0
        AND scan_session_id = ?
      GROUP BY name, size
      HAVING COUNT(*) > 1
      ORDER BY COUNT(*) DESC
    `).all(...COMPARABLE_NATIVE_MIMES, sessionId);

    if (onProgress) onProgress({ phase: 'name_size', current: 0, total: nameSizeGroups.length });

    const nameSizeMembersStmt = db.prepare(`
      SELECT id, name, size, created_time, modified_time, full_path
      FROM files
      WHERE name = ? AND size = ?
        AND mime_type IN (${NATIVE_PLACEHOLDERS})
        AND md5_checksum IS NULL
        AND scan_session_id = ? AND trashed = 0
      ORDER BY created_time ASC
    `);

    for (let i = 0; i < nameSizeGroups.length; i++) {
      const group = nameSizeGroups[i];
      const files = nameSizeMembersStmt.all(group.name, group.size, ...COMPARABLE_NATIVE_MIMES, sessionId);

      const matchKey = `${group.name}|${group.size}`;
      insertGroup('name_size', matchKey, files.map(f => f.id), null, group.total_size);
      totalGroups++;
      totalDuplicateFiles += files.length;
      if (onProgress) onProgress({ phase: 'name_size', current: i + 1, total: nameSizeGroups.length });
    }

    logger.info(`Name+size phase: ${nameSizeGroups.length} duplicate groups found`);
  }

  return { totalGroups, totalDuplicateFiles };
}
