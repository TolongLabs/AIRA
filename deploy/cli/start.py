"""`aira start`: lead a first-time owner to a verified WhatsApp reply (docs/trd/guided-start.md).

It keeps no state. Every step is computed again from the installation, the runtime and Setup Progress, and each change
runs through the code of the command that owns it.
"""

from __future__ import annotations

import dataclasses
import json
import sys
import time

from . import EXIT_PREREQ, compose, configure, install, login, prompt, whatsapp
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
NEXT = {
    "computer": "aira start", "install": "aira setup", "model": "System > Host Settings",
    "chat": "Chats > Requests", "reply": "aira start",
}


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
    elif snapshot["computer"] and installation == "installed" and service != "stopped":
        raise _unreadable()
    step = next((name for name in STEPS if not done.get(name)), "reply")
    upcoming = NEXT.get(step)
    if step == "whatsapp":
        upcoming = {"hermes_attached": "aira attach-hermes", "installed": "System > Service Health"}.get(
            snapshot["runtime"], "aira whatsapp prepare --apply")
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
            or record["schemaVersion"] != 1 or record["state"] != "complete"
            or record["completedBy"] not in ("owner", "existing")):
        return None
    return {"state": "complete"}


def _owner_request(home, method, path, body=None):
    try:
        selection = configure.selected_api(str(home), need_running=True)
        status, answer, kind = configure.api_request(selection, method, path, body)
    except (CommandError, compose.RunError, OSError, ValueError) as exc:
        raise _unreadable() from exc
    return status, answer, kind


class _Pause(Exception):
    def __init__(self, upcoming="aira start"):
        super().__init__(upcoming)
        self.upcoming = upcoming


class Guide:
    def __init__(self, args, op, open_dashboard, clock, wait):
        self.args, self.op, self.open_dashboard = args, op, open_dashboard
        self.clock = clock
        self.wait = wait
        self.home = self.report = self.blocked = self.view = self.progress = None
        self.changing = self.linked = False
        self.generated_since = None
        self.warnings = []

    # What is observed

    def observe(self, with_runtime=True) -> dict:
        if self.home is None:
            self.home, _ = install.resolve_home(self.args.home)
        manifest = install.read_manifest(self.home)
        report = self.report = install.observe(self.home, manifest)
        installation, service = report["state"]["installation"], report["state"]["service"]
        if (manifest and manifest.mode != "standalone") or (
                installation != "not_installed" and report.get("mode") != "standalone"):
            raise conflict_error("standalone_required", "This is not a standalone installation.", stage=COMMAND,
                                 recovery="aira start guides standalone installations only.")
        up = installation == "installed" and service == "running"
        progress = None
        if up:
            status, body, kind = _owner_request(self.home, "GET", SETUP_PATH)
            progress = parse_progress(body) if kind == "ok" and status == 200 else None
        elif installation != "not_installed":
            progress = _recorded_completion(self.home)
        self.progress, self.blocked = progress, None
        if not up and not (progress and installation != "not_installed"):
            try:
                install.refuse_foreign_target(self.home)
                install.preflight(self.home)
            except CommandError as err:
                self.blocked = dataclasses.replace(err, stage="preflight", exit_code=EXIT_PREREQ)
        snapshot = {"computer": self.blocked is None, "installation": installation, "service": service,
                    "progress": progress, "runtime": None}
        view = compute(snapshot)
        if with_runtime and view["step"] == "whatsapp":
            snapshot["runtime"] = self._runtime(manifest)
            view = compute(snapshot)
        self.view = view
        return view

    def _runtime(self, manifest):
        if whatsapp._hermes_route(self.home, self.report):
            return "hermes_attached"
        try:
            _, detail = whatsapp._status(self.home, manifest)
        except (CommandError, compose.RunError, OSError):
            # The plan of the preparation names the fault.
            return None
        if detail["stage"] == "installed" and detail["container"] == "running":
            return "installed"
        return "absent" if detail["stage"] == "absent" else "prepared"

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
            return self._result(True, pause.upcoming)
        except (KeyboardInterrupt, prompt.Stopped):
            # A change in progress follows the rules of its own command.
            if self.changing or not interactive:
                raise
            prompt.say()
            return self._result(True, "aira start")
        except CommandError as err:
            result = error_envelope(COMMAND, self.op, err, *self._observed())
            if self.view and err.code != "service_unavailable":
                result["start"] = self._start(False, "aira start")
            return result

    def _observed(self):
        report = self.report or {}
        return (report.get("state"), report.get("checks"), [*self.warnings, *report.get("warnings", [])],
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
            if step == "complete":
                return self._result(False, view["next"])
            if step == "computer":
                raise self.blocked
            prompt.say()
            prompt.say(f"Step {STEPS.index(step) + 1} of {len(STEPS)}: {START_TITLES[step]}")
            failed = getattr(self, "_" + step)()
            if failed:
                return failed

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
        """Read every two seconds until something changes (True) or until the clock reaches `until` (False)."""
        seen = self._signature()
        fd = sys.stdin.fileno()
        with prompt.keys_mode(fd):
            prompt.say("Waiting. Press Esc to pause.")
            last, failing = self.clock(), None
            while True:
                if self.wait(POLL_S) == "esc":
                    raise _Pause()
                try:
                    step = self.observe(with_runtime=False)["step"]
                    down = step in ("computer", "install")
                except CommandError as err:
                    if err.code != "service_unavailable":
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
                if until is not None and self.clock() >= until:
                    return False
                if self.clock() - last >= IDLE_PAUSE_S:
                    prompt.say("No change for ten minutes.")
                    raise _Pause()

    def _signature(self):
        progress = self.progress or {}
        return progress.get("state"), tuple(sorted(progress.get("milestones", {}).items()))

    def _link(self):
        """The sign-in link of `aira login`, once per run. The browser gets the dashboard's address without a token."""
        if self.linked:
            return
        manifest = install.read_manifest(self.home)
        lines, _ = login.owner_link(self.home, manifest, self.report)
        prompt.say()
        for line in lines:
            # An address or a command is copied as a whole; prose wraps.
            if "://" in line or line.lstrip().startswith("ssh "):
                sys.stdout.write(line + "\n")
            else:
                prompt.say(line.lstrip(), line[:len(line) - len(line.lstrip())])
        opened = {"state": self.report["state"], "dashboard": self.report["dashboard"], "warnings": []}
        self.open_dashboard(self.args, opened)
        for warning in opened["warnings"]:
            prompt.say(warning)
        prompt.say()
        self.linked = True

    # The steps

    def _install_plan(self):
        manifest = install.read_manifest(self.home)
        known = compose.parse_env_file(self.home / ".env")
        bindings = self.report.get("bindings") or {}
        if manifest and manifest.stage == "installed":
            image, site, core = manifest.imageId[:19], manifest.sitePort, manifest.corePort
        else:
            image = install.planned_image(known)
            if 9890 in bindings and 9881 in bindings and self.report["state"]["service"] != "stopped":
                site, core = bindings[9890][1], bindings[9881][1]
            else:
                site, core = install.pick_ports(*install.staged_ports(known))
        prompt.say()
        prompt.say("Plan")
        prompt.say("Directory:", "  ")
        prompt.say(str(self.home), "    ")
        prompt.say(f"Image: {image}", "  ")
        prompt.say(f"Ports: dashboard {site}, gateway {core}, on this computer only", "  ")
        prompt.say(f"Disk: at least {install.MIN_DISK_BYTES // 1024 ** 3} GiB free", "  ")
        prompt.say("AIRA does not update itself. Run aira update when you want a new release.")

    def _install(self):
        missing = self.report["state"]["installation"] == "not_installed"
        prompt.say("AIRA is not installed yet." if missing else "AIRA is not running. Its installation can resume.")
        self._consent("Show the installation plan?", self._install_plan, "Install AIRA now?", "Install")
        with prompt.default_signals():
            self.changing = True
            result, _ = install.run_setup(self.args)
            self.changing = False
        if result["outcome"] != "ok":
            result["command"] = COMMAND
            result["start"] = self._start(False, "aira start")
            return result
        self.warnings.extend(w for w in result["warnings"] if "launcher" in w)
        prompt.say("AIRA is installed and running.")

    def _model(self):
        prompt.say("AIRA needs a model to write replies. Recommended: Anthropic. The other choice is a service with "
                   "an OpenAI-compatible address.")
        prompt.say("With either one, your messages go to that provider, and the provider bills them. Set a spend "
                   "limit with the provider, on the provider's own site.")
        if prompt.choose("Open the model page?", ["Open the Model Page", "Pause"]) != 0:
            raise _Pause()
        self._link()
        prompt.say("In System, Host Settings: enter the key, save and apply.")
        self._wait()

    def _whatsapp(self):
        if self.view["next"] == "aira attach-hermes":
            prompt.say("A Hermes profile is attached but not connected, so AIRA prepares no WhatsApp runtime. "
                       "Run aira attach-hermes to repair the connection.")
            raise _Pause("aira attach-hermes")
        manifest = install.read_manifest(self.home)
        if not whatsapp.plan(self.args, self.home, manifest)["unchanged"]:
            def plan():
                current = install.read_manifest(self.home)
                planned = whatsapp.plan(self.args, self.home, current)
                detail = whatsapp._detail(self.home, current, planned, False)
                prompt.say()
                prompt.say("Plan")
                prompt.say("Directory:", "  ")
                prompt.say(detail["directory"], "    ")
                prompt.say(f"Download: {detail['download']}", "  ")
                prompt.say(f"Disk: at least {detail['diskRequiredBytes'] // 1024 ** 3} GiB free", "  ")
                prompt.say(f"Project: {detail['project']}", "  ")
                prompt.say(f"Network: {detail['network']}", "  ")
                prompt.say("AIRA does not update itself.")
                return detail, planned["identity"]

            prompt.say("AIRA needs its WhatsApp runtime before you can link a phone.")
            detail, identity = self._consent("Show the WhatsApp runtime plan?", plan,
                                             "Prepare and start the WhatsApp runtime?", "Prepare")
            with prompt.default_signals():
                self.changing = True
                whatsapp.apply_reviewed(self.args, self.home, detail, identity)
                self.changing = False
        self._link()
        prompt.say("In System, Service Health: scan the code with the phone that AIRA will use.")
        self._wait()

    def _chat(self):
        self._link()
        prompt.say("Send a private message to AIRA from another phone. AIRA stays silent on this first message.")
        prompt.say("Then approve the request under Chats, Requests. Approving sends nothing.")
        self._wait()

    def _no_reply_help(self):
        prompt.say("To find the cause, run:")
        prompt.say("aira doctor", "  ")
        prompt.say("aira logs --component gateway", "  ")

    def _reply(self):
        reply = self.progress["milestones"]["reply"]
        if reply == "none":
            prompt.say("Send a new message to AIRA from the other phone.")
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
        answer = prompt.choose("Did the reply arrive on the phone?", ["No Reply Arrived", "The Reply Arrived"])
        if answer is None:
            raise _Pause()
        if answer == 0:
            self._no_reply_help()
            raise _Pause("aira doctor")
        status, body, kind = _owner_request(self.home, "POST", CONFIRM_PATH, {})
        # 409: a milestone is no longer done. The next read shows which.
        if status != 409 and (kind != "ok" or status != 200 or (parse_progress(body) or {}).get("state") != "complete"):
            raise _unreadable()


def run_start(args, op, open_dashboard, *, clock=None, wait=None) -> dict:
    """`open_dashboard` is the browser rule of `aira setup`. Tests inject the clock and the wait for a key."""
    wait = wait or (lambda seconds: prompt.read_key(sys.stdin.fileno(), seconds))
    return Guide(args, op, open_dashboard, clock or time.monotonic, wait).run()
