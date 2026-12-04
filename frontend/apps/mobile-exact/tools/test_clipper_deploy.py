"""Check delivery admission, retry and status reporting without using signing credentials."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location("worker", Path(__file__).with_name("clipper-deploy.py"))
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class DeliveryTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.state = Path(directory.name) / "delivery.json"
        self.job = {"id": 20, "run_attempt": 1, "head_sha": "abc", "conclusion": "success",
                    "head_repository": {"full_name": worker.REPO}, "html_url": "https://example.test/run"}
        self.deliver = Mock()
        self.status = Mock()
        self.jobs = [self.job]
        self.bundle = "media.hyper.seed"
        self.unchanged = set()

        def git_call(command, **kwargs):
            if command[1] == "diff":
                return Mock(returncode=0 if command[4] in self.unchanged else 1)
            return Mock(returncode=0)

        for ctx in [
            patch.object(worker, "STATE", self.state),
            patch.object(worker, "output", side_effect=lambda *args: json.dumps({"app": {"id": self.bundle}} if args[0] == "git" else {"workflow_runs": self.jobs})),
            patch.object(worker, "run"), patch.object(worker.subprocess, "run", side_effect=git_call),
            patch.object(worker, "deliver", self.deliver), patch.object(worker, "status", self.status),
        ]:
            ctx.start()
            self.addCleanup(ctx.stop)

    def test_success_is_published_once_and_rerunning_a_green_build_is_a_noop(self):
        worker.tick()
        worker.tick()
        self.job["run_attempt"] += 1
        worker.tick()
        self.deliver.assert_called_once()
        self.assertEqual([call.args[1] for call in self.status.call_args_list], ["pending", "success"])

    def test_personal_bundle_and_failed_checks_do_not_start_delivery(self):
        self.bundle = "com.seedhypermedia.mobile.exact"
        worker.tick()
        self.bundle = "media.hyper.seed"
        self.job["conclusion"] = "failure"
        worker.tick()
        self.deliver.assert_not_called()

    def test_queued_pushes_wait_for_checks_and_deploy_in_order(self):
        worker.tick()
        first = dict(self.job, id=21, head_sha="next", conclusion=None)
        self.jobs = [dict(self.job, id=22, head_sha="latest"), first, self.job]
        worker.tick()
        self.assertEqual(self.deliver.call_count, 1)
        first["conclusion"] = "success"
        worker.tick()
        worker.tick()
        self.assertEqual([call.args[0]["sha"] for call in self.deliver.call_args_list], ["abc", "next", "latest"])

    def test_pushes_that_leave_the_app_alone_are_not_delivered(self):
        worker.tick()
        self.unchanged = {"docs", "web"}
        self.jobs = [dict(self.job, id=23, head_sha="app"), dict(self.job, id=22, head_sha="web"),
                     dict(self.job, id=21, head_sha="docs"), self.job]
        worker.tick()
        worker.tick()
        self.assertEqual([call.args[0]["sha"] for call in self.deliver.call_args_list], ["abc", "app"])
        self.assertEqual([call.args[0] for call in self.status.call_args_list], ["abc", "abc", "app", "app"])
        self.assertEqual(json.loads(self.state.read_text())["shipped"], "app")

    def test_an_undelivered_app_change_is_built_with_the_next_push(self):
        self.deliver.side_effect = [None, ValueError("export failed"), None]
        worker.tick()
        self.jobs = [dict(self.job, id=21, head_sha="app"), self.job]
        worker.tick()
        self.jobs.insert(0, dict(self.job, id=22, head_sha="docs"))
        worker.tick()
        self.assertEqual([call.args[0]["sha"] for call in self.deliver.call_args_list], ["abc", "app", "docs"])

    def test_failure_waits_for_a_new_attempt(self):
        self.deliver.side_effect = ValueError("export failed")
        worker.tick()
        worker.tick()
        first = json.loads(self.state.read_text())
        self.assertEqual(first["phase"], "failure")
        self.deliver.side_effect = None
        self.job["run_attempt"] += 1
        worker.tick()
        self.assertEqual(self.deliver.call_count, 2)
        second = json.loads(self.state.read_text())
        self.assertNotEqual(first["build"], second["build"])
        self.assertEqual(second["phase"], "success")

    def test_interrupted_status_update_does_not_repeat_upload(self):
        self.status.side_effect = [None, OSError("offline"), None]
        with self.assertRaises(OSError):
            worker.tick()
        worker.tick()
        self.deliver.assert_called_once()
        self.assertTrue(json.loads(self.state.read_text())["reported"])


if __name__ == "__main__":
    unittest.main()
