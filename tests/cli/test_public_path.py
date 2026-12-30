"""Rules of the public installation path check. No Docker, no network."""

import contextlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tests" / "install"))
sys.path.insert(0, str(ROOT / "deploy"))

import public_path  # noqa: E402
import public_rules  # noqa: E402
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
    envelope = cli_result.error_envelope("update", "0" * 32, err, {"service": "running", "installation": "installed"})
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
                public_rules.expect(command, 2, envelope, service="stopped", **want)


class OutputTests(TempTest):
    def test_values_outside_the_allowlist_are_replaced(self):
        private = ("https://example.test/blob?sig=SECRET", "/home/someone/work", "Traceback: boom", "a b")
        for value in private:
            self.assertEqual(public_rules.note("code", value=value), "code value=other")
        kept = public_rules.note("code", image=OLD, tag="v1.8.0", ports=[9890, 9881], state="running", ok=True)
        self.assertEqual(kept, f"code image={OLD} tag=v1.8.0 ports=[9890,9881] state=running ok=true")

    def test_platform_and_stage_names_stay_readable(self):
        for value in ("x86_64", "aarch64", "26.04"):
            self.assertEqual(public_rules.safe(value), value)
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


HOSTED = {"GITHUB_ACTIONS": "true", "RUNNER_ENVIRONMENT": "github-hosted"}


class HostTests(TempTest):
    def main(self, environment):
        stderr, work = io.StringIO(), self.work / "new"
        with mock.patch.dict(os.environ, environment, clear=True), contextlib.redirect_stderr(stderr), \
                mock.patch.object(subprocess, "Popen", side_effect=AssertionError("a command ran")):
            code = public_path.main(["--work", str(work)])
        return code, stderr.getvalue().strip(), work.exists()

    def test_every_other_machine_is_refused_before_anything_happens(self):
        for environment in ({}, {"CI": "true", "GITHUB_ACTIONS": "true"},
                            {**HOSTED, "RUNNER_ENVIRONMENT": "self-hosted"}, {**HOSTED, "GITHUB_ACTIONS": "false"},
                            {"RUNNER_ENVIRONMENT": "github-hosted"}):
            with self.subTest(environment=environment):
                self.assertEqual(self.main(environment),
                                 (2, "public-path: needs_a_github_hosted_runner", False))

    def test_no_flag_overrides_the_refusal(self):
        for flag in ("--allow-existing-images", "--force"):
            with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                public_path.parse_args(["--work", str(self.work), flag])

    def test_nothing_is_ever_deleted(self):
        source = (ROOT / "tests" / "install" / "public_path.py").read_text(encoding="utf-8")
        for word in ('"rm"', '"rmi"', '"--rm"', '"down"', "prune", "rmtree", "unlink", "rmdir", "os.remove"):
            self.assertNotIn(word, source)


class JournalTests(TempTest):
    def installed(self, journal=False, manifest_image=NEW, installation="installed"):
        run = self.make_run()
        home = self.work / "home" / "aira"
        home.mkdir(parents=True)
        (home / "install.json").write_text(json.dumps(
            {"imageId": manifest_image, "sitePort": 1, "corePort": 2, "stage": "installed"}), encoding="utf-8")
        if journal:
            (home / "update.json").write_text("{}", encoding="utf-8")
        bindings = {f"{port}/tcp": [{"HostIp": "127.0.0.1", "HostPort": str(host)}]
                    for port, host in ((9890, 1), (9881, 2))}
        run.container = lambda home="home": {"Image": NEW, "State": {"Running": True},
                                             "HostConfig": {"PortBindings": bindings}}
        run.token = lambda home="home": "token"
        run.cli = lambda *args, **kwargs: (0, cli_result.ok_envelope(
            "status", "0" * 32, {"service": "running", "installation": installation}))
        return run

    def intact(self, run):
        before = {"ports": (1, 2), "token": "token", "settings": {}}
        with mock.patch.object(public_path.smoke, "http_call", return_value=(200, {"values": {}}, b"")):
            run.expect_intact(before, NEW)

    def test_a_settled_install_passes(self):
        self.intact(self.installed())

    def test_a_journal_left_behind_fails(self):
        for change, code in (({"journal": True}, "update_journal_left"),
                             ({"manifest_image": OLD}, "manifest_differs_from_the_container"),
                             ({"installation": "repair_required"}, "installation=repair_required")):
            with self.subTest(change=change):
                self.work = Path(tempfile.mkdtemp(dir=self.work))
                with self.assertRaises(public_path.Fail) as caught:
                    self.intact(self.installed(**change))
                self.assertIn(code, caught.exception.observed)


class RunningTests(TempTest):
    def setup_result(self, installation):
        run = self.make_run()
        state = {"service": "running", "installation": installation}
        run.cli = lambda *args, **kwargs: (0, cli_result.ok_envelope("setup", "0" * 32, state))
        return run.setup_service("./aira", [])

    def test_a_running_result_must_also_be_installed(self):
        self.setup_result("installed")
        for installation in ("repair_required", "not_installed"):
            with self.subTest(installation=installation), self.assertRaises(public_path.Fail):
                self.setup_result(installation)

    def sign_in(self, advertised, forwarded):
        run, token = self.make_run(), "owner-token-value"
        run.ctx["installed"] = True
        run.snapshot = lambda: {"ports": (9891, 9882), "token": token}
        refusal = json.dumps(cli_result.error_envelope(
            "dashboard", "0" * 32, cli_result.conflict_error("owner_auth_failed", "Refused.")))
        shown = "\r\n".join((token, "ok: dashboard", "state: installation=installed service=running",
                             f"dashboard: http://127.0.0.1:{advertised}/overview",
                             f"forwarding: ssh -N -L 127.0.0.1:9890:127.0.0.1:{forwarded} <user>@<host>"))
        answers = {"--json": (4, refusal), "--non-interactive": (4, "error [owner_auth_failed]: no")}
        run.pty_output = lambda argv: answers.get(argv[1], (0, shown))
        run.run = lambda *args, **kwargs: (4, "", "error [owner_auth_failed]: no")
        with mock.patch.object(public_path.smoke, "http_call", side_effect=LookupError("probed")):
            run.sign_in()

    def test_the_printed_address_must_be_the_mapped_one(self):
        with self.assertRaises(LookupError):  # Right addresses: the stage goes on to open them.
            self.sign_in(9891, 9891)
        for advertised, forwarded in ((9890, 9891), (9891, 9890)):
            with self.subTest(advertised=advertised, forwarded=forwarded):
                with self.assertRaises(public_path.Fail) as caught:
                    self.sign_in(advertised, forwarded)
                self.assertIn("printed_address_differs_from_the_mapping", caught.exception.observed)

    def test_an_unreachable_service_still_leaves_its_stage_row(self):
        run = self.make_run()

        def unreachable():
            raise public_path.smoke.SmokeError("http_unreachable", "GET /overview failed")

        run.stage("sign-in", "expected", unreachable)
        self.assertEqual((run.rows[0]["result"], run.rows[0]["observed"]),
                         ("fail", "smoke_error reason=http_unreachable"))


class LeakTests(TempTest):
    def test_a_killed_update_leaves_no_raw_output_on_disk(self):
        run = self.make_run()
        run.ctx.update(installed=True, release_image=NEW)
        run.saved_state, run.derivative = lambda: {"image": NEW}, lambda kind, broken: "fixture"
        run.image_id = lambda ref: BAD
        launcher = run.launcher()
        launcher.parent.mkdir(parents=True)
        launcher.write_text(f"#!{sys.executable}\nprint('dash' + 'board-url')\n", encoding="utf-8")
        launcher.chmod(0o700)
        with self.assertRaises(public_path.Fail):
            run.interrupted()
        stored = [path for path in self.work.rglob("*") if path.is_file() and b"dashboard-url" in path.read_bytes()]
        self.assertEqual((stored, run.outputs), ([], ["dashboard-url\n"]))

    def test_a_broken_log_pipe_does_not_stop_the_run(self):
        run = self.make_run()
        with mock.patch.object(sys, "stderr", mock.Mock(write=mock.Mock(side_effect=BrokenPipeError))):
            run.stage("guide", "expected", lambda: "done")
        self.assertEqual(run.rows[0]["result"], "pass")

    def test_the_fixture_never_touches_a_report_in_the_work_folder(self):
        report = self.work / "probe-failure.js"
        os.close(public_path.create_report(report))
        run = self.make_run()
        run.ctx.update(release_image=NEW)
        run.docker = lambda *args, **kwargs: ""
        run.derivative("bad", broken=True)
        self.assertEqual((report.read_bytes(), report.stat().st_mode & 0o777), (b"", 0o600))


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
        run.docker = lambda *args, **kwargs: ""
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
        hosted = mock.patch.dict(os.environ, HOSTED)
        hosted.start()
        self.addCleanup(hosted.stop)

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
        self.assertEqual(public_rules.safe("OSError"), "OSError")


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
        self.assertEqual(public_rules.guide_commands(text), [
            ["--home", "PATH", "--json", "status"], ["logs", "--component", "core"],
            ["restore", "--backup-id", "ID", "--destination", "./copy"], ["nonsense"], ["setup"], ["config", "get"]])
        self.assertEqual(public_rules.clone_branches(text), ["v1.8.0"])
        self.assertEqual(public_rules.clone_branches("`git clone https://github.com/TolongLabs/AIRA.git`"), [None])

    def test_the_marking_has_one_form_and_one_release(self):
        text = "**Not in v1.8.0:** `login`, `pack`\nand `attach-web-photos`. Run `aira setup`."
        self.assertEqual(public_rules.unreleased(text, "v1.8.0"), {"login", "pack", "attach-web-photos"})
        self.assertEqual(public_rules.unreleased(text, "v1.9.0"), set())
        self.assertEqual(public_rules.unreleased("`login` is not in v1.8.0", "v1.8.0"), set())

    def test_the_release_parser_judges_flags_and_subcommands(self):
        commands = [["status"], ["status", "--nope"], ["config", "bogus"], ["restore", "--help"], ["nonsense"]]
        self.assertEqual(self.make_run().parser_verdicts(ROOT, commands), [True, False, False, True, False])

    def test_an_unknown_command_fails(self):
        judge = lambda commands: [c[0] != "nonsense" and c[0] != "login" for c in commands]  # noqa: E731
        public_rules.check_guide([["status"], ["login"]], {"login"}, judge)
        for commands, marked in (([["nonsense"]], set()), ([["login"]], set()), ([["status"]], {"status"})):
            with self.assertRaises(public_path.Fail):
                public_rules.check_guide(commands, marked, judge)

    def test_the_exemption_is_for_the_subcommand_only(self):
        judge = lambda commands: [False for _ in commands]  # noqa: E731
        public_rules.check_guide([["login"], ["--home", "PATH", "login", "--new"]], {"login"}, judge)
        for argv in (["dashboard", "login"], ["--home", "login", "status"]):
            with self.assertRaises(public_path.Fail):
                public_rules.check_guide([argv], {"login"}, judge)

    def test_help_cannot_hide_a_bad_command(self):
        commands = [["--help"], ["config", "get", "--help"], ["--help", "nonsense"], ["status", "--nope", "--help"]]
        self.assertEqual(self.make_run().parser_verdicts(ROOT, commands), [True, True, False, False])

    def test_an_unclosed_fence_hides_nothing(self):
        with self.assertRaises(public_path.Fail):
            public_rules.guide_commands("```text\naira nonsense\n\nRun `aira status`.\n")


class DocumentTests(unittest.TestCase):
    clone = f"git clone --branch v1.8.0 {public_path.GIT_URL}"

    def documents(self, readme=None, guide=None, extra="", after=""):
        block = "\n".join(("```sh", self.clone, "cd AIRA", "./aira setup", "```"))
        readme = readme if readme is not None else block
        guide = guide if guide is not None else block
        return (f"## Install and Open the Dashboard\n\n{guide}\n\n**Not in v1.8.0:** `login`.\n",
                f"## Getting Started\n\n### Quick Setup\n\n{readme}\n{extra}\n"
                f"### Try The Simulator (Development)\n{after}\n")

    def check(self, **kwargs):
        judge = lambda commands: [argv[0] != "login" for argv in commands]  # noqa: E731
        guide, readme = self.documents(**kwargs)
        return public_rules.check_documents(guide, readme, "v1.8.0", public_path.GIT_URL, judge)

    def test_the_documents_of_this_shape_pass(self):
        self.assertEqual(self.check()[1], {"login"})

    def test_each_fresh_install_block_is_exact(self):
        good = [self.clone, "cd AIRA", "./aira setup"]
        for lines in (good[:2], [*good[:2], "./aira login"], [*good[:2], "./aira setup --no-open"],
                      [*good[:2], "./aira status"], [good[0].replace("v1.8.0", "vX.Y.Z"), *good[1:]],
                      ["git clone https://github.com/tolonglabs/aira.git", *good[1:]], [*good, "./aira update"]):
            block = "\n".join(("```sh", *lines, "```"))
            for name in ("readme", "guide"):
                with self.subTest(name=name, lines=lines), self.assertRaises(public_path.Fail):
                    self.check(**{name: block})

    def test_a_block_in_a_later_section_does_not_count(self):
        block = "\n".join(("```sh", self.clone, "cd AIRA", "./aira setup", "```"))
        with self.assertRaises(public_path.Fail):
            self.check(guide="Nothing.\n\n## Another Section\n\n" + block)

    def test_nothing_hides_the_first_block_a_reader_sees(self):
        good = "\n".join(("```sh", self.clone, "cd AIRA", "./aira setup", "```"))
        wrong = good.replace("./aira setup", "./aira status")
        for name, block in (("comment", f"<!--\n{good}\n-->\n{wrong}"), ("text", f"```text\n./aira x\n```\n{good}"),
                            ("tilde", f"~~~sh\n./aira status\n~~~\n{good}"), ("open", good[:-3])):
            with self.subTest(name=name), self.assertRaises(public_rules.Fail):
                self.check(readme=block)

    def both(self, block):
        for name in ("readme", "guide"):
            with self.subTest(name=name, block=block), self.assertRaises(public_rules.Fail):
                self.check(**{name: block})

    def test_a_comment_inside_the_block_is_part_of_what_a_reader_copies(self):
        self.both("\n".join(("```sh", self.clone, "cd AIRA <!-- enter the checkout -->", "./aira setup", "```")))

    def test_an_earlier_indented_block_is_never_skipped(self):
        good = "\n".join(("```sh", self.clone, "cd AIRA", "./aira setup", "```"))
        self.both(f"    git clone {public_path.GIT_URL}\n    cd AIRA\n    ./aira setup\n\n{good}")
        self.both(f"<pre>\ngit clone {public_path.GIT_URL}\n</pre>\n\n{good}")
        self.both(f"> ```sh\n> git clone {public_path.GIT_URL}\n> ```\n\n{good}")

    def test_the_launcher_is_found_anywhere_under_any_path(self):
        for text in ("Run `~/AIRA/aira login`.", "Run `$HOME/AIRA/aira login`.", "Run `python3 ./aira login`.",
                     "```sh\n~/AIRA/aira login\n```", "~~~sh\n./aira login\n~~~", "```text\naira login\n```",
                     "    aira login", "~~~\ngit clone https://github.com/TolongLabs/AIRA.git\n~~~"):
            # A later section of the README is as public as its quick start.
            readme_extra = f"## Operations\n\n{text}"
            with self.subTest(text=text), self.assertRaises(public_rules.Fail):
                self.check(after=readme_extra)

    def test_a_stray_mark_cannot_hide_a_later_command(self):
        for text in ("A stray ` mark.\n\nRun `aira login` now.", "Type `<!--` first, then `aira login`. -->"):
            with self.subTest(text=text), self.assertRaises(public_rules.Fail):
                self.check(after=text)

    def test_a_drawing_of_the_tree_is_not_a_command(self):
        self.check(after="## Layout\n\n```\n├── aira                 portable host CLI launcher\n```")

    def test_a_marking_that_no_reader_sees_exempts_nothing(self):
        judge = lambda commands: [argv[0] != "login" for argv in commands]  # noqa: E731
        guide, readme = self.documents()
        guide = guide.replace("**Not in v1.8.0:** `login`.", "<!-- **Not in v1.8.0:** `login`. -->\n`aira login`")
        with self.assertRaises(public_rules.Fail):
            public_rules.check_documents(guide, readme, "v1.8.0", public_path.GIT_URL, judge)

    def test_the_quick_start_has_no_exemption_and_no_unpinned_clone(self):
        for extra in ("Run `./aira login`.", "`git clone https://github.com/tolonglabs/aira.git`"):
            with self.subTest(extra=extra), self.assertRaises(public_path.Fail):
                self.check(extra=extra)


class ReleaseTests(unittest.TestCase):
    def test_digest_comparison(self):
        same = {"v1.8.0": "a", "v1.8": "a", "stable": "a"}
        self.assertIsNone(public_rules.compare_digests("v1.8.0", same))
        self.assertEqual(public_rules.compare_digests("v1.8.0", {**same, "stable": "b"}), "stable_is_stale")
        self.assertEqual(public_rules.compare_digests("v1.8.0", {**same, "v1.8": "b"}), "minor_tag_differs")
        self.assertEqual(public_rules.compare_digests("v1.8.0", {}), "no_published_digest")

    def test_previous_release_is_the_next_lower_version(self):
        tags = ["v1.8.0", "v1.10.0", "v1.7.1", "v1.7.0", "nightly"]
        self.assertEqual(public_rules.previous_release("v1.8.0", tags), "v1.7.1")
        self.assertEqual(public_rules.previous_release("v1.10.0", tags), "v1.8.0")
        self.assertIsNone(public_rules.previous_release("v1.7.0", tags))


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
