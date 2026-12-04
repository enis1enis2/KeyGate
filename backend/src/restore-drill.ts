import { runRestoreDrill } from './db/restore-drill.js';

async function main(): Promise<void> {
  const result = await runRestoreDrill();
  console.log(JSON.stringify(result, null, 2));

  if (result.ok) {
    console.log(
      `[RestoreDrill] OK: ${result.backup} -> scratch DB booted, /healthz healthy, ` +
        `${result.keyCheck?.total ?? 0} keys decrypted (${result.durationMs}ms).`
    );
    return;
  }

  console.error(`[RestoreDrill] FAILED: ${result.errors.join('; ')}`);
  if (result.scratchDb) console.error(`[RestoreDrill] Scratch database kept at ${result.scratchDb}`);
  process.exitCode = 1;
}

main().catch((err) => {
  console.error('[RestoreDrill] Fatal failure:', err);
  process.exit(1);
});
