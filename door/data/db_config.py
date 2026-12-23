"""Environment-based database settings for optional Security Map data-copy scripts.

Required:
  DOOR_SOURCE_DB_PASSWORD
  DOOR_DEST_DB_PASSWORD

Optional:
  DOOR_SOURCE_DB_HOST/PORT/NAME/USER
  DOOR_DEST_DB_HOST/PORT/NAME/USER
"""
import os


def _database(prefix, defaults):
    password = os.getenv(prefix + "_PASSWORD")
    if not password:
        raise RuntimeError(prefix + "_PASSWORD must be supplied by the service environment or secret vault")
    return {
        "host": os.getenv(prefix + "_HOST", defaults["host"]),
        "port": os.getenv(prefix + "_PORT", defaults["port"]),
        "database": os.getenv(prefix + "_NAME", defaults["database"]),
        "user": os.getenv(prefix + "_USER", defaults["user"]),
        "password": password,
    }


db_source_params = _database("DOOR_SOURCE_DB", {
    "host": "10.69.22.130", "port": "5432", "database": "network_monitor", "user": "otkanban"
})
db_dest_params = _database("DOOR_DEST_DB", {
    "host": "10.69.20.68", "port": "5433", "database": "VNCCISQ1", "user": "itdmd"
})
