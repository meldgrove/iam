#!/usr/bin/env python3
"""Install one new IAM witness on a separate Backup host. See docs/bundled-restore.md."""

import argparse
import base64
import ipaddress
import os
from pathlib import Path
import pwd
import subprocess

USER = "iam-witness"
HOME = Path("/var/lib/iam-witness")
STORAGE = Path("/srv/meldgrove-witness")
SCRIPT = HOME / "witness.py"
LEDGER = STORAGE / "ledger"


def command(*args):
    return subprocess.check_output(
        args, stdin=subprocess.DEVNULL, text=True, env={"PATH": "/usr/sbin:/usr/bin:/sbin:/bin"}
    ).strip()


def authorization(source, public_key):
    address = ipaddress.IPv4Address(source)
    if (str(address) != source or address.is_loopback or address.is_unspecified
            or address.is_multicast or address.is_link_local or address.is_reserved):
        raise ValueError("Supply the IAM host's outbound IPv4 address.")
    lines = public_key.splitlines()
    if len(lines) != 1:
        raise ValueError("Supply one public key.")
    algorithm, encoded, *_ = lines[0].split()
    raw = base64.b64decode(encoded, validate=True)
    if (algorithm != "ssh-ed25519" or len(raw) != 51
            or raw[:19] != b"\0\0\0\x0bssh-ed25519\0\0\0\x20"):
        raise ValueError("Expected an Ed25519 public key.")
    # Never copy key options or comments. A missing mount must fail even after installation.
    forced = f"/usr/bin/mountpoint -q {STORAGE} && exec /usr/bin/python3 -I -B {SCRIPT} {LEDGER}"
    return f'from="{address}",restrict,command="{forced}" ssh-ed25519 {base64.b64encode(raw).decode()}\n'


def check_storage(path):
    if any(entry.name != "lost+found" for entry in path.iterdir()):
        raise ValueError("Expected a fresh volume. Never replace or reset an existing ledger.")
    if (not path.is_mount() or path.stat().st_dev == Path("/").stat().st_dev
            or command("findmnt", "-rn", "-o", "FSTYPE", "--mountpoint", path) not in ("ext4", "xfs")):
        raise ValueError("Mount a dedicated ext4 or XFS filesystem for the witness.")


def check_sshd(address):
    settings = command("sshd", "-T", "-C", f"user={USER},host={address},addr={address}")
    values = dict(line.split(" ", 1) for line in settings.splitlines() if " " in line)
    required = {
        "strictmodes": "yes", "usepam": "yes", "pubkeyauthentication": "yes",
        "passwordauthentication": "no", "kbdinteractiveauthentication": "no",
        "authorizedkeyscommand": "none", "trustedusercakeys": "none",
        "permituserenvironment": "no", "forcecommand": "none",
    }
    for option, expected in required.items():
        if values.get(option) != expected:
            raise ValueError(f"Check sshd settings for {USER}. Expected {option} {expected}.")
    if values.get("authenticationmethods") not in ("any", "publickey"):
        raise ValueError("The dedicated SSH key must suffice for this account.")
    if values.get("authorizedkeysfile", "").split() not in (
        [".ssh/authorized_keys"], [".ssh/authorized_keys", ".ssh/authorized_keys2"]
    ):
        raise ValueError("Expected the standard authorized_keys location.")


def save(path, data):
    with path.open("xb") as file:
        file.write(data)
        file.flush()
        os.fsync(file.fileno())
        os.fchmod(file.fileno(), 0o644)


def install(source, public_key):
    if os.getuid() != 0:
        raise ValueError("Run as root on the Backup host.")
    os.umask(0o077)
    entry = authorization(source, public_key.read_text())
    for directory in (STORAGE.parent, STORAGE, HOME.parent.parent, HOME.parent):
        info = directory.stat()
        if directory.resolve() != directory or info.st_uid != 0 or info.st_mode & 0o022:
            raise ValueError(f"Expected a root-controlled directory at {directory}.")
    check_storage(STORAGE)
    if os.path.lexists(HOME):
        raise ValueError("Witness home already exists. Never reinitialize a witness.")
    witness = (Path(__file__).resolve().parents[1] / "bundled/witness.py").read_bytes()
    check_sshd(source)
    # useradd refuses an existing account or group. Publish the restricted key last.
    command("useradd", "--system", "--user-group", "--no-create-home", "--home-dir", HOME,
            "--shell", "/bin/sh", USER)
    account = pwd.getpwnam(USER)
    check_sshd(source)  # Match Group rules can apply once the account exists.
    HOME.mkdir()
    HOME.chmod(0o755)
    save(SCRIPT, witness)
    command("/usr/bin/python3", "-I", "-B", SCRIPT, "init", LEDGER)
    for path in (LEDGER / "ledger", LEDGER):
        os.chown(path, account.pw_uid, account.pw_gid)
    command("runuser", "-u", USER, "--", "test", "-w", LEDGER / "ledger")
    ssh = HOME / ".ssh"
    ssh.mkdir()
    save(ssh / "authorized_keys", entry.encode())
    ssh.chmod(0o755)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("iam_source_ipv4")
    parser.add_argument("public_key", type=Path)
    args = parser.parse_args()
    try:
        install(args.iam_source_ipv4, args.public_key)
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"Setup stopped. Inspect the host before retrying. {error}\n")
    print(f"Installed {USER}. Verify the SSH host key before configuring IAM.")
