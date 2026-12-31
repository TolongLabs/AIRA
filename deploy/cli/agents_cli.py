"""``aira agents setup|status|remove``: arguments, read-only checks, plan and output."""

from __future__ import annotations

import re
from urllib.parse import urlsplit

from . import agents_connector, agents_owner, agents_setup, compose, install, prompt, standalone_agents, whatsapp
from .result import (
    CommandError, args_error, conflict_error, error_envelope, ok_envelope, operational_error, prereq_error,
)

COMMAND = "agents"
CHARACTERS_PATH = "/owner-api/core/characters"
CHOICES = (
    ("funnel", "Tailscale Funnel (recommended)", "A free Tailscale account with admin rights", "Nobody else"),
    ("own", "My own HTTPS address", "A domain and a TLS proxy that you run", "Whoever runs the proxy"),
)
POLICY = """Before you sign in, in the Tailscale admin console:
  1. Enable HTTPS certificates on the DNS page.
  2. Add this to the access policy. It grants Funnel to the tagged AIRA device only:
       "tagOwners": { "tag:aira-agents": ["autogroup:admin"] },
       "nodeAttrs": [ { "target": ["tag:aira-agents"], "attr": ["funnel"] } ]
     Remove any "funnel" grant to "autogroup:member" that you do not need."""
PLAN_LABELS = (
    ("providerAccount", "Account"), ("publicUrl", "Address"), ("readsInTransit", "Can read"), ("project", "Project"),
    ("containers", "Containers"), ("publishedPorts", "Ports"), ("configChanges", "Settings"), ("adapter", "Gateway"),
    ("coreRestarts", "Restarts"),
)
SIGN_OUT = "Changing the address later signs everyone out."
# The provider states that prove there is no sign-in. Any other but Running proves nothing.
SIGNED_OUT = ("NeedsLogin", "NeedsMachineAuth", "Stopped", "NoState")
PHOTOS_ACTIVE = ("Web photos are active, so aira update refuses. To update, stop the Hermes gateway and run "
                 "aira attach-web-photos --disable --apply --yes. After that, photos cannot be turned on again until "
                 "aira agents remove.")
HANDOVER = ("Send /dev to AIRA in your DM. Then approve that request in the dashboard under Automations > Agents.")


def add_parser(sub, add_globals):
    """Register the subcommand. ``add_globals`` is main._globals."""
    agents = sub.add_parser("agents", help="Set up, inspect or remove the public Agents MCP address.")
    add_globals(agents, True)
    actions = agents.add_subparsers(dest="agents_command", required=True)
    setup = actions.add_parser("setup", help="Give the install a public address and turn agents on.")
    add_globals(setup, True)
    setup.add_argument("--address", choices=("funnel", "own"))
    setup.add_argument("--public-url", help="With --address own: the bare HTTPS origin of your proxy.")
    setup.add_argument("--port", type=int, default=9884, help="With --address own: the loopback port.")
    setup.add_argument("--client-ip-header", default="x-forwarded-for",
                       help="With --address own: the header your proxy replaces with the client address.")
    mode = setup.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true")
    mode.add_argument("--apply", action="store_true", help="The default; accepted for consistency.")
    setup.add_argument("--yes", action="store_true")
    status = actions.add_parser("status", help="Read-only agents address state.")
    add_globals(status, True)
    remove = actions.add_parser("remove", help="Close the address and turn agents off.")
    add_globals(remove, True)
    mode = remove.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true")
    mode.add_argument("--apply", action="store_true")
    remove.add_argument("--yes", action="store_true")
    return agents


def _installed(args):
    home, _ = install.resolve_home(args.home)
    manifest = install.read_manifest(home)
    if not manifest or manifest.mode != "standalone" or manifest.stage != "installed":
        raise prereq_error("capability_unavailable", "Agents setup needs an installed standalone service.",
                           "Run aira setup.")
    return home, manifest


def _refuse_managed(home):
    if whatsapp.receipt_present(home):
        raise standalone_agents.unsupported(
            "This install uses the managed WhatsApp runtime, which cannot carry Agents MCP. It needs your own "
            "Hermes v0.23.4 gateway.",
            "To switch: aira whatsapp remove --apply, then aira attach-hermes --protocol v2 (see the install guide).")


def _envelope(op, detail, checks=None, warnings=None):
    result = ok_envelope(COMMAND, op, {"installation": "installed"}, checks or [], warnings or [])
    result["state"].update(service=detail.pop("service", "running"), configuration=None, hermes=None, chatbot=None)
    result["agents"] = detail
    return result


def _confirm(args, host, question, code, verb):
    if args.yes:
        return
    if prompt.styled() and host.interactive():
        answer = "y" if prompt.confirm(question, verb) else None
    else:
        answer = host.ask(question + " [y/N] ")
    if answer is None or answer.lower() not in ("y", "yes"):
        raise conflict_error(code, "No change was made." if code == "agents_declined" else
                             "The provider account was not confirmed.")


def _missing_lines(host, selection):
    status, data = host.owner(selection, "GET", CHARACTERS_PATH)
    if status != 200 or not isinstance(data, dict):
        raise prereq_error("owner_unreachable", "Character packs could not be read.", "Run aira doctor.")
    missing = []
    for item in data.get("characters", []):
        pack = str(item.get("id", ""))
        if not re.fullmatch(r"[a-z0-9_-]{1,64}", pack):
            continue
        status, studio = host.owner(selection, "GET", f"{CHARACTERS_PATH}/{pack}/studio")
        if status != 200 or not (studio.get("lines") or {}).get("agents"):
            missing.append(pack)
    return missing


def preflight(ctx, address):
    """Read-only. Reports every missing item with its fix, then stops. Returns the checks."""
    args, host, home, manifest = ctx.args, ctx.host, ctx.home, ctx.manifest
    checks, errors = [], []

    def check(name, action):
        try:
            action()
            checks.append({"name": name, "ok": True})
        except CommandError as err:
            errors.append(err)
            checks.append({"name": name, "ok": False, "reason": err.message, "recovery": err.recovery})
        except (compose.RunError, OSError, ValueError, KeyError, TypeError, AttributeError):
            fix = "Run aira doctor, then retry."
            errors.append(prereq_error("repair_required", f"The check {name} could not run.", fix))
            checks.append({"name": name, "ok": False, "reason": "unreadable", "recovery": fix})

    def core():
        if ctx.health(10) is None:
            raise prereq_error("service_stopped", "The core is not running and ready.", "Run aira setup.")

    def transport():
        _refuse_managed(home)
        if ctx.record and ctx.record.get("parentRouteId"):
            raise conflict_error("agents_attached", "An earlier setup of this home is not removed yet.",
                                 stage="preflight", recovery="Run aira agents remove, then set up again.")
        loc = standalone_agents.locate(home)
        if loc["marker"].exists():
            raise conflict_error("agents_attached", "An agents adapter is already in this Hermes checkout.",
                                 stage="preflight", recovery="Run aira agents remove on the install that set it up.")
        standalone_agents.refuse_adapter_state(loc)
        effects = ctx.effects()
        standalone_agents._verify_parent(loc, args, effects)
        if not args.dry_run:
            standalone_agents.require_stopped(loc, effects)

    def packs():
        missing = _missing_lines(host, host.select(home))
        if missing:
            raise prereq_error("pack_lines_missing", "Packs lack agent lines: " + ", ".join(missing) + ".",
                               "Add the agents lines with aira pack update.")

    def names():
        connector = agents_connector.Connector(host, home, manifest, address, args.port)
        directory = connector.directory
        left = agents_owner.strangers(home)
        if left:
            record = agents_owner.proved(home, manifest)
            ours = record and set(left) <= {name.split("/")[0] for name in [*record["files"], *record["folders"]]}
            raise conflict_error("agents_path_conflict", "<home>/agents holds files: " + ", ".join(left) + ".",
                                 recovery="Run aira agents remove, then retry." if ours else
                                 "Move them away, then retry.")
        if connector.project_state()[0] != "absent" or connector.network_exists(connector.project + "_edge"):
            raise conflict_error("agents_project_conflict",
                                 f"A Compose project or network named {connector.project} already exists.",
                                 recovery="Remove it yourself if it is yours. AIRA does not touch it.")
        if not connector.core_network_owned():
            raise conflict_error("agents_project_conflict", "The core network is not this install's.",
                                 recovery="Run aira doctor.")
        if address == "own" and not host.port_free(args.port):
            raise conflict_error("port_conflict", f"Port {args.port} is in use.", recovery="Pass --port.")

    def config():
        agents_setup.set_agents_config(install.read_owned_text(home / "config.yml", private=False),
                                       agents_setup.config_values("on"))
        if agents_setup.needs_env_line(home) and not agents_setup.image_is_current(host, home, manifest):
            raise conflict_error("config_invalid", "The core image tag moved since the last setup or update.",
                                 recovery="Run aira update first.")

    check("docker", host.platform)
    check("core", core)
    check("transport", transport)
    check("pack_lines", packs)
    check("names_free", names)
    check("config", config)
    if errors:
        first = errors[0]
        first.warnings = ()
        first.stage = "preflight"
        raise PreflightError(first, checks)
    return checks


class PreflightError(Exception):
    def __init__(self, error, checks):
        super().__init__(error.code)
        self.error, self.checks = error, checks


def _choose(args, host):
    if args.address:
        return args.address
    if prompt.styled() and host.interactive():
        for _, label, needs, readers in CHOICES:
            prompt.mark(prompt.WAITING, label)
            prompt.say(f"Needs: {needs}. Can read messages in transit: {readers}.")
        with prompt.stop_as_interrupt():
            picked = prompt.choose("How does AIRA get its public address?", [label for _, label, _, _ in CHOICES],
                                   pause="cancels")
        if picked is None:
            raise conflict_error("agents_declined", "No change was made.")
        return CHOICES[picked][0]
    host.say("Choose how AIRA gets its public address:")
    for number, (_, label, needs, readers) in enumerate(CHOICES, 1):
        host.say(f"  {number}. {label}\n     Needs: {needs}\n     Can read messages in transit: {readers}")
    answer = host.ask("Enter 1 or 2 (Esc cancels): ")
    if answer not in ("1", "2"):
        raise conflict_error("agents_declined", "No change was made.")
    return CHOICES[int(answer) - 1][0]


def _plan_detail(args, ctx, address):
    connector = agents_connector.Connector(ctx.host, ctx.home, ctx.manifest, address, args.port)
    funnel = address == "funnel"
    _, label, _, readers = CHOICES[0 if funnel else 1]
    return {
        "address": address, "providerAccount": "the Tailscale tailnet you sign in to" if funnel else "none",
        "publicUrl": (f"https://{connector.device}.<your-tailnet>.ts.net" if funnel
                      else args.public_url or "<your HTTPS origin>"),
        "readsInTransit": readers, "project": connector.project,
        "containers": ["connector", "forward"] if funnel else ["forward"],
        "publishedPorts": [] if funnel else [f"127.0.0.1:{args.port}"],
        "configChanges": ["agents.enabled", "agents.publicUrl", "agents.clientIpHeader"],
        "adapter": "install agents adapter", "coreRestarts": 1,
        "warning": SIGN_OUT,
    }, label


def _show_plan(host, plan, label):
    if prompt.styled():
        prompt.show_plan([(name, ", ".join(plan[key]) or "none" if isinstance(plan[key], list) else str(plan[key]))
                          for key, name in PLAN_LABELS], (plan["warning"],), f"Plan: {label}")
        return
    host.say(f"Plan: {label}")
    for key in ("providerAccount", "publicUrl", "readsInTransit", "project", "containers", "publishedPorts",
                "configChanges", "adapter", "coreRestarts"):
        value = plan[key]
        host.say(f"  {key}: {', '.join(value) if isinstance(value, list) else value}")
    host.say("  " + plan["warning"])


def _photos_active(home):
    """True, False, or None when the receipt cannot be read."""
    try:
        receipt = standalone_agents.read_json(home / "data/standalone/hermes-photo.json")
    except (CommandError, OSError, ValueError):
        return None
    return bool(receipt) and receipt.get("state") != "disconnected"


def _validate_setup(args, host):
    unattended = args.non_interactive or args.json
    if not args.dry_run:
        if unattended and not (args.address and args.yes):
            raise args_error("Unattended setup needs --address and --yes.")
        if not unattended and not args.yes and not host.interactive():
            raise args_error("Setup needs an interactive terminal or --address and --yes.")
    elif unattended and not args.address:
        raise args_error("A dry run without a terminal needs --address.")
    if args.public_url:
        parts = urlsplit(args.public_url)
        if (parts.scheme != "https" or not re.fullmatch(r"[a-z0-9.-]+(:[0-9]{1,5})?", parts.netloc)
                or args.public_url != f"https://{parts.netloc}" or parts.netloc.endswith(":443")):
            raise args_error("--public-url must be a bare lower-case HTTPS origin.")
    if not re.fullmatch(r"[A-Za-z0-9-]{1,64}", args.client_ip_header) or not 1024 <= args.port <= 65535:
        raise args_error("Check --client-ip-header and --port.")


def cmd_setup(args, host, op):
    _validate_setup(args, host)
    home, manifest = _installed(args)
    _refuse_managed(home)
    record = agents_owner.proved(home, manifest)
    ctx = agents_setup.Context(args, host, home, manifest, op, record)
    journal = agents_setup.read_journal(home)
    if journal and record is None:
        raise _unrecorded()
    warnings = []
    if journal and journal["state"] == "ready":
        if args.address and (args.address != journal["address"] or
                             (args.public_url and args.public_url != journal["publicUrl"])):
            raise conflict_error("agents_already_set_up", "A different address is already set up. " + SIGN_OUT,
                                 recovery="Run aira agents remove, then set up the new address.")
        detail = _state(ctx, journal)
        detail["changed"] = False
        return _envelope(op, detail, warnings=_health_warnings(detail))
    if journal and journal["state"] == "removing":
        raise conflict_error("agents_removal_unfinished", "An earlier removal did not finish.",
                             recovery="Run aira agents remove.")
    if journal:
        if args.dry_run:
            return _envelope(op, {"setup": "unfinished", "changed": False},
                             warnings=["The next setup run first undoes the unfinished one."])
        with install.DeployLock(home):
            ctx.record = agents_owner.proved(home, manifest)
            current = agents_setup.read_journal(home)
            if current and current["state"] == "setup":
                agents_setup.undo(ctx, current)
                warnings.append("An unfinished earlier setup was undone first.")

    address = _choose(args, host)
    if address == "own" and not args.public_url and not args.dry_run:
        answer = None if args.non_interactive or args.json else host.ask("Your HTTPS origin: ")
        args.public_url = answer
        if not answer:
            raise args_error("--address own needs --public-url.")
        _validate_setup(args, host)
    checks = preflight(ctx, address)
    plan, label = _plan_detail(args, ctx, address)
    photos = _photos_active(home)
    if photos is not False:
        warning = PHOTOS_ACTIVE if photos else "The web-photo receipt cannot be read, so aira update may refuse."
        warnings.append(warning)
        if not args.json:
            host.say("Warning: " + warning)
    if not args.json:
        _show_plan(host, plan, label)
        if address == "funnel":
            host.say(POLICY)
    if args.dry_run:
        return _envelope(op, {**plan, "dryRun": True, "changed": False}, checks, warnings)
    _confirm(args, host, "Create this?", "agents_declined", "Create")

    def confirm_account(status):
        host.say(f"Signed in to the Tailscale tailnet: {status['tailnet']}")
        _confirm(args, host, "Use this account?", "agents_account_declined", "Use This Account")

    with install.DeployLock(home):
        if agents_setup.read_journal(home) is not None:
            raise conflict_error("deploy_locked", "Another agents command changed the install. Retry.")
        preflight(ctx, address)
        ctx.record = agents_owner.new(home, manifest, address)  # Before the journal and before any change.
        journal = {"schemaVersion": 1, "operationId": op, "state": "setup", "address": address, "steps": [],
                   "publicUrl": args.public_url if address == "own" else None,
                   "port": args.port if address == "own" else 9884,
                   "header": args.client_ip_header.lower() if address == "own" else "x-forwarded-for"}
        try:
            ctx.save_record(ctx.record)
            agents_setup.write_journal(home, journal)
        except OSError:
            agents_owner.finish(home)
            raise operational_error("disk_full", "The agents files cannot be written. Nothing else was changed.",
                                    "plan", "Free disk space, then run aira agents setup again.") from None
        try:
            checked = agents_setup.run_steps(ctx, journal, confirm_account)
        except (Exception, KeyboardInterrupt) as failure:  # Whatever failed, the address must not stay open.
            if isinstance(failure, CommandError) and failure.code == "rollback_failed":
                raise
            agents_setup.undo(ctx, journal)
            if isinstance(failure, CommandError):
                code, message, stage, recovery = failure.code, failure.message, failure.stage, failure.recovery
            else:
                code = "operation_interrupted" if isinstance(failure, KeyboardInterrupt) else "agents_setup_failed"
                message, stage, recovery = "Setup did not finish.", "setup", "Run aira doctor, then retry."
            refused = code in ("agents_declined", "agents_account_declined")
            error = conflict_error if refused else operational_error
            raise error(code, message + " The changes were undone.", stage, recovery=recovery) from failure
    host.say(f"Public address: {journal['publicUrl']}\n{HANDOVER}")
    result = _envelope(op, {"setup": "ready", "changed": True, "address": address, "publicUrl": journal["publicUrl"]},
                       checks + [{"name": name, "ok": True} for name in checked], warnings)
    result["nextAction"] = {"code": "agents_allow_owner", "message": HANDOVER}
    return result


def _observed(ctx, address):
    """What Docker and the Hermes checkout show: (connector state, provider, adapter present or None)."""
    connector = ctx.connector({"address": address or "funnel"})
    provider = None
    try:
        state, running = connector.project_state()
        seen = ("running" if running else "stopped") if state == "ours" else state
        if address == "funnel" and state == "ours" and running:
            status = connector.status()
            state = status and status["state"]
            provider = ("signed_in" if state == "Running" else "signed_out" if state in SIGNED_OUT else "unknown")
    except (CommandError, compose.RunError, OSError, ValueError):
        seen = "unknown"
    try:
        adapter = standalone_agents.locate(ctx.home)["marker"].exists()
    except CommandError as err:
        adapter = False if err.code == "agents_transport_unsupported" else None
    except (OSError, ValueError, KeyError):
        adapter = None
    return seen, provider, adapter


def _state(ctx, journal):
    """Read only. Anything that cannot be observed is reported as unknown."""
    detail = {"setup": "unknown", "address": None, "publicUrl": None, "capability": None, "listener": None,
              "service": None}
    if journal:
        detail.update(address=journal["address"], publicUrl=journal.get("publicUrl"),
                      setup={"setup": "unfinished", "ready": "ready", "removing": "removing"}[journal["state"]])
    address = journal and journal["address"] or ctx.record and ctx.record.get("address")
    detail["connector"], detail["provider"], detail["adapter"] = _observed(ctx, address)
    body = ctx.health(5)
    if body is not None:
        detail["service"] = "running"
        held = (body.get("capabilities") or {}).get("agents")
        detail["capability"] = held if isinstance(held, bool) else None
        try:
            status, data = ctx.host.owner(ctx.host.select(ctx.home), "GET", agents_setup.AGENTS_PATH)
            if status == 200:
                detail["listener"] = bool(data["status"]["listener"])
        except (CommandError, compose.RunError, OSError, ValueError, KeyError, TypeError):
            pass
    nothing = (detail["connector"], detail["adapter"]) == ("absent", False)
    if journal is None and nothing and not (ctx.record and ctx.record["files"]):
        detail["setup"] = "none"
    return detail


def _health_warnings(detail, record=True):
    warnings = []
    setup, connector = detail["setup"], detail["connector"]
    if setup in ("unfinished", "removing"):
        warnings.append("The public address may still be open. Run aira agents remove.")
    elif setup == "unknown":
        fix = "Run aira agents remove." if record else "Stop what you do not need; AIRA has no record that it made it."
        if connector not in ("absent", "stopped"):
            warnings.append(f"An agents Compose project is {connector}, so the public address may be open. {fix}")
        if detail["adapter"] is not False:
            warnings.append("An agents adapter is, or may be, in the Hermes checkout.")
        if not warnings:
            warnings.append(f"The setup state could not be read. {fix}")
    elif setup == "ready":
        if detail["service"] is None:
            warnings.append("The core could not be verified; run aira doctor.")
        elif detail["capability"] is False:
            warnings.append("The core reports no Hermes gateway. Start it, or run aira doctor.")
        if connector in ("absent", "stopped") or detail["provider"] == "signed_out":
            warnings.append("The public address is down. Run aira agents remove, then set it up again.")
        elif connector != "running" or detail["provider"] == "unknown":
            warnings.append("The connector could not be observed, so the public address may be open.")
    return warnings


def cmd_status(args, host, op):
    home, manifest = _installed(args)
    _refuse_managed(home)
    warnings, record, journal = [], None, None
    try:
        record = agents_owner.proved(home, manifest)
        journal = agents_setup.read_journal(home)
    except (CommandError, OSError, ValueError) as err:
        warnings = [f"{err.message} {err.recovery}".strip()] if isinstance(err, CommandError) else [
            "The agents files could not be read."]
    ctx = agents_setup.Context(args, host, home, manifest, op, record)
    detail = _state(ctx, journal if record else None)
    return _envelope(op, detail, warnings=warnings + _health_warnings(detail, bool(record)))


def _unrecorded():
    return agents_owner.not_owned(
        "<home>/agents holds a journal with no ownership record.",
        "Restore <home>/agents/owned.json, or stop the agents Compose project and remove <home>/agents yourself.")


def _removal(home, record):
    """The journal to remove by. When it is lost or unreadable, the record says what may be there."""
    try:
        journal = agents_setup.read_journal(home)
    except (CommandError, ValueError):
        journal = None
    if journal and record is None:
        raise _unrecorded()
    if journal is None and record is not None:
        journal = {"schemaVersion": 1, "state": "ready", "address": record["address"],
                   "steps": ["connect"] if record["files"] else []}
    return journal


def _nothing_to_remove(ctx, dry_run):
    """No record, so nothing here is proved to be this home's: change nothing, and say what there is."""
    _refuse_managed(ctx.home)
    connector, _, adapter = _observed(ctx, None)
    if connector in ("running", "stopped", "unknown"):
        raise agents_owner.not_owned(
            f"An agents Compose project is {connector} for this home, with no record that this home made it.",
            "Check it, and stop it yourself.")
    if adapter:
        raise agents_owner.not_owned("The agents adapter in this Hermes checkout was not made from this home.",
                                     "Run aira agents remove on the installation that set it up.")
    warnings = []
    directory = ctx.home / "agents"
    if not dry_run and directory.is_dir():
        swept = [agents_owner.sweep(directory / name) for name in (agents_owner.JOURNAL, agents_owner.RECORD)]
        if not any(directory.iterdir()) and (any(swept) or not directory.stat().st_mode & 0o077):
            directory.rmdir()  # A run that died before its record.
    left = agents_owner.strangers(ctx.home)
    if left:
        warnings.append("Left in <home>/agents, not made by AIRA: " + ", ".join(left) + ".")
    if connector == "foreign":
        warnings.append("A Compose project of this name runs from another directory. It was not touched.")
    return _envelope(ctx.op, {"setup": "none", "changed": False, "service": None}, warnings=warnings)


def cmd_remove(args, host, op):
    unattended = args.non_interactive or args.json
    if not args.dry_run and not args.yes and (unattended or not host.interactive()):
        raise args_error("Removal needs an interactive terminal or --yes.")
    home, manifest = _installed(args)
    record = agents_owner.proved(home, manifest)
    ctx = agents_setup.Context(args, host, home, manifest, op, record)
    journal = _removal(home, record)
    if journal is None:
        return _nothing_to_remove(ctx, args.dry_run)
    plan = {"setup": journal["state"], "address": journal["address"],
            "removes": ["public address", "agents connections", "connector project and credential",
                        "gateway adapter"],
            "keeps": ["allowed people", "chats"],
            "warning": "Every connected session is signed out. " + SIGN_OUT, "service": None}
    if not args.json:
        host.say("Removes: " + ", ".join(plan["removes"]) + ". Keeps allowed people and chats.\n" + plan["warning"])
    if args.dry_run:
        return _envelope(op, {**plan, "dryRun": True, "changed": False})
    if record.get("parentRouteId"):
        loc = standalone_agents.locate(home)
        if standalone_agents.marker_of(args, loc, record) is not None:
            standalone_agents.require_stopped(loc, ctx.effects())
    _confirm(args, host, "Remove?", "agents_declined", "Remove")
    with install.DeployLock(home):
        ctx.record = agents_owner.proved(home, manifest)
        current = _removal(home, ctx.record)
        warnings = agents_setup.remove(ctx, current) if current else []
    return _envelope(op, {"setup": "none", "changed": True, "service": None}, warnings=warnings)


def run_agents(args, op, host=None):
    """Entry point. Returns the result envelope."""
    host = host or agents_connector.Host()
    handler = {"setup": cmd_setup, "status": cmd_status, "remove": cmd_remove}[args.agents_command]
    try:
        result = handler(args, host, op)
    except PreflightError as failure:
        result = error_envelope(COMMAND, op, failure.error, checks=failure.checks)
    except CommandError as err:
        result = error_envelope(COMMAND, op, err)
    except compose.RunError:
        result = error_envelope(COMMAND, op, operational_error(
            "docker_unreachable", "Docker state could not be verified.", COMMAND, "Run aira doctor and retry."))
    return result
