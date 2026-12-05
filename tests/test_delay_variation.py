import json
from pathlib import Path
import tempfile
import unittest

from mini_yard.delay_variation import analyze, describe, stream_variation


def sample(t, latency, sent, run="runA"):
    return {"topic": f"mini-yard/{run}/world", "latency_ms":latency,
            "payload":{"run_id":run,"producer":"vehicle","sim_time":t,"sent_ns":sent}}


class DelayVariationTests(unittest.TestCase):
    def test_selects_one_run_and_only_adjacent_valid_steps(self):
        rows = [sample(0,20,1),sample(.1,10,2),sample(.2,3,3,"other"),
                sample(.2,13,4),sample(.4,25,5),sample(.5,20,6),
                sample(.6,float("nan"),7),sample(.7,12,8),sample(.8,17,9)]
        counts, vals = stream_variation(rows,"runA",.1)
        self.assertEqual(vals,[3,5,5])
        self.assertEqual(counts,{"records":8,"usable":6,"startup":1,"invalid":1,"discontinuities":1})

    def test_stale_and_duplicate_rows_cannot_replace_the_latest_sample(self):
        _, vals = stream_variation([sample(.1,2,20),sample(.2,5,30),
                                    sample(.2,99,30),sample(.1,99,20),sample(.3,4,40)],"runA",.1)
        self.assertEqual(vals,[3,1])

    def test_describe_returns_linear_quantiles_and_explicit_empty_summary(self):
        self.assertEqual(describe([]),{"n":0,"p50_ms":None,"p95_ms":None})
        self.assertEqual(describe([4,8]),{"n":2,"p50_ms":6,"p95_ms":7.8})

    def test_campaign_hashes_sources_and_rejects_missing_arms(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            run=root/"raw"/"pair-01"/"running_4x"/"results"/"runA"
            run.mkdir(parents=True)
            (run/"run.json").write_text(json.dumps({"run_id":"runA","config":{"dt":.1}}),encoding="utf-8")
            (run/"mqtt.jsonl").write_text("\n".join(json.dumps(r) for r in [sample(.1,2,20),sample(.2,5,30)]),encoding="utf-8")
            out=analyze(root)
            self.assertEqual(out["pooled_descriptive"],{"n":1,"p50_ms":3,"p95_ms":3})
            self.assertRegex(out["runs"][0]["source_sha256"],r"^[a-f0-9]{64}$")
            (root/"raw"/"pair-02").mkdir()
            with self.assertRaises(ValueError):
                analyze(root)


if __name__ == "__main__":
    unittest.main()
