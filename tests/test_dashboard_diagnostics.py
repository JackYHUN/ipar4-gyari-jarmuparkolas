import json
from pathlib import Path
import threading
import unittest
from unittest.mock import Mock
from urllib.error import HTTPError
from urllib.request import urlopen

from mini_yard.server import DASHBOARD_TRACE_LIMIT_BYTES, make_server
from tests.test_parking_evidence import complete


class DashboardDiagnosticsTest(unittest.TestCase):
    def setUp(self):
        self.app = Mock()
        self.path = Path("test-log.jsonl")
        self.app.export_source.return_value = ("run", self.path, 200)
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
        self.app.export_records.return_value = iter(complete())
        with urlopen(self.url, timeout=4) as response:
            result = json.load(response)
            self.assertEqual(response.status, 200)
        self.app.export_records.assert_called_once_with(self.path, 200)
        self.app.state.assert_not_called()
        self.assertEqual(result["run_id"], "run")
        self.assertEqual(result["confirmed"], [{"run_id":"run","car_id":"CAR01","slot_id":"P01"}])
        self.assertEqual(result["violations"], [])

    def test_large_export_is_not_scanned(self):
        self.app.export_source.return_value = ("run", self.path, DASHBOARD_TRACE_LIMIT_BYTES + 1)
        with self.assertRaises(HTTPError) as caught:
            urlopen(self.url, timeout=4)
        with caught.exception as response:
            self.assertEqual(response.code, 413)
            self.assertIn("16 MiB", json.load(response)["error"])
        self.app.export_records.assert_not_called()

    def test_unreadable_log_is_not_presented_as_success(self):
        self.app.export_records.side_effect = ValueError("invalid row")
        with self.assertRaises(HTTPError) as caught:
            urlopen(self.url, timeout=4)
        with caught.exception as response:
            self.assertEqual(response.code, 500)
            self.assertIn("nem olvasható", json.load(response)["error"])
