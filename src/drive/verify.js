import { isNeverDelete } from './mime-types.js';

/**
 * Decide, from live Drive metadata, which planned deletions in a duplicate group are safe.
 *
 * Pure function — no API calls — so the rules can be unit tested.
 *
 * @param {object} args
 * @param {{match_type: string, match_key: string}} args.group
 * @param {object[]} args.keeps    members marked 'keep' (stored scan data: file_id, name, size, mime_type)
 * @param {object[]} args.deletes  members marked 'delete' (stored scan data: file_id, name, size, mime_type, modified_time)
 * @param {Map<string, object|null>} args.live  fileId -> live Drive file (null = not found)
 * @param {string} args.driveId
 * @returns {{ keepOk: boolean, keepReason: string|null, decisions: {member: object, action: 'delete'|'already_trashed'|'skip', reason: string|null}[] }}
 */
export function verifyGroup({ group, keeps, deletes, live, driveId }) {
  const matchesGroup = (liveFile, stored) => {
    if (group.match_type === 'md5') {
      return liveFile.md5Checksum === group.match_key;
    }
    // name_size: Google-native files have no md5, so require name and size to still match
    return liveFile.name === stored.name && Number(liveFile.size) === Number(stored.size);
  };

  // --- 1. There must be at least one verified surviving copy ---
  let keepOk = false;
  let keepReason = keeps.length === 0 ? 'group has no file marked keep' : null;

  for (const k of keeps) {
    const lf = live.get(k.file_id);
    if (!lf) { keepReason = 'keep copy no longer exists'; continue; }
    if (lf.trashed) { keepReason = 'keep copy is trashed'; continue; }
    if (lf.driveId !== driveId) { keepReason = 'keep copy is no longer in this Shared Drive'; continue; }
    if (isNeverDelete(lf.mimeType)) { keepReason = 'keep copy is a folder/shortcut'; continue; }
    if (!matchesGroup(lf, k)) { keepReason = 'keep copy content changed since scan'; continue; }
    keepOk = true;
    keepReason = null;
    break;
  }

  if (!keepOk) {
    return {
      keepOk,
      keepReason,
      decisions: deletes.map(member => ({ member, action: 'skip', reason: `no verified keep: ${keepReason}` })),
    };
  }

  const keepIds = new Set(keeps.map(k => k.file_id));

  // --- 2. Each planned deletion must still be an exact duplicate ---
  const decisions = deletes.map(member => {
    const skip = reason => ({ member, action: 'skip', reason });

    if (keepIds.has(member.file_id)) return skip('file is also marked keep');
    if (isNeverDelete(member.mime_type)) return skip('folder/shortcut (scan data)');

    const lf = live.get(member.file_id);
    if (!lf) return skip('file no longer exists');
    if (lf.trashed) return { member, action: 'already_trashed', reason: null };
    if (isNeverDelete(lf.mimeType)) return skip('folder/shortcut (live)');
    if (lf.driveId !== driveId) return skip('file is no longer in this Shared Drive');
    if (!matchesGroup(lf, member)) return skip('content changed since scan');

    // Google-native docs have no hash: an edit since the scan means it may have diverged
    if (group.match_type !== 'md5' && member.modified_time && lf.modifiedTime !== member.modified_time) {
      return skip('modified since scan');
    }

    return { member, action: 'delete', reason: null };
  });

  return { keepOk, keepReason: null, decisions };
}
