"""Noninteractive checks for selection, guided setup and resumable registration."""

import json
import os
from pathlib import Path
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
        base = [ISSUER, IAM, "hub crm", HUB, CRM, "admin@example.invalid", "", ""]
        for domain in ("login.example.invalid", "other.example.invalid"):
            with (patch("sys.stdin.isatty", return_value=True),
                  patch("sys.stdout.isatty", return_value=True),
                  patch("builtins.input", side_effect=[*base, domain])):
                if domain.startswith("other"):
                    with self.assertRaises(ValueError):
                        install.guide("1.0.0")
                else:
                    self.assertEqual(install.guide("1.0.0"), configuration(hub=HUB, crm=CRM))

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
