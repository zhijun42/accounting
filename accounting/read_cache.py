from collections import OrderedDict
from datetime import datetime, timedelta, timezone
from threading import Lock
import sqlite3


class ReadCache:
    def __init__(self, path):
        self.path = path
        self.lock = Lock()
        self.connection = None
        self.file_identity = None
        self.version = None
        self.generation = 0
        self.entries = OrderedDict()

    def _refresh_version(self):
        stat = self.path.stat()
        identity = (stat.st_dev, stat.st_ino)
        if self.connection is None or identity != self.file_identity:
            if self.connection is not None:
                self.connection.close()
                self.connection = None
            # PRAGMA data_version is comparable only on the same SQLite connection.
            self.connection = sqlite3.connect(
                self.path.as_uri() + "?mode=ro", uri=True, check_same_thread=False
            )
            self.file_identity = identity
        data_version = self.connection.execute("PRAGMA data_version").fetchone()[0]
        month = datetime.now(timezone(timedelta(hours=8))).strftime("%Y-%m")
        version = (identity, stat.st_mtime_ns, stat.st_size, data_version, month)
        if version != self.version:
            self.entries.clear()
            self.generation += 1
            self.version = version

    def lookup(self, key):
        with self.lock:
            self._refresh_version()
            body = self.entries.get(key)
            if body is not None:
                self.entries.move_to_end(key)
            return self.generation, body

    def remember(self, key, generation, body):
        if len(body) > 1024 * 1024:
            return
        with self.lock:
            self._refresh_version()
            # A commit during the query must not put an older result into the new generation.
            if generation == self.generation:
                self.entries[key] = body
                self.entries.move_to_end(key)
                if len(self.entries) > 32:
                    self.entries.popitem(last=False)

    def close(self):
        with self.lock:
            if self.connection is not None:
                self.connection.close()
                self.connection = None
            self.entries.clear()
