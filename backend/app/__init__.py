"""Gantry backend application package."""

# Ubuntu 22.04's system SQLite is 3.37; pysqlite3-binary ships a current
# SQLite (3.51) statically linked. Swap it in before anything imports
# sqlite3 (aiosqlite / SQLAlchemy dialects). Process-local: the system
# libsqlite3 and other services stay untouched. Same pattern as Chroma's
# documented workaround for old system SQLite.
# pysqlite3-binary only ships Linux wheels (for old system SQLite like Ubuntu
# 22.04's 3.37). On platforms where it is unavailable (e.g. Windows), keep the
# bundled stdlib sqlite3 (Python 3.12+ already ships SQLite 3.50+).
try:
    __import__("pysqlite3")
except ImportError:
    pass
else:
    import sys

    sys.modules["sqlite3"] = sys.modules.pop("pysqlite3")