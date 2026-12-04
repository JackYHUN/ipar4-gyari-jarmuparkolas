import hashlib
import json
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import Mock
from urllib.error import HTTPError
from urllib.request import urlopen

from mini_yard.server import DASHBOARD_TRACE_LIMIT_BYTES, make_server
from tests.test_parking_evidence import complete, event


class DashboardDiagnosticsTest(unittest.TestCase):
    def setUp(self):
        self.app = Mock()
        self.app.config = {"car_count": 3}
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.path = root / "test-log.jsonl"
        self.data = b"".join((json.dumps(row) + "\n").encode() for row in complete())
        self.path.write_bytes(self.data)
        self.app.export_source.return_value = ("run", self.path, len(self.data))
        self.server = make_server(self.app, 0)
        self.worker = threading.Thread(target=self.server.serve_forever)
        self.worker.start()
        self.url = f"http://127.0.0.1:{self.server.server_port}/api/export?kind=diagnostics"
        self.addCleanup(self.close_server)

    def close_server(self):
        self.server.shutdown()
        self.server.server_close()
        self.worker.join(3)

    def test_reads_captured_snapshot_and_reuses_trace(self):
        with self.path.open("ab") as log:
            log.write(b"BAD RECORD OUTSIDE THE SNAPSHOT\n")
        with urlopen(self.url, timeout=4) as response:
            result = json.load(response)
            self.assertEqual(response.status, 200)
        self.app.export_source.assert_called_once_with()
        self.app.state.assert_not_called()
        self.assertEqual(result["run_id"], "run")
        self.assertEqual(result["source_bytes"], len(self.data))
        self.assertEqual(result["source_sha256"], hashlib.sha256(self.data).hexdigest())
        self.assertEqual(result["confirmed"], [{"run_id":"run","car_id":"CAR01","slot_id":"P01"}])
        self.assertEqual(result["violations"], [])
        self.assertEqual(result["coverage"], {"planned":3, "confirmed":1,
            "started_unconfirmed":0, "unobserved":2, "complete":False})

    def test_coverage_distinguishes_unseen_and_unconfirmed_and_ignores_foreign_ids(self):
        rows = complete() + [event("dispatched", "x", car="CAR02"),
                             event("dispatched", "x", car="CAR03", run="different"),
                             event("dispatched", "outside", car="CAR06")]
        data = b"".join((json.dumps(row) + "\n").encode() for row in rows)
        self.path.write_bytes(data)
        self.app.export_source.return_value = ("run", self.path, len(data))
        with urlopen(self.url, timeout=4) as response:
            result = json.load(response)
        self.assertEqual(result["coverage"], {"planned":3, "confirmed":1,
            "started_unconfirmed":1, "unobserved":1, "complete":False})

    def test_large_export_is_not_scanned(self):
        self.app.export_source.return_value = ("run", self.path, DASHBOARD_TRACE_LIMIT_BYTES + 1)
        with self.assertRaises(HTTPError) as caught:
            urlopen(self.url, timeout=4)
        with caught.exception as response:
            self.assertEqual(response.code, 413)
            self.assertIn("16 MiB", json.load(response)["error"])

    def assert_log_error(self):
        with self.assertRaises(HTTPError) as caught:
            urlopen(self.url, timeout=4)
        with caught.exception as response:
            self.assertEqual(response.code, 500)
            self.assertIn("nem olvasható", json.load(response)["error"])

    def test_missing_log_returns_structured_error(self):
        self.app.export_source.side_effect = FileNotFoundError()
        self.assert_log_error()

    def test_invalid_or_incomplete_capture_cannot_be_a_success(self):
        for data, captured_size in [(b"[]\n", 3), (b"{\"x\":NaN}\n", 10),
                                    (b"{}", 2), (b"{}\n", 4)]:
            with self.subTest(data=data, size=captured_size):
                self.path.write_bytes(data)
                self.app.export_source.return_value = ("run", self.path, captured_size)
                self.assert_log_error()

    def test_empty_snapshot_is_a_valid_but_empty_capture(self):
        self.path.write_bytes(b"")
        self.app.export_source.return_value = ("run", self.path, 0)
        with urlopen(self.url, timeout=4) as response:
            result = json.load(response)
        self.assertEqual(result["source_bytes"], 0)
        self.assertEqual(result["final_places"], [])
        self.assertEqual(result["coverage"], {"planned":3, "confirmed":0,
            "started_unconfirmed":0, "unobserved":3, "complete":False})
