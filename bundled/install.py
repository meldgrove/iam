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


def configuration(source, *, transfer=False):
    data = json.loads(source.read_text())
    fields = {"admin", "origins", "issuer", "version", "webPort", "loginPort"}
    if transfer:
        fields.add("backupAdmin")
    if set(data) != fields:
        raise ValueError("Check installation fields")
    if set(data["origins"]) != ({"iam", "hub"} if transfer else set(APPS)):
        raise ValueError("Check app origins")
    urls = [data["issuer"], *data["origins"].values()]
    if len(set(urls)) != len(urls) or not all(
        ORIGIN.fullmatch(x) and not x.endswith(".localhost") for x in urls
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
        not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,100}", data["version"])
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


def save(path, values):
    tmp = path.with_suffix(".new")
    tmp.unlink(missing_ok=True)
    text = ""
    for key, value in values.items():
        if any(c in str(value) for c in "'\r\n"):
            raise ValueError("Invalid setting")
        text += f"{key}='{value}'\n"
    write(tmp, text)
    tmp.replace(path)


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
        HUB_ORIGIN=cfg["origins"]["hub"],
        LOGIN_HOST=cfg["issuer"][8:],
        IAM_PORT=cfg["webPort"],
        IAM_LOGIN_PORT=cfg["loginPort"],
        TOKEN_EXPIRY=expiry(),
        ENCRYPTION_KEY=base64.urlsafe_b64encode(secrets.token_bytes(32)).decode(),
    )
    if source_key is not None:
        values.update(ENCRYPTION_KEY=source_key, READ_ONLY=1, BUNDLED_HUB_ONLY=1)
    save(
        state / ".bootstrap",
        dict(
            values,
            IDENTITY_START="start-from-init",
            IDENTITY_KEYS=f"{state}/keys:/keys",
            BOOTSTRAP_PASSWORD=secrets.token_hex(32) + "Aa1!",
            MEMBERS="0",
            OIDC_CLIENT_ID="0",
            OIDC_CLIENT_SECRET=secrets.token_hex(32),
        ),
    )
    return values


def install(state, source):
    values = prepare(state, configuration(source))
    compose(state, "up", "-d", "--wait", "postgres", "identity-db", staging=True)
    compose(state, "run", "--rm", "--no-deps", "-T", "migrate", staging=True)
    finish(state, values)


def finish(state, values, *, transfer=False):
    sql = "".join(f"\\set {role} {values[role.upper()]}\n" for role in ROLES)
    sql += "\n".join(
        (HERE / name).read_text()
        for name in ("access.sql", "recovery.sql", "directory.sql", "reserve.sql")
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
    (state / "keys/login/login.pat").chmod(0o600)
    # No public listener until retirement of the setup token is proven.
    values.update(
        json.loads((state / "iam.json").read_text()),
        IDENTITY_KEYS=f"{state}/keys/master.key:/keys/master.key:ro",
    )
    (state / "iam.json").unlink()
    save(state / ".env", values)
    (state / ".bootstrap").unlink()
    start(state, worker=not transfer)


def start(state, *, worker=True):
    compose(state, "up", "-d", "--wait", "provider", *SERVICES, "web", *(["worker"] if worker else []))


def main():
    os.umask(0o077)
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("action", choices=("install", "start", "first", "rotate"))
    cli.add_argument("state", type=Path)
    cli.add_argument("config", type=Path, nargs="?")
    args = cli.parse_args()
    if args.state.is_symlink() or args.state.absolute() != args.state.resolve():
        raise ValueError("Choose a direct installation path")
    state = args.state.resolve()
    if args.action == "install":
        if not args.config:
            cli.error("Supply the installation JSON")
        install(state, args.config)
        print("Installed. Set up HTTPS, then run first from a private terminal.")
        return
    if (
        state.stat().st_mode & 0o077
        or state.stat().st_uid != os.getuid()
        or not (state / ".env").is_file()
    ):
        raise ValueError("Use an existing private installation directory")
    lock = (state / ".lock").open("a")
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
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
    if args.action == "start":
        start(state)
    elif args.action == "first":
        if not sys.stdout.isatty():
            raise ValueError("Open a private interactive terminal for the first enrollment")
        result = json.loads(operation(state, "first"))
        print("Sign-in name", result["login"])
        print("Subject", result["subject"])
        print("Single-use code, expires in five minutes", result["code"])
    else:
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


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, TypeError, KeyError, subprocess.CalledProcessError) as exc:
        sys.exit(
            "Installation stopped. Check input, service logs and private state. "
            + type(exc).__name__
        )
