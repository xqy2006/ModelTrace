// Offline regression against real previously collected references, not new monitoring accuracy.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { loadArtifacts } from './modeltrace-guard/scripts/guard.mjs';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const rows = (await readFile(path.join(repo, 'data', 'gpt_reference.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
const { bank, analyzeGlobalOutputs } = await loadArtifacts();
const models = bank.models.filter((model) => model.family === 'gpt').map((model) => model.id);
assert.ok(models.length > 0, 'Packaged bank has no GPT models');
const cases = models.flatMap((model) => {
  const selected = rows.filter((row) => row.model_id === model && row.strict_valid).slice(0, 3);
  assert.equal(selected.length, 3, `Missing saved references for ${model}`);
  return [1, 3].map((k) => ({ model, outputs: selected.slice(0, k).map((row) => ({ text: row.text, expected_count: row.requested_count })) }));
});
const regression = JSON.parse(await readFile(path.join(repo, 'tests/fixtures/astra-close-pair.json'), 'utf8'));
cases.push({ model: regression.source, outputs: regression.outputs });
const coverage = JSON.parse(await readFile(path.join(repo, 'tests/fixtures/astra-coverage.json'), 'utf8'));
for (const example of coverage) cases.push({ model: example.source, outputs: example.outputs });
const expandedPackets = new Map();
for (const row of rows.filter(r => r.condition_id?.startsWith('web-') && r.split === 'reference')) {
  if (!expandedPackets.has(row.packet_id)) expandedPackets.set(row.packet_id, {model: row.source, outputs: []});
  expandedPackets.get(row.packet_id).outputs.push({text: row.text, expected_count: row.requested_count});
}
for (const packet of expandedPackets.values()) {
  assert.equal(packet.outputs.length, 3);
  cases.push(packet);
}
const python = spawnSync(process.env.MODELTRACE_PYTHON || 'python', ['-c',
  'import json,sys; from fingerprint import analyze_global_outputs; bank=json.load(open("data/unified_bank.json",encoding="utf-8")); print(json.dumps([analyze_global_outputs(case["outputs"],bank) for case in json.load(sys.stdin)]))',
], { cwd: repo, input: JSON.stringify(cases), encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 90000,
  env: { ...process.env, PYTHONUTF8: '1' } });
assert.equal(python.status, 0, python.stderr);
const expected = JSON.parse(python.stdout);
let largestError = 0;
for (const [index, item] of cases.entries()) {
  const actual = analyzeGlobalOutputs(item.outputs, bank);
  for (const key of ['prediction', 'decision', 'accepted_model', 'reject_reason', 'runner_up_candidate',
    'thresholds', 'decision_checks', 'operating_point', 'used_outputs']) {
    assert.deepEqual(actual[key], expected[index][key], `${item.model} ${key}`);
  }
  assert.ok(Math.abs(actual.unknown_probability - expected[index].unknown_probability) < 1e-10);
  assert.ok(!Object.hasOwn(actual, 'pair_calibration'));
  assert.ok(!Object.hasOwn(expected[index], 'pair_calibration'));
  for (const result of actual.results) {
    const reference = expected[index].results.find((candidate) => candidate.model === result.model);
    const error = Math.abs(reference.probability - result.probability);
    assert.ok(Math.abs(reference.score - result.score) < 1e-9);
    assert.ok(Math.abs(reference.in_library_probability - result.in_library_probability) < 1e-10);
    largestError = Math.max(largestError, error);
    assert.ok(error < 1e-10, `${item.model}: ${error}`);
  }
}
process.stdout.write(JSON.stringify({ cases: cases.length, passed: true, largestProbabilityDifference: largestError, note: 'Saved-reference scorer parity only, not same-context or multilingual detection calibration.' }) + '\n');
