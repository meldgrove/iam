"""Run with python3 -B tests/bundled_snapshot_test.py. Optional isolated Compose exercise below."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import redirect_stdout
import io
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from bundled import snapshot as snap

WITNESS = snap.ROOT / "bundled/witness.py"
RUN = subprocess.run
REFUSED = (ValueError, OSError, subprocess.SubprocessError)


class BackupWitnessTest(unittest.TestCase):
    def test_restrict_key_to_source_and_witness_command(self):
        from scripts import install_backup_witness as setup

        key = "ssh-ed25519 " + snap.base64.b64encode(
            bytes.fromhex("0000000b") + b"ssh-ed25519" + bytes.fromhex("00000020") + secrets.token_bytes(32)
        ).decode()
        address = "192.0.2.11"
        line = setup.authorization(address, key + " client comment\n")
        self.assertEqual(line, (
            'from="192.0.2.11",restrict,command="/usr/bin/mountpoint -q /srv/meldgrove-witness '
            '&& exec /usr/bin/python3 -I -B /var/lib/iam-witness/witness.py '
            '/srv/meldgrove-witness/ledger" ' + key + "\n"
        ))
        for invalid in ("127.0.0.1", "localhost", "*", '192.0.2.11",pty,"'):
            with self.assertRaises(ValueError):
                setup.authorization(invalid, key)
        for invalid in ("", "ssh-ed25519 invalid", "ssh-rsa " + key.split()[1], key + "\n" + key):
            with self.assertRaises(ValueError):
                setup.authorization(address, invalid)

    def test_refuse_an_ordinary_directory_or_existing_data(self):
        from scripts import install_backup_witness as setup

        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp).resolve()
            with self.assertRaisesRegex(ValueError, "dedicated"):
                setup.check_storage(path)
            (path / "ledger").mkdir()
            with self.assertRaisesRegex(ValueError, "existing ledger"):
                setup.check_storage(path)


class WitnessTest(unittest.TestCase):
    def setUp(self):
        old = os.umask(0o077)
        self.addCleanup(os.umask, old)
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        self.state = self.root / "state"
        self.state.mkdir()
        self.ledger = self.root / "independent"
        RUN([sys.executable, WITNESS, "init", self.ledger], check=True)
        self.host = {
            "host": "192.0.2.10",
            "user": "ledger",
            "host_key": "ssh-ed25519 "
            + snap.base64.b64encode(
                b"\0\0\0\x0bssh-ed25519\0\0\0\x20" + secrets.token_bytes(32)
            ).decode(),
        }
        (self.state / "witness.json").write_bytes(snap.encode(self.host))
        (self.state / "witness.key").write_text("test file")
        route = patch.object(snap.socket, "socket")
        route.start().return_value.__enter__.return_value.getsockname.return_value = (
            "192.0.2.11",
            0,
        )
        self.addCleanup(route.stop)
        ssh = patch.object(snap.subprocess, "run", self.fake_ssh)
        ssh.start()
        self.addCleanup(ssh.stop)

    def fake_ssh(self, args, **kwargs):
        if args[0] == "docker":
            files = [
                snap.ROOT / name
                for name in ("compose.yaml", "compose.postgres.yaml", "compose.bundled.yaml")
            ]
            files.append(self.root / "isolated.yaml")
            args = [*args[:2], *(arg for file in files for arg in ("-f", str(file))), *args[2:]]
            return RUN(args, **kwargs)
        self.assertEqual(args[0], "/usr/bin/ssh")
        self.assertEqual(args[-2:], ["192.0.2.10", "meldgrove-witness-v1"])
        self.assertIn("-oStrictHostKeyChecking=yes", args)
        self.assertIn("-oGlobalKnownHostsFile=/dev/null", args)
        self.assertIn("-oIdentityAgent=none", args)
        known = next(
            arg.split("=", 1)[1] for arg in args if arg.startswith("-oUserKnownHostsFile=")
        )
        self.assertEqual(
            Path(known).read_text(), "meldgrove-witness " + self.host["host_key"] + "\n"
        )
        return RUN(
            [sys.executable, WITNESS, self.ledger], env={"SSH_ORIGINAL_COMMAND": args[-1]}, **kwargs
        )

    def test_consumption_is_durable_and_serialized(self):
        def command(op, generation="1", proof="a"):
            snap.remote(self.state, op, generation * 32, proof * 64)

        command("ready")
        command("seal")
        for action in (("ready",), ("seal", "2"), ("restore", "1", "b"), ("activate",)):
            with self.assertRaises(subprocess.CalledProcessError):
                command(*action)

        def consume(_):
            try:
                command("restore")
                return True
            except subprocess.CalledProcessError:
                return False

        with ThreadPoolExecutor(max_workers=2) as pool:
            self.assertEqual(sum(pool.map(consume, range(2))), 1)
        with self.assertRaises(subprocess.CalledProcessError):
            command("resume")
        command("activate")
        command("seal", "2", "b")
        for action in (("restore",), ("activate",), ("resume",)):
            with self.assertRaises(subprocess.CalledProcessError):
                command(*action)
        command("resume", "2", "b")
        with self.assertRaises(subprocess.CalledProcessError):
            command("seal")
        (self.ledger / "ledger").rename(self.ledger / "offline")
        with self.assertRaises(subprocess.CalledProcessError):
            command("seal", "3", "c")

    def test_untrusted_or_local_destination_and_bad_receipt(self):
        for invalid in [
            {"host": "127.0.0.2"},
            {"host": "192.0.2.11"},
            {"host": "localhost"},
            {"host_key": "ssh-ed25519 invalid"},
            {"user": "-oProxyCommand=bad"},
        ]:
            (self.state / "witness.json").write_bytes(snap.encode(self.host | invalid))
            with self.assertRaises(ValueError):
                snap.remote(self.state, "seal", "1" * 32, "a" * 64)
        (self.state / "witness.json").write_bytes(snap.encode(self.host))
        with patch.object(
            snap.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, b"ok")
        ):
            with self.assertRaises(ValueError):
                snap.remote(self.state, "seal", "1" * 32, "a" * 64)
        with self.assertRaises(subprocess.CalledProcessError):
            RUN(
                [sys.executable, WITNESS, self.ledger],
                env={"SSH_ORIGINAL_COMMAND": "arbitrary"},
                check=True,
                input=b"{}",
                capture_output=True,
            )

    @unittest.skipUnless(os.environ.get("RUN_BUNDLED_POSTGRES") == "1", "requires Docker Compose")
    def test_postgres_snapshot(self):
        state = self.state
        (state / "custodians").mkdir()
        for name in snap.FILES:
            path = state / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(secrets.token_bytes(32))
        values = {key: secrets.token_hex(32) for key in snap.STABLE}
        values.update(
            COMPOSE_PROJECT_NAME="iam-" + secrets.token_hex(8),
            COMPOSE_FILE=":".join(
                str(snap.ROOT / name)
                for name in ("compose.yaml", "compose.postgres.yaml", "compose.bundled.yaml")
            ),
            APP_URL="https://iam.example.invalid",
            OIDC_ISSUER="https://login.example.invalid",
            OIDC_CLIENT_ID="31",
            IAM_VERSION="test",
            IAM_BUNDLED="1",
            BUNDLE_DIR=str(state),
            BUNDLE_UID=f"{os.getuid()}:{os.getgid()}",
            IDENTITY_KEYS=f"{state}/keys:/keys:ro",
            IDENTITY_ROLES="test",
            HEALTHCHECK_TOKEN=secrets.token_hex(32),
            TOKEN_EXPIRY="test",
            IAM_LOGIN_PORT="45080",
            LOGIN_HOST="login.example.invalid",
            DATABASE_URL="postgres://iam:{}@postgres:5432/iam".format(values["POSTGRES_PASSWORD"]),
        )

        def save():
            (state / ".env").write_text("".join(f"{key}='{val}'\n" for key, val in values.items()))

        save()
        # Only PostgreSQL's Unix sockets are needed. No networks or host ports.
        (self.root / "isolated.yaml").write_text("""
services:
  postgres:
    networks: !reset []
    network_mode: none
  identity-db:
    networks: !reset []
    network_mode: none
""")
        self.addCleanup(snap.compose, state, "down", "-v")
        snap.compose(state, "up", "-d", "--wait", "postgres", "identity-db")
        snap.sql(
            state,
            "iam",
            "iam",
            """
            CREATE TABLE iam_user(id bigint PRIMARY KEY,role text,person_id bigint);
            CREATE TABLE iam_managed_app(app text);
            CREATE TABLE iam_access_group(id bigint);
            CREATE TABLE iam_access_source(id bigint);
            CREATE TABLE iam_access_target(id bigint);
            CREATE TABLE iam_person_teams(id bigint);
            CREATE TABLE iam_person(id bigint,status text,access_profile_id bigint);
            INSERT INTO iam_user VALUES (1,'superadmin');
            CREATE TABLE iam_staff_revision(id int,active boolean,policy jsonb);
            INSERT INTO iam_staff_revision VALUES
              (1,true,'{"issuer":"https://login.example.invalid","bundled":"https://iam.example.invalid","clientId":"31"}');
            CREATE TABLE bundled_staff(id bigint,subject text,is_active boolean);
            INSERT INTO bundled_staff VALUES (1,'1',true);
            CREATE TABLE bundled_clients(app text);
            INSERT INTO bundled_clients VALUES ('hub');
            CREATE TABLE bundled_accounts(subject text);
            CREATE TABLE bundled_provisions(user_id bigint);
            CREATE TABLE bundled_assignments(subject text,app text);
            CREATE TABLE bundled_bindings(issuer text,subject text);
            CREATE TABLE bundled_reserve(subject text,opened timestamptz,closed timestamptz,deadline timestamptz);
            CREATE TABLE bundled_revocations(issuer text,subject text,pending boolean,revision int);
            INSERT INTO bundled_revocations VALUES ('x','2',true,2);
            CREATE TABLE bundled_recoveries(issuer text,subject text,revision int,confirmed_at timestamptz);
            INSERT INTO bundled_recoveries VALUES ('x','2',1,NULL);
            CREATE VIEW bundled_open_recoveries AS SELECT * FROM bundled_recoveries
              JOIN bundled_revocations USING(issuer,subject,revision) WHERE confirmed_at IS NULL;
            CREATE TABLE bundled_recovery_attempts(attempt int);
            CREATE TABLE bundled_codes(expires timestamptz);
            CREATE TABLE iam_session(id text);
            INSERT INTO iam_session VALUES ('1');
        """,
        )
        snap.sql(
            state,
            "provider",
            "postgres",
            """
            CREATE SCHEMA eventstore;
            CREATE TABLE eventstore.events2(position int,in_tx_order int,instance_id text,sequence int);
            INSERT INTO eventstore.events2 VALUES (1,1,'1',1);
            CREATE SCHEMA projections;
            CREATE TABLE projections.instance_domains(domain text);
            INSERT INTO projections.instance_domains VALUES ('login.example.invalid');
        """,
        )
        vault = self.root / "snapshot"

        def operate(command, location=vault):
            with redirect_stdout(io.StringIO()):
                snap.run(command, state, location)

        with (state / ".lock").open("a") as lock:
            snap.fcntl.flock(lock, snap.fcntl.LOCK_EX)
            with self.assertRaises(BlockingIOError):
                operate("capture")
        with self.assertRaises(ValueError):
            operate("capture")
        snap.sql(state, "iam", "iam", "UPDATE bundled_revocations SET pending=false;")
        names = snap.databases(values)
        with self.assertRaises(ValueError):
            snap.fingerprints(state, values, names)
        hub = dict(values, BUNDLED_HUB_ONLY="1")
        self.assertIn("iam", snap.fingerprints(state, hub, names))
        # A code from an administrator holds up a snapshot, also before the
        # migration that adds the owner. A person's own spare passkey code does not.
        snap.sql(state, "iam", "iam", "INSERT INTO bundled_codes VALUES (now() + interval '5 minutes');")
        with self.assertRaises(ValueError):
            snap.fingerprints(state, hub, names)
        snap.sql(state, "iam", "iam", """
            ALTER TABLE bundled_codes ADD owner_session text;
            UPDATE bundled_codes SET owner_session='1';
        """)
        self.assertIn("iam", snap.fingerprints(state, hub, names))
        snap.sql(state, "iam", "iam", "INSERT INTO bundled_clients VALUES ('event'),('crm'),('helpdesk'),('backup');")
        with self.assertRaises(ValueError):
            snap.fingerprints(state, hub, names)
        old = self.root / "earlier"
        operate("capture", old)
        operate("resume", old)
        operate("capture")
        with self.assertRaises(ValueError):
            operate("restore", old)
        key = state / "keys/master.key"
        secret = key.read_bytes()
        key.write_bytes(secrets.token_bytes(32))
        with self.assertRaises(ValueError):
            operate("restore")
        key.write_bytes(secret)
        for store in snap.STORES:
            path = vault / store
            data = path.read_bytes()
            path.unlink()
            with self.assertRaises(ValueError):
                operate("restore")
            path.write_bytes(data + b"x")
            with self.assertRaises(ValueError):
                operate("restore")
            manifest = vault / "manifest"
            raw = manifest.read_bytes()
            modified = json.loads(raw)
            modified["files"][store] = snap.digest(path.read_bytes())
            manifest.write_bytes(snap.encode(modified))
            with self.assertRaises(subprocess.CalledProcessError):
                operate("restore")
            path.write_bytes(data)
            manifest.write_bytes(raw)

        operate("restore")
        with self.assertRaises(ValueError):
            operate("restore")
        with self.assertRaises(subprocess.CalledProcessError):
            operate("resume")
        with self.assertRaises(ValueError):
            operate("activate")
        self.assertEqual(snap.sql(state, "iam", "iam", "SELECT count(*) FROM iam_session;"), "1")
        generation = (state / "snapshot.pending").read_text()
        values.update(
            BUNDLED_IAM_DB="mg_iam_" + generation,
            BUNDLED_PROVIDER_DB="mg_provider_" + generation,
            DATABASE_URL=values["DATABASE_URL"].removesuffix("iam") + "mg_iam_" + generation,
        )
        save()
        snap.sql(state, "iam", values["BUNDLED_IAM_DB"], "UPDATE iam_user SET role='viewer';")
        with self.assertRaises(ValueError):
            operate("activate")
        snap.sql(state, "iam", values["BUNDLED_IAM_DB"], "UPDATE iam_user SET role='superadmin';")
        operate("activate")
        self.assertFalse((state / "snapshot.pending").exists())
        self.assertEqual((state / "sessions.pending").read_text(), generation)
        with self.assertRaises(ValueError):
            operate("activate")
        later = self.root / "next"
        with self.assertRaises(ValueError):
            operate("capture", later)
        # Simulate the launcher completing provider session removal.
        (state / "sessions.pending").unlink()
        operate("capture", later)
        operate("resume", later)


if __name__ == "__main__":
    unittest.main()
