"""Setup steps, the private journal, undo and removal (docs/trd/agents.md#setup-journal-and-removal)."""

from __future__ import annotations

import json
import re
from pathlib import Path

from . import agents_connector, agents_owner, compose, install, standalone_agents
from .result import CommandError, conflict_error, operational_error, progress, rollback_error

AGENTS_PATH = "/owner-api/core/agents"
ENV_ANCHOR = "      AIRA_DASHBOARD_ENTRY: dashboard\n"
ENV_LINE = "      AIRA_AGENTS_CONTAINER: '1'\n"
GATEWAY_WAIT_S = 600
# No core serves this address, so a start with it ends every connection (docs/trd/agents.md).
REMOVED_URL = "https://removed.invalid"


def journal_path(home):
    return Path(home) / "agents/journal.json"


def read_journal(home):
    try:
        value = json.loads(install.read_owned_text(journal_path(home), 256 * 1024))
    except FileNotFoundError:
        return None
    if (not isinstance(value, dict) or value.get("schemaVersion") != 1
            or value.get("state") not in ("setup", "ready", "removing")
            or value.get("address") not in ("funnel", "own", None)):
        raise operational_error("config_invalid", "The agents journal is invalid.", "discover",
                                "Repair <home>/agents/journal.json from your records.")
    return value


def wait_for_gateway(ctx, verb, done):
    """Ask the owner to start or stop the selected gateway, then wait for it."""
    loc = standalone_agents.locate(ctx.home)
    ctx.host.say(f"{verb.capitalize()} the Hermes gateway now: hermes -p {loc['profile']} gateway {verb}\n"
                 f"AIRA waits up to {GATEWAY_WAIT_S // 60} minutes.")
    deadline = ctx.host.monotonic() + GATEWAY_WAIT_S
    while ctx.host.monotonic() < deadline:
        if done():
            return True
        ctx.host.sleep(3)
    return False


def write_journal(home, journal):
    install.ensure_private_dir(Path(home) / "agents")
    agents_owner.write_text(journal_path(home), json.dumps(journal, sort_keys=True) + "\n")


def set_agents_config(text, values):
    """Change only the named keys of the top-level ``agents`` block. Values are already YAML scalars."""
    invalid = conflict_error("config_invalid", "config.yml has an agents section this command cannot edit.",
                             stage="preflight", recovery="Use one block-style 'agents:' section with 2-space keys.")
    heads = list(re.finditer(r"(?m)^agents[ \t]*:(.*)$", text))
    if len(heads) > 1 or (heads and heads[0].group(1).split("#")[0].strip()):
        raise invalid
    if not heads:
        lines = "".join(f"  {key}: {value}\n" for key, value in values.items())
        return text + ("" if text.endswith("\n") else "\n") + "\nagents:\n" + lines
    start = heads[0].end() + 1
    end = re.compile(r"(?m)^[^ \t\n#]").search(text, start)
    head, block, tail = text[:start], text[start:end.start() if end else len(text)], text[end.start():] if end else ""
    if not head.endswith("\n"):
        head += "\n"
    indent = re.search(r"(?m)^([ \t]+)[^ \t\n#]", block)
    port = re.search(r"(?m)^  port:[ \t]*([^#\n]*)", block)
    if (indent and indent.group(1) != "  ") or (port and port.group(1).strip() != "9884"):
        raise invalid
    for key, value in values.items():
        line = f"  {key}: {value}"
        block, count = re.subn(rf"(?m)^  {key}:.*$", lambda _: line, block)
        if count > 1:
            raise invalid
        if not count:
            block = line + "\n" + block
    return head + block + tail


def config_values(enabled, public_url="", header=""):
    return {"enabled": f"'{enabled}'", "publicUrl": f"'{public_url}'", "clientIpHeader": f"'{header}'"}


def needs_env_line(home):
    return "AIRA_AGENTS_CONTAINER:" not in install.read_owned_text(Path(home) / "compose.yml")


def image_is_current(host, home, manifest):
    """Recreating the core must not switch its image."""
    ref = install._ref_from_env(compose.parse_env_file(Path(home) / ".env"))
    code, out = host.docker(["image", "inspect", "--format", "{{.Id}}", ref], 30)
    return code == 0 and out.strip() == manifest.imageId


def core_restart(host, home, manifest, recreate):
    if not host.owns_project(home, manifest):  # A copy of a home carries the original's project name.
        raise conflict_error("service_unverified", "The core project does not run from this home.",
                             stage="config", recovery="Run aira doctor, then retry.")
    args = ["up", "-d", "--no-deps", "--force-recreate", "--pull", "never", "aira"] if recreate else ["restart", "aira"]
    code, _ = host.docker(compose.compose_base(Path(home), manifest.project)[1:] + args, 120)
    if code != 0:
        raise operational_error("service_start_failed", "The core could not restart.", "config",
                                "Run aira doctor, then retry.")


class Context:
    def __init__(self, args, host, home, manifest, op, record=None):
        self.args, self.host, self.home, self.manifest, self.op = args, host, Path(home), manifest, op
        self.record = record

    def save_record(self, record):
        agents_owner.write(self.home, record)

    def connector(self, journal):
        return agents_connector.Connector(self.host, self.home, self.manifest, journal["address"],
                                          journal.get("port") or 9884)

    def health(self, deadline_s=60):
        return self.host.core_health(self.manifest, self.home, deadline_s)

    def effects(self):
        effects = self.host.adapter(lambda body: self.host.core_post(self.manifest, self.home, body))
        parent = effects.parent

        def proved(args):
            # Verifying the parent asks the core with the owner token.
            if not self.host.owns_core(self.home, self.manifest):
                raise conflict_error("service_unverified", "The running core could not be proved to be this "
                                     "install's.", stage="preflight", recovery="Run aira doctor.")
            return parent(args)

        effects.parent = proved
        return effects


def _turn_on(ctx, journal):
    """One config change and one restart, with the exact prior bytes journalled first."""
    config, template = ctx.home / "config.yml", ctx.home / "compose.yml"
    before = install.read_owned_text(config, private=False)
    after = set_agents_config(before, config_values("on", journal["publicUrl"], journal["header"]))
    files = {"config.yml": {"before": before, "after": after}}
    compose_before = install.read_owned_text(template)
    recreate = ENV_LINE not in compose_before and "AIRA_AGENTS_CONTAINER:" not in compose_before
    if recreate:
        if ENV_ANCHOR not in compose_before or not image_is_current(ctx.host, ctx.home, ctx.manifest):
            raise conflict_error("config_invalid", "The core cannot be recreated without changing it.",
                                 stage="config", recovery="Run aira update, then aira agents setup.")
        files["compose.yml"] = {"before": compose_before,
                                "after": compose_before.replace(ENV_ANCHOR, ENV_ANCHOR + ENV_LINE, 1)}
    # The step and the saved texts in one write, so that the one is never there without the other.
    journal["steps"].append("config")
    journal["files"] = files
    if recreate:  # In the record, which outlives a lost journal.
        ctx.record["envAdded"] = True
        ctx.save_record(ctx.record)
    write_journal(ctx.home, journal)
    for name, record in files.items():
        agents_owner.write_text(ctx.home / name, record["after"])
    core_restart(ctx.host, ctx.home, ctx.manifest, recreate)

    def held(body):
        return bool(body and (body.get("capabilities") or {}).get("agents"))

    body = ctx.health()
    if body is None:
        raise operational_error("agents_not_ready", "The core did not start the agents service.", "config",
                                "Run aira doctor, then retry.")
    # Only a polling gateway holds the capability, and it was stopped for the adapter.
    if not held(body) and not wait_for_gateway(ctx, "start", lambda: held(ctx.health(5))):
        raise operational_error("agents_not_ready", "The gateway did not connect to the agents service.", "config",
                                "Start the gateway when asked, then run aira agents setup again.")


def revert_agents_config(current, before):
    """Put back only the three keys setup wrote into ``current``. Every other edit stays."""
    keys = tuple(config_values("off"))
    old = re.search(r"(?m)^agents[ \t]*:.*\n((?:(?:[ \t#].*)?\n)*)", before + "\n")
    old_block = old.group(1) if old else ""
    if not re.search(r"(?m)^agents[ \t]*:", current):
        return current
    marked = set_agents_config(current, {key: "\0" for key in keys})  # Refuses a shape it cannot edit.
    for key in keys:
        line = re.search(rf"(?m)^  {key}:.*$", old_block)
        marked = re.sub(rf"(?m)^  {key}: \0\n?", lambda _: line.group(0) + "\n" if line else "", marked)
    if not old:
        # Drop the section setup added, unless the owner put other keys under it, below a comment or not.
        head = re.search(r"(?m)^\n?agents[ \t]*:[^\n]*\n", marked)
        if head:
            end = re.compile(r"(?m)^[^ \t\n#]").search(marked, head.end())
            if not re.search(r"(?m)^[ \t]+[^ \t\n#]", marked[head.end():end.start() if end else len(marked)]):
                marked = marked[:head.start()] + marked[head.end():]
    return marked


def _restore_files(ctx, journal):
    files = journal.get("files")
    if not files:  # The config step saved them. Without them nothing can be called restored.
        raise operational_error("config_invalid", "The saved config texts are gone.", "rollback")
    for name, record in files.items():
        path = ctx.home / name
        current = install.read_owned_text(path, private=False)
        if current == record["before"]:
            continue
        if current == record["after"]:
            restored = record["before"]
        elif name == "compose.yml":
            restored = current.replace(ENV_LINE, "", 1)
        else:
            restored = revert_agents_config(current, record["before"])
        agents_owner.write_text(path, restored)
    core_restart(ctx.host, ctx.home, ctx.manifest, "compose.yml" in files)
    if ctx.health() is None:
        raise operational_error("health_timeout", "The core is not ready after the restore.", "rollback")


def _finish(ctx):
    for name in ("config.yml", "compose.yml"):  # A killed write leaves its staging file.
        agents_owner.sweep(ctx.home / name)
    agents_owner.finish(ctx.home)


def _attempt(remaining, name, action):
    try:
        action()
        return True
    except CommandError as err:
        remaining.append(f"{name} ({err.message})")
    except Exception:  # One failed step never stops the rest.
        remaining.append(name)
    return False


def _detach(ctx):
    record = ctx.record
    if not (record and record.get("parentRouteId")):
        return  # This home never began to change a checkout.
    if not (ctx.home / "data/standalone/attach-host.json").is_file():
        raise conflict_error("agents_not_owned", "The record of the attached Hermes checkout is gone.")
    loc, effects = standalone_agents.locate(ctx.home), ctx.effects()
    if standalone_agents.marker_of(ctx.args, loc, record) is not None and effects.running(loc):
        wait_for_gateway(ctx, "stop", lambda: not effects.running(loc))
    standalone_agents.detach(ctx.args, loc, effects, record)  # Refuses a gateway that still runs.
    record.update(parentRouteId=None, routeId=None)
    ctx.save_record(record)


def _save(ctx, journal, remaining):
    """Write the journal. A full disk is named, and never stops the work that closes the address."""
    try:
        write_journal(ctx.home, journal)
        return True
    except OSError:
        item = f"{journal['state']} journal (cannot be written)"
        if item not in remaining:
            remaining.append(item)
        return False


def _close(ctx, journal, remaining, explicit):
    """Close the address and sign the device out. False when the address may still be open."""
    connector = ctx.connector(journal)
    try:
        outcome = connector.close(journal.get("providerSignedOut") is not None)
    except CommandError as err:
        remaining.append(f"public address ({err.message})")
        return False
    except Exception:
        remaining.append("public address")
        return False
    if outcome == "unstartable" and explicit and journal.get("signOutBlocked"):
        outcome = "abandoned"  # Said once already; this repeat finishes without the sign-out.
    if outcome == "unstartable":
        journal["signOutBlocked"] = True
        remaining.append(f"provider sign-out (the connector cannot start: delete the device {connector.device} in "
                         "the Tailscale admin console, then run aira agents remove again)")
    elif outcome == "failed":
        remaining.append(f"provider sign-out (the device {connector.device} is still signed in)")
    elif journal["address"] == "funnel":
        journal["providerSignedOut"] = journal.get("providerSignedOut") or outcome
    _save(ctx, journal, remaining)
    return True


def _remove_project(ctx, journal, remaining):
    """Take the project and its files away, unless the credential is still needed to sign out."""
    if any(item.startswith("provider sign-out") for item in remaining):
        return False
    if not _attempt(remaining, "connector project", ctx.connector(journal).down):
        return False
    return _attempt(remaining, "connector credential", lambda: agents_owner.delete_files(ctx.home, ctx.record))


def undo(ctx, journal):
    """Close the address, restore the config, restart once, then remove what this run created."""
    steps, remaining = journal.get("steps", []), []
    journal["state"] = "setup"
    _save(ctx, journal, remaining)
    if "connect" in steps:
        _close(ctx, journal, remaining, explicit=False)
    if "config" in steps:
        _attempt(remaining, "core configuration", lambda: _restore_files(ctx, journal))
    if "connect" in steps and not any(item.startswith("public address") for item in remaining):
        _remove_project(ctx, journal, remaining)
    if journal.get("attach"):
        _attempt(remaining, "gateway adapter", lambda: _detach(ctx))
    if remaining:
        raise rollback_error("agents_rollback_failed", "Undo did not finish. Remaining: " + ", ".join(remaining) + ".",
                             "rollback", "Fix the cause, then run aira agents remove.")
    _finish(ctx)


def run_steps(ctx, journal, confirm_account):
    """Run attach, connect, config and test. Each is journalled before it runs."""

    def begin(step):
        journal["steps"].append(step)
        write_journal(ctx.home, journal)

    loc = standalone_agents.locate(ctx.home)
    journal["attach"] = True
    progress("Attaching the agents adapter to the gateway.")
    begin("attach")
    standalone_agents.attach(ctx.args, loc, ctx.effects(), ctx.op, ctx.record, ctx.save_record)
    progress("Opening the public address.")
    begin("connect")
    connector = ctx.connector(journal)
    connector.write_files(ctx.record)
    connector.up()
    if journal["address"] == "funnel":
        status = connector.sign_in(ctx.host.interactive() and not (ctx.args.non_interactive or ctx.args.json))
        if not {"funnel", "https"} <= status["caps"] or agents_connector.PROVIDER_TAG not in status["tags"]:
            raise conflict_error("agents_funnel_not_granted", "This device has no Funnel or HTTPS grant.",
                                 stage="connect",
                                 recovery="Add the policy shown in the plan and enable HTTPS certificates.")
        confirm_account(status)
        journal["publicUrl"] = "https://" + status["dnsName"]
        if not re.fullmatch(r"https://[a-z0-9-]+(\.[a-z0-9-]+)*\.ts\.net", journal["publicUrl"]):
            raise operational_error("agents_connector_failed", "Tailscale returned no usable name.", "connect")
    _turn_on(ctx, journal)
    progress("Testing the public address.")
    begin("test")
    checked = agents_connector.test_public(ctx.host, journal["publicUrl"], journal["header"], journal["address"])
    # The before and after texts stay until ready is durable: a failed write here is undone from them.
    write_journal(ctx.home, {**journal, "state": "ready"})
    journal["state"] = "ready"
    journal.pop("files", None)
    try:
        write_journal(ctx.home, journal)
    except OSError:
        pass  # Setup is done. The texts that stayed do no harm.
    return checked


def _restart_and_check(ctx, recreate=False):
    core_restart(ctx.host, ctx.home, ctx.manifest, recreate)
    if ctx.health() is None:
        raise operational_error("health_timeout", "The core is not ready after the restart.", "remove")


def _sign_out(ctx, journal):
    """End every connection. It needs no gateway: a starting core ends those made for another address."""
    config = ctx.home / "config.yml"
    text = install.read_owned_text(config, private=False)
    if journal.get("signedOut"):
        return
    # Saved first, so a removal killed here still restarts the core with the service off.
    journal.setdefault("restart", "restart")
    if not re.search(r"(?m)^agents[ \t]*:", text):
        journal["addedSection"] = True  # Added for this one start, and taken out again.
    write_journal(ctx.home, journal)
    agents_owner.write_text(config, set_agents_config(text, config_values("on", REMOVED_URL)))
    _restart_and_check(ctx)
    journal["signedOut"] = True
    write_journal(ctx.home, journal)


def _turn_off(ctx, journal, warnings):
    """Drop the three settings and any env line setup added, then restart once."""
    writes, recreate = {}, False
    config = ctx.home / "config.yml"
    text = install.read_owned_text(config, private=False)
    if re.search(r"(?m)^agents[ \t]*:", text):
        off = (revert_agents_config(text, "") if journal.get("addedSection")
               else set_agents_config(text, config_values("off")))
        if off != text:
            writes[config] = off
    template = ctx.home / "compose.yml"
    body = install.read_owned_text(template)
    if ctx.record.get("envAdded") and ENV_LINE in body:
        if image_is_current(ctx.host, ctx.home, ctx.manifest):
            writes[template] = body.replace(ENV_LINE, "", 1)
            recreate = True
        else:
            warnings.append("compose.yml keeps the AIRA_AGENTS_CONTAINER line that setup added: the core image could "
                            "not be verified. It does nothing with agents off.")
    # The flag is saved before any write, so a repeated removal still restarts after a crash.
    if not writes and not journal.get("restart"):
        return
    journal["restart"] = "recreate" if recreate or journal.get("restart") == "recreate" else "restart"
    write_journal(ctx.home, journal)
    for path, value in writes.items():
        agents_owner.write_text(path, value)
    _restart_and_check(ctx, journal["restart"] == "recreate")
    del journal["restart"]
    write_journal(ctx.home, journal)


def remove(ctx, journal):
    """Close the address first, then turn the service off and remove everything this home made."""
    warnings, remaining = [], []
    if not ctx.record["files"] and not ctx.record.get("parentRouteId"):
        _finish(ctx)  # Setup stopped before it changed anything: there is only its own note to drop.
        return _strangers(ctx, warnings)
    # Only a run that reached the connector has a project to close.
    connected = bool(journal["address"]) and "connect" in journal["steps"]
    journal["state"] = "removing"
    _save(ctx, journal, remaining)
    if connected and not _close(ctx, journal, remaining, explicit=True):
        raise rollback_error("agents_rollback_failed", "The public address could not be closed: "
                             + ", ".join(remaining) + ".", "remove",
                             "Check Docker and the Compose project, then run aira agents remove again.")
    if journal.get("files"):
        # An interrupted setup first gets its exact files back.
        if _attempt(remaining, "core configuration", lambda: _restore_files(ctx, journal)):
            del journal["files"]
            _save(ctx, journal, remaining)
    _attempt(remaining, "connections", lambda: _sign_out(ctx, journal))
    _attempt(remaining, "core configuration", lambda: _turn_off(ctx, journal, warnings))
    if connected and _remove_project(ctx, journal, remaining) and journal["address"] == "funnel":
        device = ctx.connector(journal).device
        if journal.get("providerSignedOut") == "out":
            warnings.append(f"Delete the signed-out device {device} in the Tailscale admin console.")
        elif journal.get("signOutBlocked"):
            warnings.append(f"The device {device} could not be signed out. Delete it in the Tailscale admin console.")
        else:
            warnings.append(f"If the device {device} is listed in the Tailscale admin console, delete it.")
    _attempt(remaining, "gateway adapter", lambda: _detach(ctx))
    if remaining:
        fix = "Fix the cause, then run aira agents remove again."
        if journal.get("signOutBlocked") and connected:
            fix = (f"Delete the device {ctx.connector(journal).device} in the Tailscale admin console, then run "
                   "aira agents remove again.")
        raise rollback_error("agents_rollback_failed", "Removal did not finish. Remaining: "
                             + ", ".join(dict.fromkeys(remaining)) + ".", "remove", fix)
    _finish(ctx)
    return _strangers(ctx, warnings)


def _strangers(ctx, warnings):
    left = agents_owner.strangers(ctx.home)
    if left:
        warnings.append("Left in <home>/agents, not made by AIRA or changed since: " + ", ".join(left) + ".")
    return warnings
