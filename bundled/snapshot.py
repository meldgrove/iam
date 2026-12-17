#!/usr/bin/env python3
"""Cold, single-use IAM and ZITADEL snapshots. See docs/bundled-restore.md."""

import argparse
import base64
from contextlib import ExitStack
import fcntl
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import socket
import stat
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
STORES = {"iam": ("postgres", "iam"), "provider": ("identity-db", "postgres")}
WRITERS = (
    "web",
    "worker",
    "migrate",
    "provider",
    "edge",
    "signin",
    "reader",
    "control",
    "gate",
    "revoker",
    "enrollment",
    "updater",
    "backup-agent",
)
FILES = (
    "keys/master.key",
    "keys/login/login.pat",
    "enroll/submit.pat",
    "status/sessions.pat",
    "recovery.pat",
    "revoker.pat",
)
STABLE = (
    "APP_URL",
    "OIDC_ISSUER",
    "OIDC_CLIENT_ID",
    "OIDC_CLIENT_SECRET",
    "IAM_VERSION",
    "COMPOSE_PROJECT_NAME",
    "AUTH_SECRET",
    "ENCRYPTION_KEY",
    "COOKIE_KEY",
    "MEMBERS",
    "IDENTITY_PASSWORD",
    "POSTGRES_PASSWORD",
    "GATE",
    "REVOKER",
    "RECOVERY",
    "ENROLL",
    "READER",
    "RUNTIME",
)


def require(ok):
    if not ok:
        raise ValueError()


def encode(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def sync_directory(path):
    fd = os.open(path, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def create(path, data):
    with path.open("xb") as file:
        file.write(data)
        file.flush()
        os.fsync(file.fileno())
    sync_directory(path.parent)


def private(path, directory=False, readable=False):
    info = path.stat()
    require(path.is_absolute() and path.resolve() == path)
    require(info.st_uid == os.getuid() and not info.st_mode & (0o033 if readable else 0o077))
    require(stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode))


def read(path, readable=False):
    private(path, readable=readable)
    require(0 < path.stat().st_size <= 65536)
    return path.read_bytes()


def remote(state, operation, generation, proof):
    config = json.loads(read(state / "witness.json"))
    require(set(config) == {"host", "user", "host_key"})
    host = ipaddress.IPv4Address(config["host"])
    require(
        str(host) == config["host"]
        and not any(
            (
                host.is_unspecified,
                host.is_loopback,
                host.is_link_local,
                host.is_multicast,
                host.is_reserved,
            )
        )
    )
    # A numeric destination avoids DNS changes. The route to a local IP uses
    # that IP as its source. No datagram is sent when connecting a UDP socket.
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as route:
        route.connect((str(host), 22))
        require(route.getsockname()[0] != str(host))
    user = config["user"]
    require(re.fullmatch("[a-z_][a-z0-9_-]{0,31}", user))
    algorithm, key = config["host_key"].split(" ")
    raw = base64.b64decode(key, validate=True)
    require(
        algorithm == "ssh-ed25519"
        and len(raw) == 51
        and raw[:19] == b"\0\0\0\x0bssh-ed25519\0\0\0\x20"
    )
    identity = state / "witness.key"
    private(identity)
    # OpenSSH expands special characters in file options.
    require(re.fullmatch(r"/[A-Za-z0-9._/-]+", str(state)))
    data = encode(
        {
            "operation": operation,
            "generation": generation,
            "proof": proof,
            "nonce": secrets.token_hex(16),
        }
    )
    with tempfile.NamedTemporaryFile(dir=state) as known:
        known.write(f"meldgrove-witness ssh-ed25519 {key}\n".encode())
        known.flush()
        args = [
            "/usr/bin/ssh",
            "-F",
            "none",
            "-T",
            "-oBatchMode=yes",
            "-oConnectTimeout=10",
            "-oStrictHostKeyChecking=yes",
            "-oHostKeyAlias=meldgrove-witness",
            "-oHostKeyAlgorithms=ssh-ed25519",
            "-oGlobalKnownHostsFile=/dev/null",
            "-oUserKnownHostsFile=" + known.name,
            "-oUpdateHostKeys=no",
            "-oIdentitiesOnly=yes",
            "-oIdentityAgent=none",
            "-i",
            str(identity),
            "-l",
            user,
            str(host),
            "meldgrove-witness-v1",
        ]
        result = subprocess.run(args, input=data, capture_output=True, check=True, timeout=30)
        require(result.stdout == b"approved-v1 " + digest(data).encode() + b"\n")


def settings(state):
    values = {}
    for line in read(state / ".env").decode().splitlines():
        key, value = line.split("=", 1)
        require(re.fullmatch("[A-Z][A-Z0-9_]*", key) and key not in values)
        require(re.fullmatch(r"'[^']*'", value))
        values[key] = value[1:-1]
    require(values["IAM_BUNDLED"] == "1" and values["BUNDLE_DIR"] == str(state))
    require(re.fullmatch(r"iam-[a-f0-9]{16}", values["COMPOSE_PROJECT_NAME"]))
    require(
        values["COMPOSE_FILE"]
        == ":".join(
            str(ROOT / name)
            for name in ("compose.yaml", "compose.postgres.yaml", "compose.bundled.yaml")
        )
    )
    for name in ("APP_URL", "OIDC_ISSUER"):
        require(re.fullmatch(r"https://[a-z0-9.-]+", values[name]))
    require(re.fullmatch(r"[0-9]{1,32}", values["OIDC_CLIENT_ID"]))
    return values


def databases(values):
    names = {
        "iam": values.get("BUNDLED_IAM_DB", "iam"),
        "provider": values.get("BUNDLED_PROVIDER_DB", "postgres"),
    }
    require(all(re.fullmatch("[a-z][a-z0-9_]{0,62}", name) for name in names.values()))
    expected = "postgres://iam:{}@postgres:5432/{}".format(
        values["POSTGRES_PASSWORD"], names["iam"]
    )
    require(values["DATABASE_URL"] == expected)
    return names


def binding(state, values):
    # ZITADEL may create this one token as 0644 inside a 0700 directory.
    private(state / "keys/login", directory=True)
    tokens = [digest(read(state / name, readable=name == "keys/login/login.pat")) for name in FILES]
    if "BUNDLED_APPS" in values:
        tokens.append(digest(read(state / "installation.json")))
        for folder in ("registration", "clients"):
            private(state / folder, directory=True)
            for path in sorted((state / folder).iterdir()):
                tokens.append([folder, path.name, digest(read(path))])
    custodians = state / "custodians"
    private(custodians, directory=True)
    public = [custodians / "1.pem", custodians / "2.pem"]
    if any(key.exists() for key in public):
        tokens.extend(digest(read(key, readable=True)) for key in public)
    require(all(values[key] for key in STABLE))
    # Cutover changes only the database names. Bind every other setting and
    # the pinned witness so a different installation cannot accept this set.
    fixed = {
        k: v
        for k, v in values.items()
        if k not in ("DATABASE_URL", "BUNDLED_IAM_DB", "BUNDLED_PROVIDER_DB")
    }
    return digest(encode([fixed, tokens, digest(read(state / "witness.json"))]))


def compose(state, *args, data=b"", source=None, output=subprocess.PIPE):
    env = {
        k: os.environ[k]
        for k in ("PATH", "HOME", "XDG_RUNTIME_DIR", "DOCKER_HOST", "DOCKER_CONFIG", "TMPDIR")
        if k in os.environ
    }
    return subprocess.run(
        ["docker", "compose", "--env-file", str(state / ".env"), *args],
        cwd=ROOT,
        env=env,
        stdin=source,
        input=None if source else data,
        stdout=output,
        stderr=subprocess.PIPE,
        check=True,
    ).stdout


def stopped(state):
    running = []
    for line in compose(state, "ps", "--all", "--format", "json").splitlines():
        row = json.loads(line)
        if row["State"] != "exited":
            require(row["State"] == "running")
            running.append(row["Service"])
    require(sorted(running) == ["identity-db", "postgres"])


def sql(state, store, db, statement):
    service, user = STORES[store]
    return (
        compose(
            state,
            "exec",
            "-T",
            service,
            "psql",
            "-XqAt",
            "-v",
            "ON_ERROR_STOP=1",
            "-U",
            user,
            "-d",
            db,
            data=statement.encode(),
        )
        .decode()
        .strip()
    )


# These identifiers and ordering keys are fixed in the release schema.
AUTHORIZATION = """
SELECT encode(sha256(convert_to(jsonb_build_array(
    (SELECT jsonb_agg(to_jsonb(s) || jsonb_build_object('role', u.role, 'person', u.person_id) ORDER BY s.subject)
     FROM bundled_staff s JOIN iam_user u USING (id)),
    (SELECT jsonb_agg(r ORDER BY id) FROM iam_staff_revision r WHERE active),
    (SELECT jsonb_agg(c ORDER BY app) FROM bundled_clients c),
    (SELECT jsonb_agg(m ORDER BY app) FROM iam_managed_app m),
    (SELECT jsonb_agg(g ORDER BY id) FROM iam_access_group g),
    (SELECT jsonb_agg(s ORDER BY id) FROM iam_access_source s),
    (SELECT jsonb_agg(t ORDER BY id) FROM iam_access_target t),
    (SELECT jsonb_agg(t ORDER BY id) FROM iam_person_teams t),
    (SELECT jsonb_agg(jsonb_build_array(id,status,access_profile_id) ORDER BY id) FROM iam_person),
    (SELECT jsonb_agg(a ORDER BY subject) FROM bundled_accounts a),
    (SELECT jsonb_agg(p ORDER BY user_id) FROM bundled_provisions p),
    (SELECT jsonb_agg(a ORDER BY subject, app) FROM bundled_assignments a),
    (SELECT jsonb_agg(b ORDER BY issuer,subject) FROM bundled_bindings b),
    (SELECT jsonb_agg(p ORDER BY subject) FROM bundled_reserve p),
    (SELECT jsonb_agg(r ORDER BY issuer,subject) FROM bundled_revocations r),
    (SELECT jsonb_agg(r ORDER BY issuer,subject,revision) FROM bundled_recoveries r),
    (SELECT jsonb_agg(a ORDER BY attempt) FROM bundled_recovery_attempts a)
)::text, 'UTF8')), 'hex')
WHERE EXISTS (SELECT FROM iam_staff_revision WHERE active AND policy->>'issuer'='{issuer}'
                  AND policy->>'bundled'='{app}' AND policy->>'clientId'='{client}')
  AND EXISTS (SELECT FROM bundled_staff WHERE is_active)
  AND ARRAY(SELECT app FROM bundled_clients ORDER BY app) = {clients}
  AND NOT EXISTS (SELECT FROM bundled_reserve
                  WHERE closed IS NULL AND (opened IS NOT NULL OR deadline > clock_timestamp()))
  AND NOT EXISTS (SELECT FROM bundled_revocations WHERE pending)
  AND NOT EXISTS (SELECT FROM bundled_open_recoveries)
  AND NOT EXISTS (SELECT FROM bundled_codes c WHERE expires > clock_timestamp()
                  AND to_jsonb(c)->>'owner_session' IS NULL);
"""
# Only a code from an administrator or the operator holds up a snapshot. Any
# account holder can ask for a spare passkey code at any time. It works only
# with that person's own session, and a restore deletes both. Reading the
# column from the row also works before the migration that adds it.

# Hash each ordered event first. Do not copy event contents into logs or into
# the manifest. An empty event store or an unrelated projection is a failure.
EVENTS = """
SELECT encode(sha256(convert_to(string_agg(
    encode(sha256(convert_to(to_jsonb(e)::text, 'UTF8')), 'hex'), ''
    ORDER BY e.position, e.in_tx_order, e.instance_id, e.sequence), 'UTF8')), 'hex')
FROM eventstore.events2 e
HAVING count(*) > 0 AND EXISTS (SELECT FROM projections.instance_domains WHERE domain='{domain}');
"""


def fingerprints(state, values, names):
    legacy = "hub" if values.get("BUNDLED_HUB_ONLY") == "1" else "backup,crm,event,helpdesk,hub"
    configured = values.get("BUNDLED_APPS", legacy)
    clients = configured.split(",") if configured else []
    require(clients == sorted(set(clients)) and set(clients) <= {"hub","crm","event","helpdesk","backup"})
    queries = {
        "iam": AUTHORIZATION.format(
            issuer=values["OIDC_ISSUER"], app=values["APP_URL"], client=values["OIDC_CLIENT_ID"],
            clients="ARRAY[" + ",".join("'" + app + "'" for app in clients) + "]::text[]",
        ),
        "provider": EVENTS.format(domain=values["OIDC_ISSUER"][8:]),
    }
    result = {}
    for store, query in queries.items():
        response = sql(state, store, names[store], "SET TIME ZONE 'UTC'; " + query)
        require(re.fullmatch("[0-9a-f]{64}", response))
        result[store] = response
    return result


def copy_digest(source, destination=None):
    checksum = hashlib.sha256()
    while chunk := source.read(1024 * 1024):
        checksum.update(chunk)
        if destination:
            destination.write(chunk)
    require(source.tell() > 0)
    if destination:
        destination.seek(0)
    return checksum.hexdigest()


def capture(state, vault, values, names, pending):
    require(not pending.exists() and not vault.exists())
    private(vault.parent, directory=True)
    require(vault.resolve() == vault)
    authority = binding(state, values)
    generation = secrets.token_hex(16)
    # Check credentials and connectivity before interrupting sign-in.
    remote(state, "ready", generation, authority)
    compose(state, "stop", *WRITERS)
    stopped(state)
    checks = fingerprints(state, values, names)
    vault.mkdir(mode=0o700)
    sync_directory(vault.parent)
    files = {}
    for store, (service, user) in STORES.items():
        with (vault / store).open("x+b") as output:
            compose(
                state,
                "exec",
                "-T",
                service,
                "pg_dump",
                "-Fc",
                "-U",
                user,
                "-d",
                names[store],
                output=output,
            )
            os.fsync(output.fileno())
            output.seek(0)
            files[store] = copy_digest(output)
    manifest = encode(
        {
            "generation": generation,
            "authority": authority,
            "databases": names,
            "checks": checks,
            "files": files,
        }
    )
    create(vault / "manifest", manifest)
    require(checks == fingerprints(state, values, names))
    stopped(state)
    create(pending, generation.encode())
    remote(state, "seal", generation, digest(manifest))
    print("Snapshot approved. Writers remain stopped.")


def restore(state, generation, copies, restore_names):
    for store, (service, user) in STORES.items():
        db = restore_names[store]
        compose(state, "exec", "-T", service, "createdb", "-U", user, "-T", "template0", db)
        compose(
            state,
            "exec",
            "-T",
            service,
            "pg_restore",
            "-U",
            user,
            "--single-transaction",
            "-d",
            db,
            source=copies[store],
        )
        # A database comment stays outside the next single-database dump.
        sql(state, store, db, f"COMMENT ON DATABASE {db} IS '{generation}';")
    sql(
        state,
        "iam",
        restore_names["iam"],
        "BEGIN; DELETE FROM iam_session; DELETE FROM bundled_codes; COMMIT;",
    )


def verify_restored(state, generation, names):
    for store in STORES:
        require(
            sql(
                state,
                store,
                names[store],
                """
            SELECT shobj_description(oid, 'pg_database') FROM pg_database WHERE datname=current_database();
        """,
            )
            == generation
        )
    require(
        sql(
            state,
            "iam",
            names["iam"],
            """
        SELECT NOT EXISTS (SELECT FROM iam_session) AND NOT EXISTS (SELECT FROM bundled_codes);
    """,
        )
        == "t"
    )


def use(state, vault, values, names, pending, operation, *, prepare=None):
    private(vault, directory=True)
    require({item.name for item in vault.iterdir()} == {*STORES, "manifest"})
    generation = read(pending).decode()
    require(re.fullmatch("[0-9a-f]{32}", generation))
    restored = {store: "mg_" + store + "_" + generation for store in STORES}
    raw = read(vault / "manifest")
    manifest = json.loads(raw)
    require(
        manifest["generation"] == generation and manifest["authority"] == binding(state, values)
    )
    require(names == (restored if operation == "activate" else manifest["databases"]))
    with ExitStack() as stack:
        copies, hashes = {}, {}
        for store in STORES:
            private(vault / store)
            # Restore from these exact bytes, never by reopening the file after approval.
            if operation == "restore":
                copies[store] = stack.enter_context(tempfile.TemporaryFile(dir=state))
            with (vault / store).open("rb") as source:
                hashes[store] = copy_digest(source, copies.get(store))
        require(hashes == manifest["files"])
        stopped(state)
        if operation == "restore":
            for store, db in restored.items():
                query = f"SELECT NOT EXISTS (SELECT FROM pg_database WHERE datname='{db}');"
                require(sql(state, store, "template1", query) == "t")
            remote(state, operation, generation, digest(raw))
            if prepare:
                prepare(state, values)
            restore(state, generation, copies, restored)
            names = restored
        if operation != "resume":
            verify_restored(state, generation, names)
        require(fingerprints(state, values, names) == manifest["checks"])
        stopped(state)
        if operation == "restore":
            print("Verified fresh databases. Keep writers stopped until activation.")
            print("BUNDLED_IAM_DB='" + names["iam"] + "'")
            print("BUNDLED_PROVIDER_DB='" + names["provider"] + "'")
            print("Set DATABASE_URL to the same IAM database before activation.")
            return
        remote(state, operation, generation, digest(raw))
        if operation == "activate":
            # Never reopen the public listeners with restored SSO sessions.
            create(state / "sessions.pending", generation.encode())
        pending.unlink()
        sync_directory(state)
        print("Approval spent. Writers remain stopped. Follow the restart checks.")


def run(operation, state, vault):
    require(operation in ("capture", "restore", "resume", "activate"))
    private(state, directory=True)
    require(
        vault.is_absolute() and not vault.is_relative_to(state) and not vault.is_relative_to(ROOT)
    )
    with (state / ".lock").open("a") as lock:
        private(state / ".lock")
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        require(not (state / "sessions.pending").exists())
        require(not (state / "rotation.pending").exists())
        require(not (state / "app.pending").exists())
        require(not (state / "update.pending").exists())
        pending = state / "snapshot.pending"
        values = settings(state)
        names = databases(values)
        if operation == "capture":
            capture(state, vault, values, names, pending)
        else:
            use(state, vault, values, names, pending, operation)


def main():
    os.umask(0o077)
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("operation", choices=("capture", "restore", "resume", "activate"))
    cli.add_argument("state", type=Path)
    cli.add_argument("snapshot", type=Path)
    args = cli.parse_args()
    run(args.operation, args.state, args.snapshot)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError) as error:
        sys.exit(
            "Snapshot operation stopped. Keep writers stopped and check the restore guide. "
            + type(error).__name__
        )
