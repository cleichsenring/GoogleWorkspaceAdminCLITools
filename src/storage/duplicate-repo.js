import { getDb } from './db.js';

export function clearGroups() {
  const db = getDb();
  db.exec('DELETE FROM duplicate_members');
  db.exec('DELETE FROM duplicate_groups');
}

export function insertGroup(matchType, matchKey, fileIds, keepFileId, totalSize) {
  const db = getDb();
  const fileSize = totalSize || 0;
  const fileCount = fileIds.length;
  const singleFileSize = Math.floor(fileSize / fileCount) || 0;
  const recoverableSize = singleFileSize * (fileCount - 1);

  const groupResult = db.prepare(`
    INSERT INTO duplicate_groups (match_type, match_key, file_count, total_size, recoverable_size)
    VALUES (?, ?, ?, ?, ?)
  `).run(matchType, matchKey, fileCount, fileSize, recoverableSize);

  const groupId = groupResult.lastInsertRowid;

  const stmt = db.prepare(`
    INSERT INTO duplicate_members (group_id, file_id, action, action_reason)
    VALUES (?, ?, ?, ?)
  `);

  // No keep file (e.g. 'manual' strategy) -> leave every member pending.
  // Never mark a whole group for deletion.
  const insertMembers = db.transaction((ids) => {
    for (const fileId of ids) {
      const action = !keepFileId ? 'pending' : fileId === keepFileId ? 'keep' : 'delete';
      stmt.run(groupId, fileId, action, 'strategy');
    }
  });

  insertMembers(fileIds);
  return groupId;
}

export function getGroups(filter = 'all') {
  const db = getDb();
  let query = 'SELECT * FROM duplicate_groups';
  const params = [];

  if (filter === 'md5') {
    query += ' WHERE match_type = ?';
    params.push('md5');
  } else if (filter === 'name_size') {
    query += ' WHERE match_type = ?';
    params.push('name_size');
  } else if (filter === 'unreviewed') {
    query += ' WHERE reviewed = 0';
  }

  query += ' ORDER BY recoverable_size DESC';
  return db.prepare(query).all(...params);
}

export function getGroupMembers(groupId) {
  const db = getDb();
  return db.prepare(`
    SELECT dm.*, f.name, f.full_path, f.size, f.quota_bytes_used, f.md5_checksum, f.mime_type,
           f.created_time, f.modified_time, f.web_view_link, f.owners
    FROM duplicate_members dm
    JOIN files f ON dm.file_id = f.id
    WHERE dm.group_id = ?
    ORDER BY f.created_time ASC
  `).all(groupId);
}

export function updateMemberAction(memberId, action, reason) {
  const db = getDb();
  db.prepare(`
    UPDATE duplicate_members SET action = ?, action_reason = ? WHERE id = ?
  `).run(action, reason, memberId);
}

export function markGroupReviewed(groupId) {
  const db = getDb();
  db.prepare('UPDATE duplicate_groups SET reviewed = 1 WHERE id = ?').run(groupId);
}

/**
 * Bulk-mark duplicate groups shared between two folders.
 * Files in keepFolder get action='keep', files in deleteFolder get action='delete'.
 *
 * Only MD5 (content-verified) groups are touched; name+size groups always need an
 * individual decision. A group is marked reviewed only when every copy lives in one of
 * the two folders. If it also has copies elsewhere, the keep/delete choice is recorded
 * but the group stays in the review queue, so nothing is deleted from a folder the
 * reviewer never looked at.
 *
 * Returns { groupsUpdated, filesMarkedForDeletion, groupsNeedingReview }.
 */
export function bulkMarkFolderDuplicates(keepFolder, deleteFolder) {
  const db = getDb();
  const nothing = { groupsUpdated: 0, filesMarkedForDeletion: 0, groupsNeedingReview: 0 };

  // Two different folders can share the same path text (same-named siblings). They can't be
  // told apart here, and "keep" + "delete" on the same path would mark every copy for deletion.
  if (!keepFolder || !deleteFolder || keepFolder === deleteFolder) return nothing;

  // Find all MD5 duplicate groups with members in both folders
  const sharedGroups = db.prepare(`
    SELECT DISTINCT dm1.group_id
    FROM duplicate_members dm1
    JOIN duplicate_groups dg ON dg.id = dm1.group_id
    JOIN files f1 ON dm1.file_id = f1.id
    JOIN duplicate_members dm2 ON dm2.group_id = dm1.group_id
    JOIN files f2 ON dm2.file_id = f2.id
    WHERE f1.full_path = ? AND f2.full_path = ?
      AND dm1.file_id != dm2.file_id
      AND dg.match_type = 'md5'
  `).all(keepFolder, deleteFolder);

  const groupIds = sharedGroups.map(g => g.group_id);
  if (groupIds.length === 0) return nothing;

  const copiesElsewhere = db.prepare(`
    SELECT COUNT(*) as count
    FROM duplicate_members dm
    JOIN files f ON f.id = dm.file_id
    WHERE dm.group_id = ? AND (f.full_path IS NULL OR f.full_path NOT IN (?, ?))
  `);

  const updateKeep = db.prepare(`
    UPDATE duplicate_members SET action = 'keep', action_reason = 'folder-review'
    WHERE group_id = ? AND file_id IN (SELECT id FROM files WHERE full_path = ?)
  `);

  const updateDelete = db.prepare(`
    UPDATE duplicate_members SET action = 'delete', action_reason = 'folder-review'
    WHERE group_id = ? AND file_id IN (SELECT id FROM files WHERE full_path = ?)
  `);

  const markReviewed = db.prepare('UPDATE duplicate_groups SET reviewed = 1 WHERE id = ?');

  let filesMarkedForDeletion = 0;
  let groupsNeedingReview = 0;

  const bulkUpdate = db.transaction(() => {
    for (const groupId of groupIds) {
      updateKeep.run(groupId, keepFolder);
      const result = updateDelete.run(groupId, deleteFolder);
      filesMarkedForDeletion += result.changes;
      if (copiesElsewhere.get(groupId, keepFolder, deleteFolder).count === 0) {
        markReviewed.run(groupId);
      } else {
        groupsNeedingReview++;
      }
    }
  });

  bulkUpdate();

  return { groupsUpdated: groupIds.length, filesMarkedForDeletion, groupsNeedingReview };
}

/**
 * Build the clean plan: groups with pending deletions, restricted to files from the given
 * scan session. Unreviewed groups are excluded unless includeUnreviewed is set.
 * Returns { plan: [{ group, keeps, deletes }], excludedUnreviewed: { groups, files } }.
 */
export function getCleanPlan(sessionId, { includeUnreviewed = false } = {}) {
  const db = getDb();

  const rows = db.prepare(`
    SELECT dm.id, dm.group_id, dm.file_id, dm.action, dm.action_reason,
           f.name as file_name, f.full_path, f.size, f.mime_type, f.md5_checksum,
           f.modified_time, f.web_view_link,
           dg.match_type, dg.match_key, dg.reviewed
    FROM duplicate_members dm
    JOIN duplicate_groups dg ON dg.id = dm.group_id
    JOIN files f ON f.id = dm.file_id
    WHERE f.scan_session_id = ?
      AND dm.action IN ('keep', 'delete')
      AND dm.group_id IN (SELECT group_id FROM duplicate_members WHERE action = 'delete')
    ORDER BY dm.group_id
  `).all(sessionId);

  const byGroup = new Map();
  for (const r of rows) {
    if (!byGroup.has(r.group_id)) {
      byGroup.set(r.group_id, {
        group: { id: r.group_id, match_type: r.match_type, match_key: r.match_key, reviewed: r.reviewed },
        keeps: [],
        deletes: [],
      });
    }
    const entry = byGroup.get(r.group_id);
    (r.action === 'keep' ? entry.keeps : entry.deletes).push(r);
  }

  const plan = [];
  const excludedUnreviewed = { groups: 0, files: 0 };
  for (const entry of byGroup.values()) {
    if (entry.deletes.length === 0) continue;
    if (!entry.group.reviewed && !includeUnreviewed) {
      excludedUnreviewed.groups++;
      excludedUnreviewed.files += entry.deletes.length;
      continue;
    }
    plan.push(entry);
  }

  return { plan, excludedUnreviewed };
}

/** Record that a member was actually removed so re-runs of clean skip it. */
export function markMemberDone(memberId, action, reason) {
  const db = getDb();
  db.prepare('UPDATE duplicate_members SET action = ?, action_reason = ? WHERE id = ?')
    .run(action, reason, memberId);
}

export function getStats() {
  const db = getDb();
  const groups = db.prepare('SELECT COUNT(*) as count FROM duplicate_groups').get();
  const members = db.prepare('SELECT COUNT(*) as count FROM duplicate_members').get();
  const deletions = db.prepare("SELECT COUNT(*) as count FROM duplicate_members WHERE action = 'delete'").get();
  const reviewed = db.prepare('SELECT COUNT(*) as count FROM duplicate_groups WHERE reviewed = 1').get();
  const recoverableSize = db.prepare('SELECT COALESCE(SUM(recoverable_size), 0) as total FROM duplicate_groups').get();
  const byType = db.prepare(`
    SELECT match_type, COUNT(*) as count, SUM(recoverable_size) as recoverable
    FROM duplicate_groups GROUP BY match_type
  `).all();

  return {
    totalGroups: groups.count,
    totalMembers: members.count,
    markedForDeletion: deletions.count,
    reviewedGroups: reviewed.count,
    recoverableSize: recoverableSize.total,
    byType,
  };
}
