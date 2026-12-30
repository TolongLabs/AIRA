"""Count the work a frozen core holds, without writing to its database (docs/trd/deployment.md#deploy, step 9)."""
import sqlite3
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path


def stamp(minutes_ago=0):
    moment = datetime.now(timezone.utc) - timedelta(minutes=minutes_ago)
    return moment.strftime("%Y-%m-%dT%H:%M:%S.") + f"{moment.microsecond // 1000:03d}Z"


# Each query counts one kind of work. The claim times are the core's own: standalone-delivery.ts holds a claim for
# 10 minutes and agents/outbox.ts for 2.
def queries():
    return (
        "SELECT count(*) FROM turn WHERE state = 'running'",
        # A pending batch. A row an interrupted turn left behind is finished, and one older than 10 minutes is
        # abandoned: a batch waits for one turn deadline at most.
        ("SELECT count(*) FROM inbound_message m LEFT JOIN turn t ON t.turn_id = m.turn_id "
         "WHERE m.state = 'received' AND m.received_at > ? AND (t.state IS NULL OR t.state = 'running')", stamp(10)),
        "SELECT count(*) FROM research_job WHERE state = 'running'",
        "SELECT count(*) FROM memory_job WHERE state = 'leased'",
        ("SELECT count(*) FROM standalone_delivery WHERE state = 'claimed' AND claimed_at > ?", stamp(10)),
        ("SELECT count(*) FROM agent_outbox WHERE state = 'claimed' AND claimed_at > ?", stamp(2)),
        ("SELECT count(*) FROM agent_file WHERE state = 'uploading' AND upload_expires_at > ?", stamp()),
        "SELECT count(*) FROM agent_message WHERE state = 'reserved'",
    )


def open_work(root):
    db = root / "aira.db"
    if not db.is_file():
        raise ValueError("Missing core database")
    src = sqlite3.connect(db.as_uri() + "?mode=ro", uri=True, timeout=2)
    try:
        total = 0
        for query in queries():
            sql, *values = query if isinstance(query, tuple) else (query,)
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
