"""Offline conformance and latency analyses for Mini Yard JSONL exports."""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
import hashlib
import json
import math
from pathlib import Path
import statistics

# One token per (run, autonomous vehicle). An arc consumes its source token
# and produces one token in its target place. Manual occupancy is out of scope.
TRANSITIONS = {
    "dispatched": ("idle", "dispatched"),
    "parking_granted": ("dispatched", "reserved"),
    "parking_report": ("reserved", "reported"),
    "parked": ("reported", "confirmed"),
}
OBSERVATIONS = {
    "parking_reconciling": "confirmation_reconciliation",
    "parking_error": "parking_error_state",
    "sensor_stop": "sensor_fault_state",
    "communication_stop": "communication_stop_state",
}


def parse_lines(lines, name):
    for number, line in enumerate(lines, 1):
        try:
            value = json.loads(line)
        except ValueError as exc:
            raise ValueError(f"{name}:{number}: invalid JSON") from exc
        if not isinstance(value, dict):
            raise ValueError(f"{name}:{number}: expected a JSON object")
        yield value


STOP_STATES = ("pedestrian_stop", "sensor_stop", "communication_stop")


def model_time(value):
    return value if type(value) in (int, float) and 0 <= value <= 1e12 else None


def trace(records, *, include_comparison=False):
    places, identities, seats = {}, {}, {}
    observations, violations, commits = [], [], []
    seen, seen_observations = {}, set()
    fired = Counter()
    started, elapsed = {}, {}
    stop_entries = Counter()
    duplicates = 0

    def note(target, code, payload):
        target.append({"code": code, **{k: payload.get(k) for k in (
            "run_id", "car_id", "message_id", "sim_time",
        )}})

    for record in records:
        if record.get("relative_topic") != "events":
            continue
        p = record.get("payload")
        if not isinstance(p, dict):
            raise ValueError("events record missing object payload")
        event = p.get("type")
        state = p.get("state")
        signal = ("late_pedestrian" if event == "late_pedestrian" else
                  OBSERVATIONS.get(state) if event == "state_changed" and isinstance(state, str) else None)
        stop = (include_comparison and event == "state_changed"
                and state in STOP_STATES and p.get("previous") != state)
        if not isinstance(event, str) or (event not in TRANSITIONS and not signal and not stop):
            continue
        run, car, msg = (p.get(k) for k in ("run_id", "car_id", "message_id"))
        if not all(isinstance(s, str) and s for s in (run, car, msg)):
            note(violations, "missing_event_identity", p)
            continue
        key = (run, car)
        identity = tuple(p.get(k) for k in ("request_id", "slot_id", "reservation_id"))
        signature = (car, event, state, identity, p.get("sim_time"))
        if include_comparison and event == "state_changed":
            signature += (p.get("previous"),)
        message_key = (run, msg)
        if message_key in seen:
            if signature == seen[message_key]:
                duplicates += 1
            else:
                note(violations, "conflicting_message_id", p)
            continue
        seen[message_key] = signature
        if stop:
            stop_entries[state] += 1
        if signal:
            if (key, signal) not in seen_observations:
                note(observations, signal, p)
                seen_observations.add((key, signal))
            continue
        if event not in TRANSITIONS:
            continue
        source, target = TRANSITIONS[event]
        current = places.get(key, "idle")
        if event != "dispatched":
            if not all(isinstance(s, str) and s for s in identity):
                note(violations, "missing_reservation_identity", p)
                continue
            if key in identities and identities[key] != identity:
                note(violations, "reservation_identity_changed", p)
                continue
        if event == "parking_report" and current == "reported":
            fired["report_retry"] += 1
            continue
        if current != source:
            note(violations, "transition_not_enabled", p)
            continue
        if event == "parking_granted":
            seat = (run, identity[1])
            if seat in seats and seats[seat] != key:
                note(violations, "duplicate_autonomous_slot", p)
                continue
            seats[seat] = key
            identities[key] = identity
        places[key] = target
        fired[event] += 1
        if include_comparison and event == "dispatched":
            started[key] = model_time(p.get("sim_time"))
        if event == "parked":
            commits.append({"run_id": run, "car_id": car, "slot_id": identity[1]})
            if include_comparison:
                start, end = started.get(key), model_time(p.get("sim_time"))
                if start is not None and end is not None and end >= start:
                    elapsed[key] = round(end - start, 6)
    final = [{"run_id": run, "car_id": car, "place": place}
             for (run, car), place in sorted(places.items())]
    result = {"fired": dict(fired), "duplicate_deliveries": duplicates, "final_places": final,
              "confirmed": commits, "incomplete": sum(row["place"] != "confirmed" for row in final),
              "observations": observations, "violations": violations}
    if include_comparison:
        result["comparison"] = {
            "stop_entries": {state: stop_entries[state] for state in STOP_STATES},
            "timings": [{**row, "duration_model_s": elapsed.get((row["run_id"], row["car_id"]))}
                        for row in commits],
        }
    return result


def trace_for_expected_fleet(records, expected_cars):
    """Check all declared vehicles, not only tokens that appear in a log prefix."""
    expected = {f"CAR{i + 1:02d}" for i in range(expected_cars)}
    run_ids = set()
    matching_roster = False
    invalid_roster = False

    def observe():
        nonlocal matching_roster, invalid_roster
        for record in records:
            p = record.get("payload")
            if isinstance(p, dict):
                run_id = p.get("run_id")
                if isinstance(run_id, str) and run_id:
                    run_ids.add(run_id)
            if record.get("relative_topic") == "world":
                cars = p.get("cars") if isinstance(p, dict) else None
                roster = [car.get("id", car.get("car_id")) if isinstance(car, dict) else None
                          for car in cars] if isinstance(cars, list) else []
                conforms = (isinstance(run_id, str) and bool(run_id)
                            and len(roster) == len(expected)
                            and all(isinstance(car, str) for car in roster)
                            and set(roster) == expected) if isinstance(p, dict) else False
                matching_roster |= conforms
                invalid_roster |= not conforms
            yield record

    result = trace(observe())
    confirmed = {r["car_id"] for r in result["confirmed"]}
    observed = {r["car_id"] for r in result["final_places"]}
    valid_roster = matching_roster and not invalid_roster
    result["coverage"] = {"expected": expected_cars, "confirmed_expected": len(confirmed & expected),
                          "missing_confirmation": sorted(expected - confirmed),
                          "unexpected_ids": sorted(observed - expected),
                          "run_ids": sorted(run_ids), "world_roster_matches": valid_roster,
                          "complete": len(run_ids) == 1 and valid_roster and confirmed == expected
                                      and observed == expected and not result["violations"]}
    return result


def percentile(values, proportion):
    """Linear interpolation between adjacent sorted values (Hyndman–Fan type 7)."""
    ordered = sorted(values)
    rank = (len(ordered) - 1) * proportion
    lower = math.floor(rank)
    return ordered[lower] + (ordered[math.ceil(rank)] - ordered[lower]) * (rank - lower)


def latency(records):
    """Descriptive spread across operations; no independent-sample inference."""
    groups = defaultdict(list)
    runs = defaultdict(set)
    pair_values = defaultdict(lambda: defaultdict(list))
    operations = set()
    warmups = 0
    for row in records:
        if row.get("warmup") is True:
            warmups += 1
            continue
        condition = row.get("condition")
        pair, run, request = (row.get(k) for k in ("pair", "run_id", "request_id"))
        value = row.get("observed_consistency_ms")
        if (row.get("warmup") is not False or condition not in ("paused", "running_4x")
                or type(pair) is not int or pair < 1
                or not all(isinstance(s, str) and s for s in (run, request))
                or type(value) not in (int, float) or not math.isfinite(value) or value < 0):
            raise ValueError("invalid measured-operation record")
        if (run, request) in operations:
            raise ValueError("duplicate measured operation")
        operations.add((run, request))
        groups[condition].append(float(value))
        runs[(pair, condition)].add(run)
        pair_values[pair][condition].append(float(value))
    if (not pair_values or any(set(pair) != {"paused", "running_4x"}
                               for pair in pair_values.values())
            or any(len(run_ids) != 1 for run_ids in runs.values())
            or len(set().union(*runs.values())) != len(runs)):
        raise ValueError("expected two distinct fresh runs for every pair")
    differences = [statistics.median(pair["running_4x"]) - statistics.median(pair["paused"])
                   for pair in pair_values.values()]
    spread = {}
    for condition, values in sorted(groups.items()):
        p50, p95 = (percentile(values, p) for p in (0.50, 0.95))
        spread[condition] = {"n": len(values), "p50_ms": p50, "p95_ms": p95,
                             "p95_minus_p50_ms": p95 - p50}
    return {"warmups_excluded": warmups, "pair_count": len(differences),
            "mean_paired_median_difference_ms": statistics.mean(differences),
            "positive_pairs": sum(value > 0 for value in differences),
            "zero_pairs": sum(value == 0 for value in differences),
            "negative_pairs": sum(value < 0 for value in differences),
            "descriptive_operations": spread}


def verified_latency(source, data):
    """Analyze the exact operations bytes from a complete, verified campaign."""
    from experiments.verify_campaign import verify

    directory = source.resolve().parent
    if source.name != "operations.jsonl":
        raise ValueError("A válaszidő-elemzéshez a kampány eredeti operations.jsonl fájlja kell")
    manifest = json.loads((directory / "manifest.json").read_text(encoding="utf-8-sig"))
    expected = manifest["files_sha256"]["operations.jsonl"]
    if hashlib.sha256(data).hexdigest() != expected:
        raise ValueError("Az operations.jsonl nem egyezik a kampányjegyzékkel")
    verification = verify(directory, historical=True)
    stats = latency(parse_lines(data.decode("utf-8-sig").splitlines(), source.name))
    measured = sum(row["n"] for row in stats["descriptive_operations"].values())
    if (stats["pair_count"] != verification["paired_analysis_units"]
            or measured != verification["measured_operations"]):
        raise ValueError("A leíró minta nem egyezik az ellenőrzött kampánnyal")
    return {**stats, "campaign_verification": verification}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("analysis", choices=("trace", "latency"))
    parser.add_argument("source", type=Path)
    parser.add_argument("--require-complete", action="store_true",
                        help="verify every planned car of one run using its world roster")
    parser.add_argument("--expected-cars", type=int, help="planned autonomous vehicle count for strict trace")
    parser.add_argument("--output", type=Path, help="write a new UTF-8 JSON file (never overwrite)")
    args = parser.parse_args()
    if args.require_complete and args.analysis != "trace":
        parser.error("--require-complete only applies to trace")
    if args.expected_cars is not None and not args.require_complete:
        parser.error("--expected-cars requires --require-complete")
    if args.require_complete:
        from mini_yard.model import MAX_CARS
        if args.expected_cars is None or not 1 <= args.expected_cars <= MAX_CARS:
            parser.error(f"--require-complete needs --expected-cars in 1..{MAX_CARS}")
    try:
        # Parse and fingerprint the same byte sequence, even if a producer rewrites the export.
        data = args.source.read_bytes()
        if args.analysis == "trace":
            rows = parse_lines(data.decode("utf-8-sig").splitlines(), args.source.name)
            result = trace_for_expected_fleet(rows, args.expected_cars) if args.require_complete else trace(rows)
        else:
            result = verified_latency(args.source, data)
        result = {"analysis": args.analysis, "source_file": args.source.name,
                  "source_sha256": hashlib.sha256(data).hexdigest(), **result}
        output = json.dumps(result, indent=2, allow_nan=False) + "\n"
        if args.output:
            with args.output.open("x", encoding="utf-8", newline="\n") as handle:
                handle.write(output)
        else:
            print(output, end="")
    except (OSError, ValueError, KeyError, TypeError) as exc:
        parser.exit(2, f"{exc}\n")
    return int(args.analysis == "trace" and (bool(result["violations"]) or
               (args.require_complete and not result["coverage"]["complete"])))


if __name__ == "__main__":
    raise SystemExit(main())
