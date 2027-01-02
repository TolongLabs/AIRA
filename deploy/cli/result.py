"""Stable result envelope for the host CLI.

Non-streaming --json prints one object on stdout with schemaVersion 1.
Human output goes to stderr for progress and stdout for the final report.
No raw subprocess output, secret, token or environment ever enters either.
"""

from __future__ import annotations

import contextlib
import json
import re
import shlex
import sys
from dataclasses import dataclass
from pathlib import Path

from . import (
    CHATBOT_STATES,
    CONFIGURATION_STATES,
    EXIT_ARGS,
    EXIT_CONFLICT,
    EXIT_OK,
    EXIT_OPERATIONAL,
    EXIT_PREREQ,
    EXIT_ROLLBACK,
    HERMES_STATES,
    INSTALLATION_STATES,
    PERSISTENCE_STATES,
    SCHEMA_VERSION,
    SERVICE_STATES,
)

from .pack_output import render_pack_human
from . import prompt
from .prompt import wrap

START_TITLES = {
    "computer": "Check Computer", "install": "Install AIRA", "model": "Choose a Model", "whatsapp": "Link WhatsApp",
    "chat": "Approve a Chat", "reply": "Check the Reply",
}


@dataclass
class CommandError(Exception):
    """A stable, reportable CLI failure. Never carries secrets or raw output."""

    code: str
    message: str
    stage: str = ""
    recovery: str = ""
    retryable: bool = False
    exit_code: int = EXIT_OPERATIONAL
    warnings: tuple = ()
    log_ref: str = ""

    def __str__(self) -> str:  # pragma: no cover - trivial
        return f"{self.code}: {self.message}"


def args_error(message: str, recovery: str = "") -> CommandError:
    return CommandError("invalid_args", message, stage="args", recovery=recovery,
                        retryable=False, exit_code=EXIT_ARGS)


def prereq_error(code: str, message: str, recovery: str = "") -> CommandError:
    return CommandError(code, message, stage="preflight", recovery=recovery,
                        retryable=False, exit_code=EXIT_PREREQ)


def conflict_error(code: str, message: str, stage: str = "plan", recovery: str = "") -> CommandError:
    return CommandError(code, message, stage=stage, recovery=recovery,
                        retryable=False, exit_code=EXIT_CONFLICT)


def operational_error(code: str, message: str, stage: str, recovery: str = "",
                      retryable: bool = False) -> CommandError:
    return CommandError(code, message, stage=stage, recovery=recovery,
                        retryable=retryable, exit_code=EXIT_OPERATIONAL)


def rollback_error(code: str, message: str, stage: str, recovery: str = "") -> CommandError:
    return CommandError(code, message, stage=stage, recovery=recovery,
                        retryable=False, exit_code=EXIT_ROLLBACK)


def not_implemented(command: str, milestone: str) -> CommandError:
    return CommandError(
        "not_implemented",
        f"aira {command} is not implemented in this milestone; it reports nothing and changes nothing.",
        stage="dispatch",
        recovery=f"Wait for {milestone}, which adds this command. setup, dashboard and status work now.",
        retryable=False,
        exit_code=EXIT_CONFLICT,
    )


def blank_state() -> dict:
    return {
        "installation": "not_installed",
        "service": "stopped",
        "persistence": "unknown",
        "configuration": "setup_required",
        "hermes": "not_detected",
        "chatbot": "inactive",
    }


def coerce_state(state: dict | None) -> dict:
    merged = blank_state()
    if state:
        for key, allowed in (("installation", INSTALLATION_STATES), ("service", SERVICE_STATES),
                             ("persistence", PERSISTENCE_STATES),
                             ("configuration", CONFIGURATION_STATES),
                             ("hermes", HERMES_STATES), ("chatbot", CHATBOT_STATES)):
            value = state.get(key)
            merged[key] = value if key in state and (value is None or value in allowed) else merged[key]
    return merged


def ok_envelope(command: str, operation_id: str, state: dict | None = None,
                checks: list | None = None, warnings: list | None = None,
                dashboard: dict | None = None) -> dict:
    envelope: dict = {
        "schemaVersion": SCHEMA_VERSION,
        "command": command,
        "outcome": "ok",
        "operationId": operation_id,
        "state": coerce_state(state),
        "checks": checks or [],
        "warnings": warnings or [],
    }
    if dashboard is not None:
        envelope["dashboard"] = dashboard
    return envelope


def error_envelope(command: str, operation_id: str, err: CommandError,
                   state: dict | None = None, checks: list | None = None,
                   warnings: list | None = None, dashboard: dict | None = None) -> dict:
    envelope = ok_envelope(command, operation_id, state, checks,
                           list(warnings or []) + list(err.warnings or []), dashboard)
    envelope["outcome"] = "error"
    envelope["error"] = {
        "code": err.code,
        "stage": err.stage,
        "operationId": operation_id,
        "retryable": err.retryable,
        "message": err.message,
        "recovery": err.recovery,
        "exitClass": exit_name(err.exit_code),
        "log": err.log_ref or "aira logs --component " + {"setup": "setup", "update": "update", "restore": "update", "attach-hermes": "gateway"}.get(command, "cli"),
    }
    return envelope


def exit_name(code: int) -> str:
    return {
        EXIT_OK: "ok",
        EXIT_OPERATIONAL: "operational",
        EXIT_ARGS: "invalid_arguments",
        EXIT_PREREQ: "prerequisite",
        EXIT_CONFLICT: "conflict",
        EXIT_ROLLBACK: "rollback",
    }.get(code, "operational")


def exit_for_envelope(envelope: dict) -> int:
    if envelope.get("outcome") == "ok":
        return EXIT_OK
    try:
        name = envelope["error"]["exitClass"]
    except (KeyError, TypeError):
        return EXIT_OPERATIONAL
    return {
        "ok": EXIT_OK,
        "operational": EXIT_OPERATIONAL,
        "invalid_arguments": EXIT_ARGS,
        "prerequisite": EXIT_PREREQ,
        "conflict": EXIT_CONFLICT,
        "rollback": EXIT_ROLLBACK,
    }.get(name, EXIT_OPERATIONAL)


# A command that the owner is told to run, not one that a sentence only mentions.
ADVICE = re.compile(r"((?:[Rr]un|with:|see|use|or) aira (?:setup|doctor|whatsapp (?:prepare|remove)(?: --apply)?|update"
                    r"(?: (?:on|off|status|run|remove|bootstrap|notices(?: (?:on|off|status))?)\b)?)(?![\w-]))"
                    # It has its installation already, or is about another one.
                    r"(?!(?: [\w.-]+)* (?:--home|--apply|from the folder))[.,;]?")


def name_installation(envelope: dict, chosen: str | None) -> None:
    """Add the installation that the owner chose to each command of the advice. Without it, the command would reach
    the one that AIRA_HOME or the locator names. No punctuation follows the path, so a copy cannot take any with it."""
    if not chosen:
        return
    option = " --home " + shlex.quote(str(Path(chosen).expanduser().absolute()))

    def named(text):
        return ADVICE.sub(lambda found: found[1] + option, text)

    envelope["warnings"] = [named(warning) for warning in envelope.get("warnings", [])]
    for field in ("message", "recovery"):
        if (envelope.get("error") or {}).get(field):
            envelope["error"][field] = named(envelope["error"][field])
    if (envelope.get("notices") or {}).get("apply"):
        envelope["notices"]["apply"] = named(envelope["notices"]["apply"])


def emit(envelope: dict, as_json: bool) -> int:
    """Write the envelope. Returns the process exit code."""
    if as_json:
        sys.stdout.write(json.dumps(envelope, sort_keys=True) + "\n")
        return exit_for_envelope(envelope)
    render_human(envelope)
    return exit_for_envelope(envelope)


def progress(message: str) -> None:
    if prompt.progressed(message):
        return
    # A terminal that is gone must not end the work that this line reports on.
    with contextlib.suppress(OSError):
        sys.stderr.write(f"aira: {message}\n")


def _render_start(envelope: dict) -> None:
    """The guided start's own report, at most 60 columns. The other commands' state line is wider than that."""
    styled = prompt.styled()

    def write(stream, text, indent="", sign=""):
        if styled:
            lead = prompt.paint(*sign) + "  " if sign else "   "
            text = ("\n   ".join(wrap(text, indent, prompt.WIDTH - 3)))
            stream.write((lead + text if text else prompt.RAIL) + "\n")
        else:
            stream.write("\n".join(wrap(text, indent)) + "\n")

    failed, warned = (prompt.RED, prompt.FAILED), (prompt.YELLOW, prompt.NOTICE)

    if envelope.get("outcome") != "ok":
        err = envelope.get("error", {})
        write(sys.stderr, f"error [{err.get('code', 'unknown')}]: {err.get('message', '')}", sign=failed)
        if err.get("recovery"):
            # A second line is a command to copy, which stays in one piece.
            text, _, command = err["recovery"].partition("\n")
            write(sys.stderr, f"Recovery: {text}")
            if command:
                sys.stderr.write(f"{'' if styled else '  '}{command}\n")
        write(sys.stderr, f"Log: {err.get('log')}")
    view = envelope.get("start")
    dashboard = (envelope.get("dashboard") or {}).get("url")
    if view and envelope.get("outcome") == "ok":
        step = view["step"]
        if not styled or step != "complete":  # The last finished step has left an empty line.
            write(sys.stdout, "")
        if step == "complete":
            write(sys.stdout, "Setup is finished.", sign=(prompt.GREEN, prompt.DONE))
        else:
            write(sys.stdout, f"{'Paused at' if view['paused'] else 'Step'}: {START_TITLES[step]}",
                  sign=(prompt.DIM, "└"))
            done = ", ".join(START_TITLES[name] for name in view["completed"])
            if done and not styled:  # The styled form still shows each finished step.
                write(sys.stdout, f"Done: {done}")
        label = "Resume with" if view["paused"] and view["next"].startswith("aira start") else "Next"
        if view["next"].startswith("aira ") and " --home " in view["next"]:
            # A command to copy stays in one piece, whatever its path holds.
            sys.stdout.write(f"{'   ' if styled else ''}{label}: {view['next']}\n")
        else:
            write(sys.stdout, f"{label}: {view['next']}")
        if dashboard:
            write(sys.stdout, f"Dashboard: {dashboard}")
    for warning in envelope.get("warnings", []):
        write(sys.stdout, f"Warning: {warning}", sign=warned)


def _words(name: str) -> str:
    """`publicUrl` as `Public url`."""
    spaced = re.sub(r"(?<=[a-z])(?=[A-Z])|_", " ", name)
    return spaced[:1].upper() + spaced[1:].lower()


def _plain_value(value) -> str:
    if isinstance(value, list):
        return ", ".join(map(_plain_value, value)) or "none"
    if isinstance(value, dict):
        return ", ".join(f"{_words(key).lower()} {_plain_value(item)}" for key, item in value.items()) or "none"
    return {"True": "yes", "False": "no", "None": "not reported"}.get(str(value), str(value))


def _render_styled(envelope: dict) -> None:
    """The report of a setup command in the form of the guided start. It says what the plain report says."""
    command, state, ok = envelope["command"], envelope["state"], envelope["outcome"] == "ok"
    if not ok:
        err = envelope["error"]
        prompt.mark(prompt.FAILED, f"error [{err['code']}]: {err['message']}")
        if err.get("recovery"):
            text, _, copied = err["recovery"].partition("\n")
            prompt.say(f"Recovery: {text}")
            if copied:
                prompt.copy(copied)
        prompt.say(f"Log: {err['log']}")
    for check in envelope["checks"]:
        status = check.get("status") or ("pass" if check.get("ok") else "fail")
        reason = f" ({check['reason']})" if check.get("reason") else ""
        prompt.mark(prompt.DONE if status == "pass" else prompt.NOTICE,
                    f"Check {status}: {_words(check.get('name', '?')).lower()}{reason}")
        if check.get("recovery"):
            prompt.say(f"Recovery: {check['recovery']}")
    if command in envelope:
        prompt.show_plan([(_words(key), _plain_value(value)) for key, value in envelope[command].items()],
                         title=_words(command))
    prompt.show_plan([(_words(key), _plain_value(value)) for key, value in state.items()], title="State")
    for warning in envelope["warnings"]:
        prompt.mark(prompt.NOTICE, f"Warning: {warning}")
    dashboard = envelope.get("dashboard") or {}
    if dashboard.get("url"):
        prompt.say("Dashboard:")
        prompt.copy(dashboard["url"])
        if dashboard.get("forwarding"):
            prompt.copy(dashboard["forwarding"])
    # The agents setup has already said its next action.
    if envelope.get("nextAction") and command != "agents":
        prompt.say(envelope["nextAction"]["message"])
    prompt.mark("└", "Done." if ok else "Not finished.")


def render_human(envelope: dict) -> None:
    if envelope.get("command") == "start":
        _render_start(envelope)
        return
    if envelope.get("command") in ("setup", "whatsapp", "agents") and prompt.styled():
        _render_styled(envelope)
        return
    state = envelope.get("state", {})
    if envelope.get("command") == "login" and envelope.get("outcome") == "ok":
        # `aira login` has already printed its steps; only warnings follow.
        for warning in envelope.get("warnings", []):
            sys.stdout.write(f"warning: {warning}\n")
        return
    if envelope.get("outcome") == "ok":
        sys.stdout.write(f"ok: {envelope.get('command')}\n")
    else:
        err = envelope.get("error", {})
        sys.stderr.write(f"error [{err.get('code', 'unknown')}]: {err.get('message', '')}\n")
        if err.get("recovery"):
            sys.stderr.write(f"recovery: {err['recovery']}\n")
        if err.get("log"):
            sys.stderr.write(f"log: {err['log']}\n")
    parts = [f"{key}={state.get(key, '?')}" for key in
             ("installation", "service", "persistence", "configuration", "hermes", "chatbot")]
    sys.stdout.write("state: " + " ".join(parts) + "\n")
    for check in envelope.get("checks", []):
        mark = check.get("status") or ("pass" if check.get("ok") else "fail")
        reason = f" ({check['reason']})" if check.get("reason") else ""
        sys.stdout.write(f"check {mark}: {check.get('name', '?')}{reason}\n")
        if check.get("recovery"):
            sys.stdout.write(f"  recovery: {check['recovery']}\n")
    for warning in envelope.get("warnings", []):
        sys.stdout.write(f"warning: {warning}\n")
    for key in ("config", "setting", "attach", "update", "updater", "notices", "backup", "agents"):
        if key in envelope:
            value, command = envelope[key], None
            if key == "updater" and value.get("next"):
                # A command to copy: JSON would escape its quotes and its letters.
                value = {name: item for name, item in value.items() if name != "next"}
                command = envelope[key]["next"]
            sys.stdout.write(f"{key}: " + json.dumps(value, indent=2, sort_keys=True) + "\n")
            if command:
                sys.stdout.write(f"next: {command}\n")
    if "pack" in envelope:
        render_pack_human(envelope["pack"])
    dashboard = envelope.get("dashboard")
    if dashboard and dashboard.get("url"):
        sys.stdout.write(f"dashboard: {dashboard['url']}\n")
        if dashboard.get("forwarding"):
            sys.stdout.write(f"forwarding: {dashboard['forwarding']}\n")
        if envelope.get("command") == "dashboard" and envelope.get("outcome") == "ok":
            sys.stdout.write("sign in: run aira login for a sign-in link\n")
