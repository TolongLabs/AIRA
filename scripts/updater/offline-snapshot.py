"""Back up a stopped or unreachable core using SQLite's online backup protocol."""
import os
import sqlite3
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

def snapshot(root, copy=None):
    """A verified backup in root/deploy-recovery, or at copy when one is named."""
    db = root / "aira.db"
    if not db.is_file():
        raise ValueError("Missing core database")
    out = copy.parent if copy else root / "deploy-recovery"
    out.mkdir(mode=0o700, exist_ok=True)
    # A backup that was killed leaves its partial file. Every caller holds the deploy lock, so none is in use.
    for left in out.glob("deploy-backup-*.partial*"):
        left.unlink(missing_ok=True)
    fd, tmp = tempfile.mkstemp(dir=out, prefix="deploy-backup-", suffix=".partial")
    os.close(fd)
    try:
        src = sqlite3.connect(db.as_uri() + "?mode=ro", uri=True, timeout=5)
        dest = sqlite3.connect(tmp)
        try:
            src.backup(dest)
            if dest.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
                raise ValueError("Snapshot integrity check failed")
        finally:
            dest.close()
            src.close()
        if copy:
            os.replace(tmp, copy)
            return
        final = out / (datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ") + ".db")
        os.replace(tmp, final)
        cutoff = (datetime.now(timezone.utc) - timedelta(days=14)).timestamp()
        for previous in out.glob("????????T????????????Z.db"):
            if previous != final and previous.stat().st_mtime < cutoff:
                previous.unlink()
    finally:
        Path(tmp).unlink(missing_ok=True)

if __name__ == "__main__":
    snapshot(Path(sys.argv[1]).resolve(), *[Path(arg).resolve() for arg in sys.argv[2:3]])
