"""`aira start`: lead a first-time owner to a verified WhatsApp reply (docs/trd/guided-start.md).

It keeps no state. Every step is computed again from the installation, the runtime and Setup Progress, and each change
runs through the code of the command that owns it.
"""

from __future__ import annotations

import argparse
import dataclasses
import json
import os
import re
import shlex
import sys
import time
from datetime import datetime
from pathlib import Path

from . import EXIT_PREREQ, auto, compose, configure, install, login, prompt, whatsapp
from .result import (
    START_TITLES, CommandError, conflict_error, error_envelope, ok_envelope, operational_error,
)

COMMAND = "start"
STEPS = tuple(START_TITLES)
MILESTONES = ("model", "whatsapp", "chat")
REPLIES = ("none", "generated", "sent")
SETUP_PATH = "/owner-api/core/setup"
CONFIRM_PATH = "/owner-api/core/setup/confirm"
POLL_S = 2.0
IDLE_PAUSE_S = 600
UNSENT_HELP_S = 120
# A model apply can restart the core. Longer than that, it cannot be read.
UNREADABLE_S = 60
# The commands that a text of this module can name.
COMMANDS = re.compile(r"\baira (?:start|setup|doctor|dashboard|update(?: o(?:n|ff))?|"
                      r"login(?: --new)?|logs(?: --component \w+)?|"
                      r"whatsapp (?:prepare|remove|status)(?: --apply)?)\b")
NEXT = {
    "computer": "aira start", "install": "aira setup", "model": "System > Host Settings",
    "chat": "Chats > Requests", "reply": "aira start",
}
# The states of a way to WhatsApp that can receive. None: not read.
RECEIVES = (None, "ready", "hermes_attached")
MANUAL = "AIRA does not update itself."
HEALTH_PAGE = "System > Service Health"
# Any other state is repaired by preparing the runtime.
RUNTIME_NEXT = {
    "offline": "aira doctor",
    **dict.fromkeys(("hermes_attached", "unreported", "codeless", "installed", "linked_unapproved", "expired", "ended",
                     "ready"), HEALTH_PAGE),
}
NEW_CODE = "In System, Service Health: press New Code, then scan it with the phone that AIRA will use."
RUNTIME_SAYS = {
    "unreported": "In System, Service Health: press Check Again, then Show Code, and scan it with the phone that AIRA "
                  "will use.",
    "codeless": "In System, Service Health: press Show Code, then scan it with the phone that AIRA will use.",
    "installed": "In System, Service Health: scan the code with the phone that AIRA will use.",
    "linked_unapproved": "The phone is linked, and AIRA receives nothing yet. In System, Service Health: check the "
                         "number and press Confirm, or Cancel a wrong one.",
    "expired": "The pairing code expired. " + NEW_CODE,
    "ended": "The last linking attempt ended. " + NEW_CODE,
    "offline": "The phone is linked, but WhatsApp is not connected, so AIRA cannot receive now. Check that the bot "
               "phone is online. If this stays, run aira doctor.",
}
BEFORE_PLAN = {
    "stopped": "The WhatsApp runtime is stopped, so AIRA cannot receive.",
    "outdated": "The WhatsApp runtime runs an older AIRA image than the core, so AIRA cannot receive.",
}
# A time as the core's schema of its record reads it (src/config/standalone-setup.ts): seconds included, UTC.
AT = re.compile(r"\d{4}-\d\d-\d\dT([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d+)?Z", re.ASCII)


def runtime_state(detail: dict) -> str | None:
    """One word for what `aira whatsapp status` reports, or None when that says nothing about receiving."""
    if detail["stage"] == "absent":
        return "absent"
    if detail["stage"] != "installed":
        return "prepared"
    if detail["container"] != "running":
        return "stopped"
    core = detail["core"]["state"]
    if detail["imageCurrent"] is None or core == "unavailable":
        return None
    if not detail["imageCurrent"]:
        return "outdated"
    if core == "ready":
        online = detail["core"]["online"]
        return None if online is None else "ready" if online else "offline"
    if core in ("linked_unapproved", "expired"):
        return core
    if core in ("failed", "cancelled", "unlinked"):
        return "ended"
    return {"absent": "unreported", "prepared": "codeless"}.get(core, "installed")


def _unreadable():
    return operational_error("service_unavailable", "AIRA could not be read.", COMMAND,
                             "Run aira doctor, then aira start.", retryable=True)


def compute(snapshot: dict) -> dict:
    """{step, completed, next} from what was observed. A core that must be read and cannot is never a step."""
    installation, service, progress = snapshot["installation"], snapshot["service"], snapshot["progress"]
    if installation != "not_installed" and progress and progress["state"] == "complete":
        return {"step": "complete", "completed": list(STEPS),
                "next": "aira dashboard" if service == "running" else "aira doctor"}
    up = installation == "installed" and service == "running"
    done = {"computer": up or snapshot["computer"], "install": up}
    if up:
        if progress is None:
            raise _unreadable()
        done.update({name: progress["milestones"][name] for name in MILESTONES})
        # Until a reply exists, the owner has to reach AIRA.
        if progress["milestones"]["reply"] == "none" and snapshot["runtime"] not in RECEIVES:
            done["whatsapp"] = False
    elif snapshot["computer"] and installation == "installed" and service != "stopped":
        raise _unreadable()
    step = next((name for name in STEPS if not done.get(name)), "reply")
    upcoming = NEXT.get(step)
    if step == "whatsapp":
        upcoming = RUNTIME_NEXT.get(snapshot["runtime"], "aira whatsapp prepare --apply")
    elif step == "chat" and snapshot["runtime"] == "hermes_attached":
        upcoming = "Chats > Access"
    return {"step": step, "completed": [name for name in STEPS if done.get(name)], "next": upcoming}


def parse_progress(body) -> dict | None:
    """Setup Progress (docs/trd/site.md#setup-progress), or None for any answer that the contract does not allow."""
    if not isinstance(body, dict) or set(body) != {"schemaVersion", "state", "completedBy", "milestones", "next"}:
        return None
    milestones, state = body["milestones"], body["state"]
    if (type(body["schemaVersion"]) is not int or body["schemaVersion"] != 1 or state not in ("open", "complete")
            or not isinstance(milestones, dict) or set(milestones) != {*MILESTONES, "reply"}
            or not all(type(milestones[name]) is bool for name in MILESTONES) or milestones["reply"] not in REPLIES):
        return None
    if state == "complete":
        consistent = body["completedBy"] in ("owner", "existing") and body["next"] is None
    else:
        first = next((name for name in MILESTONES if not milestones[name]),
                     "reply" if milestones["reply"] == "none" else "confirm")
        consistent = body["completedBy"] is None and body["next"] == first
    return {"state": state, "milestones": dict(milestones)} if consistent else None


def _recorded_completion(home) -> dict | None:
    """The core's private record, for an installation that does not run. It only ever shows a finished setup."""
    try:
        record = json.loads(install.read_owned_text(home / "data" / "standalone" / "setup.json", 4096))
    except (CommandError, OSError, ValueError):
        return None
    if (not isinstance(record, dict) or set(record) != {"schemaVersion", "state", "completedBy", "at"}
            or type(record["schemaVersion"]) is not int or record["schemaVersion"] != 1 or record["state"] != "complete"
            or record["completedBy"] not in ("owner", "existing")
            or not isinstance(record["at"], str) or not AT.fullmatch(record["at"])):
        return None
    try:
        datetime.fromisoformat(record["at"][:10])
    except ValueError:
        return None
    return {"state": "complete"}


class _Pause(Exception):
    def __init__(self, upcoming=None):
        super().__init__(upcoming)
        self.upcoming = upcoming


class Guide:
    def __init__(self, args, op, open_dashboard, clock, wait):
        self.args, self.op, self.open_dashboard = args, op, open_dashboard
        self.clock = clock
        self.wait = wait
        self.home = self.report = self.blocked = self.view = self.progress = self.runtime = self.linked = None
        self.changing = False
        # The command that resumes must not select another installation than the one that was chosen.
        chosen = args.home or os.environ.get("AIRA_HOME")
        self.option = " --home " + shlex.quote(str(Path(chosen).expanduser().absolute())) if chosen else ""
        opted_out = "" if getattr(args, "auto_update", True) else " --no-auto-update"
        self.resume = "aira start" + opted_out + self.option
        self.proposed = None
        self.generated_since = None
        self.warnings = []
        self.folded = self.open = self.place = None

    def _hint(self, text):
        """A command that the owner is told to run selects the chosen installation too. No punctuation follows its
        path, so a copied command cannot take any with it."""
        if not self.option:
            return text
        # A command that already names its installation keeps it.
        return re.sub(f"({COMMANDS.pattern})[.,;]?(?!(?: o(?:n|ff))? --home)", lambda found: found[1] + self.option, text)

    # What is observed

    def observe(self) -> dict:
        if self.home is None:
            try:
                self.home, _ = install.resolve_home(self.args.home)
            except CommandError as err:
                if err.code != "path_unwritable":
                    raise
                self.view = {"step": "computer", "completed": []}
                raise dataclasses.replace(err, stage="preflight", exit_code=EXIT_PREREQ) from err
        manifest = install.read_manifest(self.home)
        # Refused before anything is asked: another kind of installation has other credentials.
        if install.looks_like_install(self.home) and install._mode(self.home, manifest) != "standalone":
            raise conflict_error("standalone_required", "This is not a standalone installation.", stage=COMMAND,
                                 recovery="aira start guides standalone installations only.")
        if manifest and self._foreign(self.home, manifest):
            raise whatsapp._foreign_core(self.home, manifest)
        # Strict: the owner credential goes only to a core that lists exactly this installation's file.
        report = self.report = install.observe(self.home, manifest, strict=True)
        installation, service = report["state"]["installation"], report["state"]["service"]
        up = installation == "installed" and service == "running"
        progress = None
        if up:
            status, body, kind = self._owner_request("GET", SETUP_PATH)
            progress = parse_progress(body) if kind == "ok" and status == 200 else None
        elif installation != "not_installed":
            progress = _recorded_completion(self.home)
        if progress and progress.get("milestones", {}).get("reply", "generated") != "generated":
            self.generated_since = None
        self.progress, self.blocked, self.runtime = progress, None, None
        if not up and not (progress and installation != "not_installed"):
            try:
                install.refuse_foreign_target(self.home)
                install.preflight(self.home)
            except CommandError as err:
                self.blocked = dataclasses.replace(err, stage="preflight", exit_code=EXIT_PREREQ)
            if not self.blocked and (error := self._unpublished()):
                raise error
        snapshot = {"computer": self.blocked is None, "installation": installation, "service": service,
                    "progress": progress, "runtime": None}
        view = compute(snapshot)
        step = view["step"]
        # Also for an earlier step: only the runtime tells whether WhatsApp may count as done.
        if step in ("whatsapp", "chat") or up and progress["milestones"]["reply"] == "none" and (
                step == "reply" or progress["milestones"]["whatsapp"]):
            self.runtime = snapshot["runtime"] = self._runtime(manifest)
            view = compute(snapshot)
        view["next"] = self._hint(view["next"])
        self.view = view
        return view

    @staticmethod
    def _foreign(home, manifest):
        """Whether the project of this installation runs another directory's file. Unknown is not foreign: the strict
        observation then sends nothing."""
        try:
            return whatsapp._own_core(home, manifest) is False
        except CommandError:
            return False

    def _unpublished(self):
        """The error for a container that runs without a published port, which only a new container repairs. Only a
        successful inspection shows that."""
        project, container = self.report.get("project"), self.report.get("containerId")
        if not project or not container or self.report["state"]["service"] == "running":
            return None
        try:
            live = compose.live_bindings(container)
        except compose.RunError as exc:
            raise _unreadable() from exc
        if live is None or set(live) == {9881, 9890}:
            return None
        return conflict_error("repair_required", "AIRA's container runs without its published ports.", stage=COMMAND,
                              recovery=install.recreate_recovery(self.home, project))

    def _runtime(self, manifest):
        try:
            if whatsapp._hermes_route(self.home, self.report):
                return "hermes_attached"
            _, detail = whatsapp._status(self.home, manifest)
        except (compose.RunError, OSError) as exc:
            raise _unreadable() from exc
        state = runtime_state(detail)
        if state is None:
            raise _unreadable()
        return state

    def _require_same_core(self):
        """Before the owner credential is sent or shown: the core that was observed is still the one behind its port."""
        report = self.report
        try:
            manifest = install.read_manifest(self.home)
            same = manifest == report["manifest"] and install.same_core(
                self.home, manifest, report["project"], report["containerId"], report["bindings"])
        except (CommandError, compose.RunError, OSError, ValueError) as exc:
            raise _unreadable() from exc
        if not same:
            raise _unreadable()

    def _owner_request(self, method, path, body=None):
        """One authenticated request to the core that was observed."""
        report = self.report
        self._require_same_core()
        try:
            selection = {"base": install.url_for(report["bindings"][9890]),
                         "token": install.read_owner_token(self.home / "data" / "standalone" / "owner.token")}
            return configure.api_request(selection, method, path, body)
        except (CommandError, compose.RunError, OSError, ValueError) as exc:
            raise _unreadable() from exc

    # The run

    def run(self) -> dict:
        interactive = not (self.args.json or self.args.non_interactive) and sys.stdin.isatty() and sys.stdout.isatty()
        try:
            if not interactive:
                view = self.observe()
                if view["step"] == "computer":
                    raise self.blocked
                return self._result(False, view["next"])
            with prompt.stop_signals():
                return self._guide()
        except _Pause as pause:
            return self._result(True, self._hint(pause.upcoming) if pause.upcoming else self.resume)
        except (KeyboardInterrupt, prompt.Stopped):
            # A change in progress follows the rules of its own command.
            if self.changing or not interactive:
                raise
            prompt.release_lost_terminal()
            prompt.say()
            return self._result(True, self.resume)
        except CommandError as err:
            err = dataclasses.replace(err, recovery=self._hint(err.recovery))
            result = error_envelope(COMMAND, self.op, err, *self._observed())
            if self.view and err.code != "service_unavailable":
                result["start"] = self._start(False, self.resume)
            return result
        finally:
            if interactive:
                # The report that follows must not fail on a terminal that closed meanwhile.
                prompt.release_lost_terminal()

    def _observed(self):
        report = self.report or {}
        return (report.get("state"), report.get("checks"),
                [self._hint(warning) for warning in [*self.warnings, *report.get("warnings", [])]],
                report.get("dashboard"))

    def _start(self, paused, upcoming):
        view = self.view or {"step": "computer", "completed": []}
        return {"step": view["step"], "completed": view["completed"], "paused": paused, "next": upcoming}

    def _result(self, paused, upcoming):
        result = ok_envelope(COMMAND, self.op, *self._observed())
        result["start"] = self._start(paused, upcoming)
        return result

    def _guide(self) -> dict:
        while True:
            view = self.observe()
            step = view["step"]
            if step == "computer":
                raise self.blocked
            self._fold(view)
            if step == "complete":
                return self._result(False, view["next"])
            self._head(step)
            failed = getattr(self, "_" + step)()
            if failed:
                return failed

    # The thread of steps

    def _fold(self, view):
        """Each finished step becomes one line that says what was chosen. Only the styled form prints it."""
        if self.folded is None:
            self.folded = set()
            if "install" not in view["completed"]:
                prompt.banner("Guided setup")
        for name in view["completed"]:
            if name not in self.folded:
                prompt.close_step(self.place if name == self.open else None, START_TITLES[name], self._chosen(name))
                self.folded.add(name)
                if name == self.open:
                    self.open = self.place = None

    def _chosen(self, name):
        bindings = self.report.get("bindings") or {}
        attached = self.runtime == "hermes_attached"
        return {
            "computer": "ready",
            "install": f"dashboard on port {bindings[9890][1]}" if 9890 in bindings else "installed",
            "model": "applied in the dashboard",
            "whatsapp": "attached Hermes profile" if attached else "phone linked",
            "chat": "one chat approved", "reply": "it arrived",
        }[name]

    def _head(self, step):
        """The head of the current step. A step that goes on keeps its head in the styled form."""
        if self.open == step and self.place:
            return
        self.folded.discard(step)
        titles = [START_TITLES[name] for name in STEPS]
        self.place = prompt.open_step(titles, [START_TITLES[name] for name in self.view["completed"]],
                                      START_TITLES[step])
        self.open = step

    # Consent and waiting

    def _consent(self, question, plan, confirm, verb):
        """The plan and the choice that changes the computer. Returns what `plan` returned for the plan shown."""
        while True:
            if prompt.choose(question, ["Show the Plan", "Pause"]) != 0:
                raise _Pause()
            shown = plan()
            if prompt.choose(confirm, ["Go Back", verb], back=True) == 1:
                return shown

    def _wait(self, until=None) -> bool:
        """Read every two seconds until something changes (True), or until a successful reading at or after `until` of
        the clock finds no change (False)."""
        seen = self._signature()
        fd = sys.stdin.fileno()
        with prompt.keys_mode(fd), prompt.waiting("Waiting. Press Esc to pause."):
            last, failing = self.clock(), None
            while True:
                if self.wait(POLL_S) == "esc":
                    raise _Pause()
                try:
                    step = self.observe()["step"]
                    down = step in ("computer", "install")
                except CommandError as err:
                    if not err.retryable:
                        raise
                    down, error = True, err
                else:
                    error = None
                    if not down and self._signature() != seen:
                        return True
                if not down:
                    failing = None
                else:
                    failing = self.clock() if failing is None else failing
                    if self.clock() - failing >= UNREADABLE_S:
                        if error:
                            raise error
                        return True
                if until is not None and not down and self.clock() >= until:
                    return False
                if self.clock() - last >= IDLE_PAUSE_S:
                    prompt.say("No change for ten minutes.")
                    raise _Pause()

    def _signature(self):
        progress = self.progress or {}
        return progress.get("state"), tuple(sorted(progress.get("milestones", {}).items())), self.runtime

    def _asked(self):
        """What a question is about: this installation, at this step."""
        manifest = self.report.get("manifest")
        return manifest and manifest.installId, self.view["step"]

    def _still(self, asked):
        """An answer can have taken long: observe again, and drop it when the installation or its step changed."""
        self.observe()
        if self._asked() == asked:
            return True
        prompt.say("AIRA changed while you decided, so nothing was done.")
        return False

    def _link(self):
        """The sign-in link of `aira login`, once per installation. The browser gets the dashboard's address without a
        token."""
        manifest = self.report["manifest"]
        if self.linked == manifest.installId:
            prompt.say("The dashboard is at this address:")
            prompt.copy(f"  {self.report['dashboard']['url']}")
            if os.environ.get("SSH_CONNECTION"):
                prompt.say(self._hint("Keep the SSH tunnel open. To see its command again, run aira login."))
            return
        self._require_same_core()
        lines, _ = login.owner_link(self.home, manifest, self.report)
        # The token is read from a file: still the same installation after that.
        self._require_same_core()
        prompt.say()
        for line in lines:
            # An address or a command is copied as a whole; prose wraps.
            if line.lstrip().startswith(("http://", "https://", "ssh ")):
                prompt.copy(line)
            else:
                prompt.say(self._hint(line.lstrip()), line[:len(line) - len(line.lstrip())])
        opened = {"state": self.report["state"], "dashboard": self.report["dashboard"], "warnings": []}
        if self.open_dashboard(self.args, opened):
            prompt.say("The dashboard was opened in a browser on the desktop that this terminal belongs to. If you see "
                       "no new page, open this address yourself:")
            prompt.copy(f"  {opened['dashboard']['url']}")
        for warning in opened["warnings"]:
            prompt.say(warning)
        prompt.say()
        self.linked = manifest.installId

    # The steps

    def _updates(self, manifest):
        """The sentence of a plan about updates. Starting asks no question about them."""
        if manifest and manifest.stage == "installed":
            on = auto.updating(self.home)
        else:
            on = self.args.auto_update and auto.possible()
        return self._hint(auto.sentence() if on else MANUAL + " Run aira update when you want a new release.")

    def _install_plan(self):
        """Show the plan and return it: what was shown is what the setup applies."""
        manifest = install.read_manifest(self.home)
        live = self.report["state"]["service"] != "stopped" and self.report.get("bindings")
        image, site, core = install.plan_values(self.home, manifest, self.args.image, live,
                                                *(self.proposed or (self.args.site_port, self.args.core_port)))
        prompt.show_plan([
            ("Directory", str(self.home)),
            ("Image", image[:19] if manifest and manifest.stage == "installed" else image),
            ("Ports", f"dashboard {site}, gateway {core}, on this computer only"),
            ("Disk", f"at least {install.MIN_DISK_BYTES // 1024 ** 3} GiB free"),
        ], (self._updates(manifest),))
        # Under the lock only a successful listing answers: its failure ends the setup with its own error.
        return install.Reviewed(self.home, manifest.installId if manifest else None, image, site, core,
                                lambda home, current: whatsapp._own_core(home, current) is False, self.proposed)

    def _install(self):
        missing = self.report["state"]["installation"] == "not_installed"
        prompt.say("AIRA is not installed yet." if missing else "AIRA is not running. Its installation can resume.")
        prompt.say("Next, AIRA shows what it would put on this computer. Nothing changes until you choose Install.")
        reviewed = self._consent("Show the installation plan?", self._install_plan, "Install AIRA now?", "Install")
        with prompt.default_signals():
            self.changing = True
            try:
                with prompt.task("Installing AIRA", "AIRA is installed and running.") as work:
                    result, _ = install.run_setup(
                        argparse.Namespace(**{**vars(self.args), "home": str(reviewed.home)}), reviewed)
                    work.failed = result["outcome"] != "ok"
            except install.PlanChanged as changed:
                result, self.proposed = None, changed.ports
            self.changing = False
        if result is None:
            prompt.say("The plan changed while you decided, so AIRA did not start. Review the new plan.")
            return
        if result["outcome"] != "ok":
            manifest = install.read_manifest(self.home)
            # Another kind of installation has other credentials: it is not observed.
            if manifest and manifest.mode == "standalone":
                self.report = install.observe(self.home, manifest, strict=True)
                try:
                    if error := self._unpublished():
                        result["error"]["recovery"] = error.recovery
                except CommandError:
                    pass  # Without an answer the setup's own error stands.
            result["command"] = COMMAND
            result["error"]["recovery"] = self._hint(result["error"]["recovery"])
            result["start"] = self._start(False, self.resume)
            return result
        self.warnings.extend(w for w in result["warnings"] if "launcher" in w)
        if not prompt.styled():
            prompt.say("AIRA is installed and running.")
        for warning in result["warnings"]:
            if warning.startswith((auto.SENTENCE, auto.STAYS_MANUAL)):
                prompt.say(self._hint(warning))

    def _model(self):
        prompt.say("AIRA needs a model to write replies. Recommended: Anthropic. The other choice is a service with "
                   "an OpenAI-compatible address.")
        prompt.say("With either one, your messages go to that provider, and the provider bills them. Set a spend "
                   "limit with the provider, on the provider's own site.")
        asked = self._asked()
        if prompt.choose("Open the model page?", ["Open the Model Page", "Pause"]) != 0:
            raise _Pause()
        if not self._still(asked):
            return
        self._link()
        prompt.say("In System, Host Settings: enter the model ID, for an OpenAI-compatible service the API endpoint, "
                   "then the key. Enter the token prices too: without them, a call with no reported cost counts as "
                   "free under the monthly cap. Then save and apply.")
        self._wait()

    def _whatsapp(self):
        if self.runtime == "hermes_attached":
            prompt.say("A Hermes profile is attached but not connected, so AIRA prepares no WhatsApp runtime. In "
                       "System, Service Health, under Hermes Route, run the commands shown there on this computer. "
                       "They begin with aira attach-hermes.")
            raise _Pause(HEALTH_PAGE)
        manifest = install.read_manifest(self.home)
        if not whatsapp.plan(self.args, self.home, manifest)["unchanged"]:
            def plan():
                current = install.read_manifest(self.home)
                planned = whatsapp.plan(self.args, self.home, current)
                detail = whatsapp._detail(self.home, current, planned, False)
                prompt.show_plan(whatsapp.plan_rows(detail),
                                 (self._hint(auto.sentence()) if auto.updating(self.home) else MANUAL,))
                return detail, planned["identity"]

            prompt.say(BEFORE_PLAN.get(self.runtime, "AIRA needs its WhatsApp runtime before you can link a phone."))
            prompt.say("Next, AIRA shows what it would download and start on this computer. Nothing changes until you "
                       "choose Prepare.")
            detail, identity = self._consent("Show the WhatsApp runtime plan?", plan,
                                             "Prepare and start the WhatsApp runtime?", "Prepare")
            with prompt.default_signals():
                self.changing = True
                with prompt.task("Preparing the WhatsApp runtime", "The WhatsApp runtime is running."):
                    whatsapp.apply_reviewed(self.args, self.home, detail, identity)
                self.changing = False
            if self.observe()["step"] != "whatsapp":
                return
        self._link()
        if said := RUNTIME_SAYS.get(self.runtime):
            prompt.say(self._hint(said))
        self._wait()

    def _chat(self):
        self._link()
        prompt.say("Send a private message to AIRA from another phone. AIRA stays silent on this first message.")
        if self.runtime == "hermes_attached":
            prompt.say("Then open the new chat under Chats and go to its Access tab. Choose its character and press "
                       "Turn replies on.")
        else:
            prompt.say("Then approve the request under Chats, Requests. Approving sends nothing.")
        self._wait()

    def _no_reply_help(self):
        prompt.say("To find the cause, run:")
        prompt.copy("  " + self._hint("aira doctor"))
        prompt.copy("  " + self._hint("aira logs --component gateway"))

    def _reply(self):
        reply = self.progress["milestones"]["reply"]
        if reply == "none":
            prompt.say("Send a new message to AIRA from the other phone.")
            # An approval ignores what arrives within its first seconds (docs/trd/access-requests.md#activation).
            prompt.say("A message sent right after the approval is ignored. If no reply comes within a minute, send "
                       "one more.")
            self._wait()
            return
        if reply == "generated":
            if self.generated_since is None:
                self.generated_since = self.clock()
                prompt.say("A reply was generated. WhatsApp has not confirmed it yet.")
            deadline = self.generated_since + UNSENT_HELP_S
            if self.clock() < deadline and self._wait(until=deadline):
                return
            prompt.say("WhatsApp still has not confirmed the reply.")
            self._no_reply_help()
        else:
            prompt.say("A reply was generated, and WhatsApp accepted it.")
        asked = self._asked()
        answer = prompt.choose("Did the reply arrive on the phone?", ["No Reply Arrived", "The Reply Arrived"])
        if answer is None:
            raise _Pause()
        if answer == 0:
            self._no_reply_help()
            raise _Pause("aira doctor")
        if not self._still(asked):
            return
        status, body, kind = self._owner_request("POST", CONFIRM_PATH, {})
        # 409: a milestone is no longer done. The next read shows which.
        if status != 409 and (kind != "ok" or status != 200 or (parse_progress(body) or {}).get("state") != "complete"):
            raise _unreadable()


def run_start(args, op, open_dashboard, *, clock=None, wait=None) -> dict:
    """`open_dashboard` is the browser rule of `aira setup`. Tests inject the clock and the wait for a key."""
    wait = wait or (lambda seconds: prompt.read_key(sys.stdin.fileno(), seconds))
    return Guide(args, op, open_dashboard, clock or time.monotonic, wait).run()
