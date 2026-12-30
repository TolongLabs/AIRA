"""Rules of the public installation path check. No Docker, no network."""

import contextlib
import io
import json
import os
import signal
import sys
import tempfile
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tests" / "install"))
sys.path.insert(0, str(ROOT / "deploy"))

import public_path  # noqa: E402
from cli import result as cli_result  # noqa: E402

IMAGE = public_path.IMAGE
OLD, NEW, BAD = ("sha256:" + c * 64 for c in "abc")


def rolled_back(cause, stage, previous=NEW, candidate=BAD):
    """The envelope `aira update` returns after it restored the previous image."""
    err = cli_result.operational_error(
        "update_rolled_back",
        f"Update failed ({cause}); the previous image was restored. "
        f"Check backup {'0' * 32} under data/deploy-recovery/.",
        stage=stage)
    envelope = cli_result.error_envelope("update", "0" * 32, err, {"service": "running"})
    envelope.update(backupId="0" * 32, previousImageId=previous, candidateImageId=candidate)
    return envelope


class TempTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.work = Path(temp.name)

    def make_run(self, **kwargs):
        return public_path.Run(self.work, "v1.8.0", "v1.7.1", **kwargs)


class RollbackTests(TempTest):
    def failed_probe(self, envelope, code=1):
        run, calls = self.make_run(), []
        run.ctx.update(installed=True, release_image=NEW)
        run.saved_state = lambda: {"image": NEW}
        run.derivative = lambda kind, broken: f"aira-public-path-{kind}:{run.id}"
        run.image_id = lambda ref: BAD
        run.expect_intact = lambda *args: calls.append(args)
        run.cli = lambda *args, **kwargs: (code, envelope)
        return run.failed_probe()

    def test_a_backup_failure_with_no_probe_call_never_passes(self):
        with self.assertRaises(public_path.Fail) as caught:
            self.failed_probe(rolled_back("backup_failed", "backup"))
        self.assertIn("cause=backup_failed", caught.exception.observed)

    def test_another_candidate_never_passes(self):
        with self.assertRaises(public_path.Fail):
            self.failed_probe(rolled_back("synthetic_turn_failed", "verify", candidate=OLD))

    def test_a_refused_command_is_not_the_expected_result(self):
        envelope = cli_result.error_envelope("status", "0" * 32, cli_result.args_error("Invalid."))
        for command, want in (("status", {}), ("dashboard", {"exit": 1, "error": "service_stopped"}),
                              ("update", {"exit": 1, "error": "health_timeout"})):
            with self.assertRaises(public_path.Fail):
                public_path.expect(command, 2, envelope, service="stopped", **want)


class OutputTests(TempTest):
    def test_values_outside_the_allowlist_are_replaced(self):
        private = ("https://example.test/blob?sig=SECRET", "/home/someone/work", "Traceback: boom", "a b")
        for value in private:
            self.assertEqual(public_path.note("code", value=value), "code value=other")
        kept = public_path.note("code", image=OLD, tag="v1.8.0", ports=[9890, 9881], state="running", ok=True)
        self.assertEqual(kept, f"code image={OLD} tag=v1.8.0 ports=[9890,9881] state=running ok=true")

    def test_platform_and_stage_names_stay_readable(self):
        for value in ("x86_64", "aarch64", "26.04"):
            self.assertEqual(public_path.safe(value), value)
        run = self.make_run()
        with self.assertRaises(public_path.Blocked) as caught:
            run.need("release_image", "previous_image", "previous_clone")
        self.assertNotIn("other", caught.exception.observed)

    def test_exception_text_never_reaches_a_row(self):
        run = self.make_run()

        def boom():
            raise RuntimeError("https://example.test/?token=SECRET /home/someone")

        run.stage("guide", "expected", boom)
        self.assertEqual(run.rows[0]["observed"], "harness_fault type=RuntimeError")
        self.assertEqual(run.rows[0]["result"], "fail")

    def test_failed_processes_report_no_output(self):
        run = self.make_run()
        with self.assertRaises(public_path.Fail) as caught:
            run.run([sys.executable, "-c", "import sys; sys.exit('/home/someone SECRET')"], check="git_clone")
        self.assertEqual(caught.exception.observed, "command_failed command=git_clone exit=1")

    def test_the_report_is_new_and_private(self):
        target = self.work / "credential"
        target.write_text("keep", encoding="utf-8")
        link = self.work / "report.json"
        link.symlink_to(target)
        dangling = self.work / "dangling.json"
        dangling.symlink_to(self.work / "nowhere")
        for path in (target, link, dangling):
            with self.assertRaises(OSError):
                public_path.create_report(path)
        self.assertEqual(target.read_text(encoding="utf-8"), "keep")
        os.close(public_path.create_report(self.work / "new.json"))
        self.assertEqual((self.work / "new.json").stat().st_mode & 0o777, 0o600)

    def test_work_inside_a_checkout_is_refused(self):
        self.assertTrue(public_path.inside_checkout(ROOT / "tests" / "not-there"))
        self.assertFalse(public_path.inside_checkout(self.work))


class FakeDocker:
    """The Docker commands of image ownership and teardown, over plain dictionaries."""

    def __init__(self, images=(), containers=(), stuck=(), broken=()):
        self.images, self.containers = dict(images), list(containers)
        self.stuck, self.broken, self.removed, self.labels = set(stuck), set(broken), [], {}

    def rows(self, refs):
        for ref in refs:
            repo, _, digest = ref.partition("@")
            if not digest:
                repo, _, tag = ref.rpartition(":")
            yield repo, "<none>" if digest else tag, digest or "<none>", self.images[ref]

    def run(self, argv, cap=0, home="home", cwd=None, check=None, error=public_path.Fail):
        command, out, code = argv[1:], "", 0
        if command[:2] == ["image", "ls"]:
            code = int("image_ls" in self.broken)
            wanted = next((a for a in command if a.startswith("label=")), None)
            refs = [r for r in self.images if not wanted or self.labels.get(r) == wanted[6:]]
            if "--digests" in command:
                out = "\n".join(" ".join(row) for row in self.rows(refs))
            else:
                out = "\n".join(f"{repo} {tag} {image}" for repo, tag, _, image in self.rows(refs))
        elif command[0] == "ps":
            code = int("ps" in self.broken)
            out = "\n".join(self.containers) if any("public-path=" in a for a in command) else ""
        elif command[:2] == ["image", "rm"] or command[0] == "rm":
            self.removed.append(command[-1])
            code = int(command[-1] in self.stuck)
            if not code:
                self.images.pop(command[-1], None)
                if command[-1] in self.containers:
                    self.containers.remove(command[-1])
        if check and code:
            raise error("command_failed", command=check, exit=code)
        return code, out, ""


class OwnershipTests(TempTest):
    stable, digest = f"{IMAGE}:stable", f"{IMAGE}@{OLD}"

    def fake_run(self, docker, **kwargs):
        run = self.make_run(**kwargs)
        run.run = docker.run
        return run

    def test_a_failed_listing_is_not_absence(self):
        run, acted = self.fake_run(FakeDocker(broken=["image_ls"])), []
        with self.assertRaises(public_path.Fail):
            run.claim(self.digest, lambda: acted.append(True))
        self.assertEqual((acted, run.owned), ([], {}))

    def test_a_failed_action_claims_nothing(self):
        docker = FakeDocker()
        run = self.fake_run(docker)

        def setup_fails_while_someone_else_pulls():
            docker.images[self.stable] = OLD
            raise public_path.Fail("unexpected_result")

        with self.assertRaises(public_path.Fail):
            run.claim(self.stable, setup_fails_while_someone_else_pulls)
        self.assertEqual(run.owned, {})

    def test_only_what_appeared_through_the_action_is_claimed(self):
        docker = FakeDocker({self.digest: OLD})
        run = self.fake_run(docker)
        run.claim(self.digest, lambda: None)
        run.claim(self.stable, lambda: docker.images.update({self.stable: OLD}))
        self.assertEqual(run.owned, {self.stable: OLD})

    def inputs_run(self, images, **kwargs):
        docker = FakeDocker(images)
        run, pulls = self.fake_run(docker, **kwargs), []
        digests = {"v1.8.0": NEW, "v1.8": NEW, "stable": NEW, "v1.7.1": OLD}
        index = json.dumps({"manifests": [{"platform": {"os": "linux", "architecture": "amd64"}}]}).encode()

        def fetch(url, headers=None):
            if "/token" in url:
                return b'{"token": "t"}', {}
            return index, {"Docker-Content-Digest": digests[url.rpartition("/")[2]]}

        run.check_host, run.fetch, run.clone = lambda: None, fetch, lambda tag: (self.work, "d" * 40)
        run.pull = lambda digest, commit: pulls.append(digest) or digest
        return run, pulls

    def test_any_aira_image_blocks_the_default_mode(self):
        for ref in (self.stable, f"{IMAGE}@{OLD}", f"{IMAGE}:sha-1234567", "aira-standalone-0123456789ab:prev-x"):
            run, pulls = self.inputs_run({ref: OLD})
            with self.assertRaises(public_path.Blocked) as caught:
                run.inputs()
            self.assertIn("aira_images_exist", caught.exception.observed)
            self.assertEqual((pulls, run.clean), ([], None))

    def test_a_tag_that_is_not_the_published_image_blocks_the_other_mode(self):
        run, pulls = self.inputs_run({self.stable: BAD, f"{IMAGE}@{BAD}": BAD}, allow_existing=True)
        with self.assertRaises(public_path.Blocked) as caught:
            run.inputs()
        self.assertIn("public_tag_is_not_the_published_image", caught.exception.observed)
        self.assertEqual(pulls, [])
        run, pulls = self.inputs_run({self.stable: NEW, f"{IMAGE}@{NEW}": NEW}, allow_existing=True)
        run.inputs()
        self.assertEqual((pulls, run.clean), ([NEW, OLD], False))


class TeardownTests(TempTest):
    stable, previous = f"{IMAGE}:stable", f"{IMAGE}:v1.7.1"

    def teardown_run(self, docker, owned=(), clean=True, **kwargs):
        run = self.make_run(**kwargs)
        run.clean, run.owned, run.run = clean, dict(owned), docker.run
        return run

    def fixture(self, docker, run, ref, image=BAD):
        docker.images[ref], docker.labels[ref] = image, f"{public_path.FIXTURE_LABEL}={run.id}"

    def test_a_tag_pulled_by_someone_else_stays_and_fails(self):
        docker = FakeDocker({self.stable: OLD})
        with self.assertRaises(public_path.Fail):
            self.teardown_run(docker).teardown()
        self.assertEqual(docker.removed, [])

    def test_only_an_unchanged_claimed_tag_is_removed(self):
        docker = FakeDocker({self.stable: NEW, self.previous: OLD})
        with self.assertRaises(public_path.Fail) as caught:
            self.teardown_run(docker, {self.stable: OLD, self.previous: OLD}).teardown()
        self.assertEqual(docker.removed, [self.previous])
        self.assertIn(self.stable, caught.exception.observed)

    def test_a_machine_that_was_not_clean_keeps_every_image(self):
        docker = FakeDocker({self.stable: OLD, self.previous: OLD})
        run = self.teardown_run(docker, {self.previous: OLD}, clean=False, allow_existing=True)
        self.fixture(docker, run, f"aira-public-path-bad:{run.id}")
        run.teardown()
        self.assertEqual(docker.removed, [])

    def test_a_derived_image_that_was_never_recorded_is_removed(self):
        docker = FakeDocker()
        run = self.teardown_run(docker)
        for ref in (f"aira-public-path-bad:{run.id}", "aira-standalone-0123456789ab:next-bbbbbbbbbbbb"):
            self.fixture(docker, run, ref)
        run.teardown()
        self.assertEqual(docker.images, {})

    def test_an_inspection_error_is_never_gone(self):
        for broken in ("image_ls", "ps"):
            with self.assertRaises(public_path.Fail):
                self.teardown_run(FakeDocker(broken=[broken])).teardown()

    def test_an_unreadable_manifest_does_not_stop_the_cleanup(self):
        name = "aira-public-path-bad-0123456789ab"
        docker = FakeDocker(containers=[name])
        run = self.teardown_run(docker)
        (self.work / "home" / "aira").mkdir(parents=True)
        (self.work / "home" / "aira" / "install.json").write_text("{", encoding="utf-8")
        with self.assertRaises(public_path.Fail):
            run.teardown()
        self.assertEqual(docker.containers, [])

    def test_a_container_that_survives_is_a_failure(self):
        name = "aira-public-path-bad-0123456789ab"
        docker = FakeDocker(containers=[name], stuck=[name])
        with self.assertRaises(public_path.Fail) as caught:
            self.teardown_run(docker).teardown()
        self.assertIn(name, caught.exception.observed)

    def test_signals_wait_until_teardown_ends(self):
        run, done = self.make_run(), []

        def teardown():
            os.kill(os.getpid(), signal.SIGTERM)
            os.kill(os.getpid(), signal.SIGINT)
            done.append(True)
            return "done"

        previous = signal.signal(signal.SIGTERM, public_path.interrupt)
        self.addCleanup(signal.signal, signal.SIGTERM, previous)
        run.teardown, run.stage_list = teardown, lambda: []
        run.execute()
        self.assertEqual((done, run.rows[-1]["result"], run.signalled), ([True], "pass", True))
        self.assertIs(signal.getsignal(signal.SIGTERM), public_path.interrupt)


class StageTests(TempTest):
    def probe_run(self, receipt):
        run = self.make_run()
        run.ctx.update(installed=True, release_image=NEW)
        data = self.work / "home" / "aira" / "data"
        data.mkdir(parents=True)
        run.saved_state = lambda: {"image": NEW}
        run.derivative = lambda kind, broken: "fixture"
        run.image_id = lambda ref: BAD
        run.expect_intact = lambda *args: None

        def cli(*args, **kwargs):
            if receipt is not None:
                (data / f"public-path-probe-{run.id}").write_text(receipt or run.id, encoding="utf-8")
            return 1, rolled_back("synthetic_turn_failed", "verify")

        run.cli = cli
        return run

    def test_a_probe_that_never_ran_never_passes(self):
        for receipt in (None, "another-run"):
            with self.subTest(receipt=receipt):
                self.work = Path(tempfile.mkdtemp(dir=self.work))
                with self.assertRaises(public_path.Fail) as caught:
                    self.probe_run(receipt).failed_probe()
                self.assertIn("probe_never_ran", caught.exception.observed)

    def test_the_receipt_and_the_cause_together_pass(self):
        self.assertIn("synthetic_turn_failed", self.probe_run("").failed_probe())

    def test_a_degraded_previous_setup_blocks_the_upgrade(self):
        run = self.make_run()
        run.ctx.update(release_image=NEW, previous_image=OLD, previous_clone=self.work)
        run.image_refs, run.docker = lambda: {}, lambda *args, **kwargs: ""
        run.setup_service = lambda *args, **kwargs: ({}, True)
        run.expect_runtime = run.bundle_sha = lambda *args: "sha"
        run.expect_ok = lambda *args, **kwargs: {"imageId": NEW, "previousImageId": OLD}
        run.snapshot = lambda home: {"image": OLD, "settings": {"character": "example"}}
        run.expect_intact = lambda *args: None
        with self.assertRaises(public_path.Blocked) as caught:
            run.upgrade()
        self.assertIn("persistence_degraded", caught.exception.observed)

    def test_a_setting_that_was_not_saved_fails(self):
        run = self.make_run()
        run.ctx.update(release_image=NEW)
        run.expect_ok = lambda *args, **kwargs: {}
        run.snapshot = lambda: {"image": NEW, "settings": {"language": "auto"}}
        with self.assertRaises(public_path.Fail):
            run.saved_state()


class StartupTests(TempTest):
    def setUp(self):
        super().setUp()
        previous = os.umask(0o022)  # main() tightens it, which must not reach later tests.
        self.addCleanup(os.umask, previous)

    def refused(self, argv):
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            try:
                code = public_path.main(argv)
            except SystemExit as stop:
                code = stop.code
        self.assertNotIn(str(self.work), stderr.getvalue())
        self.assertNotIn("Traceback", stderr.getvalue())
        return code, stderr.getvalue().strip()

    def test_argument_and_startup_errors_print_a_fixed_code(self):
        self.assertEqual(self.refused(["--work", str(self.work), str(self.work)]),
                         (2, "public-path: invalid_arguments"))
        locked = self.work / "locked"
        locked.mkdir(mode=0o000)
        self.addCleanup(locked.chmod, 0o700)
        self.assertEqual(self.refused(["--work", str(locked / "work")]),
                         (2, "public-path: startup_failed type=PermissionError"))
        self.assertEqual(public_path.safe("OSError"), "OSError")


class GuideTests(TempTest):
    def test_commands_come_from_shell_blocks_and_inline_code(self):
        text = """Standalone aira opens the dashboard. Run `./aira setup`, then `aira config
get`. See `ghcr.io/tolonglabs/aira:stable`, `~/aira/` and `~/.local/bin/aira`.

```sh
git clone --branch v1.8.0 https://github.com/TolongLabs/AIRA.git  # then use aira later
aira --home PATH --json status && aira logs --component core
$ sudo aira restore --backup-id ID \\
  --destination ./copy
```

```text
aira nonsense
```
"""
        self.assertEqual(public_path.guide_commands(text), [
            ["--home", "PATH", "--json", "status"], ["logs", "--component", "core"],
            ["restore", "--backup-id", "ID", "--destination", "./copy"], ["setup"], ["config", "get"]])
        self.assertEqual(public_path.clone_branches(text), ["v1.8.0"])
        self.assertEqual(public_path.clone_branches("`git clone https://github.com/TolongLabs/AIRA.git`"), [None])

    def test_the_marking_has_one_form_and_one_release(self):
        text = "**Not in v1.8.0:** `login`, `pack`\nand `attach-web-photos`. Run `aira setup`."
        self.assertEqual(public_path.unreleased(text, "v1.8.0"), {"login", "pack", "attach-web-photos"})
        self.assertEqual(public_path.unreleased(text, "v1.9.0"), set())
        self.assertEqual(public_path.unreleased("`login` is not in v1.8.0", "v1.8.0"), set())

    def test_the_release_parser_judges_flags_and_subcommands(self):
        commands = [["status"], ["status", "--nope"], ["config", "bogus"], ["restore", "--help"], ["nonsense"]]
        self.assertEqual(self.make_run().parser_verdicts(ROOT, commands), [True, False, False, True, False])

    def test_an_unknown_command_fails(self):
        judge = lambda commands: [c[0] != "nonsense" and c[0] != "login" for c in commands]  # noqa: E731
        public_path.check_guide([["status"], ["login"]], {"login"}, judge)
        for commands, marked in (([["nonsense"]], set()), ([["login"]], set()), ([["status"]], {"status"})):
            with self.assertRaises(public_path.Fail):
                public_path.check_guide(commands, marked, judge)

    def test_the_exemption_is_for_the_subcommand_only(self):
        judge = lambda commands: [False for _ in commands]  # noqa: E731
        public_path.check_guide([["login"], ["--home", "PATH", "login", "--new"]], {"login"}, judge)
        for argv in (["dashboard", "login"], ["--home", "login", "status"]):
            with self.assertRaises(public_path.Fail):
                public_path.check_guide([argv], {"login"}, judge)

    def test_help_cannot_hide_a_bad_command(self):
        commands = [["--help"], ["config", "get", "--help"], ["--help", "nonsense"], ["status", "--nope", "--help"]]
        self.assertEqual(self.make_run().parser_verdicts(ROOT, commands), [True, True, False, False])

    def test_an_unclosed_fence_hides_nothing(self):
        with self.assertRaises(public_path.Fail):
            public_path.guide_commands("```text\naira nonsense\n\nRun `aira status`.\n")


class ReleaseTests(unittest.TestCase):
    def test_digest_comparison(self):
        same = {"v1.8.0": "a", "v1.8": "a", "stable": "a"}
        self.assertIsNone(public_path.compare_digests("v1.8.0", same))
        self.assertEqual(public_path.compare_digests("v1.8.0", {**same, "stable": "b"}), "stable_is_stale")
        self.assertEqual(public_path.compare_digests("v1.8.0", {**same, "v1.8": "b"}), "minor_tag_differs")
        self.assertEqual(public_path.compare_digests("v1.8.0", {}), "no_published_digest")

    def test_previous_release_is_the_next_lower_version(self):
        tags = ["v1.8.0", "v1.10.0", "v1.7.1", "v1.7.0", "nightly"]
        self.assertEqual(public_path.previous_release("v1.8.0", tags), "v1.7.1")
        self.assertEqual(public_path.previous_release("v1.10.0", tags), "v1.8.0")
        self.assertIsNone(public_path.previous_release("v1.7.0", tags))


class ExitTests(unittest.TestCase):
    def rows(self, **changes):
        return [{"stage": s, "result": changes.get(s.replace("-", "_"), "pass")} for s in public_path.STAGES]

    def test_exit_codes(self):
        self.assertEqual(public_path.exit_code(self.rows()), 0)
        self.assertEqual(public_path.exit_code(self.rows(upgrade="blocked")), 2)
        self.assertEqual(public_path.exit_code(self.rows(upgrade="blocked", sign_in="fail")), 1)

    def test_a_missing_or_skipped_stage_never_passes(self):
        self.assertEqual(public_path.exit_code(self.rows()[:-1]), 2)
        self.assertEqual(public_path.exit_code(self.rows(guide="skipped")), 2)


if __name__ == "__main__":
    unittest.main()
