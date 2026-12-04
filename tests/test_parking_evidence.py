import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from tools.parking_evidence import latency, parse_lines, percentile, trace


def event(kind, message, car="CAR01", slot="P01", run="run", **updates):
    return {"relative_topic": "events", "payload": {
        "type": kind, "message_id": message, "car_id": car, "run_id": run,
        "request_id": car + ":request", "slot_id": slot,
        "reservation_id": run + ":" + car + ":" + slot,
        **updates,
    }}


def complete(run="run"):
    return [event(kind, str(index), run=run) for index, kind in enumerate(
        ("dispatched", "parking_granted", "parking_report", "parked"))]


def operations():
    return [
        {"warmup": False, "condition": condition, "pair": index, "run_id": f"{index}/{condition}",
         "request_id": str(offset), "observed_consistency_ms": value}
        for index, conditions in enumerate((([10, 20], [20, 40]), ([30, 40], [40, 60])), 1)
        for condition, values in zip(("paused", "running_4x"), conditions)
        for offset, value in enumerate(values)
    ]


class TraceTest(unittest.TestCase):
    def test_completed_and_run_scoped(self):
        result = trace(complete() + complete("second"))
        self.assertEqual(len(result["confirmed"]), 2)
        self.assertEqual(result["incomplete"], 0)
        self.assertEqual(result["violations"], [])

    def test_deliveries_and_report_retries(self):
        a,b,c,d = complete()
        result = trace([a,b,b,c,event("parking_report","retry"),d])
        self.assertEqual(result["duplicate_deliveries"], 1)
        self.assertEqual(result["fired"]["report_retry"], 1)
        self.assertEqual(len(result["confirmed"]), 1)

    def test_disabled_transitions_and_identity_mismatch(self):
        a,b,c,d = complete()
        missing = trace([a,b,d])
        self.assertEqual([x["code"] for x in missing["violations"]], ["transition_not_enabled"])
        self.assertEqual(missing["incomplete"], 1)
        changed = trace([a,b,c,event("parked","new",slot="P99")])
        self.assertEqual(changed["violations"][0]["code"], "reservation_identity_changed")
        self.assertEqual(changed["confirmed"], [])

    def test_second_grant_cannot_claim_same_autonomous_slot(self):
        a,b,_,_ = complete()
        result = trace([a,b,event("dispatched","x",car="CAR02"),
                        event("parking_granted","y",car="CAR02")])
        self.assertEqual(result["violations"][0]["code"], "duplicate_autonomous_slot")

    def test_conflict_and_missing_identity(self):
        a,b,_,_ = complete()
        result = trace([a,b,event("parking_report","1"),
                        event("parking_report","other",reservation_id=None)])
        self.assertEqual([x["code"] for x in result["violations"]],
                         ["conflicting_message_id", "missing_reservation_identity"])

    def test_observations_do_not_change_tokens(self):
        a,b,c,d = complete()
        p = event("state_changed","s",state="sensor_stop")
        q = event("state_changed","r",state="parking_reconciling")
        result = trace([a,b,p,p,q,c,d,event("parked_spawned","manual")])
        self.assertEqual([x["code"] for x in result["observations"]],
                         ["sensor_fault_state", "confirmation_reconciliation"])
        self.assertEqual(len(result["confirmed"]), 1)
        self.assertEqual(result["violations"], [])

    def test_cli_partial_and_malformed_input(self):
        with tempfile.TemporaryDirectory() as directory:
            p = Path(directory) / "trace.jsonl"
            out = p.with_suffix(".json")
            p.write_text(json.dumps(complete()[0])+"\n", encoding="utf-8")
            cmd = [sys.executable, "-m", "tools.parking_evidence", "trace", str(p)]
            checked = subprocess.run(cmd + ["--require-complete", "--output", str(out)],
                                     capture_output=True)
            self.assertEqual(checked.returncode, 1)
            self.assertEqual(json.loads(out.read_text())["incomplete"], 1)
            self.assertEqual(subprocess.run(cmd+["--output", str(out)],
                                            capture_output=True).returncode, 2)
            with self.assertRaisesRegex(ValueError, "input:1: invalid JSON"):
                list(parse_lines(["{"], "input"))


class LatencyTest(unittest.TestCase):
    def test_pairing_and_descriptive_spread(self):
        result = latency(operations() + [{"warmup": True}])
        self.assertEqual(result["warmups_excluded"], 1)
        self.assertEqual(result["pair_count"], 2)
        self.assertEqual(result["mean_paired_median_difference_ms"], 15)
        self.assertEqual(result["positive_pairs"], 2)
        self.assertAlmostEqual(result["descriptive_operations"]["paused"]["p95_ms"], 38.5)
        self.assertEqual(percentile([5], .95), 5)

    def test_rejects_bad_design_and_invalid_value(self):
        base = operations()
        samples = [base[:-2], base+[base[0]], [dict(base[0], observed_consistency_ms=float("nan"))]+base[1:]]
        reused = [dict(x, run_id="same") if x["pair"] == 2 else x for x in base]
        samples.append(reused)
        for sample in samples:
            with self.subTest(sample=sample):
                with self.assertRaises(ValueError):
                    latency(sample)


if __name__ == "__main__":
    unittest.main()
