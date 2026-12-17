import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from functools import partial
from pathlib import Path
from unittest.mock import patch

import review

SCRIPT = Path(__file__).with_name("review.py").resolve()


class FolioReviewTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.git("init", "-q")
        self.git("config", "user.name", "Test")
        self.git("config", "user.email", "test@example.org")
        self.folio = self.root / "ARCHITECTURE.md"
        self.folio.write_text("## Storage\nUse [the policy](storage.json).\n"
                              "## Routing\nFollow `routes.js`.\n")
        (self.root / "storage.json").write_text("{}")
        (self.root / "routes.js").write_text("v1")
        self.commit()

    def git(self, *args):
        subprocess.run(["git", *args], cwd=self.root, check=True, capture_output=True)

    def commit(self):
        self.git("add", ".")
        self.git("commit", "-qm", "test")

    def check(self, body="", expected=0):
        return self.check_event({"pull_request": {"body": body}}, expected)

    def check_event(self, payload, expected=0):
        event = self.root / ".git" / "event.json"
        event.write_text(json.dumps(payload))
        result = subprocess.run([sys.executable, SCRIPT], cwd=self.root, capture_output=True,
                                text=True, env={**os.environ, "GITHUB_EVENT_PATH": str(event),
                                               "GITHUB_REPOSITORY": "example/project"})
        self.assertEqual(result.returncode, expected, result.stdout + result.stderr)
        return result.stdout

    def rev(self):
        return subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=self.root, text=True).strip()

    def approval(self, sha, body, base="main", merge_sha=None):
        return {"merged_at": "today", "merge_commit_sha": sha if merge_sha is None else merge_sha,
                "base": {"ref": base}, "body": body}

    def push_review(self, before, approvals, cwd=None):
        cwd = cwd or self.root
        calls = []

        def fake_urlopen(request):
            self.assertNotIn("test-token", request.full_url)
            self.assertEqual(request.get_header("Authorization"), "Bearer test-token")
            sha = request.full_url.split("/commits/", 1)[1].split("/", 1)[0]
            calls.append(sha)
            found = approvals.get(sha)
            return io.BytesIO(json.dumps([found] if found else []).encode())

        env = {"GH_TOKEN": "test-token", "GITHUB_API_URL": "https://github.example/api/v3"}
        with patch.dict(os.environ, env), \
                patch("subprocess.run", wraps=partial(subprocess.run, cwd=cwd)) as run, \
                patch.object(review, "urlopen", side_effect=fake_urlopen), \
                patch("sys.stdout", new_callable=io.StringIO) as output:
            code = review.review({"before": before}, "example/project")
            text = output.getvalue()
            fetches = []
            for call in run.call_args_list:
                command = call.args[0]
                self.assertEqual(command[0], "git")
                self.assertNotIn("test-token", str(command))
                if "fetch" in command:
                    fetches.append(command)
        self.assertNotIn("test-token", text)
        return code, text, calls, fetches

    def cite_two(self):
        before = self.rev()
        (self.root / "storage.json").write_text('{"limit": 4}')
        self.commit()
        first = self.rev()
        (self.root / "routes.js").write_text("v2")
        self.commit()
        second = self.rev()
        return before, first, second

    def clone_depth_two(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        dest = Path(tmp.name) / "checkout"
        subprocess.run(["git", "clone", "-q", "--depth", "2", f"file://{self.root.resolve()}", str(dest)],
                       check=True)
        return dest

    @staticmethod
    def assert_narrow_fetch(test, command):
        test.assertIn("--depth=1", command)
        test.assertIn("--filter=blob:none", command)
        test.assertNotIn("--unshallow", command)
        test.assertFalse(any(arg.startswith("--depth=") and arg != "--depth=1" for arg in command))
        test.assertEqual(len(command[command.index("origin") + 1]), 40)

    def test_unrelated_change_and_no_declaration(self):
        (self.root / "copy.txt").write_text("Revised label")
        self.commit()
        self.check()

    def test_cited_change_needs_matching_passage_or_review(self):
        (self.root / "storage.json").write_text('{"limit": 4}')
        self.folio.write_text(self.folio.read_text() + "New routing example.\n")
        self.commit()
        self.assertIn("Storage", self.check("<!-- Folio review: placeholder -->", expected=1))
        self.check("Folio review: Only the example limit changed. The policy still applies.")
        self.folio.write_text(self.folio.read_text().replace("Use [", "Cache according to ["))
        self.git("add", ".")
        self.git("commit", "--amend", "--no-edit", "-q")
        self.check()

    def test_main_push_requires_disposition_from_exact_merged_pr(self):
        before = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=self.root, text=True).strip()
        (self.root / "routes.js").write_text("v2")
        self.commit()
        head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=self.root, text=True).strip()
        pr = {"merged_at": "today", "merge_commit_sha": head, "base": {"ref": "main"},
              "body": "Folio review: Route names and ownership stay the same."}
        env = {"GH_TOKEN": "test-token", "GITHUB_API_URL": "https://github.example/api/v3"}
        with patch.dict(os.environ, env), \
                patch("subprocess.run", wraps=partial(subprocess.run, cwd=self.root)) as run, \
                patch.object(review, "urlopen") as urlopen:
            for revision, expected in ((before, 1), (head, 0)):
                pr["merge_commit_sha"] = revision
                urlopen.return_value = io.BytesIO(json.dumps([pr]).encode())
                with patch("sys.stdout", new_callable=io.StringIO) as output:
                    self.assertEqual(review.review({"before": before}, "example/project"), expected)
                    self.assertNotIn("test-token", output.getvalue())
                request = urlopen.call_args.args[0]
                self.assertEqual(request.full_url,
                                 f"https://github.example/api/v3/repos/example/project/commits/{head}/pulls")
                self.assertEqual(request.get_header("Authorization"), "Bearer test-token")
            for call in run.call_args_list:
                self.assertEqual(call.args[0][0], "git")
                self.assertNotIn("test-token", str(call.args))

    def test_batched_main_push_accepts_each_merges_own_review(self):
        storage = "Folio review: Storage limits stay the same."
        routing = "Folio review: Route names and ownership stay the same."
        before = self.rev()
        (self.root / "storage.json").write_text('{"limit": 4}')
        self.commit()
        first = self.rev()
        code, out, calls, fetches = self.push_review(before, {first: self.approval(first, storage)})
        self.assertEqual(code, 0, out)
        self.assertEqual(calls, [first])
        self.assertEqual(fetches, [])

        (self.root / "routes.js").write_text("v2")
        self.commit()
        second = self.rev()
        code, out, calls, fetches = self.push_review(first, {second: self.approval(second, routing)})
        self.assertEqual(code, 0, out)
        self.assertEqual(calls, [second])
        self.assertEqual(fetches, [])

        code, out, calls, fetches = self.push_review(before, {
            first: self.approval(first, storage),
            second: self.approval(second, routing),
        })
        self.assertEqual(code, 0, out)
        self.assertEqual(calls, [first, second])
        self.assertEqual(out.count("The PR description records why the current decision still holds."), 2)
        self.assertEqual(fetches, [])

    def test_batched_main_push_rejects_one_missing_or_mismatched_review(self):
        before, first, second = self.cite_two()
        routing = "Folio review: Route names and ownership stay the same."
        missing = {second: self.approval(second, routing)}
        mismatched = {
            first: self.approval(first, "<!-- Folio review: Storage limits stay the same. -->"),
            second: self.approval(second, routing),
        }
        for approvals in (missing, mismatched):
            code, out, calls, _ = self.push_review(before, approvals)
            self.assertEqual(code, 1, out)
            self.assertIn("Storage", out)
            self.assertEqual(calls, [first, second])
            self.assertIn("without a recorded folio review", out)

    def test_batched_main_push_rejects_wrong_sha_branch_and_direct_push(self):
        before, first, second = self.cite_two()
        storage = "Folio review: Storage limits stay the same."
        routing = "Folio review: Route names and ownership stay the same."
        cases = (
            {first: self.approval(first, storage, merge_sha="b" * 40),
             second: self.approval(second, routing)},
            {first: self.approval(first, storage, base="dev"),
             second: self.approval(second, routing)},
            {first: self.approval(first, storage)},
        )
        for approvals in cases:
            code, out, calls, _ = self.push_review(before, approvals)
            self.assertEqual(code, 1, out)
            self.assertEqual(calls, [first, second])
            self.assertIn("without a recorded folio review", out)

    def test_batched_main_push_rejects_a_missing_link_even_after_restore(self):
        before = self.rev()
        (self.root / "storage.json").unlink()
        self.commit()
        first = self.rev()
        (self.root / "storage.json").write_text("{}")
        self.commit()
        second = self.rev()
        code, out, calls, _ = self.push_review(before, {
            first: self.approval(first, "Folio review: The policy file was removed."),
            second: self.approval(second, "Folio review: The policy file is back."),
        })
        self.assertEqual(code, 1, out)
        self.assertIn("Missing folio evidence: 'storage.json'", out)
        self.assertNotIn("still holds", out)
        self.assertEqual(calls, [])

    def test_unrelated_before_fails_closed_without_borrowing_a_review(self):
        tree = subprocess.check_output(["git", "rev-parse", "HEAD^{tree}"], cwd=self.root, text=True).strip()
        side = subprocess.check_output(["git", "commit-tree", tree, "-m", "unrelated"],
                                       cwd=self.root, text=True).strip()
        self.git("update-ref", "refs/heads/side", side)
        code, out, calls, fetches = self.push_review(side, {})
        self.assertEqual(code, 1, out)
        self.assertIn(f"Ambiguous folio history from {side} to HEAD.", out)
        self.assertEqual(calls, [])
        self.assertEqual(fetches, [])

    def test_shallow_push_fetches_only_the_missing_parent(self):
        before, first, second = self.cite_two()
        checkout = self.clone_depth_two()
        missing = subprocess.run(["git", "cat-file", "-e", f"{before}^{{commit}}"],
                                 cwd=checkout, capture_output=True)
        self.assertNotEqual(missing.returncode, 0)
        present = subprocess.run(["git", "cat-file", "-e", f"{first}^{{commit}}"],
                                 cwd=checkout, capture_output=True)
        self.assertEqual(present.returncode, 0)
        code, out, calls, fetches = self.push_review(before, {
            first: self.approval(first, "Folio review: Storage limits stay the same."),
            second: self.approval(second, "Folio review: Route names and ownership stay the same."),
        }, cwd=checkout)
        self.assertEqual(code, 0, out)
        self.assertEqual(calls, [first, second])
        self.assertEqual([command[command.index("origin") + 1] for command in fetches], [before])
        for command in fetches:
            self.assert_narrow_fetch(self, command)

    def test_shallow_unrelated_before_fails_closed_and_unreachable_base_stays_open(self):
        before, _, _ = self.cite_two()
        tree = subprocess.check_output(["git", "rev-parse", "HEAD^{tree}"], cwd=self.root, text=True).strip()
        side = subprocess.check_output(["git", "commit-tree", tree, "-m", "unrelated"],
                                       cwd=self.root, text=True).strip()
        self.git("update-ref", "refs/heads/side", side)
        checkout = self.clone_depth_two()
        code, out, calls, fetches = self.push_review(side, {}, cwd=checkout)
        self.assertEqual(code, 1, out)
        self.assertIn(f"Ambiguous folio history from {side} to HEAD.", out)
        self.assertEqual(calls, [])
        for command in fetches:
            self.assert_narrow_fetch(self, command)
        self.assertIn(side, [command[command.index("origin") + 1] for command in fetches])

        unreachable = self.clone_depth_two()
        subprocess.run(["git", "remote", "remove", "origin"], cwd=unreachable, check=True)
        code, out, calls, fetches = self.push_review(before, {}, cwd=unreachable)
        self.assertEqual(code, 0, out)
        self.assertIn(f"Unreachable folio comparison commit {before}", out)
        self.assertEqual(calls, [])
        self.assertEqual([command[command.index("origin") + 1] for command in fetches], [before])
        for command in fetches:
            self.assert_narrow_fetch(self, command)

    def test_main_push_reviews_current_head_when_previous_commit_is_unreachable(self):
        self.git("remote", "add", "origin", str(self.root))
        before = "a" * 40
        (self.root / "routes.js").write_text("v2")
        self.commit()
        self.assertIn(f"Unreachable folio comparison commit {before}",
                      self.check_event({"before": before}))

        (self.root / "storage.json").unlink()
        self.commit()
        self.assertIn("Missing folio evidence: 'storage.json'",
                      self.check_event({"before": before}, expected=1))

    def test_git_disables_terminal_prompts(self):
        with patch.dict(os.environ, {"GIT_TERMINAL_PROMPT": "1"}), \
                patch("subprocess.check_output", return_value=b"") as check_output:
            review.git("status")
        self.assertEqual(check_output.call_args.kwargs["env"]["GIT_TERMINAL_PROMPT"], "0")

    def test_git_supplies_workflow_credentials_to_git_without_persisting_them(self):
        self.git("config", "credential.helper", "store --file=.git/test-credentials")
        credential = b"protocol=https\nhost=github.com\n\n"

        def use_credential(command, **kwargs):
            self.assertNotIn("test-token", str(command))
            result = subprocess.run(command, input=credential, cwd=self.root,
                                    capture_output=True, check=True, **kwargs)
            self.assertEqual(result.stderr, b"")
            return result.stdout

        env = {"GH_TOKEN": "test-token", "GITHUB_SERVER_URL": "https://github.com",
               "GIT_TRACE": "0"}
        with patch.dict(os.environ, env), patch("subprocess.check_output", side_effect=use_credential):
            filled = review.git("credential", "fill")
            self.assertIn("username=x-access-token", filled.splitlines())
            self.assertIn("password=test-token", filled.splitlines())
            credential = filled.encode() + b"\n"
            self.assertEqual(review.git("credential", "approve"), "")
        self.assertFalse((self.root / ".git" / "test-credentials").exists())

    def test_new_migration_can_precede_any_folio_reference(self):
        path = self.root / "worker" / "migrations" / "0001.sql"
        path.parent.mkdir(parents=True)
        path.write_text("create table example(id integer);")
        self.commit()
        self.assertIn("system boundary", self.check(expected=1))
        self.check("Folio review: This adds an index to the existing store.")

    def test_missing_markdown_or_inline_evidence_cannot_be_acknowledged_away(self):
        for name in ("storage.json", "routes.js"):
            (self.root / name).unlink()
        self.commit()
        output = self.check("Folio review: We checked.", expected=1)
        self.assertIn("storage.json", output)
        self.assertIn("routes.js", output)

    def test_rerun_reads_live_pr_body_when_webhook_payload_is_stale(self):
        (self.root / "storage.json").write_text('{"v": 2}')
        self.commit()
        calls = []

        class _Resp:
            def __init__(self, body):
                self._raw = json.dumps({"body": body}).encode()
            def read(self):
                return self._raw
            def __enter__(self):
                return self
            def __exit__(self, *exc):
                return False

        def fake_urlopen(req, timeout=10):
            calls.append(req.full_url)
            return _Resp("Summary\n\nFolio review: Storage decision still holds.\n")

        old_cwd = os.getcwd()
        os.chdir(self.root)
        self.addCleanup(os.chdir, old_cwd)
        with patch.dict(os.environ, {"GH_TOKEN": "test-token"}), \
                patch.object(review, "urlopen", side_effect=fake_urlopen):
            event = {"pull_request": {"number": 478, "body": "Stale body at open time"}}
            out = io.StringIO()
            with redirect_stdout(out):
                status = review.review(event, "cityscroll/cityscroll-product")
            self.assertEqual(status, 0, out.getvalue())
            self.assertIn("current decision still holds", out.getvalue())
            self.assertEqual(len(calls), 1)
            self.assertTrue(calls[0].endswith("/repos/cityscroll/cityscroll-product/pulls/478"))

    def test_rerun_still_fails_when_live_pr_body_also_lacks_folio_review(self):
        (self.root / "storage.json").write_text('{"v": 2}')
        self.commit()

        class _Resp:
            def read(self):
                return json.dumps({"body": "Still missing folio line"}).encode()
            def __enter__(self):
                return self
            def __exit__(self, *exc):
                return False

        old_cwd = os.getcwd()
        os.chdir(self.root)
        self.addCleanup(os.chdir, old_cwd)
        with patch.dict(os.environ, {"GH_TOKEN": "test-token"}), \
                patch.object(review, "urlopen", return_value=_Resp()):
            event = {"pull_request": {"number": 479, "body": "Stale body"}}
            out = io.StringIO()
            with redirect_stdout(out):
                status = review.review(event, "cityscroll/cityscroll-product")
            self.assertEqual(status, 1)


if __name__ == "__main__":
    unittest.main()
