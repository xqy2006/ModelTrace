"""Offline issue #48 diagnostic. No inference requests, fitting on held-out rows or bank writes."""
from __future__ import annotations

import argparse
import json
import os
import sys
from collections import defaultdict
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

for key in ("OPENBLAS_NUM_THREADS", "OMP_NUM_THREADS", "MKL_NUM_THREADS"):
    os.environ[key] = "1"
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from bank_builder import build_bank, read_rows
from fingerprint import analyze_global_outputs

PAIR = ("gpt-6.2-astra", "gpt-6.3-astra")


def references():
    return [
        dict(row, family_id=family, family_name=title)
        for family, title in (("gpt", "GPT"), ("claude", "Claude"))
        for row in read_rows(ROOT / "data" / f"{family}_reference.jsonl")
    ]


def split(rows, fold, excluded):
    environments = {f"environment-{n:02d}" for n in range(1 + fold, 13, 3)}
    # Keep both models and all three slots of a matched web packet in the same fold.
    environments.update(f"web-{effort}-{n:02d}" for effort in ("xhigh", "max", "ultra")
                        for n in range(1 + fold, 7, 3))
    held = [r for r in rows if r["condition_id"] in environments]
    blocked = {tuple(r["numbers"]) for r in held}
    train = [r for r in rows if r["condition_id"] not in environments
             and r["source"] != excluded and tuple(r["numbers"]) not in blocked]
    assert {r["condition_id"] for r in train}.isdisjoint(environments)
    assert {tuple(r["numbers"]) for r in train}.isdisjoint(blocked)
    assert excluded not in {r["source"] for r in train}
    groups = defaultdict(list)
    for row in held:
        if row["source"] in PAIR and (excluded is None or row["source"] == excluded):
            key = tuple(row[k] for k in ("source", "condition_id", "reasoning_effort", "provider", "cli_version"))
            groups[key].append(row)
    packets = []
    for group in groups.values():
        group.sort(key=lambda r: r["challenge_id"])
        assert len(group) == len({r["challenge_id"] for r in group}) == 3
        packets.extend([[r] for r in group])
        packets.append(group)
    return train, packets


def score(bank, packet):
    result = analyze_global_outputs(
        [{"text": r["text"], "expected_count": r["requested_count"]} for r in packet], bank)
    assert result["used_outputs"] == len(packet)
    probs = {item["model"]: item["probability"] for item in result["results"]}
    assert abs(sum(probs.values()) + result["unknown_probability"] - 1) < 1e-9
    return {
        "source": packet[0]["source"], "k": len(packet),
        "ids": [r["row_id"] for r in packet],
        "env": packet[0]["condition_id"], "effort": packet[0]["reasoning_effort"],
        "probabilities": probs,
        **{k: result[k] for k in ("prediction", "accepted_model", "reject_reason", "decision_checks",
                                  "unknown_probability", "rival_dominance_ratio",
                                  "unknown_dominance_ratio", "thresholds")},
    }


def fit_one(args):
    fold, excluded = args
    train, packets = split(references(), fold, excluded)
    bank = build_bank(train)
    return [dict(score(bank, packet), fold=fold, excluded=excluded) for packet in packets]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--jobs", type=int, default=1)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    jobs = [(fold, source) for source in (None, *PAIR) for fold in range(3)]
    records = []
    with ProcessPoolExecutor(max_workers=args.jobs) as pool:
        for job, scores in zip(jobs, pool.map(fit_one, jobs)):
            print("Finished fold, excluded source, predictions", job, len(scores), flush=True)
            records.extend(scores)
    for model in PAIR:
        for excluded in (None, model):
            for k in (1, 3):
                cases = [r for r in records if r["source"] == model and r["excluded"] == excluded and r["k"] == k]
                print(model, "withheld" if excluded else "known", k, "count/correct/wrong/rejected",
                      len(cases), sum(r["accepted_model"] == model for r in cases),
                      sum(r["accepted_model"] not in (model, None) for r in cases),
                      sum(r["accepted_model"] is None for r in cases))
    args.output.write_text(json.dumps(records, ensure_ascii=False, indent=2, allow_nan=False), encoding="utf8")


if __name__ == "__main__":
    main()
