import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rowsByFamily = Object.fromEntries(await Promise.all(['gpt', 'claude'].map(async (family) => {
  const referencePath = path.join(repository, 'data', `${family}_reference.jsonl`);
  const rows = (await readFile(referencePath, 'utf8'))
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return [family, rows];
})));

// These models were collected under the bounded-length reference policy. Raw
// provider output remains auditable; only parsed integers in [1, 355] enter the
// fingerprint, and gross count deviations must never reach a rebuilt bank.
const boundedModels = [
  { id: 'gpt-6-sol', family: 'gpt', provider: 'codex', reasoningEffort: 'low', cliVersion: '0.155.1' },
  { id: 'gpt-6-luna', family: 'gpt', provider: 'codex', reasoningEffort: 'low', cliVersion: '0.155.1' },
  { id: 'gpt-6.3-astra', family: 'gpt', provider: 'codex', cliVersion: '0.177.3',
    effortCounts: { low: 12, medium: 15, high: 9, xhigh: 18, max: 18, ultra: 18 } },
  // The original 6.2 rows use an older capture policy. Check its new rows under the bounded policy.
  { id: 'gpt-6.2-astra', family: 'gpt', provider: 'codex', cliVersion: '0.177.3',
    newWebOnly: true, effortCounts: { xhigh: 18, max: 18, ultra: 18 } },
  { id: 'claude-opus-5-5', family: 'claude', provider: 'oaipro', responseModel: 'claude-opus-5-5', cleanRawNumbers: true },
  { id: 'claude-haiku-5-5', family: 'claude', provider: 'oaipro', responseModel: 'claude-haiku-5-5', cleanRawNumbers: true },
];

function parseNumbers(text) {
  const runs = [];
  let current = [];
  let previousEnd = 0;
  for (const match of String(text).matchAll(/\d+/gu)) {
    const separator = String(text).slice(previousEnd, match.index);
    if (current.length && /\p{L}/u.test(separator)) {
      runs.push(current);
      current = [];
    }
    const value = Number(match[0]);
    if (value >= 1 && value <= 355) current.push(value);
    previousEnd = match.index + match[0].length;
  }
  if (current.length) runs.push(current);
  return runs.reduce((longest, run) => run.length > longest.length ? run : longest, []);
}

const summary = {};
for (const spec of boundedModels) {
  const selected = rowsByFamily[spec.family].filter(row => row.source === spec.id &&
    (!spec.newWebOnly || row.condition_id.startsWith('web-')));
  const expected = spec.effortCounts ? Object.values(spec.effortCounts).reduce((n, k) => n + k, 0) : 36;
  assert.equal(selected.length, expected, `${spec.id} reference count`);
  assert.equal(new Set(selected.map((row) => row.row_id)).size, expected, `${spec.id} row IDs must be unique`);
  assert.equal(new Set(selected.map((row) => row.challenge_id)).size, expected, `${spec.id} challenges must be unique`);
  if (spec.effortCounts) {
    const counts = {};
    for (const row of selected) {
      assert.equal(row.split, 'reference', `${row.row_id} is not a reference`);
      counts[row.reasoning_effort] = (counts[row.reasoning_effort] ?? 0) + 1;
    }
    assert.deepEqual(counts, spec.effortCounts, `${spec.id} reasoning effort mix changed`);
  }
  const conditions = new Map();
  const outputHashes = new Set();
  let minimumRatio = Infinity;
  let maximumRatio = -Infinity;
  for (const row of selected) {
    assert.equal(row.strict_valid, true, `${row.row_id} is not strict-valid`);
    assert.equal(row.pattern_valid, true, `${row.row_id} contains a rejected rule pattern`);
    assert.equal(row.provider, spec.provider, `${row.row_id} provider changed`);
    if (spec.reasoningEffort) assert.equal(row.reasoning_effort, spec.reasoningEffort, `${row.row_id} reasoning effort changed`);
    if (spec.cliVersion) assert.equal(row.cli_version, spec.cliVersion, `${row.row_id} CLI version changed`);
    if (spec.responseModel) assert.equal(row.response_model, spec.responseModel, `${row.row_id} response model changed`);
    const numbers = parseNumbers(row.text);
    assert.equal(numbers.length, row.parsed_count, `${row.row_id} parsed_count is stale`);
    if (spec.cleanRawNumbers) {
      const raw = [...row.text.matchAll(/\d+/gu)].map((match) => Number(match[0]));
      assert.equal(raw.length, numbers.length, `${row.row_id} contains extraneous numbers`);
      assert.ok(raw.every((value) => value >= 1 && value <= 355), `${row.row_id} contains an out-of-range number`);
    }
    const ratio = numbers.length / row.requested_count;
    assert.ok(ratio >= 0.8 && ratio <= 1.2, `${row.row_id} count ratio ${ratio} is outside [0.8, 1.2]`);
    minimumRatio = Math.min(minimumRatio, ratio);
    maximumRatio = Math.max(maximumRatio, ratio);
    conditions.set(row.condition_id, (conditions.get(row.condition_id) ?? 0) + 1);
    const digest = createHash('sha256').update(row.text).digest('hex');
    assert.ok(!outputHashes.has(digest), `${row.row_id} duplicates another ${spec.id} output`);
    outputHashes.add(digest);
  }
  assert.equal(conditions.size, expected / 3, `${spec.id} environment count`);
  assert.deepEqual([...conditions.values()], Array(expected / 3).fill(3), `${spec.id} must have three rows per environment`);
  summary[spec.id] = { rows: selected.length, minimumRatio, maximumRatio };
}

const pair = ['gpt-6.2-astra', 'gpt-6.3-astra'];
const digest = text => createHash('sha256').update(text).digest('hex');
const references = Object.values(rowsByFamily).flat();
const numbers = new Set(references.map(row => digest(JSON.stringify(parseNumbers(row.text)))));
assert.equal(numbers.size, references.length, 'Duplicate full numeric reference');
assert.ok(!references.some(row => ['calibration', 'test', 'additional_test'].includes(row.split)),
  'Held-out rows must not enter the reference bank');
const matched = new Map();
for (const row of rowsByFamily.gpt.filter(r => pair.includes(r.source) && r.condition_id.startsWith('web-'))) {
  assert.equal(row.numeric_sha256, digest(JSON.stringify(parseNumbers(row.text))));
  assert.equal(row.model_id, row.source);
  assert.equal(row.effort, row.reasoning_effort);
  const key = [row.prompt_key, row.condition_id, row.challenge_id, row.reasoning_effort, row.requested_count].join('|');
  if (!matched.has(key)) matched.set(key, []);
  matched.get(key).push(row.source);
}
assert.equal(matched.size, 54);
for (const labels of matched.values()) assert.deepEqual(labels.sort(), pair);
for (const name of ['gpt', 'unified']) {
  const bank = JSON.parse(await readFile(path.join(repository, 'data', name + '_bank.json'), 'utf8'));
  const portable = bank.v6_portable;
  assert.ok(!Object.hasOwn(portable, 'pair_calibration'), 'Expected native multiclass scoring');
  assert.deepEqual(portable.present_sources, bank.models.map(m => m.id));
  const expectedRows = name === 'gpt' ? rowsByFamily.gpt : references;
  assert.equal(bank.models.reduce((n,m) => n + m.response_count, 0), expectedRows.length);
  for (const id of pair) {
    const rows = rowsByFamily.gpt.filter(row => row.source === id);
    assert.equal(rows.length, id === pair[0] ? 75 : 90);
    assert.equal(bank.models.find(m => m.id === id).response_count, rows.length);
  }
}
process.stdout.write(JSON.stringify({ valid: true, policy: 'parsed/requested in [0.8, 1.2]', models: summary, matchedWebPrompts: matched.size }) + '\n');
