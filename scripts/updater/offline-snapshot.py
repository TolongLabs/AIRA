"""Back up a stopped or unreachable core using SQLite's online backup protocol."""
import os
import sqlite3
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

def enter(parent, name):
    """Works inside parent/name by its descriptor. The folder itself may not be a link."""
    above = os.open(parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        try:
            os.mkdir(name, 0o700, dir_fd=above)
        except FileExistsError:
            pass
        folder = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=above)
    finally:
        os.close(above)
    os.fchdir(folder)


def snapshot(root, copy=None):
    """A verified backup in root/deploy-recovery, or at copy when one is named."""
    db = root / "aira.db"
    if not db.is_file():
        raise ValueError("Missing core database")
    source = db.as_uri() + "?mode=ro"
    if copy:
        enter(copy.parent.parent, copy.parent.name)
    else:
        enter(root, "deploy-recovery")
    # From here every name is relative to that folder, so nothing can redirect a write or a removal.
    out = Path(".")
    # A backup that was killed leaves its partial file. Every caller holds the deploy lock, so none is in use.
    for left in out.glob("deploy-backup-*.partial*"):
        left.unlink(missing_ok=True)
    fd, path = tempfile.mkstemp(dir=out, prefix="deploy-backup-", suffix=".partial")
    os.close(fd)
    tmp = os.path.basename(path)
    try:
        src = sqlite3.connect(source, uri=True, timeout=5)
        dest = sqlite3.connect(tmp)
        try:
            src.backup(dest)
            if dest.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
                raise ValueError("Snapshot integrity check failed")
        finally:
            dest.close()
            src.close()
        if copy:
            os.replace(tmp, copy.name)
            return
        final = out / (datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ") + ".db")
        os.replace(tmp, final)
        cutoff = (datetime.now(timezone.utc) - timedelta(days=14)).timestamp()
        for previous in out.glob("????????T????????????Z.db"):
            if previous.name != final.name and previous.stat().st_mtime < cutoff:
                previous.unlink()
    finally:
        Path(tmp).unlink(missing_ok=True)

if __name__ == "__main__":
    snapshot(*[Path(os.path.abspath(arg)) for arg in sys.argv[1:3]])
