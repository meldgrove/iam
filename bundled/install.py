#!/usr/bin/env python3
"""Install into a fresh private directory. Never read credentials from arguments."""

import argparse
import fcntl
import base64
import datetime
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys

HERE = Path(__file__).resolve().parent
APPS = ("iam", "hub", "crm", "helpdesk", "event", "backup")
ORIGIN = re.compile(r"https[:]//(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}")
SERVICES = ("signin", "enrollment", "control", "gate", "reader", "revoker", "edge")


def valid_origin(url):
    return (
        ORIGIN.fullmatch(url) and not url.endswith(".localhost")
        and len(url[8:]) <= 253 and all(len(part) <= 63 for part in url[8:].split("."))
    )


def client_names(origins):
    return ",".join(sorted(set(origins) - {"iam"}))


def configuration(source, *, transfer=False):
    return validate(json.loads(source.read_text()), transfer=transfer)


def validate(data, *, transfer=False):
    fields = {"admin", "origins", "issuer", "version", "webPort", "loginPort"}
    if transfer:
        fields.add("backupAdmin")
        if data.get("retainNativeIssuer") is True:
            fields.add("retainNativeIssuer")
    elif "adminName" in data:
        fields.add("adminName")
        name = data["adminName"]
        if not isinstance(name, str) or not 1 <= len(name.strip()) <= 200 or not name.isprintable():
            raise ValueError("Set a display name of 1 to 200 printable characters")
    if set(data) != fields:
        raise ValueError("Check installation fields")
    if not isinstance(data["origins"], dict) or not {"iam"} <= set(data["origins"]) <= set(APPS):
        raise ValueError("Check app origins")
    urls = [data["issuer"], *data["origins"].values()]
    if len(set(urls)) != len(urls) or not all(
        valid_origin(x) for x in urls
    ):
        raise ValueError("Use distinct canonical HTTPS origins on port 443")
    for name in ("admin", "backupAdmin") if transfer else ("admin",):
        if (
            not re.fullmatch(r"[a-z0-9._+-]+@[a-z0-9.-]+\.[a-z]+", data[name])
            or len(data[name]) > 254
        ):
            raise ValueError("Set the administrator email in lowercase")
    if transfer and data["admin"] == data["backupAdmin"]:
        raise ValueError("Choose two separate administrators")
    if (
        not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,100}(?:@sha256:[0-9a-f]{64})?", data["version"])
        or data["version"] == "latest"
    ):
        raise ValueError("Pin the IAM release")
    ports = (data["webPort"], data["loginPort"])
    if ports[0] == ports[1] or not all(type(p) is int and 1024 <= p <= 65535 for p in ports):
        raise ValueError("Choose distinct loopback ports")
    return data


def write(path, data):
    with path.open("x") as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())


def replace_file(path, data):
    tmp = path.with_suffix(".new")
    tmp.unlink(missing_ok=True)
    write(tmp, data)
    tmp.replace(path)


def save(path, values):
    text = ""
    for key, value in values.items():
        if any(c in str(value) for c in "'\r\n"):
            raise ValueError("Invalid setting")
        text += f"{key}='{value}'\n"
    replace_file(path, text)


def expiry():
    return (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(days=90)).strftime(
        "%Y-%m-%dT%H:%M:%SZ"
    )


def compose(state, *args, data=None, capture=False, staging=False, archive=None):
    # Do not let an inherited OIDC_*, COMPOSE_FILE or project name override this installation.
    env = {
        k: os.environ[k]
        for k in ("PATH", "HOME", "XDG_RUNTIME_DIR", "DOCKER_HOST", "DOCKER_CONFIG", "TMPDIR")
        if k in os.environ
    }
    file = state / (".bootstrap" if staging else ".env")
    return subprocess.run(
        ["docker", "compose", "--env-file", str(file), *args],
        env=env,
        cwd=HERE.parent,
        input=data,
        stdin=archive,
        stderr=subprocess.DEVNULL if archive else None,
        text=archive is None,
        check=True,
        stdout=subprocess.PIPE if capture else sys.stderr,
    ).stdout


def operation(state, action, staging=False, next_expiry=None):
    return compose(
        state,
        "run",
        "--rm",
        "-T",
        "--no-deps",
        *(["-e", f"EXPIRY={next_expiry}"] if next_expiry else []),
        "identity-setup",
        "node",
        "bundled/setup.mjs",
        action,
        staging=staging,
        capture=True,
    )


ROLES = ("reader", "gate", "revoker", "recovery", "enroll", "runtime")


def prepare(state, cfg, *, source_key=None):
    if state.is_relative_to(HERE.parent) or any(c in str(state) + str(HERE) for c in ":$'\n\r"):
        raise ValueError("Choose a private state directory outside the source checkout")
    state.mkdir(mode=0o700)
    for name in (
        "keys/login",
        "clients",
        "registration",
        "enroll",
        "status",
        "control",
        "reader",
        "withdraw",
        "custodians",
    ):
        (state / name).mkdir(parents=True)
    for name in ("reader", "control"):
        # The web UID can traverse only these two single-socket bind mounts.
        (state / name).chmod(0o711)
    write(state / "keys/master.key", secrets.token_hex(16))
    write(state / "installation.json", json.dumps(cfg))
    pg = secrets.token_hex(32)
    values = {
        k.upper(): secrets.token_hex(32)
        for k in (
            *ROLES,
            "identity_password",
            "auth_secret",
            "cookie_key",
            "healthcheck_token",
            "updater_token",
        )
    }
    values.update(
        COMPOSE_PROJECT_NAME="iam-" + secrets.token_hex(8),
        COMPOSE_FILE=":".join(
            str(HERE.parent / n)
            for n in ("compose.yaml", "compose.postgres.yaml", "compose.bundled.yaml")
        ),
        BUNDLE_UID=f"{os.getuid()}:{os.getgid()}",
        BUNDLE_DIR=state,
        IDENTITY_ROLES=json.dumps(
            json.loads((HERE / "roles.json").read_text()), separators=(",", ":")
        ),
        POSTGRES_PASSWORD=pg,
        DATABASE_URL=f"postgres://iam:{pg}@postgres:5432/iam",
        IAM_BUNDLED=1,
        APP_URL=cfg["origins"]["iam"],
        OIDC_ISSUER=cfg["issuer"],
        IAM_VERSION=cfg["version"],
        HUB_ORIGIN=cfg["origins"].get("hub", ""),
        BUNDLED_APPS=client_names(cfg["origins"]),
        LOGIN_HOST=cfg["issuer"][8:],
        IAM_PORT=cfg["webPort"],
        IAM_LOGIN_PORT=cfg["loginPort"],
        TOKEN_EXPIRY=expiry(),
        ENCRYPTION_KEY=base64.urlsafe_b64encode(secrets.token_bytes(32)).decode(),
    )
    if source_key is not None:
        values.update(ENCRYPTION_KEY=source_key, READ_ONLY=1)
    save(
        state / ".bootstrap",
        dict(
            values,
            IDENTITY_START="start-from-init",
            BUNDLED_KEY_PATH="/keys",
            BUNDLED_KEY_READ_ONLY="false",
            BOOTSTRAP_PASSWORD=secrets.token_hex(32) + "Aa1!",
            MEMBERS="0",
            OIDC_CLIENT_ID="0",
            OIDC_CLIENT_SECRET=secrets.token_hex(32),
        ),
    )
    return values


def install(state, source):
    install_config(state, configuration(source))


def install_config(state, cfg):
    values = prepare(state, cfg)
    compose(state, "up", "-d", "--wait", "postgres", "identity-db", staging=True)
    compose(state, "run", "--rm", "--no-deps", "-T", "migrate", staging=True)
    finish(state, values)


def passkey_history(state, values, *, staging=False):
    database = values.get("BUNDLED_PROVIDER_DB", "postgres")
    password = values.setdefault("PASSKEY_HISTORY_PASSWORD", secrets.token_hex(32))
    if not re.fullmatch("[a-z][a-z0-9_]{0,62}", database) or not re.fullmatch("[0-9a-f]{64}", password):
        raise ValueError("Check provider database settings")
    if not staging:
        # Persist the new secret before creating the role so a retry uses the same one.
        save(state / ".env", values)
    compose(
        state, "exec", "-T", "identity-db", "psql", "-Xq", "-v", "ON_ERROR_STOP=1",
        "-U", "postgres", "-d", database,
        data=f"\\set password {password}\n" + (HERE / "passkey-history.sql").read_text(),
        staging=staging,
    )


def finish(state, values, *, transfer=False):
    sql = "".join(f"\\set {role} {values[role.upper()]}\n" for role in ROLES)
    sql += "\n".join(
        (HERE / name).read_text()
        for name in ("access.sql", "recovery.sql", "directory.sql", "reserve.sql", "passkeys.sql")
    )
    compose(
        state,
        "exec",
        "-T",
        "postgres",
        "psql",
        "-Xq",
        "-U",
        "iam",
        "-d",
        "iam",
        "-v",
        "ON_ERROR_STOP=1",
        data=sql,
        staging=True,
    )
    compose(state, "up", "-d", "provider", staging=True)
    try:
        operation(state, "transfer" if transfer else "setup", staging=True)
    finally:
        # Never leave the bootstrap provider running after a partial setup.
        compose(state, "rm", "-sf", "provider", staging=True)
    passkey_history(state, values, staging=True)
    (state / "keys/login/login.pat").chmod(0o600)
    # No public listener until retirement of the setup token is proven.
    values.update(
        json.loads((state / "iam.json").read_text()),
        # Keep the read-only mount for operators rolling back the Compose file.
        IDENTITY_KEYS=f"{state}/keys/master.key:/keys/master.key:ro",
    )
    (state / "iam.json").unlink()
    save(state / ".env", values)
    (state / ".bootstrap").unlink()
    start(state, worker=not transfer)


def start(state, *, worker=True):
    compose(state, "up", "-d", "--wait", "provider", *SERVICES, "web", *(["worker"] if worker else []))


def rotate(state, values):
    env = state / ".env"
    rotation = state / "rotation.pending"
    if not rotation.exists():
        write(rotation, "rotate")
    compose(state, "stop", *SERVICES)
    compose(state, "up", "-d", "--wait", "provider")
    values["TOKEN_EXPIRY"] = expiry()
    operation(state, "rotate", next_expiry=values["TOKEN_EXPIRY"])
    save(env, values)
    rotation.unlink()
    compose(state, "up", "-d", "--force-recreate", "--no-deps", *SERVICES)
    print("Rotated service credentials. Next expiry", values["TOKEN_EXPIRY"])


def registration_choice(app, origin, iam, pending):
    if not sys.stdin.isatty() or not sys.stdout.isatty():
        raise ValueError("Confirm the application in a private terminal")
    print("Register", app, "at", origin, "with IAM at", iam)
    if pending:
        print("Type cancel to abandon this request only if the provider project is empty.")
    answer = input("Verify the owner and type the permanent app domain > ")
    if pending and answer == "cancel":
        return "cancel"
    if answer != origin[8:]:
        raise ValueError("Application domain did not match")
    return "add"


def add_app(state, values, app, origin):
    # A retry may only finish the exact registration that was interrupted.
    cfg_file = state / "installation.json"
    cfg = configuration(cfg_file, transfer="backupAdmin" in json.loads(cfg_file.read_text()))
    origins = cfg["origins"]
    if (app not in APPS[1:] or not valid_origin(origin)
            or cfg["issuer"] != values["OIDC_ISSUER"] or origins["iam"] != values["APP_URL"]
            or origin == cfg["issuer"] or any(v == origin for k,v in origins.items() if k != app)):
        raise ValueError("Check application and distinct HTTPS origin")
    marker = state / "app.pending"
    request = json.dumps(dict(app=app, origin=origin))
    before = client_names({k: v for k,v in origins.items() if k != app})
    after = client_names(dict(origins, **{app: origin}))
    pending = marker.exists()
    if pending:
        if (marker.read_text() != request or origins.get(app, origin) != origin
                or values.get("BUNDLED_APPS") not in (before, after)):
            raise ValueError("Finish the same app registration first")
    else:
        if (app in origins or values.get("BUNDLED_APPS") != before
                or not (state / "registration" / (app + ".pat")).is_file()
                or (state / "clients" / (app + ".env")).exists()):
            raise ValueError("App already configured or no registration available")
    choice = registration_choice(app, origin, origins["iam"], pending)
    if choice == "cancel":
        if app in origins or values.get("BUNDLED_APPS") != before:
            raise ValueError("Registration already published")
        operation(state, "cancel-add")
        print("Cancelled the empty registration for", app)
        return
    if not pending:
        replace_file(marker, request)
    # Both settings files are committed only after the private handoff exists.
    # A retry during cleanup no longer needs the staged secret or slot.
    if app in origins and values.get("BUNDLED_APPS") == after:
        if not (state / "clients" / (app + ".env")).is_file():
            raise ValueError("Missing published client")
    else:
        operation(state, "add")
    origins[app] = origin
    replace_file(cfg_file, json.dumps(cfg))
    values.update(BUNDLED_APPS=after, HUB_ORIGIN=origins.get("hub", ""))
    save(state / ".env", values)
    if app == "hub":
        # Pick up the switcher origin without starting a stopped transfer worker.
        compose(state, "up", "-d", "--wait", "--no-deps", "web")
    for suffix in (".credentials", ".json"):
        (state / "registration" / (app + suffix)).unlink(missing_ok=True)
    marker.unlink()
    print("Registered", app, "at", origin, "using", state / "clients" / (app + ".env"))


def guide(version):
    if not sys.stdin.isatty() or not sys.stdout.isatty():
        raise ValueError("Use a private terminal")
    print("New installation. Set up DNS for the apps and a permanent sign-in host first.")
    def origin(label):
        host = input(label + " domain > ").strip().lower().removeprefix("https://")
        if not valid_origin("https://" + host):
            raise ValueError("Use a domain without a path or port")
        return "https://" + host

    issuer = origin("Passkey sign-in")
    origins = {"iam": origin("IAM")}
    selected = input("Apps to connect (hub crm helpdesk event backup, blank for IAM alone) > ").split()
    if len(set(selected)) != len(selected) or not set(selected) <= set(APPS[1:]):
        raise ValueError("Choose each supported app at most once")
    for app in selected:
        origins[app] = origin(app.upper())
    admin = input("First superadmin email > ").strip().lower()
    name = input("First superadmin display name [Administrator] > ").strip()
    cfg = dict(origins=origins, issuer=issuer, admin=admin, version=version,
               webPort=int(input("IAM loopback port [8000] > ") or 8000),
               loginPort=int(input("Sign-in loopback port [8001] > ") or 8001))
    if name:
        cfg["adminName"] = name
    validate(cfg)
    print("First administrator", admin, "on", origins["iam"])
    for name in selected:
        print(name, origins[name])
    if input("Confirm the permanent sign-in domain > ") != issuer[8:]:
        raise ValueError("Sign-in origin not confirmed")
    return cfg


def main():
    os.umask(0o077)
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("action", choices=("install", "start", "first", "email-logins", "rotate", "add", "guide", "passkey-history"))
    cli.add_argument("state", type=Path)
    cli.add_argument("config", nargs="?")
    cli.add_argument("origin", nargs="?")
    args = cli.parse_args()
    if args.action == "add":
        if not args.config or not args.origin or str(args.config) not in APPS[1:]:
            cli.error("Supply app and HTTPS origin")
    elif args.origin or (args.config is not None) != (args.action in ("install", "guide")):
        cli.error("Only install takes a configuration file")
    if args.state.is_symlink() or args.state.absolute() != args.state.resolve():
        raise ValueError("Choose a direct installation path")
    state = args.state.resolve()
    if args.action in ("install", "guide"):
        cfg = guide(args.config) if args.action == "guide" else configuration(Path(args.config))
        install_config(state, cfg)
        print("Configure HTTPS for IAM and login on loopback ports", cfg["webPort"], "and", cfg["loginPort"])
        print("Run ./meldgrove bundled iam first", state, "in a private terminal.")
        print("Private app settings:", state / "clients")
        return
    if (
        state.stat().st_mode & 0o077
        or state.stat().st_uid != os.getuid()
        or not (state / ".env").is_file()
    ):
        raise ValueError("Use an existing private installation directory")
    lock = (state / ".lock").open("a")
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    if (state / "update.pending").exists():
        raise ValueError("Finish the interrupted update first")
    if (state / "snapshot.pending").exists():
        raise ValueError("Restore or retire the pending snapshot before restarting")
    env = state / ".env"
    if env.is_symlink() or env.stat().st_uid != os.getuid() or env.stat().st_mode & 0o077:
        raise ValueError("Check settings ownership and permissions")
    values = {}
    for line in env.read_text().splitlines():
        key, value = line.split("=", 1)
        if key in values or not re.fullmatch("'[^']*'", value):
            raise ValueError("Check settings format")
        values[key] = value[1:-1]
    expected = ":".join(
        str(HERE.parent / n)
        for n in ("compose.yaml", "compose.postgres.yaml", "compose.bundled.yaml")
    )
    if (
        values["IAM_BUNDLED"] != "1"
        or values["BUNDLE_DIR"] != str(state)
        or values["COMPOSE_FILE"] != expected
        or not re.fullmatch("iam-[a-f0-9]{16}", values["COMPOSE_PROJECT_NAME"])
    ):
        raise ValueError("Settings belong to a different installation")
    if (state / "app.pending").exists() and args.action != "add":
        raise ValueError("Complete the pending app registration first")
    rotation = state / "rotation.pending"
    if rotation.exists() and args.action != "rotate":
        raise ValueError("Finish the interrupted rotation before restarting")
    pending = state / "sessions.pending"
    if pending.exists():
        generation = pending.read_text()
        if (
            args.action != "start"
            or not re.fullmatch("[0-9a-f]{32}", generation)
            or values.get("BUNDLED_IAM_DB") != "mg_iam_" + generation
            or values.get("BUNDLED_PROVIDER_DB") != "mg_provider_" + generation
            or values["DATABASE_URL"]
            != "postgres://iam:"
            + values["POSTGRES_PASSWORD"]
            + "@postgres:5432/mg_iam_"
            + generation
        ):
            raise ValueError("Start the activated restore before issuing or rotating credentials")
        # No public services until ZITADEL has acknowledged every session removal.
        # Leave the marker in place after any interruption, so start can retry.
        compose(state, "up", "-d", "--wait", "postgres", "provider")
        operation(state, "close-sessions")
        pending.unlink()
    if args.action == "add":
        add_app(state, values, str(args.config), args.origin)
    elif args.action == "passkey-history":
        passkey_history(state, values)
    elif args.action == "start":
        start(state)
    elif args.action == "email-logins":
        result = json.loads(operation(state, "email-logins"))
        print("Changed sign-in names", result["changed"], "Skipped", result["skipped"])
    elif args.action == "first":
        if not sys.stdout.isatty():
            raise ValueError("Open a private interactive terminal for the first enrollment")
        result = json.loads(operation(state, "first"))
        print("Sign-in name", result["login"])
        print("Subject", result["subject"])
        print("Single-use code, expires in five minutes", result["code"])
    else:
        rotate(state, values)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, TypeError, KeyError, subprocess.CalledProcessError) as exc:
        sys.exit(
            "Installation stopped. Check input, service logs and private state. "
            + type(exc).__name__
        )
