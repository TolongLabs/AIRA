"""The styled form of `aira start` (docs/trd/guided-start.md#styled-form), read from an emulated screen."""
import fcntl
import io
import os
import signal
import struct
import sys
import termios
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))

import test_start  # noqa: E402
from terminal_screen import Screen  # noqa: E402
from test_start import CTRL_C, DOWN, ENTER, ESC, TOKEN, progress  # noqa: E402

from deploy.cli import agents_cli, prompt  # noqa: E402
from deploy.cli.result import CommandError, ok_envelope, render_human  # noqa: E402
from deploy.cli.result import progress as progress_line  # noqa: E402

COLUMNS, LINES = 80, 50


class StyledTests(test_start.Base):
    def begin(self, *flags, columns=COLUMNS, lines=LINES, **env):
        run = self.start(*flags, **{"LANG": "C.UTF-8", "TERM": "xterm-256color", **env})
        # The child imports for longer than this takes, and it asks for the size only when it draws.
        fcntl.ioctl(run.slave, termios.TIOCSWINSZ, struct.pack("HHHH", lines, columns, 0, 0))
        run.size = (columns, lines)
        return run

    def screen(self, run):
        return Screen(*run.size).feed(run.raw.decode()).text

    def check_output(self, text):
        """The lines of a moving line are no lines of the screen, so only the privacy rules hold here."""
        for secret in test_start.PRIVATE:
            self.assertNotIn(secret, text)
        self.assertNotIn("Traceback", text)

    def test_the_whole_way_leaves_one_line_per_finished_step(self):
        run = self.begin()
        run.ask("Show the installation plan?", ENTER)
        run.expect("╭ Plan")
        run.ask("Install AIRA now?", DOWN, ENTER)
        run.ask("Open the model page?", ENTER)
        run.expect("#token=" + TOKEN)
        run.waiting()
        self.core.progress = progress(True)
        run.ask("Show the WhatsApp runtime plan?", ENTER)
        run.ask("Prepare and start the WhatsApp runtime?", DOWN, ENTER)
        run.waiting()
        self.core.progress = progress(True, True)
        run.expect("stays silent")
        run.waiting()
        self.core.progress = progress(True, True, True)
        run.expect("Send a new message")
        run.waiting()
        self.core.progress = progress(True, True, True, "sent")
        run.ask("Did the reply arrive", DOWN, ENTER)
        run.expect("Setup is finished.")
        self.assertEqual(run.finish(), 0, run.text)
        shown = self.screen(run)
        port = self.core.ports[0]
        self.assertEqual([line for line in shown.splitlines() if line.startswith("✓")], [
            "✓  Check Computer  ready", f"✓  Install AIRA  dashboard on port {port}",
            "✓  Choose a Model  applied in the dashboard", "✓  Link WhatsApp  phone linked",
            "✓  Approve a Chat  one chat approved", "✓  Check the Reply  it arrived", "✓  Setup is finished."])
        # A finished step takes its sign-in link, plan and questions with it.
        for gone in (TOKEN, "Plan", "Enter chooses", "Waiting", "◆", "◐"):
            self.assertNotIn(gone, shown)

    def test_a_step_shows_its_place_by_words_and_signs(self):
        self.installed(model=True)
        run = self.begin()
        run.ask("Show the WhatsApp runtime plan?", ESC)
        self.assertEqual(run.finish(), 0, run.text)
        shown = self.screen(run)
        self.assertIn("◆  Link WhatsApp  step 4 of 6  ✓ ✓ ✓ ◆ ○ ○", shown)
        self.assertIn("Nothing\n│  changes until you choose Prepare.", shown)
        self.assertIn("└  Paused at: Link WhatsApp", shown)
        self.assertIn("   Resume with: aira start", shown)
        # The banner belongs to a computer without AIRA.
        self.assertNotIn(prompt.BANNER[0], shown)

    def test_the_banner_opens_the_first_run(self):
        run = self.begin()
        run.ask("Show the installation plan?", ESC)
        self.assertEqual(run.finish(), 0, run.text)
        self.assertIn(prompt.BANNER[0], self.screen(run))

    def test_a_copied_line_has_no_rail_beside_it(self):
        self.installed()
        run = self.begin(SSH_CONNECTION="198.51.100.7 52344 100.64.0.10 22")
        run.ask("Open the model page?", ENTER)
        run.waiting()
        run.send(CTRL_C)
        self.assertEqual(run.finish(), 0, run.text)
        lines = self.screen(run).replace("\n", "\0").split("\0")
        self.assertTrue(any(line.startswith("ssh -N") for line in lines), lines)
        self.assertTrue(any(line.startswith("http://127.0.0.1:") and "#token=" in line for line in lines), lines)

    def test_a_failed_installation_ends_its_line_as_stopped(self):
        self.fake(upFails=True)
        run = self.begin()
        run.ask("Show the installation plan?", ENTER)
        run.ask("Install AIRA now?", DOWN, ENTER)
        self.assertNotEqual(run.finish(), 0)
        shown = self.screen(run)
        self.assertIn("▲  Not finished: ", shown)
        self.assertIn("✖  error [", shown)
        self.assertNotIn("AIRA is installed and running.", shown)

    def test_a_low_window_keeps_what_has_left_the_screen(self):
        self.installed()
        run = self.begin(lines=12)
        run.ask("Open the model page?", ENTER)
        run.waiting()
        self.core.progress = progress(True)
        run.ask("Show the WhatsApp runtime plan?", ESC)
        self.assertEqual(run.finish(), 0, run.text)
        shown = self.screen(run)
        for kept in ("✓  Install AIRA", "◆  Choose a Model", "✓  Choose a Model", "◆  Link WhatsApp"):
            self.assertEqual(shown.count(kept), 1, kept)

    def test_a_signal_restores_the_terminal_and_its_line(self):
        self.installed(model=True, whatsapp=True)
        for number in (signal.SIGTERM, signal.SIGHUP):
            run = self.begin()
            run.waiting()
            run.process.send_signal(number)
            self.assertEqual(run.finish(), 0, run.text)
            self.assertIn("└  Paused at: Approve a Chat", self.screen(run))
            self.assertNotIn("Waiting", self.screen(run))

    def test_every_doubt_gives_the_plain_form(self):
        self.installed()
        for env in ({"NO_COLOR": "1"}, {"AIRA_PLAIN": "1"}, {"TERM": "dumb"}, {"TERM": "linux"}, {"LANG": "C"},
                    {"LC_ALL": "en_US.ISO-8859-1"}, {"columns": 59}):
            with self.subTest(env):
                run = self.begin(**env)
                run.ask("Open the model page?", ESC)
                self.assertEqual(run.finish(), 0, run.text)
                self.assertIn("Step 3 of 6: Choose a Model", run.text)
                self.assertIn("> Open the Model Page", run.text)
                self.assertNotRegex(run.raw.decode(), r"\x1b\[[0-9;]*m|[│◆○●✓]")

    def command(self, *argv, **env):
        run = test_start.Terminal(self, ["--home", str(self.home), *argv], {
            **self.env, "LANG": "C.UTF-8", "TERM": "xterm-256color", **env})
        fcntl.ioctl(run.slave, termios.TIOCSWINSZ, struct.pack("HHHH", LINES, COLUMNS, 0, 0))
        run.size = (COLUMNS, LINES)
        return run

    def test_a_single_preparation_asks_in_the_same_form(self):
        self.installed(model=True)
        for keys, applied in (((ENTER,), 0), ((ESC,), 0), ((DOWN, ENTER), 1)):
            run = self.command("whatsapp", "prepare", "--apply")
            run.expect("╭ Plan")
            run.ask("Prepare and start the WhatsApp runtime?", *keys)
            run.expect("└")
            self.assertEqual(run.finish() == 0, bool(applied), run.text)
            self.assertEqual(sum("apply" in call for call in self.calls()), applied)
            shown = self.screen(run)
            self.assertIn("✓  The WhatsApp runtime is running." if applied else "✖  error [whatsapp_declined]", shown)
            self.assertNotIn("{", shown)

    def test_a_signal_at_a_single_question_restores_the_terminal(self):
        self.installed(model=True)
        run = self.command("whatsapp", "prepare", "--apply")
        run.ask("Prepare and start the WhatsApp runtime?")
        run.process.send_signal(signal.SIGTERM)
        self.assertNotEqual(run.finish(), 0)
        self.assertIn("operation_interrupted", run.text)
        self.assertEqual(self.changes(), [])

    def test_a_single_setup_reports_in_the_same_form(self):
        run = self.command("setup", "--no-open")
        self.assertEqual(run.finish(), 0, run.text)
        shown = self.screen(run)
        self.assertIn("✓  AIRA is installed and running.", shown)
        self.assertIn("╭ State", shown)
        self.assertIn(f"\nhttp://127.0.0.1:{self.core.ports[0]}/overview\n", shown)

    def test_the_opened_page_is_said_with_its_address(self):
        self.installed()
        opener = self.root / "bin" / "xdg-open"
        opener.parent.mkdir()
        opener.write_text("#!/bin/sh\n")
        opener.chmod(0o700)
        run = self.begin(DISPLAY=":0", PATH=f"{opener.parent}:{os.environ.get('PATH', '')}")
        run.ask("Open the model page?", ENTER)
        run.waiting()
        run.send(ESC)
        self.assertEqual(run.finish(), 0, run.text)
        shown = self.screen(run)
        self.assertIn("The dashboard was opened in a browser", shown)
        self.assertIn(f"\nhttp://127.0.0.1:{self.core.ports[0]}/overview\n", shown)

    def test_json_on_a_terminal_is_never_styled(self):
        self.installed()
        for argv in (("start", "--json"), ("setup", "--no-open", "--js")):
            run = self.command(*argv)
            self.assertEqual(run.finish(), 0, run.text)
            self.assertTrue(run.text.startswith("{"), run.text)


class AgentsTests(unittest.TestCase):
    """`aira agents setup` needs a gateway, so here only its questions and its plan are drawn."""

    def setUp(self):
        self.out = io.StringIO()
        for target, value in ((prompt, {"styled": lambda: True, "_size": lambda: os.terminal_size((80, 40))}),
                              (sys, {"stdout": self.out})):
            patched = patch.multiple(target, **value)
            patched.start()
            self.addCleanup(patched.stop)
        self.host = SimpleNamespace(interactive=lambda: True)

    def test_the_address_and_the_consent_are_chosen_from_a_list(self):
        args = SimpleNamespace(address=None, yes=False)
        for picked, address in ((0, "funnel"), (1, "own")):
            with patch.object(prompt, "choose", return_value=picked):
                self.assertEqual(agents_cli._choose(args, self.host), address)
        for picked in (None, 0):
            with patch.object(prompt, "choose", return_value=picked), self.assertRaises(CommandError):
                agents_cli._confirm(args, self.host, "Create this?", "agents_declined", "Create")
        with patch.object(prompt, "choose", return_value=1):
            agents_cli._confirm(args, self.host, "Create this?", "agents_declined", "Create")

    def test_the_plan_says_every_fact(self):
        plan = {"providerAccount": "none", "publicUrl": "https://aira.example", "readsInTransit": "Whoever",
                "project": "p", "containers": ["forward"], "publishedPorts": [], "configChanges": ["agents.enabled"],
                "adapter": "install agents adapter", "coreRestarts": 1, "warning": agents_cli.SIGN_OUT}
        agents_cli._show_plan(self.host, plan, "My own HTTPS address")
        shown = Screen(80, 40).feed(self.out.getvalue().replace("\n", "\r\n")).text
        for value in ("https://aira.example", "Whoever", "forward", "agents.enabled", "install agents adapter",
                      agents_cli.SIGN_OUT, "Plan: My own HTTPS address"):
            self.assertIn(value, shown)


    def test_the_report_keeps_every_status_and_whole_commands(self):
        envelope = ok_envelope("agents", "op", {}, [{"name": "core", "ok": True}, {"name": "backup", "status": "warn"},
                                                    {"name": "names_free", "ok": False, "reason": "taken"}],
                               [agents_cli.PHOTOS_ACTIVE])
        envelope["agents"] = {"publicUrl": None}
        render_human(envelope)
        shown = Screen(80, 60).feed(self.out.getvalue().replace("\n", "\r\n")).text
        for value in ("✓  Check pass: core", "▲  Check warn: backup", "▲  Check fail: names free (taken)",
                      "Public url  not reported", "aira attach-web-photos --disable --apply --yes"):
            self.assertIn(value, shown)

    def test_a_terminal_that_is_gone_ends_no_work(self):
        with patch.object(prompt, "_put", side_effect=prompt.Stopped), patch.object(sys, "stdout", self.out):
            with prompt.task("Working", "Done."):
                self.assertTrue(prompt.progressed("Still working"))
            self.assertTrue(prompt.progressed("Working on"))

    def test_a_command_with_a_value_and_a_home_stays_whole(self):
        command = "aira logs --component gateway --home '/srv/a home with spaces/aira'"
        self.assertIn(command, prompt.wrap(f"To find the cause, look at the log of the gateway with {command} first."))

    def test_progress_survives_a_closed_error_stream(self):
        with patch.object(prompt, "styled", return_value=False), \
             patch.object(sys, "stderr", SimpleNamespace(write=unittest.mock.Mock(side_effect=OSError))):
            progress_line("Working")

    def test_rows_count_what_the_terminal_shows(self):
        self.assertEqual([prompt._cells(text) for text in ("abc", "e\u0301", "\u6f22")], [3, 1, 2])


class PlainRuleTests(unittest.TestCase):
    def test_a_pipe_is_never_styled(self):
        with patch.dict(os.environ, {"LANG": "C.UTF-8", "TERM": "xterm"}):
            self.assertFalse(prompt.styled())


if __name__ == "__main__":
    unittest.main()
