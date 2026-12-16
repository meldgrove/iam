#!/usr/bin/env python3
"""Review or transfer native or external IAM staff on a private restored copy."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile

import install


def private(path):
    info = path.lstat()
    if (
        path.absolute() != path.resolve()
        or path.resolve().is_relative_to(install.HERE.parent)
        or not stat.S_ISREG(info.st_mode)
        or info.st_uid != os.getuid()
        or info.st_mode & 0o077
    ):
        raise ValueError("Use a private file outside the checkout")


def transfer(state, source, dump, keyfile, apply=None, *, source_admin_id=None):
    if state.absolute() != state.resolve():
        raise ValueError("Choose a direct installation path")
    state = state.resolve()
    for path in (source, dump, keyfile):
        private(path)
    cfg = install.configuration(source, transfer=True)
    key = keyfile.read_text().removesuffix("\n")
    if not re.fullmatch(r"[A-Za-z0-9_-]{43}=?(?:,[A-Za-z0-9_-]{43}=?)*", key):
        raise ValueError("Check the encryption key file")
    if apply is not None and not re.fullmatch("[0-9a-f]{64}", apply):
        raise ValueError("Check the review checksum")
    if source_admin_id is not None and not re.fullmatch("[1-9][0-9]{0,15}", source_admin_id):
        raise ValueError("Check the original IAM administrator ID")
    values = install.prepare(state, cfg, source_key=key)
    # Digest exactly the bytes restored, even if a backup job replaces the input.
    digest = hashlib.sha256()
    with tempfile.TemporaryFile(dir=state, buffering=0) as archive, dump.open("rb") as stream:
        while chunk := stream.read(1024 * 1024):
            digest.update(chunk)
            archive.write(chunk)
        archive.seek(0)
        if archive.read(5) != b"PGDMP":
            raise ValueError("Use a trusted custom-format IAM dump")
        archive.seek(0)
        install.compose(state, "up", "-d", "--wait", "postgres", staging=True)
        install.compose(
            state, "exec", "-T", "postgres", "pg_restore", "--single-transaction",
            "--no-owner", "--no-acl", "-U", "iam", "-d", "iam", archive=archive, staging=True,
        )
    evidence = dict(dump=digest.hexdigest(), key=hashlib.sha256(key.encode()).hexdigest(), apply=apply)
    evidence["sourceAdminId"] = source_admin_id
    install.write(state / "transfer.json", json.dumps(evidence))
    job = ("run", "--rm", "--no-deps", "-T", "migrate")
    install.compose(state, *job, staging=True)
    review = json.loads(install.operation(state, "review", staging=True))
    # Verify every encrypted connection on the copy, without starting a worker.
    install.compose(state, *job, "cli", "rotate-secrets", staging=True)
    if apply is None:
        install.compose(state, "stop", "postgres", staging=True)
        return review
    if review["checksum"] != apply:
        raise ValueError("Review differs")
    install.compose(state, "up", "-d", "--wait", "identity-db", staging=True)
    install.finish(state, values, transfer=True)
    return review


def main():
    os.umask(0o077)
    cli = argparse.ArgumentParser(description=__doc__)
    for name in ("state", "settings", "dump", "keyfile"):
        cli.add_argument(name, type=Path)
    cli.add_argument("--apply", metavar="CHECKSUM")
    cli.add_argument("--source-admin-id", metavar="ID", help="Original IAM user ID for an external issuer")
    args = cli.parse_args()
    result = transfer(
        args.state, args.settings, args.dump, args.keyfile, args.apply, source_admin_id=args.source_admin_id
    )
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, TypeError, KeyError, subprocess.CalledProcessError) as exc:
        sys.exit("Transfer stopped. Check input, review and private state. " + type(exc).__name__)
