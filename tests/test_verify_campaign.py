"""Regressions for the measurement-evidence verifier."""
import json
from pathlib import Path
import tempfile
import unittest

from experiments.latency_campaign import METHOD_REVISION
from experiments.verify_campaign import (
    REQUIRED_SOURCE_FILES, endpoint_matches, snapshot_series, validate_method,
    validate_source_manifest, verify_run_clock,
)


class EvidenceVerificationTests(unittest.TestCase):
    def test_source_manifest_requires_all_schema_one_files(self):
        full = {name: "a" * 64 for name in REQUIRED_SOURCE_FILES}
        validate_source_manifest(full)
        for bad in ({}, {k: v for k, v in full.items() if k != "mini_yard/runtime.py"},
                    full | {"mini_yard/runtime.py": "not-a-hash"},
                    full | {"unknown.py": "a" * 64}):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                validate_source_manifest(bad)

    def test_endpoint_requires_both_observed_states_before_poll(self):
        row = {"request_id": "req", "placement_id": "req", "operation": "spawn",
               "first_successful_poll_perf_counter_ns": 2000000,
               "mqtt_ack_record": {"payload": {"request_id": "req", "placement_id": "req",
                    "operation": "spawn", "kind": "parked_spawned"}}}
        slot = {"id": "P08", "state": "occupied", "placement_id": "req"}
        world = {"slots": [slot], "parked_cars": [{"slot_id": "P08", "placement_id": "req"}]}
        coord = {"slots": [slot]}

        def record(topic, sent, data):
            return {"relative_topic": topic, "payload": dict(data, sent_ns=sent),
                    "latency_ms": 0.1}

        a = record("world", 1000000, world)
        b = record("coordinator", 1100000, coord)
        self.assertTrue(endpoint_matches(snapshot_series([a, b]), row))
        self.assertFalse(endpoint_matches(snapshot_series([a]), row))
        self.assertFalse(endpoint_matches(snapshot_series(
            [a, record("coordinator", 2100000, coord)]), row))
        self.assertFalse(endpoint_matches(snapshot_series(
            [a, b, record("coordinator", 1500000, {"slots": []})]), row))

    def test_plan_cannot_override_the_method_timing(self):
        legacy = {"poll_interval_requested_s": .002, "timeout_s": 5.0}
        current = dict(legacy, method_revision=METHOD_REVISION, poll_interval_requested_s=.020)
        self.assertEqual(validate_method(legacy), (5_000_000_000, False))
        self.assertEqual(validate_method(current), (5_000_000_000, True))
        for plan in (current | {"timeout_s": .05}, current | {"poll_interval_requested_s": .002},
                     current | {"method_revision": None}, current | {"method_revision": "unknown"}):
            with self.subTest(plan=plan), self.assertRaises(ValueError):
                validate_method(plan)

    def test_run_clock_is_required_and_matches_run_and_observed_time(self):
        run = {"run_id": "abc123", "condition": "running_4x", "sim_time_s": 1.0}
        base = "raw/pair-01/running_4x/results/abc123"
        name = f"{base}/clock.json"
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            path = directory / name
            path.parent.mkdir(parents=True)
            self.assertFalse(verify_run_clock(directory, {}, base, run, False))
            with self.assertRaisesRegex(ValueError, "Hiányzó órakivonat"):
                verify_run_clock(directory, {}, base, run, True)
            clock = {"run_id": "abc123", "running_wall_s": .3, "model_s": 1.2,
                     "dropped_model_s": 0.0, "model_to_wall": 4.0}
            path.write_text(json.dumps(clock), encoding="utf-8")
            self.assertTrue(verify_run_clock(directory, {name: "checked"}, base, run, True))
            for fields in ({"run_id": "wrong"}, {"model_s": .8}, {"model_to_wall": 1.0}):
                with self.subTest(fields=fields), self.assertRaisesRegex(ValueError, "Ellentmondó órakivonat"):
                    path.write_text(json.dumps(clock | fields), encoding="utf-8")
                    verify_run_clock(directory, {name: "checked"}, base, run, True)


if __name__ == "__main__":
    unittest.main()
