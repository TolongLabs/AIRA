"""The host backup keeps metadata. Agent key material, text and uploads stay out."""

import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

from deploy.cli import backup


class BackupScopeTests(unittest.TestCase):
    def test_agent_directories_are_not_backup_roots(self):
        with tempfile.TemporaryDirectory() as root:
            data = Path(root) / "data"
            data.mkdir(mode=0o700)
            with closing(sqlite3.connect(data / "aira.db")) as db, db:
                db.execute("CREATE TABLE agent_state(epoch INTEGER)")
                db.execute("INSERT INTO agent_state VALUES (2)")
            standalone = data / "standalone"
            standalone.mkdir(mode=0o700)
            for name in ("owner.token", "gateway.token"):
                token = standalone / name
                token.write_text("b" * 64)
                token.chmod(0o600)
            for item in ("gateway.token", "epoch", "token.key", "files/fixture", "text/fixture"):
                path = data / "agents" / item
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(b"private-backup-canary")
            path = backup.create_backup(data, "4" * 32)
            inventory = backup.verify_backup(path).entries
            self.assertIn("aira.db", [e.path for e in inventory])
            self.assertFalse(any(e.path.startswith("agents") for e in inventory))
            for entry in path.rglob("*"):
                if entry.is_file():
                    self.assertNotIn(b"private-backup-canary", entry.read_bytes())
