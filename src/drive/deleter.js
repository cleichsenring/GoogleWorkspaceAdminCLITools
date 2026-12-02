import { getDriveClient } from './client.js';
import { withRetry } from '../utils/retry.js';
import { createDriveQueue } from '../utils/rate-limiter.js';
import { getLogger } from '../utils/logger.js';
import { getConfig } from '../utils/config.js';
import { getDb } from '../storage/db.js';
import { markMemberDone } from '../storage/duplicate-repo.js';
import { verifyGroup } from './verify.js';
import { isNeverDelete } from './mime-types.js';
import PQueue from 'p-queue';

const LIVE_FIELDS = 'id, name, mimeType, md5Checksum, size, modifiedTime, trashed, driveId';

async function fetchLive(drive, fileId) {
  try {
    const res = await withRetry(() => drive.files.get({
      fileId,
      fields: LIVE_FIELDS,
      supportsAllDrives: true,
    }));
    return res.data;
  } catch (error) {
    const status = error?.code || error?.response?.status;
    if (status === 404) return null;
    throw error;
  }
}

async function trashFile(drive, fileId) {
  return withRetry(() => drive.files.update({
    fileId,
    supportsAllDrives: true,
    requestBody: { trashed: true },
  }));
}

async function permanentlyDeleteFile(drive, fileId) {
  return withRetry(() => drive.files.delete({
    fileId,
    supportsAllDrives: true,
  }));
}

/**
 * Verify each group against live Drive metadata, then delete only the copies that pass.
 *
 * @param {object[]} plan   [{ group, keeps, deletes }] from getCleanPlan()
 * @param {object} opts
 * @param {'trash'|'permanent'} opts.mode
 * @param {string} opts.driveId
 * @param {boolean} [opts.dryRun]  verify only; make no changes
 * @param {(done: number, total: number) => void} [opts.onProgress]
 */
export async function cleanGroups(plan, { mode = 'trash', driveId, dryRun = false, onProgress }) {
  const logger = getLogger();
  const config = getConfig();
  const db = getDb();
  const drive = await getDriveClient();

  // apiQueue enforces the rate limit; groupQueue bounds how many groups are in flight.
  const apiQueue = createDriveQueue({ concurrency: config.drive.deletion.concurrency });
  const groupQueue = new PQueue({ concurrency: config.drive.deletion.concurrency });

  const actionName = mode === 'permanent' ? 'deleted_permanently' : 'trashed';
  const logStmt = db.prepare(`
    INSERT INTO deletion_log (file_id, file_name, action, success, error_message)
    VALUES (?, ?, ?, ?, ?)
  `);

  const total = plan.reduce((n, p) => n + p.deletes.length, 0);
  const result = { total, succeeded: 0, failed: 0, alreadyTrashed: 0, wouldDelete: 0, skipped: 0, skipReasons: {} };
  let done = 0;
  const tick = (n = 1) => { done += n; if (onProgress) onProgress(done, total); };

  const recordSkip = (member, reason) => {
    result.skipped++;
    result.skipReasons[reason] = (result.skipReasons[reason] || 0) + 1;
    logger.warn(`Skipped ${member.file_name} (${member.file_id}): ${reason}`);
    if (!dryRun) logStmt.run(member.file_id, member.file_name, 'skipped', 0, reason);
  };

  await Promise.all(plan.map(({ group, keeps, deletes }) => groupQueue.add(async () => {
    const ids = [...keeps, ...deletes].map(m => m.file_id);
    const live = new Map();

    try {
      await Promise.all(ids.map(id => apiQueue.add(async () => {
        live.set(id, await fetchLive(drive, id));
      })));
    } catch (error) {
      for (const m of deletes) recordSkip(m, `verification failed: ${error.message}`);
      tick(deletes.length);
      return;
    }

    const { decisions } = verifyGroup({ group, keeps, deletes, live, driveId });

    await Promise.all(decisions.map(({ member, action, reason }) => apiQueue.add(async () => {
      try {
        if (action === 'skip') {
          recordSkip(member, reason);
          return;
        }
        if (action === 'already_trashed') {
          result.alreadyTrashed++;
          if (!dryRun) markMemberDone(member.id, 'trashed', 'already-trashed');
          return;
        }

        // Final guard, independent of verifyGroup: never touch a folder or shortcut.
        if (isNeverDelete(live.get(member.file_id)?.mimeType) || isNeverDelete(member.mime_type)) {
          recordSkip(member, 'folder/shortcut (final guard)');
          return;
        }

        if (dryRun) {
          result.wouldDelete++;
          return;
        }

        if (mode === 'permanent') {
          await permanentlyDeleteFile(drive, member.file_id);
        } else {
          await trashFile(drive, member.file_id);
        }
        logStmt.run(member.file_id, member.file_name, actionName, 1, null);
        markMemberDone(member.id, mode === 'permanent' ? 'deleted' : 'trashed', member.action_reason);
        result.succeeded++;
      } catch (error) {
        logger.error(`Failed to ${mode} ${member.file_name} (${member.file_id}): ${error.message}`);
        logStmt.run(member.file_id, member.file_name, actionName, 0, error.message);
        result.failed++;
      } finally {
        tick();
      }
    })));
  })));

  return result;
}
