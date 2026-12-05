from hashlib import sha256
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

    def _fixture(self, root, pair_count=1):
        filenames=[]
        for i in range(1,pair_count+1):
            ident=f"run{i}"
            run=root/"raw"/f"pair-{i:02}"/"running_4x"/"results"/ident
            run.mkdir(parents=True)
            meta=run/"run.json"
            log=run/"mqtt.jsonl"
            meta.write_text(json.dumps({"run_id":ident,"config":{"dt":.1}}),encoding="utf-8")
            log.write_text("\n".join(json.dumps(r) for r in [sample(.1,2,20,ident),sample(.2,5,30,ident)]),encoding="utf-8")
            filenames.extend([meta,log])
        plan=root/"plan.json"
        plan.write_text(json.dumps({"pair_count":pair_count,"config":{"dt":.1},
                                    "order":[{"pair":i,"conditions":["paused","running_4x"]}
                                             for i in range(1,pair_count+1)]}),encoding="utf-8")
        manifest={p.relative_to(root).as_posix():sha256(p.read_bytes()).hexdigest() for p in [plan,*filenames]}
        (root/"manifest.json").write_text(json.dumps({"files_sha256":manifest}),encoding="utf-8")
        return filenames

    def test_campaign_hashes_sources_and_rejects_unexpected_arms(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            self._fixture(root)
            out=analyze(root)
            self.assertEqual(out["pooled_descriptive"],{"n":1,"p50_ms":3,"p95_ms":3})
            self.assertEqual(out["input_integrity"]["checked_files"],3)
            self.assertRegex(out["runs"][0]["source_sha256"],r"^[a-f0-9]{64}$")
            (root/"raw"/"pair-02").mkdir()
            with self.assertRaisesRegex(ValueError,"pair-02"):
                analyze(root)

    def test_campaign_rejects_entire_missing_pair(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            self._fixture(root,2)
            (root/"raw"/"pair-02").rename(root/"outside")
            with self.assertRaisesRegex(ValueError,"pair-02"):
                analyze(root)

    def test_campaign_rejects_altered_log_or_configuration(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            for path in self._fixture(root):
                original=path.read_bytes()
                path.write_bytes(original+b" ")
                with self.assertRaisesRegex(ValueError,path.name):
                    analyze(root)
                path.write_bytes(original)
            self.assertEqual(analyze(root)["run_count"],1)

    def test_configuration_must_match_plan_even_with_a_new_file_digest(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            meta,_=self._fixture(root)
            meta.write_text(json.dumps({"run_id":"run1","config":{"dt":.2}}),encoding="utf-8")
            mf=root/"manifest.json"
            h=json.loads(mf.read_text(encoding="utf-8"))
            h["files_sha256"][meta.relative_to(root).as_posix()]=sha256(meta.read_bytes()).hexdigest()
            mf.write_text(json.dumps(h),encoding="utf-8")
            with self.assertRaisesRegex(ValueError,"konfigurációja eltér"):
                analyze(root)

    def test_campaign_rejects_modified_plan_against_manifest(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            self._fixture(root)
            plan=root/"plan.json"
            plan.write_bytes(plan.read_bytes()+b" ")
            with self.assertRaisesRegex(ValueError,"plan.json"):
                analyze(root)


if __name__ == "__main__":
    unittest.main()
