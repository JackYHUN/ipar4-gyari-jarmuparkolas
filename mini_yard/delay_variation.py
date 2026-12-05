"""Measure observer delay changes between adjacent model-step world messages."""
from __future__ import annotations

import argparse
from hashlib import sha256
import json
import math
from pathlib import Path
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


def analyze(campaign):
    campaign = Path(campaign)
    pair_roots = sorted((campaign / "raw").glob("pair-*"))
    if not pair_roots:
        raise ValueError("Nincs nyers futás a megadott kampánykönyvtárban")
    combined, results = [], []
    seen = set()
    for pair in pair_roots:
        paths = list((pair / "running_4x" / "results").glob("*/mqtt.jsonl"))
        if len(paths) != 1:
            raise ValueError(f"{pair.name}: egyetlen 4× napló szükséges, kapott: {len(paths)}")
        path = paths[0]
        meta = json.loads(path.with_name("run.json").read_text(encoding="utf-8-sig"))
        run_id = meta["run_id"]
        if path.parent.name != run_id or run_id in seen:
            raise ValueError(f"{pair.name}: eltérő vagy ismételt futásazonosító")
        seen.add(run_id)
        step_s = meta["config"]["dt"]
        raw = path.read_bytes()
        rows = (json.loads(line) for line in raw.splitlines() if line.strip())
        counts, values = stream_variation(rows, run_id, step_s)
        if not values:
            raise ValueError(f"{pair.name}: nincs egymást követő használható mintapár")
        combined.extend(values)
        results.append({"pair":pair.name,"run_id":run_id,"model_step_s":step_s,
                        "source":path.relative_to(campaign).as_posix(),
                        "source_sha256":sha256(raw).hexdigest(),
                        **counts,**describe(values)})
    return {"kind":"observer-world-adjacent-delay-variation-v1",
            "condition":"running_4x","run_count":len(results),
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
