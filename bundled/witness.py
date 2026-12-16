#!/usr/bin/env python3
"""Single-use approval ledger. Install on the independent SSH host only."""

import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import sys


def sync_directory(path):
    fd = os.open(path, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def initialize(path):
    # A missing production ledger must never silently become an empty one.
    if not path.is_absolute() or path.resolve() != path:
        raise ValueError()
    path.mkdir(mode=0o700)
    db = sqlite3.connect(path / "ledger")
    try:
        db.executescript("""
            PRAGMA synchronous=EXTRA;
            CREATE TABLE approvals (
                generation TEXT PRIMARY KEY NOT NULL,
                proof TEXT UNIQUE NOT NULL,
                stage TEXT NOT NULL CHECK (stage IN ('sealed','restoring','spent'))
            );
            CREATE UNIQUE INDEX one_pending ON approvals ((1)) WHERE stage <> 'spent';
        """)
    finally:
        db.close()
    sync_directory(path)
    sync_directory(path.parent)


def update(path, data):
    if len(data) > 1024:
        raise ValueError()
    message = json.loads(data)
    if set(message) != {"generation", "proof", "operation", "nonce"}:
        raise ValueError()
    generation, proof = message["generation"], message["proof"]
    if not (
        re.fullmatch("[a-f0-9]{32}", generation)
        and re.fullmatch("[a-f0-9]{64}", proof)
        and re.fullmatch("[a-f0-9]{32}", message["nonce"])
    ):
        raise ValueError()
    entry = path / "ledger"
    for item in (path, entry):
        info = item.stat()
        if item.resolve() != item or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ValueError()
    if not entry.is_file():
        raise ValueError()
    # Serialize claims across sshd children. EXTRA also syncs the directory
    # after deleting the rollback journal. Never return permission before commit.
    db = sqlite3.connect(entry.as_uri() + "?mode=rw", uri=True)
    try:
        db.execute("PRAGMA synchronous=EXTRA")
        db.execute("BEGIN IMMEDIATE")
        operation = message["operation"]
        if operation == "ready":
            if db.execute("SELECT 1 FROM approvals WHERE stage <> 'spent' LIMIT 1").fetchone():
                raise ValueError()
        elif operation == "seal":
            db.execute("INSERT INTO approvals VALUES (?, ?, 'sealed')", (generation, proof))
        else:
            before, after = {
                "resume": ("sealed", "spent"),
                "restore": ("sealed", "restoring"),
                "activate": ("restoring", "spent"),
            }[operation]
            result = db.execute(
                "UPDATE approvals SET stage=? WHERE generation=? AND proof=? AND stage=?",
                (after, generation, proof, before),
            )
            if result.rowcount != 1:
                raise ValueError()
        db.commit()
    finally:
        db.close()
    return b"approved-v1 " + hashlib.sha256(data).hexdigest().encode() + b"\n"


def main():
    os.umask(0o077)
    if len(sys.argv) == 3 and sys.argv[1] == "init" and "SSH_ORIGINAL_COMMAND" not in os.environ:
        initialize(Path(sys.argv[2]))
        return
    if len(sys.argv) != 2 or os.environ.get("SSH_ORIGINAL_COMMAND") != "meldgrove-witness-v1":
        raise ValueError()
    data = sys.stdin.buffer.read(1025)
    sys.stdout.buffer.write(update(Path(sys.argv[1]), data))


if __name__ == "__main__":
    try:
        main()
    except (OSError, sqlite3.Error, ValueError, TypeError, KeyError):
        sys.exit("Witness refused the operation.")
