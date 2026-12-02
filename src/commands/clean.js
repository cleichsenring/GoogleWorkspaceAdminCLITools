import chalk from 'chalk';
import { confirm } from '@inquirer/prompts';
import { createInterface } from 'readline';
import { getConfig, setDriveId } from '../utils/config.js';
import { getDb } from '../storage/db.js';
import { getCompletedSession } from '../storage/scan-state-repo.js';
import { getCleanPlan } from '../storage/duplicate-repo.js';
import { cleanGroups } from '../drive/deleter.js';
import { createProgressBar, formatBytes } from '../utils/progress.js';

export async function cleanCommand(options) {
  const driveId = options.driveId || getConfig().driveId;

  if (!driveId) {
    console.error(chalk.red('Error: --drive-id is required'));
    process.exit(1);
  }

  const mode = options.mode || 'trash';
  if (mode !== 'trash' && mode !== 'permanent') {
    console.error(chalk.red(`Error: --mode must be "trash" or "permanent" (got "${mode}")`));
    process.exit(1);
  }

  setDriveId(driveId);
  getDb();

  const session = getCompletedSession(driveId);
  if (!session) {
    console.error(chalk.red('No completed scan found for this drive. Run "gws-tools scan" first.'));
    process.exit(1);
  }

  const { plan, excludedUnreviewed } = getCleanPlan(session.id, {
    includeUnreviewed: !!options.includeUnreviewed,
  });

  if (excludedUnreviewed.groups > 0) {
    console.log(chalk.yellow(
      `\n${excludedUnreviewed.groups} unreviewed groups (${excludedUnreviewed.files} files) excluded. ` +
      'Review them first, or pass --include-unreviewed.',
    ));
  }

  const deletes = plan.flatMap(p => p.deletes);
  if (deletes.length === 0) {
    console.log(chalk.yellow('\nNo reviewed files marked for deletion. Run "gws-tools review" first.'));
    return;
  }

  const totalSize = deletes.reduce((sum, f) => sum + (f.size || 0), 0);
  const scanAgeDays = Math.floor((Date.now() - Date.parse(`${session.completed_at.replace(' ', 'T')}Z`)) / 86_400_000);

  console.log(chalk.bold('\nDeletion Summary:'));
  console.log(`  Scan:             session ${session.id}, completed ${session.completed_at} UTC (${scanAgeDays} days ago)`);
  console.log(`  Groups:           ${plan.length}${options.includeUnreviewed ? chalk.red(' (includes unreviewed)') : ' (reviewed only)'}`);
  console.log(`  Files to ${mode}:   ${deletes.length}`);
  console.log(`  Space to recover: ~${formatBytes(totalSize)} (before live verification)`);
  console.log(`  Mode:             ${mode === 'permanent' ? chalk.red('PERMANENT DELETE') : chalk.yellow('Move to Trash')}`);
  console.log(chalk.dim('  Every file is re-checked against Drive before deletion: keep copy must exist and match,'));
  console.log(chalk.dim('  duplicate must be unchanged since the scan. Folders and shortcuts are never deleted.'));

  // Offline dry run: show the plan, no API calls
  if (options.dryRun && !options.verify) {
    console.log(chalk.cyan('\n--- DRY RUN (no API calls, no changes) ---\n'));
    let shown = 0;
    for (const { keeps, deletes: groupDeletes } of plan) {
      if (shown >= 50) break;
      for (const k of keeps) console.log(`  ${chalk.green('KEEP  ')} ${k.file_name} (${k.full_path || '?'})`);
      for (const d of groupDeletes) console.log(`  ${chalk.red('DELETE')} ${d.file_name} (${d.full_path || '?'})`);
      console.log('');
      shown++;
    }
    if (plan.length > 50) console.log(`  ... and ${plan.length - 50} more groups`);
    console.log(chalk.cyan('--- End dry run. Add --verify to also check every file against live Drive data. ---'));
    return;
  }

  // --verify is always read-only, with or without --dry-run
  const dryRun = !!options.dryRun || !!options.verify;

  // Confirmation (not needed for a verify-only dry run)
  if (!dryRun && !options.confirm) {
    if (mode === 'permanent') {
      console.log(chalk.red(`\nThis will PERMANENTLY delete up to ${deletes.length} files (${formatBytes(totalSize)}). This cannot be undone.`));
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const answer = await new Promise(resolve => rl.question('Type DELETE to confirm: ', resolve));
      rl.close();
      if (answer !== 'DELETE') {
        console.log(chalk.yellow('Aborted.'));
        return;
      }
    } else {
      let proceed;
      try {
        proceed = await confirm({
          message: `Move up to ${deletes.length} files to trash (${formatBytes(totalSize)})? Shared Drive trash is purged after 30 days.`,
          default: false,
        });
      } catch {
        proceed = false;
      }
      if (!proceed) {
        console.log(chalk.yellow('Aborted.'));
        return;
      }
    }
  }

  console.log('');
  const progressBar = createProgressBar(dryRun ? 'Verifying' : 'Cleaning');
  progressBar.start(deletes.length, 0);

  const result = await cleanGroups(plan, {
    mode,
    driveId,
    dryRun,
    onProgress: (done) => progressBar.update(done),
  });

  progressBar.stop();

  console.log('');
  console.log(chalk.bold(dryRun ? 'Verification results (no changes made):' : 'Results:'));
  if (dryRun) {
    console.log(`  Would ${mode}:      ${chalk.green(result.wouldDelete)}`);
  } else {
    console.log(`  Succeeded:       ${chalk.green(result.succeeded)}`);
    console.log(`  Failed:          ${result.failed > 0 ? chalk.red(result.failed) : '0'}`);
  }
  console.log(`  Already trashed: ${result.alreadyTrashed}`);
  console.log(`  Skipped:         ${result.skipped > 0 ? chalk.yellow(result.skipped) : '0'}`);
  for (const [reason, count] of Object.entries(result.skipReasons).sort((a, b) => b[1] - a[1])) {
    console.log(chalk.dim(`    ${count.toString().padStart(6)}  ${reason}`));
  }

  if (result.failed > 0 || result.skipped > 0) {
    console.log(chalk.yellow(`\nDetails per file are in the log: ${getConfig().logging.file}`));
  }
}
