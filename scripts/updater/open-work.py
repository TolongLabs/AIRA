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
        # A start settles every checkpoint as if its delivery time had passed.
        ("SELECT count(*) FROM web_photo_checkpoint WHERE dispatch_deadline > ?", stamp()),
        ("SELECT count(*) FROM agent_outbox WHERE state = 'claimed' AND claimed_at > ?", stamp(2)),
        ("SELECT count(*) FROM agent_file WHERE state = 'uploading' AND upload_expires_at > ?", stamp()),
        ("SELECT count(*) FROM agent_message WHERE state = 'reserved' AND expires_at > ?", stamp()),
    )


def open_work(root):
    db = root / "aira.db"
    if not db.is_file():
        raise ValueError("Missing core database")
    src = sqlite3.connect(db.as_uri() + "?mode=ro", uri=True, timeout=2)
    try:
        total = 0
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
