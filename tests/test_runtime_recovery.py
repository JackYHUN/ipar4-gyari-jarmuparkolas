"""Regression tests for interrupted reset and expired observer cache."""
import socket
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from mini_yard.runtime import Application


class RuntimeRecoveryTests(unittest.TestCase):
    def wait(self, app, condition):
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            snapshot = app.state()
            if condition(snapshot):
                return snapshot
            time.sleep(.03)
        self.fail(str(app.state()))

    def test_failed_reset_preserves_active_run_and_can_retry(self):
        with tempfile.TemporaryDirectory() as tmp:
            with socket.socket() as sock:
                sock.bind(("127.0.0.1", 0))
                port = sock.getsockname()[1]
            app = Application({"car_count": 1, "slot_count": 1}, Path(tmp),
                              mqtt_port=port, initially_paused=True)
            try:
                app.start()
                before = self.wait(app, lambda s: s.get("ready"))
                old_log = app.log
                with patch("mini_yard.runtime.Bus.start", side_effect=RuntimeError("test reset failure")):
                    app.command({"action": "reset", "run_id": before["run_id"]})
                    failed = self.wait(app, lambda s: s.get("reset_error") and s.get("ready"))
                self.assertEqual(failed["run_id"], before["run_id"])
                self.assertGreater(failed["reset_error_id"], before["reset_error_id"])
                self.assertFalse(old_log.closed)
                app.command({"action": "reset", "run_id": before["run_id"]})
                after = self.wait(app, lambda s: s.get("ready") and s["run_id"] != before["run_id"])
                self.assertIsNone(after["reset_error"])
                self.assertTrue(old_log.closed)
                self.assertTrue((Path(tmp) / "results" / before["run_id"] / "clock.json").is_file())
            finally:
                app.close()

    def test_expired_cache_disables_controls_without_mutating_cache(self):
        with tempfile.TemporaryDirectory() as tmp:
            app = Application({"car_count": 1, "slot_count": 1}, Path(tmp))
            ready = threading.Event()
            ready.set()
            app.observer_bus = SimpleNamespace(ready=ready, role="observer")
            app.buses = [app.observer_bus]
            app.state_cached_at = time.perf_counter() - 3
            app.state_cache = {"ready": True, "mqtt": {"fresh": True, "world_age_s": .1,
                               "coordinator_age_s": .2, "clients": {"observer": True}}}
            observed = app.state()
            self.assertFalse(observed["ready"])
            self.assertFalse(observed["mqtt"]["fresh"])
            self.assertGreater(observed["mqtt"]["world_age_s"], 3)
            self.assertTrue(app.state_cache["mqtt"]["fresh"])
            self.assertEqual(app.state_cache["mqtt"]["world_age_s"], .1)
            self.assertFalse(app._can_control(time.perf_counter()))
