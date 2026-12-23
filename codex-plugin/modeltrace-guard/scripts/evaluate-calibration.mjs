import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Offline evaluation only: no collection, training, threshold fitting or bank
// mutations. Ground truth must come from the evaluation operator, not predictions.
export function evaluateCalibration(rows) {
  if (!Array.isArray(rows) || !rows.length) return { calibrated: false, reason: 'No independent held-out fork evaluation records supplied', groups: [] };
  const groups = new Map(), seen = new Set();
  for (const row of rows) {
    if (row.split !== 'holdout' || row.mode !== 'ephemeral_fork' || row.groundTruthSource !== 'controlled_endpoint'
      || !row.groundTruthModel || !row.expectedModel || !row.prediction || !row.language || !row.snapshotId || !row.bankSha256 || !row.sampleId
      || !Number.isInteger(row.retryIndex) || row.retryIndex < 0 || !Number.isInteger(row.retryTarget) || row.retryTarget < 1 || row.retryIndex > row.retryTarget) throw new Error('Each evaluation row needs independent holdout provenance, fork context, labels and retry metadata');
    if (seen.has(row.sampleId)) throw new Error('Duplicate evaluation sample'); seen.add(row.sampleId);
    const key = JSON.stringify([row.groundTruthModel, row.expectedModel, row.language, row.bankSha256, row.retryTarget]);
    if (!groups.has(key)) groups.set(key, { truth: row.groundTruthModel, expected: row.expectedModel, language: row.language, bankSha256: row.bankSha256, retryTarget: row.retryTarget, samples: 0, differentCandidate: 0, batches: new Map() });
    const group = groups.get(key); group.samples++; group.differentCandidate += Number(row.prediction !== row.expectedModel);
    let batch = group.batches.get(row.snapshotId);
    if (!batch) { batch = { target: row.retryTarget, rows: new Map() }; group.batches.set(row.snapshotId, batch); }
    if (batch.target !== row.retryTarget || batch.rows.has(row.retryIndex)) throw new Error('Conflicting or repeated retry within a snapshot');
    batch.rows.set(row.retryIndex, row);
  }
  return {
    calibrated: false, evaluationOnly: true,
    note: 'One opportunity per snapshot. A matching initial check needs no retries. All-mismatch rates describe rankings only, not actual task halts or independent events.',
    groups: [...groups.values()].map(({ batches, ...group }) => {
      let initialChecks = 0, initialMismatches = 0, completedRetries = 0, allMismatch = 0;
      for (const batch of batches.values()) {
        const initial = batch.rows.get(0);
        if (!initial) continue;
        initialChecks++;
        if (initial.prediction === group.expected) continue;
        initialMismatches++;
        if (batch.rows.size !== batch.target + 1) continue;
        completedRetries++;
        if ([...batch.rows.values()].every((r) => r.prediction !== group.expected)) allMismatch++;
      }
      const completeBatches = initialChecks - initialMismatches + completedRetries;
      const unfinished = initialMismatches - completedRetries;
      return { ...group, initialChecks, initialMismatches, completedRetries, allMismatch,
        mismatchRate: initialChecks ? initialMismatches / initialChecks : null,
        pooledSampleMismatchRate: group.differentCandidate / group.samples,
        completeBatches, incompleteBatches: batches.size - completeBatches,
        allRetriesMismatchRate: completeBatches ? allMismatch / completeBatches : null,
        conditionalMismatchRate: completedRetries ? allMismatch / completedRetries : null,
        allMismatchBounds: initialChecks ? [allMismatch / initialChecks, (allMismatch + unfinished) / initialChecks] : null,
        rateMeaning: group.truth === group.expected ? 'false_candidate_disagreement' : 'candidate_disagreement_on_different_source' };
    }),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const rows = process.argv[2] ? (await readFile(process.argv[2], 'utf8')).split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line)) : [];
  process.stdout.write(JSON.stringify(evaluateCalibration(rows), null, 2) + '\n');
}
