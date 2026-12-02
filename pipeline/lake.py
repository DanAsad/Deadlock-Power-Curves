"""Connect to the Deadlock API public data lake (read-only, free, updated hourly).

The lake moved in 2026 from s3-cache.deadlock-api.com to data.deadlock-api.com
(manifest: https://data.deadlock-api.com/v1/manifest.json). If this breaks,
copy the current snippet from https://deadlock-api.com/data-dumps (DuckDB tab)
and use LAKE_MODE=ducklake.

v1/catalog.ducklake is replaced every few minutes (cached for 60 s), so each
connection uses the versioned, immutable catalog the manifest names
(v1/catalog/<version>.ducklake): one fixed snapshot per connection.

Since the lake was reorganised on 1 Dec 2026, DuckDB's ducklake extension hangs
(no error, no CPU) on any query that touches the "residual" files, i.e. every day
older than about two days, while the same files read directly answer in seconds.
So by default the catalog (a plain DuckDB file) is downloaded and each table is a
view over its current data files read straight with read_parquet:
dl.main.match_player keeps working in every query. Parquet footer statistics let
a day's query skip the files and row groups of other days. Rows the catalog keeps
inlined (none for match_player) are added; tables with delete files fall back to
the extension, which would apply them.
LAKE_MODE=ducklake attaches through the extension instead (OVERRIDE_DATA_PATH is
needed there because the catalog stores its build machine's local paths).
"""
import json
import os
import urllib.request

import duckdb

from pipeline.config import DATA_DIR

DATA_ROOT = "https://data.deadlock-api.com/"
MANIFEST_URL = f"{DATA_ROOT}v1/manifest.json"
MOVING_CATALOG = f"{DATA_ROOT}v1/catalog.ducklake"
UA = {"User-Agent": "deadlock-power-curves/1.0"}
CATALOG_DIR = DATA_DIR / "cache" / "lake_catalog"


def catalog_url() -> str:
    """The current versioned catalog; the moving one if the manifest can't be read."""
    try:
        with urllib.request.urlopen(urllib.request.Request(MANIFEST_URL, headers=UA), timeout=30) as r:
            return DATA_ROOT + json.loads(r.read().decode("utf-8"))["catalog"]
    except Exception as e:
        print(f"  lake: manifest unavailable ({e}); using {MOVING_CATALOG}", flush=True)
        return MOVING_CATALOG


def _local_catalog(url: str):
    """Download the catalog once per version (about 10 MB); older copies are deleted."""
    CATALOG_DIR.mkdir(parents=True, exist_ok=True)
    name = url.rstrip("/").rsplit("/", 1)[-1] if url != MOVING_CATALOG else "moving.ducklake"
    path = CATALOG_DIR / name
    if not path.exists() or name == "moving.ducklake":
        tmp = path.with_suffix(f".{os.getpid()}.part")
        with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=120) as r, open(tmp, "wb") as f:
            while chunk := r.read(1 << 20):
                f.write(chunk)
        os.replace(tmp, path)
    for old in CATALOG_DIR.glob("*.ducklake"):
        if old != path:
            try:
                old.unlink()
            except OSError:
                pass                              # another process still has it open
    return path


def _attach_ducklake(con, url: str):
    con.execute("INSTALL ducklake; LOAD ducklake;")
    con.execute(f"ATTACH 'ducklake:{url}' AS dl (READ_ONLY, DATA_PATH '{DATA_ROOT}', OVERRIDE_DATA_PATH true)")


def _attach_direct(con, url: str):
    """dl.<schema>.<table> as views over each table's current Parquet files."""
    cat = _local_catalog(url).as_posix()
    con.execute(f"ATTACH '{cat}' AS lakemeta (READ_ONLY)")
    con.execute("SET parquet_metadata_cache = true; SET enable_http_metadata_cache = true;")
    con.execute("ATTACH ':memory:' AS dl")
    tables = con.execute("""
        SELECT t.table_id, s.schema_name, t.table_name
        FROM lakemeta.ducklake_table t JOIN lakemeta.ducklake_schema s USING (schema_id)
        WHERE t.end_snapshot IS NULL AND s.end_snapshot IS NULL""").fetchall()
    inlined = dict(con.execute("SELECT table_id, table_name FROM lakemeta.ducklake_inlined_data_tables").fetchall())
    for table_id, schema, table in tables:
        files = [r[0] for r in con.execute(
            "SELECT CASE WHEN path_is_relative THEN ? || path ELSE path END FROM lakemeta.ducklake_data_file "
            "WHERE table_id = ? AND end_snapshot IS NULL ORDER BY data_file_id", [DATA_ROOT, table_id]).fetchall()]
        deletes = con.execute("SELECT count(*) FROM lakemeta.ducklake_delete_file WHERE table_id = ? AND end_snapshot IS NULL",
                              [table_id]).fetchone()[0]
        if not files or deletes:
            continue                              # nothing to read, or deleted rows to apply: not supported here
        con.execute(f'CREATE SCHEMA IF NOT EXISTS dl."{schema}"')
        sql = f"SELECT * FROM read_parquet({files!r}, union_by_name = true)"
        it = inlined.get(table_id)
        if it and con.execute(f'SELECT count(*) FROM lakemeta."{it}" WHERE _ducklake_end_snapshot IS NULL').fetchone()[0]:
            internal = [c for (c,) in con.execute(
                "SELECT column_name FROM information_schema.columns WHERE table_catalog = 'lakemeta' AND table_name = ? "
                "AND (column_name LIKE '\\_ducklake%' ESCAPE '\\' OR column_name = 'row_id')", [it]).fetchall()]
            exclude = f" EXCLUDE ({', '.join(chr(34) + c + chr(34) for c in internal)})" if internal else ""
            sql += (f' UNION ALL BY NAME SELECT *{exclude} FROM lakemeta."{it}" WHERE _ducklake_end_snapshot IS NULL')
        con.execute(f'CREATE VIEW dl."{schema}"."{table}" AS {sql}')


def connect() -> duckdb.DuckDBPyConnection:
    con = duckdb.connect()
    con.execute("INSTALL httpfs; LOAD httpfs;")
    url = catalog_url()
    if os.environ.get("LAKE_MODE", "direct") == "ducklake":
        _attach_ducklake(con, url)
    else:
        _attach_direct(con, url)
    return con
