#!/usr/bin/env python3
"""Scheduled maintenance of one live bundled installation. See bundled-operations.md."""

import argparse
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import fcntl
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import tarfile
import time
from urllib.parse import urlsplit
from uuid import UUID

import install
import snapshot as snap
from snapshot import require

IMAGE = "ghcr.io/meldgrove/iam"
# The verifier is part of the trusted checkout. It never receives the Docker socket.
UPDATER = "ghcr.io/meldgrove/updater@sha256:cbfa24041fdfb160ec5c8127144c2c4c482b4194139db7d67b7244f8fd766d63"
DIGEST = r"sha256:[a-f0-9]{64}"
RELEASE = r"(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})"
SERVICES = ("provider", *install.SERVICES, "web", "worker")
WAIT = ("--wait", "--wait-timeout", "180")
FAILED = (ValueError, KeyError, TypeError, OSError, subprocess.SubprocessError)


def docker(*args):
    return subprocess.run(
        ["docker", *args], check=True, capture_output=True, timeout=300
    ).stdout.decode().strip()


def signed(tag):
    result = docker(
        "run", "--rm", "--cap-drop=ALL", "--security-opt=no-new-privileges",
        UPDATER, "verify-image", IMAGE + ":" + tag, "--repo", "meldgrove/iam",
    )
    verified = re.fullmatch(
        rf"signed: {re.escape(IMAGE + ':' + tag)} \(({DIGEST})\) is ({RELEASE}), "
        r"signed by Meldgrove's release workflow for meldgrove/iam \(.+\)\.", result
    )
    require(verified)
    return verified[2] + "@" + verified[1]


def contract(pin):
    # Compare both signed runtimes. Exclude changes to identity services,
    # migrations and startup scripts even within a compatible release series.
    result = docker(
        "run", "--rm", "--pull=never", "--read-only", "--network=none", "--cap-drop=ALL",
        "--security-opt=no-new-privileges", "--entrypoint=/bin/sh", IMAGE + ":" + pin,
        "-ec", "cd /app && test -f bundled/install.py && test -d apps/server/drizzle && "
        "find bundled apps/server/drizzle /usr/local/bin/docker-entrypoint.sh -type f "
        "-exec sha256sum {} +",
    )
    require(" bundled/install.py" in result and " apps/server/drizzle/" in result)
    return sorted(result.splitlines())


def update_plan(state, installed, check=False):
    require(re.fullmatch(rf"{RELEASE}(?:@{DIGEST})?", installed))
    version = installed.partition("@")[0]
    series, patch = version.rsplit(".", 1)
    target = signed(series)
    newer = target.partition("@")[0]
    require(newer.rsplit(".", 1)[0] == series)
    if newer == version:
        require("@" not in installed or target == installed)
        return None
    require(int(newer.rsplit(".", 1)[1]) > int(patch))
    previous = signed(version)
    require(previous.partition("@")[0] == version and installed in (version, previous))
    if not check:
        for pin in previous, target:
            docker("pull", IMAGE + ":" + pin)
        web = snap.compose(state, "ps", "-q", "web").decode().strip()
        require(re.fullmatch("[a-f0-9]{12,64}", web))
        require(
            docker("inspect", "--format={{.Image}}", web)
            == docker("image", "inspect", "--format={{.Id}}", IMAGE + ":" + previous)
        )
        require(contract(previous) == contract(target))
    return {"previous": previous, "target": target}


def probe(port, host, path):
    conn = http.client.HTTPConnection("127.0.0.1", int(port), timeout=3)
    try:
        conn.request("GET", path, headers={"Host": host})
        response = conn.getresponse()
        require(response.status == 200)
        return json.loads(response.read(65536))
    finally:
        conn.close()


def healthy(state, values):
    for attempt in range(30):
        try:
            require(probe(values["IAM_PORT"], values["APP_URL"][8:], "/-/readyz")["status"] == "ok")
            info = probe(values["IAM_LOGIN_PORT"], values["LOGIN_HOST"], "/.well-known/openid-configuration")
            require(info["issuer"] == values["OIDC_ISSUER"])
            running = snap.compose(state, "ps", "--services", "--status", "running")
            require(sorted(running.decode().split()) == sorted((*SERVICES, "postgres", "identity-db")))
            return
        except (ValueError, KeyError, OSError, http.client.HTTPException):
            if attempt == 29:
                raise ValueError("Check readiness")
            time.sleep(1)


def start(state, values):
    # Keep both database containers and their current volumes. No auto-migration.
    preserve = [] if (state / "update.pending").exists() else ["--no-recreate"]
    for services in [("provider",), (*install.SERVICES, "web", "worker")]:
        snap.compose(state, "up", "-d", "--no-deps", "--pull", "never", *preserve, *WAIT, *services)
    healthy(state, values)


def switch(state, values, pin):
    require(re.fullmatch(rf"{RELEASE}@{DIGEST}", pin))
    snap.compose(state, "stop", *SERVICES)
    snap.stopped(state)
    values["IAM_VERSION"] = pin
    install.save(state / ".env", values)
    snap.sync_directory(state)
    start(state, values)


def upgrade(state, values, plan, recover=False):
    journal = state / "update.pending"
    if not recover:
        snap.create(journal, snap.encode(plan))
    try:
        if recover:
            switch(state, values, plan["previous"])
        else:
            switch(state, values, plan["target"])
    except FAILED:
        if recover:
            raise
        # A patch can have served requests. Never replay a dump or earlier secrets.
        switch(state, values, plan["previous"])
        journal.unlink()
        snap.sync_directory(state)
        print("Update failed. Previous signed code passed readiness on the live databases.")
        raise
    journal.unlink()
    snap.sync_directory(state)
    print("Running verified release", values["IAM_VERSION"])


def encryption(cert):
    return [
        "openssl", "cms", "-encrypt", "-binary", "-stream", "-outform", "DER",
        "-aes-256-gcm", "-recip", str(cert), "-keyopt", "rsa_padding_mode:oaep",
        "-keyopt", "rsa_oaep_md:sha256",
    ]


def private_files(state):
    for name in (*snap.FILES, ".env", "installation.json", "witness.json"):
        yield state / name
    for name in ("clients", "custodians", "registration"):
        folder = state / name
        if folder.exists():
            snap.private(folder, directory=True)
            for path in folder.iterdir():
                if name != "custodians" or path.name in ("1.pem", "2.pem"):
                    yield path


def archive(state, vault, destination, cert):
    # Only ciphertext reaches the destination. Never include a witness private key.
    generation = snap.read(state / "snapshot.pending").decode()
    require(re.fullmatch("[a-f0-9]{32}", generation))
    target = destination / (generation + ".cms")
    partial = target.with_suffix(".partial")
    with partial.open("x+b") as output:
        with subprocess.Popen(encryption(cert), stdin=subprocess.PIPE, stdout=output) as proc:
            with proc.stdin, tarfile.open(fileobj=proc.stdin, mode="w|") as backup:
                # Keep empty directories and permissions. Never archive live sockets.
                backup.add(state, "state", recursive=False)
                backup.add(vault, "snapshot", recursive=False)
                for folder in ("keys", "keys/login", "enroll", "status", "custodians",
                               "clients", "registration", "reader", "control", "withdraw"):
                    path = state / folder
                    if path.exists():
                        require(path.is_dir() and path.resolve() == path)
                        backup.add(path, "state/" + folder, recursive=False)
                for path in (*private_files(state), state / "snapshot.pending"):
                    snap.private(path, readable=True)
                    backup.add(path, "state/" + str(path.relative_to(state)), recursive=False)
                for name in (*snap.STORES, "manifest"):
                    snap.private(vault / name)
                    backup.add(vault / name, "snapshot/" + name, recursive=False)
            require(proc.wait() == 0)
        os.fsync(output.fileno())
        output.seek(0)
        checksum = snap.copy_digest(output)
    os.link(partial, target)
    partial.unlink()
    snap.sync_directory(destination)
    print("Encrypted archive", target.name, "SHA-256", checksum, flush=True)


def new_clusters(state, values):
    snap.stopped(state)
    for store, (_, owner) in snap.STORES.items():
        # Require the default database and role inventory of a new Compose pair.
        databases = "iam,postgres" if store == "iam" else "postgres"
        require(snap.sql(state, store, "postgres", f"""
          SELECT (SELECT string_agg(rolname, ',' ORDER BY rolname)
                    FROM pg_roles WHERE left(rolname, 3) <> 'pg_') = '{owner}'
             AND (SELECT string_agg(datname, ',' ORDER BY datname)
                    FROM pg_database WHERE NOT datistemplate) = '{databases}';
        """) == "t")
        for db in databases.split(","):
            require(snap.sql(state, store, db, """
              SELECT NOT EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
                WHERE left(n.nspname, 3) <> 'pg_' AND n.nspname <> 'information_schema');
            """) == "t")
    for role in install.ROLES:
        require(re.fullmatch("[0-9a-f]{64}", values[role.upper()]))


def create_roles(state, values):
    # Only after the independent witness has accepted this exact sealed pair.
    # No grants here. Each verified dump contains its own object permissions.
    if "PASSKEY_HISTORY_PASSWORD" in values:
        password = values["PASSKEY_HISTORY_PASSWORD"]
        require(re.fullmatch("[0-9a-f]{64}", password))
        snap.sql(state, "provider", "postgres", f"CREATE ROLE bundled_history LOGIN PASSWORD '{password}';")
    roles = "".join(
        f"CREATE ROLE bundled_{role} LOGIN PASSWORD '{values[role.upper()]}';"
        for role in install.ROLES
    )
    snap.sql(state, "iam", "iam", "BEGIN;" + roles + "COMMIT;")


def run(state, destination, cert, *, check=False, updates=False, hold=False, recover=False, rebuild=None):
    snap.private(state, directory=True)
    with (state / ".lock").open("a") as lock:
        snap.private(state / ".lock")
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        pending = state / "snapshot.pending"
        update = state / "update.pending"
        allowed = {update} if recover else {pending} if rebuild else set()
        require(set(state.glob("*.pending")) == allowed)
        values = snap.settings(state)
        if rebuild:
            require(rebuild.is_absolute() and not rebuild.is_relative_to(state)
                    and not rebuild.is_relative_to(snap.ROOT))
            new_clusters(state, values)
            snap.use(state, rebuild, values, snap.databases(values), pending, "restore", prepare=create_roles)
            return
        if recover:
            upgrade(state, values, json.loads(snap.read(update)), recover=True)
            return
        require(not hold or not updates)
        snap.private(destination, directory=True)
        snap.private(state.parent, directory=True)
        # The backup agent can read this directory recursively.
        for private_root in state, snap.ROOT:
            require(not destination.is_relative_to(private_root)
                    and not private_root.is_relative_to(destination))
        snap.private(cert, readable=True)
        require(not cert.is_relative_to(destination) and not cert.is_relative_to(state))
        subprocess.run(["openssl", "x509", "-in", cert, "-checkend", "0", "-noout"], check=True)
        subprocess.run(encryption(cert), input=b"probe", stdout=subprocess.DEVNULL, check=True)
        names = snap.databases(values)
        healthy(state, values)
        # Reject busy recovery, enrollment or withdrawal before the outage too.
        snap.fingerprints(state, values, names)
        snap.remote(state, "ready", secrets.token_hex(16), snap.binding(state, values))
        for path in private_files(state):
            snap.private(path, readable=True)
        expires = datetime.strptime(values["TOKEN_EXPIRY"], "%Y-%m-%dT%H:%M:%SZ")
        remaining = expires.replace(tzinfo=timezone.utc) - datetime.now(timezone.utc)
        require(remaining > timedelta(0))
        print("Service token expiry", values["TOKEN_EXPIRY"])
        plan = None
        problem = False
        if updates:
            try:
                plan = update_plan(state, values["IAM_VERSION"], check)
                print("Available update", plan["target"] if plan else "none")
            except FAILED:
                if check:
                    raise
                print("Update check failed. Continuing rotation and backup.")
                problem = True
        if check:
            return
        if not hold and remaining <= timedelta(days=21):
            install.rotate(state, values)
            healthy(state, values)
        vault = state.parent / ("snapshot-" + secrets.token_hex(16))
        print("Private snapshot path", vault, flush=True)
        snap.capture(state, vault, values, names, pending)
        archive(state, vault, destination, cert)
        if hold:
            return
        snap.use(state, vault, values, names, pending, "resume")
        if plan:
            upgrade(state, values, plan)
        else:
            start(state, values)
        for name in (*snap.STORES, "manifest"):
            (vault / name).unlink()
        vault.rmdir()
        require(not problem)


def backup_settings(path, state, destination):
    # The agent can read the entire destination, and the state goes into the archive.
    require(not any(path.is_relative_to(root.resolve()) for root in (state, destination, snap.ROOT)))
    config = json.loads(snap.read(path))
    origin = urlsplit(config["url"])
    require(origin.scheme == "https" and origin.hostname and origin.username is None
            and origin.path in ("", "/") and not origin.query and not origin.fragment)
    require(re.fullmatch(r"mgp_[a-zA-Z0-9_-]{43}", config["token"]))
    return origin.hostname, origin.port, config["token"]


def report(settings, status, run_id=None):
    """Report only the phase and Backup's receipt. Never follow redirects or print responses."""
    host, port, token = settings
    try:
        conn = http.client.HTTPSConnection(host, port, timeout=5)
        try:
            event = {"status": status}
            if run_id:
                event["runId"] = run_id
            conn.request("POST", "/api/preparation/v1/report", json.dumps(event), {
                "Authorization": "Bearer " + token, "Content-Type": "application/json",
            })
            response = conn.getresponse()
            require(response.status == 200)
            receipt = str(UUID(json.loads(response.read(1024))["runId"]))
            require(not run_id or receipt == run_id)
            return receipt
        finally:
            conn.close()
    except (ValueError, KeyError, TypeError, AttributeError, OSError, http.client.HTTPException):
        # The scheduler may keep traffic closed on a nonzero exit. Delivery must
        # neither prevent service recovery nor mask a maintenance failure.
        print("Could not report preparation to Backup:", status, file=sys.stderr)


@contextmanager
def preparation(settings):
    run_id = report(settings, "started") if settings else None
    outcome = "failed"
    try:
        yield
        # run() returns only after start() has verified the original services,
        # IAM readiness and the issuer in discovery, including after an update.
        outcome = "succeeded"
    finally:
        if run_id:
            report(settings, outcome, run_id)


def main():
    os.umask(0o077)
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("state", type=Path)
    cli.add_argument("destination", type=Path, nargs="?")
    cli.add_argument("certificate", type=Path, nargs="?")
    cli.add_argument("--updates", action="store_true")
    cli.add_argument("--backup-report", type=Path, metavar="FILE",
                     help="Private JSON file with Backup URL and preparation token")
    mode = cli.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true")
    mode.add_argument("--hold", action="store_true")
    mode.add_argument("--recover-update", action="store_true")
    mode.add_argument("--rebuild", type=Path, metavar="SNAPSHOT")
    args = cli.parse_args()
    if args.recover_update or args.rebuild:
        if args.destination or args.updates:
            cli.error("Use recovery actions with only the state path")
    elif not args.certificate or (args.hold and args.updates):
        cli.error("Supply destination and certificate. --hold excludes --updates")
    settings = None
    if args.backup_report:
        if args.hold or args.recover_update or args.rebuild:
            cli.error("Backup reporting is only for scheduled maintenance")
        settings = backup_settings(args.backup_report, args.state, args.destination)
    with preparation(None if args.check else settings):
        run(args.state, args.destination, args.certificate, check=args.check, updates=args.updates,
            hold=args.hold, recover=args.recover_update, rebuild=args.rebuild)


if __name__ == "__main__":
    try:
        main()
    except FAILED as error:
        sys.exit("Maintenance failed. Check service health and the operations guide. " + type(error).__name__)
