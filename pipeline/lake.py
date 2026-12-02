"""Connect to the Deadlock API public data lake (read-only, free, updated hourly).

The lake moved in 2026 from s3-cache.deadlock-api.com to data.deadlock-api.com
(manifest: https://data.deadlock-api.com/v1/manifest.json). If ATTACH fails,
copy the current snippet from https://deadlock-api.com/data-dumps (DuckDB tab).

OVERRIDE_DATA_PATH is needed because the catalog stores its build machine's
local path (/tmp/...). Without it DuckDB looks for the Parquet files on disk.

v1/catalog.ducklake is replaced every few minutes (cached for 60 s). A long pull
that kept reading it got "ETag on reading file" errors or hung on dropped
connections, so each connection attaches the versioned, immutable catalog the
manifest names (v1/catalog/<version>.ducklake): one fixed snapshot per connection.
"""
import json
import urllib.request

import duckdb

DATA_ROOT = "https://data.deadlock-api.com/"
MANIFEST_URL = f"{DATA_ROOT}v1/manifest.json"
MOVING_CATALOG = f"{DATA_ROOT}v1/catalog.ducklake"


def catalog_url() -> str:
    """The current versioned catalog; the moving one if the manifest can't be read."""
    try:
        req = urllib.request.Request(MANIFEST_URL, headers={"User-Agent": "deadlock-power-curves/1.0"})
        with urllib.request.urlopen(req, timeout=30) as r:
            return DATA_ROOT + json.loads(r.read().decode("utf-8"))["catalog"]
    except Exception as e:
        print(f"  lake: manifest unavailable ({e}); using {MOVING_CATALOG}", flush=True)
        return MOVING_CATALOG


def connect() -> duckdb.DuckDBPyConnection:
    con = duckdb.connect()
    con.execute("INSTALL ducklake; LOAD ducklake; INSTALL httpfs; LOAD httpfs;")
    con.execute(f"""
        ATTACH 'ducklake:{catalog_url()}' AS dl
        (READ_ONLY, DATA_PATH '{DATA_ROOT}', OVERRIDE_DATA_PATH true)
    """)
    return con
