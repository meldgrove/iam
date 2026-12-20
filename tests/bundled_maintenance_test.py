"""Private archive round-trip, witnessed maintenance and verified patch gates."""

from datetime import datetime, timedelta, timezone
import io
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "bundled"))
import maintenance as ops
import snapshot as snap
import witness

OLD = "0.5.2@sha256:" + "a" * 64
NEW = "0.5.3@sha256:" + "b" * 64
PLAN = {"previous": OLD, "target": NEW}


class MaintenanceTest(unittest.TestCase):
    def setUp(self):
        old = os.umask(0o077)
        self.addCleanup(os.umask, old)
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        self.state = self.root / "state"
        self.state.mkdir()
        self.ledger = self.root / "ledger"
        witness.initialize(self.ledger)
        self.archive = self.root / "archive"
        self.archive.mkdir()
        self.cert, self.key = self.root / "public.pem", self.root / "offline.key"
        now = datetime.now(timezone.utc)
        self.values = {k: secrets.token_hex(32) for k in snap.STABLE}
        self.values.update(
            COMPOSE_PROJECT_NAME="iam-" + secrets.token_hex(8),
            COMPOSE_FILE=":".join(
                str(snap.ROOT / name)
                for name in ("compose.yaml", "compose.postgres.yaml", "compose.bundled.yaml")
            ),
            BUNDLE_DIR=str(self.state),
            IAM_BUNDLED="1",
            BUNDLED_APPS="crm",
            IAM_VERSION="0.5.2",
            OIDC_CLIENT_ID="7",
            OIDC_ISSUER="https://login.example.invalid",
            APP_URL="https://iam.example.invalid",
            DATABASE_URL="postgres://iam:" + self.values["POSTGRES_PASSWORD"] + "@postgres:5432/iam",
            TOKEN_EXPIRY=(now + timedelta(days=14)).strftime("%Y-%m-%dT%H:%M:%SZ"),
        )
        self.file = self.state / ".env"
        ops.install.save(self.file, self.values)
        for name in (*snap.FILES, "installation.json", "witness.json", "witness.key",
                     "custodians/1.pem", "custodians/2.pem", "clients/crm.env", "registration/hub.pat"):
            file = self.state / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_bytes(secrets.token_bytes(32))

    def prepare(self):
        subprocess.run(
            ["openssl", "req", "-new", "-x509", "-newkey", "rsa:3072", "-nodes", "-days", "1",
             "-subj", "/CN=archive-test", "-keyout", self.key, "-out", self.cert],
            capture_output=True, check=True,
        )
        def simulate(state, *args, output=None):
            if output:
                output.write(("PGDMP-" + args[2]).encode())
            elif args[0] == "ps":
                return b'{"Service":"postgres","State":"running"}\n{"Service":"identity-db","State":"running"}'
            else:
                self.assertEqual(args[0], "stop")

        def approve(state, operation, generation, proof):
            witness.update(self.ledger, snap.encode(dict(
                operation=operation, generation=generation, proof=proof, nonce=secrets.token_hex(16)
            )))

        for module, name, replacement in (
            (snap, "remote", approve),
            (snap, "compose", simulate),
            (snap, "fingerprints", lambda *args: {"iam": "1", "provider": "2"}),
            (ops, "healthy", lambda *args: None),
        ):
            change = patch.object(module, name, replacement)
            change.start()
            self.addCleanup(change.stop)

    def reporting(self):
        path = self.root / "backup.json"
        token = "mgp_" + secrets.token_urlsafe(32)
        path.write_text(json.dumps({"url": "https://backup.example.invalid", "token": token}))
        argv = ["maintenance", str(self.state), str(self.archive), str(self.cert),
                "--backup-report", str(path)]
        return argv, token

    def test_reports_only_after_readiness(self):
        self.prepare()
        argv, token = self.reporting()
        run_id = "f780b56e-31cf-4227-b194-e92e832e3d90"
        events = []

        def send(method, path, body, headers):
            self.assertEqual((method, path), ("POST", "/api/preparation/v1/report"))
            self.assertEqual(headers["Authorization"], "Bearer " + token)
            events.append(json.loads(body))

        with patch.object(ops.http.client, "HTTPSConnection") as https, \
                patch.object(ops.install, "rotate"), patch.object(ops, "start") as start:
            conn = https.return_value
            conn.request.side_effect = send
            response = conn.getresponse.return_value
            response.status = 200
            response.read.return_value = json.dumps({"runId": run_id}).encode()
            with patch.object(sys, "argv", [*argv, "--check"]):
                ops.main()
            https.assert_not_called()
            start.side_effect = lambda *_: events.append("ready")
            with patch.object(sys, "argv", argv):
                ops.main()
            https.assert_called_with("backup.example.invalid", None, timeout=5)
            self.assertEqual(events, [{"status": "started"}, "ready",
                                      {"status": "succeeded", "runId": run_id}])
            events.clear()
            start.side_effect = ValueError("Readiness failed")
            with patch.object(sys, "argv", argv), self.assertRaisesRegex(ValueError, "Readiness failed"):
                ops.main()
            self.assertEqual(events, [{"status": "started"}, {"status": "failed", "runId": run_id}])

    def test_reporting_failure_does_not_change_maintenance_result(self):
        argv, token = self.reporting()
        with patch.object(sys, "argv", argv), patch.object(ops, "run") as run, \
                patch.object(ops.http.client, "HTTPSConnection") as https, \
                patch.object(sys, "stderr", new_callable=io.StringIO) as log:
            response = https.return_value.getresponse.return_value
            response.status = 307
            ops.main()
            run.assert_called_once()
            self.assertEqual(https.call_count, 1)
            response.status = 200
            response.read.side_effect = [b'{"runId":"f780b56e-31cf-4227-b194-e92e832e3d90"}',
                                         TimeoutError(token)]
            run.side_effect = ValueError("Preflight failed")
            with self.assertRaisesRegex(ValueError, "Preflight failed"):
                ops.main()
            self.assertIn("Could not report", log.getvalue())
            self.assertNotIn(token, log.getvalue())

    def test_rejects_exposed_report_settings(self):
        argv, token = self.reporting()
        path = Path(argv[-1])
        path.chmod(0o644)
        with self.assertRaises(ValueError):
            ops.backup_settings(path, self.state, self.archive)
        path.chmod(0o600)
        path.write_text(json.dumps({"url": "http://backup.example.invalid", "token": token}))
        with self.assertRaises(ValueError):
            ops.backup_settings(path, self.state, self.archive)
        path.write_text(json.dumps({"url": "https://backup.example.invalid", "token": token}))
        exposed = path.rename(self.archive / path.name)
        with self.assertRaises(ValueError):
            ops.backup_settings(exposed, self.state, self.archive)

    def test_schedule_encryption_and_spent_approval(self):
        self.prepare()
        args = (self.state, self.archive, self.cert)
        with patch.object(ops.install, "rotate") as rotate, patch.object(ops, "start") as start:
            ops.run(*args, check=True)
            rotate.assert_not_called()
            self.assertFalse(any(self.archive.iterdir()))
            ops.run(*args)
            rotate.assert_called_once()
            start.assert_called_once()
        self.assertFalse((self.state / "snapshot.pending").exists())
        self.assertFalse(any(self.root.glob("snapshot-*")))
        encrypted, = self.archive.iterdir()
        self.assertEqual(encrypted.suffix, ".cms")
        decrypt = [
            "openssl", "cms", "-decrypt", "-binary", "-inform", "DER", "-inkey", self.key,
            "-recip", self.cert,
        ]
        data = encrypted.read_bytes()
        self.assertNotIn((self.state / "keys/master.key").read_bytes(), data)
        result = subprocess.run(decrypt, input=data, capture_output=True, check=True)
        restored = self.root / "restore"
        restored.mkdir()
        subprocess.run(["tar", "-xpf", "-"], cwd=restored, input=result.stdout, umask=0o022, check=True)
        for directory in ("state", "snapshot", "state/keys", "state/keys/login", "state/enroll", "state/status"):
            snap.private(restored / directory, directory=True)
        self.assertEqual(snap.binding(restored / "state", self.values), snap.binding(self.state, self.values))
        with tarfile.open(fileobj=io.BytesIO(result.stdout)) as tar:
            self.assertNotIn("state/witness.key", tar.getnames())
            for path in ops.private_files(self.state):
                self.assertEqual(
                    tar.extractfile("state/" + str(path.relative_to(self.state))).read(), path.read_bytes()
                )
            manifest = tar.extractfile("snapshot/manifest").read()
            for name in snap.STORES:
                self.assertEqual(
                    snap.digest(tar.extractfile("snapshot/" + name).read()), json.loads(manifest)["files"][name]
                )
            with self.assertRaises(ValueError):
                snap.remote(self.state, "restore", encrypted.stem, snap.digest(manifest))
        corrupt = bytearray(data)
        corrupt[len(data) // 2] ^= 1
        self.assertNotEqual(subprocess.run(decrypt, input=corrupt, capture_output=True).returncode, 0)
        with patch.object(ops, "start") as start, patch.object(ops.install, "rotate") as rotate:
            ops.run(*args, hold=True)
            start.assert_not_called()
            rotate.assert_not_called()
            with self.assertRaises(ValueError):
                ops.run(*args)
        snap.run("resume", self.state, next(self.root.glob("snapshot-*")))

    def test_archive_failure_keeps_snapshot_and_stops_writers(self):
        self.prepare()
        with (
            patch.object(ops, "start") as restart,
            patch.object(ops, "archive", side_effect=OSError),
            self.assertRaises(OSError),
        ):
            ops.run(self.state, self.archive, self.cert, hold=True)
        restart.assert_not_called()
        self.assertTrue((self.state / "snapshot.pending").is_file())
        snap.run("resume", self.state, next(self.root.glob("snapshot-*")))

    def test_pending_or_unmanaged_material_blocks_the_timer(self):
        for name in ("app.pending", "sessions.pending", "rotation.pending", "update.pending"):
            flag = self.state / name
            flag.touch()
            with self.assertRaises(ValueError):
                ops.run(self.state, self.archive, self.cert)
            flag.unlink()
        (self.state / "clients/unknown").symlink_to(self.state / "witness.key")
        with self.assertRaises(ValueError):
            snap.binding(self.state, self.values)

    def test_rebuild_requires_an_empty_destination_and_an_unspent_witness(self):
        self.values["PASSKEY_HISTORY_PASSWORD"] = secrets.token_hex(32)
        ops.install.save(self.file, self.values)
        self.prepare()
        ops.run(self.state, self.archive, self.cert, hold=True)
        vault = next(self.root.glob("snapshot-*"))

        def attempt():
            ops.run(self.state, None, None, rebuild=vault)

        with patch.object(snap, "sql", return_value="f"), self.assertRaises(ValueError):
            attempt()
        with (patch.object(snap, "sql", return_value="t") as sql,
              patch.object(snap, "restore") as restore, patch.object(snap, "verify_restored")):
            attempt()
            restore.assert_called_once()
            self.assertTrue(any(call.args[1] == "provider" and "CREATE ROLE bundled_history" in call.args[3]
                                for call in sql.call_args_list))
            self.assertEqual(sql.call_args.args[3].count("CREATE ROLE bundled_"), len(ops.install.ROLES))
            sql.reset_mock()
            with self.assertRaises(ValueError):
                attempt()
            self.assertFalse(any("CREATE ROLE" in call.args[3] for call in sql.call_args_list))
            restore.assert_called_once()

    def test_patch_requires_same_series_signature_and_contract(self):
        expected = (
            "signed: ghcr.io/meldgrove/iam:0.5 (" + NEW.partition("@")[2] + ") is 0.5.3, "
            "signed by Meldgrove's release workflow for meldgrove/iam (workflow)."
        )
        with patch.object(ops, "docker", return_value=expected) as docker:
            self.assertEqual(ops.signed("0.5"), NEW)
            self.assertIn("verify-image", docker.call_args.args)
            for invalid in ("not signed", expected.replace("for meldgrove/iam", "for meldgrove/hub"),
                            expected.replace("0.5.3", "0.5.3-rc.1")):
                docker.return_value = invalid
                with self.assertRaises(ValueError):
                    ops.signed("0.5")
        for bad in (NEW.replace("0.5.3", "0.6.1"), NEW.replace("0.5.3", "0.5.1"),
                    OLD.replace("0.5.2", "0.5.3")):
            with patch.object(ops, "signed", return_value=bad), self.assertRaises(ValueError):
                ops.update_plan(self.state, OLD)
        with (patch.object(ops, "signed", side_effect=[NEW, OLD, NEW, OLD]),
              patch.object(ops, "contract", side_effect=["old", "new", "same", "same"]),
              patch.object(ops, "docker", return_value="verified"),
              patch.object(snap, "compose", return_value=b"a" * 64)):
            with self.assertRaises(ValueError):
                ops.update_plan(self.state, "0.5.2")
            self.assertEqual(ops.update_plan(self.state, "0.5.2"), PLAN)

    def test_failed_upgrade_restores_only_code_then_recovers_interruption(self):
        journal = self.state / "update.pending"
        with (patch.object(snap, "compose") as command, patch.object(snap, "stopped"),
              patch.object(ops, "start", side_effect=[ValueError, None, ValueError, ValueError, None])):
            with self.assertRaises(ValueError):
                ops.upgrade(self.state, self.values, PLAN)
            self.assertFalse(journal.exists())
            self.assertEqual(snap.settings(self.state)["IAM_VERSION"], OLD)
            with self.assertRaises(ValueError):
                ops.upgrade(self.state, self.values, PLAN)
            self.assertTrue(journal.exists())
            ops.run(self.state, None, None, recover=True)
            self.assertFalse(journal.exists())
            for call in command.call_args_list:
                self.assertEqual(call.args[1], "stop")
            self.assertEqual(snap.settings(self.state)["IAM_VERSION"], OLD)


if __name__ == "__main__":
    unittest.main()
