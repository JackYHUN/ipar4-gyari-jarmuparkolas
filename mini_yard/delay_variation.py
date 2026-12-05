"""Measure observer delay changes between adjacent model-step world messages."""
from __future__ import annotations

import argparse
from hashlib import sha256
import json
import math
from pathlib import Path
import re
import statistics


def _finite(value):
    return type(value) in (int, float) and math.isfinite(value)


def describe(values):
    ordered = sorted(values)
    if not ordered:
        return {"n": 0, "p50_ms": None, "p95_ms": None}
    position = (len(ordered) - 1) * .95
    i = math.floor(position)
    p95 = ordered[i] + (ordered[math.ceil(position)] - ordered[i]) * (position - i)
    return {"n": len(ordered), "p50_ms": round(statistics.median(ordered), 6),
            "p95_ms": round(p95, 6)}


def stream_variation(rows, run_id, step_s):
    """Return |L_i − L_(i−1)| in ms across valid adjacent steps, in file order."""
    if not _finite(step_s) or step_s <= 0:
        raise ValueError("A modelllépéshez pozitív, véges másodpercérték kell")
    topic = f"mini-yard/{run_id}/world"
    counts = dict(records=0, usable=0, startup=0, invalid=0, discontinuities=0)
    previous = None
    absolute = []
    for row in rows:
        if not isinstance(row, dict):
            raise ValueError("A napló sorának JSON-objektumnak kell lennie")
        if row.get("topic") != topic:
            continue
        counts["records"] += 1
        p = row.get("payload")
        if not isinstance(p, dict):
            p = {}
        t, latency, sent = p.get("sim_time"), row.get("latency_ms"), p.get("sent_ns")
        if (p.get("run_id") != run_id or p.get("producer") != "vehicle"
                or not _finite(t) or t < 0
                or not _finite(latency) or latency < 0
                or type(sent) is not int or sent < 0):
            counts["invalid"] += 1
            previous = None
            continue
        if abs(t) <= 1e-8:
            counts["startup"] += 1
            previous = None
            continue
        counts["usable"] += 1
        if previous is not None:
            last_t, last_latency, last_sent = previous
            if sent > last_sent and math.isclose(t - last_t, step_s, rel_tol=0, abs_tol=1e-7):
                absolute.append(abs(latency - last_latency))
            else:
                counts["discontinuities"] += 1
                # A duplicate or out-of-order row must not replace the newer anchor.
                if sent <= last_sent or t <= last_t:
                    continue
        previous = (t, latency, sent)
    return counts, absolute


def _verified_bytes(path, campaign, hashes):
    relative = path.relative_to(campaign).as_posix()
    expected = hashes.get(relative)
    if not isinstance(expected, str) or re.fullmatch(r"[a-f0-9]{64}", expected) is None:
        raise ValueError(f"{relative}: hiányzó vagy hibás lenyomat a kampányjegyzékben")
    raw = path.read_bytes()
    actual = sha256(raw).hexdigest()
    if actual != expected:
        raise ValueError(f"{relative}: eltér a kampányjegyzékben rögzített lenyomattól")
    return raw, actual


def analyze(campaign):
    campaign = Path(campaign)
    manifest_raw = (campaign / "manifest.json").read_bytes()
    manifest = json.loads(manifest_raw)
    if not isinstance(manifest, dict) or not isinstance(manifest.get("files_sha256"), dict):
        raise ValueError("A kampányjegyzék nem tartalmaz használható fájllenyomatokat")
    hashes = manifest["files_sha256"]
    plan_raw, plan_hash = _verified_bytes(campaign / "plan.json", campaign, hashes)
    plan = json.loads(plan_raw)
    if not isinstance(plan, dict):
        raise ValueError("Nem használható a kampányterv")
    pair_count, order, config = plan.get("pair_count"), plan.get("order"), plan.get("config")
    if (type(pair_count) is not int or not 1 <= pair_count <= 10000
            or not isinstance(order, list) or len(order) != pair_count
            or not isinstance(config, dict)
            or not all(isinstance(item, dict) and type(item.get("pair")) is int
                       and item.get("conditions") in (["paused", "running_4x"], ["running_4x", "paused"])
                       for item in order)
            or sorted(item["pair"] for item in order) != list(range(1, pair_count + 1))):
        raise ValueError("Eltérő vagy hiányos futáspárok szerepelnek a kampánytervben")

    planned = [f"pair-{i:02}" for i in range(1, pair_count + 1)]
    raw_root = campaign / "raw"
    actual = {p.name for p in raw_root.glob("pair-*")}
    if actual != set(planned):
        missing = ", ".join(sorted(set(planned) - actual)) or "nincs"
        extra = ", ".join(sorted(actual - set(planned))) or "nincs"
        raise ValueError(f"A nyers futáspárok nem egyeznek a tervvel; hiányzik: {missing}; többlet: {extra}")

    combined, results = [], []
    seen = set()
    for pair_name in planned:
        pair = raw_root / pair_name
        paths = list((pair / "running_4x" / "results").glob("*/mqtt.jsonl"))
        if len(paths) != 1:
            raise ValueError(f"{pair.name}: egyetlen 4× napló szükséges, kapott: {len(paths)}")
        path = paths[0]
        meta_raw, meta_hash = _verified_bytes(path.with_name("run.json"), campaign, hashes)
        raw, log_hash = _verified_bytes(path, campaign, hashes)
        meta = json.loads(meta_raw)
        if not isinstance(meta, dict) or meta.get("config") != config:
            raise ValueError(f"{pair.name}: a futás konfigurációja eltér a kampánytervtől")
        run_id = meta.get("run_id")
        if not isinstance(run_id, str) or path.parent.name != run_id or run_id in seen:
            raise ValueError(f"{pair.name}: eltérő vagy ismételt futásazonosító")
        seen.add(run_id)
        step_s = config["dt"]
        rows = (json.loads(line) for line in raw.splitlines() if line.strip())
        counts, values = stream_variation(rows, run_id, step_s)
        if not values:
            raise ValueError(f"{pair.name}: nincs egymást követő használható mintapár")
        combined.extend(values)
        results.append({"pair":pair.name,"run_id":run_id,"model_step_s":step_s,
                        "source":path.relative_to(campaign).as_posix(),
                        "source_sha256":log_hash,"configuration_sha256":meta_hash,
                        **counts,**describe(values)})
    return {"kind":"observer-world-adjacent-delay-variation-v2",
            "condition":"running_4x","run_count":len(results),
            "input_integrity":{"plan_sha256":plan_hash,"manifest_sha256":sha256(manifest_raw).hexdigest(),
                               "checked_files":1+2*len(results)},
            "unit":"ms","topic_pattern":"mini-yard/<run_id>/world",
            "pooled_descriptive":describe(combined),
            "median_of_run_p95_ms":round(statistics.median(r["p95_ms"] for r in results),6),
            "runs":results}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("campaign", type=Path)
    parser.add_argument("--out", type=Path)
    args = parser.parse_args()
    try:
        data = analyze(args.campaign)
    except (ValueError, KeyError, TypeError, OSError) as exc:
        parser.exit(2, f"Nem értékelhető a kampány: {exc}\n")
    output = json.dumps(data, indent=2, ensure_ascii=False) + "\n"
    if args.out:
        args.out.write_text(output, encoding="utf-8")
    else:
        print(output, end="")


if __name__ == "__main__":
    main()
