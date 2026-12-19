"""Noninteractive checks for selection, guided setup and resumable registration."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "bundled"))
import install
import snapshot

ISSUER = "https://login.example.invalid"
IAM = "https://iam.example.invalid"
HUB = "https://hub.example.invalid"
CRM = "https://crm.example.invalid"


def configuration(**origins):
    return dict(admin="admin@example.invalid", origins=dict(iam=IAM, **origins),
                issuer=ISSUER, version="1.0.0", webPort=8000, loginPort=8001)


class InstallTest(unittest.TestCase):
    def test_passkey_history_upgrade_uses_the_active_provider_and_reuses_its_secret(self):
        with tempfile.TemporaryDirectory() as root:
            state = Path(root) / "state"
            values = install.prepare(state, configuration())
            values["BUNDLED_PROVIDER_DB"] = "mg_provider_" + "a" * 32
            with patch.object(install, "compose") as command:
                install.passkey_history(state, values)
                password = values["PASSKEY_HISTORY_PASSWORD"]
                self.assertIn(password, (state / ".env").read_text())
                install.passkey_history(state, values)
                self.assertEqual(values["PASSKEY_HISTORY_PASSWORD"], password)
                self.assertIn(values["BUNDLED_PROVIDER_DB"], command.call_args.args)
                self.assertNotIn(password, str(command.call_args.args))
                self.assertIn(password, command.call_args.kwargs["data"])

    def test_guided_sign_in_defaults(self):
        # Exercise only argument selection. Do not fetch or install anything.
        script = (Path(__file__).resolve().parents[1] / "meldgrove").read_text().split('mkdir -p "$cache"')[0]
        def route(uid, *args):
            probe = f'id() {{ echo {uid}; }}\n' + script + 'printf "%s\\n" "$@"'
            return subprocess.run(["sh", "-c", probe, "meldgrove", "install", "iam", *args],
                                  text=True, capture_output=True, env={"HOME": "/home/operator"})

        default = ["install", "iam", "--bundled", "/home/operator/.meldgrove-iam"]
        self.assertEqual(route(1000).stdout.splitlines(), default)
        self.assertEqual(route(1000, "--version", "1.0.0").stdout.splitlines(), default + ["--version", "1.0.0"])
        self.assertEqual(route(1000, "--bundled", "/srv/state").stdout.splitlines(), default[:-1] + ["/srv/state"])
        self.assertNotEqual(route(0).returncode, 0)
        self.assertEqual(route(0, "--external").stdout.splitlines(), ["install", "iam"])
        self.assertEqual(route(0, "--version", "1.0.0").stdout.splitlines(), ["install", "iam", "--version", "1.0.0"])

    def test_missing_storage_never_creates_mount_sources(self):
        with tempfile.TemporaryDirectory() as root:
            state = Path(root) / "state"
            values = install.prepare(state, configuration())
            install.save(state / ".env", dict(values, MEMBERS="0", OIDC_CLIENT_ID="0",
                                              OIDC_CLIENT_SECRET="fixture"))
            for staging in (True, False):
                config = install.compose(state, "--profile", "setup", "config", "--format", "json",
                                         staging=staging, capture=True)
                services = json.loads(config)["services"]
                for service in services.values():
                    for volume in service.get("volumes", []):
                        if volume["type"] == "bind" and Path(volume["source"]).is_relative_to(state):
                            self.assertFalse(volume.get("bind", {}).get("create_host_path", False))
                keys, = services["provider"]["volumes"]
                source = "keys" if staging else "keys/master.key"
                self.assertEqual(keys["source"], str(state / source))
                self.assertEqual(keys["target"], "/" + source)
                self.assertEqual(keys.get("read_only", False), not staging)

    def test_exact_origins(self):
        for sites in ({"iam": IAM}, {"iam": IAM, "crm": CRM, "hub": HUB}):
            self.assertEqual(install.validate(dict(configuration(), origins=sites))["origins"], sites)
        for sites in ({}, {"hub": HUB}, {"iam": IAM, "test": CRM}, {"iam": IAM, "hub": IAM},
                      {"iam": ISSUER}, {"iam": IAM + "/path"}, {"iam": IAM + ":443"},
                      {"iam": "https://admin@iam.example.invalid"}):
            with self.subTest(sites=sites), self.assertRaises(ValueError):
                install.validate(dict(configuration(), origins=sites))

    def test_retain_native_issuer_requires_explicit_transfer(self):
        base = dict(configuration(), backupAdmin="reserve@example.invalid")
        self.assertEqual(install.validate(base, transfer=True), base)
        retained = dict(base, retainNativeIssuer=True)
        self.assertEqual(install.validate(retained, transfer=True), retained)
        with self.assertRaises(ValueError):
            install.validate(dict(configuration(), retainNativeIssuer=True))
        for value in (False, None, "true", 1):
            with self.subTest(value=value), self.assertRaises(ValueError):
                install.validate(dict(base, retainNativeIssuer=value), transfer=True)

    def test_guide(self):
        base = [ISSUER, IAM, "hub crm", HUB, CRM, "admin@example.invalid", "", "", ""]
        for domain in ("login.example.invalid", "other.example.invalid"):
            with (patch("sys.stdin.isatty", return_value=True),
                  patch("sys.stdout.isatty", return_value=True),
                  patch("builtins.input", side_effect=[*base, domain])):
                if domain.startswith("other"):
                    with self.assertRaises(ValueError):
                        install.guide("1.0.0")
                else:
                    self.assertEqual(install.guide("1.0.0"), configuration(hub=HUB, crm=CRM))

    def test_first_admin_name_only_for_new_installations(self):
        inputs = [ISSUER, IAM, "", "admin@example.invalid", " Ada Lovelace ", "", "", "login.example.invalid"]
        with (patch("sys.stdin.isatty", return_value=True),
              patch("sys.stdout.isatty", return_value=True),
              patch("builtins.input", side_effect=inputs)):
            self.assertEqual(install.guide("1.0.0"), dict(configuration(), adminName="Ada Lovelace"))
        for name in (None, " ", "a" * 201, "a\nb"):
            with self.assertRaises(ValueError):
                install.validate(dict(configuration(), adminName=name))
        with self.assertRaises(ValueError):
            install.validate(dict(configuration(), adminName="Override", backupAdmin="reserve@example.invalid"),
                             transfer=True)

    def test_cancel_only_for_an_existing_request(self):
        with (patch("sys.stdin.isatty", return_value=True),
              patch("sys.stdout.isatty", return_value=True),
              patch("builtins.input", return_value="cancel")):
            with self.assertRaises(ValueError):
                install.registration_choice("crm", CRM, IAM, False)
            self.assertEqual(install.registration_choice("crm", CRM, IAM, True), "cancel")

    def test_typo_does_not_lock_state(self):
        with tempfile.TemporaryDirectory() as folder:
            state = Path(folder).resolve() / "state"
            values = install.prepare(state, configuration())
            install.write(state / "registration/crm.pat", "fixture")
            with (patch("sys.stdin.isatty", return_value=True),
                  patch("sys.stdout.isatty", return_value=True),
                  patch("builtins.input", return_value="crm.example.invalid"),
                  patch.object(install, "operation") as operation):
                with self.assertRaises(ValueError):
                    install.add_app(state, values, "crm", "https://crn.example.invalid")
                self.assertFalse((state / "app.pending").exists())
                operation.assert_not_called()

    @patch("sys.stdin.isatty", return_value=True)
    @patch("sys.stdout.isatty", return_value=True)
    @patch("builtins.input", return_value="crm.example.invalid")
    def test_recover_same_add_only(self, *_):
        with tempfile.TemporaryDirectory() as folder:
            state = Path(folder).resolve() / "state"
            values = install.prepare(state, configuration())
            self.assertEqual(values["HUB_ORIGIN"], "")
            self.assertEqual(values["BUNDLED_APPS"], "")
            install.write(state / "registration/crm.pat", "fixture")
            with patch.object(install, "operation", side_effect=OSError):
                with self.assertRaises(OSError):
                    install.add_app(state, values, "crm", CRM)
            with patch.object(install, "operation") as operation:
                for name, origin in [("crm", HUB), ("hub", HUB), ("crm", IAM), ("iam", CRM)]:
                    with self.assertRaises(ValueError):
                        install.add_app(state, values, name, origin)
                operation.assert_not_called()
                install.add_app(state, values, "crm", CRM)
                operation.assert_called_once_with(state, "add")
                self.assertEqual(values["BUNDLED_APPS"], "crm")
                self.assertFalse((state / "app.pending").exists())
                # A crash during cleanup must not require the deleted staging files.
                install.write(state / "clients/crm.env", "already published")
                (state / "registration/crm.pat").unlink()
                install.write(state / "app.pending", json.dumps(dict(app="crm", origin=CRM)))
                install.add_app(state, values, "crm", CRM)
                operation.assert_called_once_with(state, "add")
                self.assertFalse((state / "app.pending").exists())
                with self.assertRaises(ValueError):
                    install.add_app(state, values, "crm", CRM)

    def test_snapshot_matches_only_selected_apps(self):
        values = dict(OIDC_ISSUER=ISSUER, OIDC_CLIENT_ID="12", APP_URL=IAM)
        for selected, array in (("", "ARRAY[]"), ("crm,hub", "ARRAY['crm','hub']")):
            with patch.object(snapshot, "sql", return_value="0" * 64) as execute:
                snapshot.fingerprints(None, dict(values, BUNDLED_APPS=selected), {"iam":"iam","provider":"postgres"})
                self.assertIn(array+"::text[]", execute.call_args_list[0].args[3])
        with self.assertRaises(ValueError):
            snapshot.fingerprints(None, dict(values, BUNDLED_APPS="crm,unknown"), {})


if __name__ == "__main__":
    os.umask(0o077)
    unittest.main()
