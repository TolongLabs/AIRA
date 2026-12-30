"""Count the work a frozen core holds, without writing to its database (docs/trd/deployment.md#deploy, step 9)."""
import sqlite3
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path


def stamp(minutes_ago=0):
    moment = datetime.now(timezone.utc) - timedelta(minutes=minutes_ago)
    return moment.strftime("%Y-%m-%dT%H:%M:%S.") + f"{moment.microsecond // 1000:03d}Z"


# Each query counts one kind of work that a core start would drop, reset or repeat (docs/trd/deployment.md#open-work).
# Each has a limit, taken from the core's own times, so that no row defers deploys for good.
def queries():
    return (
        ("SELECT count(*) FROM turn WHERE state = 'running' AND received_at > ?", stamp(10)),
        # A waiting batch, or a message an interrupted turn gave back for the gateway to send again.
        ("SELECT count(*) FROM inbound_message WHERE state = 'received' AND received_at > ?", stamp(10)),
        ("SELECT count(*) FROM research_job WHERE state = 'running' AND lease_expires_at > ?", stamp()),
        ("SELECT count(*) FROM memory_job WHERE state = 'leased' AND lease_expires_at > ?", stamp()),
        # A start ends every unfinished autofetch run and drops every delivery key and its files.
        ("SELECT count(*) FROM job_run WHERE kind = 'autofetch' AND ended_at IS NULL AND started_at > ?", stamp(2)),
        # A run with no media may still be writing its notice, which lives in memory.
        ("SELECT count(*) FROM job_run WHERE kind = 'autofetch' AND outcome = 'nothing' AND started_at > ?", stamp(1)),
        ("SELECT count(*) FROM autofetch_delivery_key WHERE expires_at > ?", stamp()),
        ("SELECT count(*) FROM owner_message WHERE outcome = 'unknown' AND created_at > ?", stamp(1)),
        ("SELECT count(*) FROM standalone_delivery WHERE state = 'claimed' AND claimed_at > ?", stamp(10)),
        # An explanation is consumed with its receipt and then waits for its model, 20 seconds at most
        # (src/agents/explain.ts).
        ("SELECT count(*) FROM agent_inbound WHERE created_at > ?", stamp(0.5)),
        # A start settles every checkpoint as if its delivery time had passed.
        ("SELECT count(*) FROM web_photo_checkpoint WHERE dispatch_deadline > ?", stamp()),
        ("SELECT count(*) FROM agent_outbox WHERE state = 'claimed' AND claimed_at > ?", stamp(2)),
        ("SELECT count(*) FROM agent_file WHERE state = 'uploading' AND upload_expires_at > ?", stamp()),
        ("SELECT count(*) FROM agent_message WHERE state = 'reserved' AND expires_at > ?", stamp()),
    )


def scalar(src, sql):
    """None when an older core lacks the table."""
    try:
        row = src.execute(sql).fetchone()
    except sqlite3.OperationalError as error:
        if not str(error).startswith("no such table"):
            raise
        return None
    return row[0] if row else None


def epoch_differs(src, root):
    """A start that finds the agents' epoch file out of step ends every access (src/agents/end-access.ts)."""
    current = scalar(src, "SELECT epoch FROM agent_state WHERE id = 1")
    if current is None:
        return False
    try:
        text = (root / "agents" / "epoch").read_text(encoding="utf-8").strip()
    except FileNotFoundError:
        # A core that never ran agents writes the file at its start.
        populated = (
            "SELECT 1 FROM agent_connection",
            "SELECT 1 FROM agent_login",
            "SELECT 1 FROM agent_person WHERE state = 'allowed'",
            "SELECT 1 FROM agent_request WHERE state <> 'blocked'",
        )
        return current != 0 or any(scalar(src, sql) for sql in populated)
    except (OSError, UnicodeDecodeError):
        return True
    return not (text.isascii() and text.isdigit() and int(text) == current)


def unindexed_commit(db):
    """A freeze can catch a commit that is in the write-ahead log but not yet in its index, during the log's fsync.
    A reader does not see it, and the start after a kill recovers it. Read the log itself (sqlite.org/fileformat2.html
    and sqlite.org/walformat.html)."""
    try:
        with open(f"{db}-wal", "rb") as wal:
            header = wal.read(32)
            if len(header) < 32:
                return False
            page, salt = int.from_bytes(header[8:12], "big"), header[16:24]
            with open(f"{db}-shm", "rb") as shm:
                index = shm.read(96)
            # The index header is written twice. Two that differ were caught in the middle of an update.
            if len(index) < 96 or index[:48] != index[48:]:
                return True
            indexed = int.from_bytes(index[16:20], sys.byteorder) if index[32:40] == salt else 0
            wal.seek(32 + indexed * (24 + page))
            while True:
                frame = wal.read(24)
                if len(frame) < 24 or frame[8:16] != salt:
                    return False
                # Only the last frame of a commit holds the database size.
                if int.from_bytes(frame[4:8], "big"):
                    return True
                wal.seek(page, 1)
    except FileNotFoundError:
        return False


def open_work(root):
    db = root / "aira.db"
    if not db.is_file():
        raise ValueError("Missing core database")
    src = sqlite3.connect(db.as_uri() + "?mode=ro", uri=True, timeout=2)
    try:
        total = int(epoch_differs(src, root)) + int(unindexed_commit(db))
        for query in queries():
            sql, *values = query
            try:
                total += src.execute(sql, values).fetchone()[0]
            except sqlite3.OperationalError as error:
                # An older core lacks some tables. Any other error leaves the answer unknown.
                if not str(error).startswith("no such table"):
                    raise
        return total
    finally:
        src.close()


if __name__ == "__main__":
    print(open_work(Path(sys.argv[1]).resolve()))
