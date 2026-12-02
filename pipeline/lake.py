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

Only match_player's "base" files are sorted by day. Its "delta" and "residual" files
(about 40 GB) are each one row group spanning 2024 to now, so footer statistics can't
skip them and every one-day query downloaded all of them again. They are copied to
data/cache/lake_files once (file names are unique, files never change) and read from
disk; copies the catalog no longer lists are deleted after a day. LAKE_MIRROR=0 turns
this off (the default on GitHub Actions, whose runners lack the disk space).
"""
import json
import os
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor

import duckdb

from pipeline.config import DATA_DIR

DATA_ROOT = "https://data.deadlock-api.com/"
MANIFEST_URL = f"{DATA_ROOT}v1/manifest.json"
MOVING_CATALOG = f"{DATA_ROOT}v1/catalog.ducklake"
UA = {"User-Agent": "deadlock-power-curves/1.0"}
CATALOG_DIR = DATA_DIR / "cache" / "lake_catalog"
MIRROR_DIR = DATA_DIR / "cache" / "lake_files"
MIRROR_KINDS = ("/delta/", "/residual/")      # files whose rows span every day
MIRROR_THREADS = 8
LOCK_STALE_S = 900                            # a lock this old was left by a killed process


def _mirror_on() -> bool:
    return os.environ.get("LAKE_MIRROR", "0" if os.environ.get("GITHUB_ACTIONS") else "1") == "1"


def _mirror_file(url: str, size: int) -> str:
    """Local copy of one lake file (downloaded once, shared by concurrent processes); the URL if that fails."""
    dest = MIRROR_DIR / url[len(DATA_ROOT):] if url.startswith(DATA_ROOT) else None
    if dest is None:
        return url
    lock = dest.with_name(dest.name + ".lock")
    tries = 0
    while not (dest.exists() and dest.stat().st_size == size):
        dest.parent.mkdir(parents=True, exist_ok=True)
        try:
            os.close(os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY))
        except FileExistsError:                   # another process is downloading it
            try:
                if time.time() - lock.stat().st_mtime > LOCK_STALE_S:
                    lock.unlink()
            except OSError:
                pass
            time.sleep(5)
            continue
        tmp = dest.with_name(f"{dest.name}.{os.getpid()}.part")
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=120) as r, open(tmp, "wb") as f:
                while chunk := r.read(1 << 22):
                    f.write(chunk)
            if tmp.stat().st_size != size:
                raise OSError(f"got {tmp.stat().st_size} of {size} bytes")
            os.replace(tmp, dest)
        except Exception as e:
            tries += 1
            print(f"  lake: copying {dest.name} failed ({e}); attempt {tries} of 3", flush=True)
            tmp.unlink(missing_ok=True)
            if tries >= 3:
                return url
        finally:
            lock.unlink(missing_ok=True)
    return dest.as_posix()


def _mirror(files: list[tuple[str, int]]) -> dict[str, str]:
    """URL -> local path for the delta/residual files; deletes copies the catalog dropped over a day ago."""
    todo = [(u, s) for u, s in files if any(k in u for k in MIRROR_KINDS)]
    missing = [(u, s) for u, s in todo if not (MIRROR_DIR / u[len(DATA_ROOT):]).exists()]
    if missing:
        gb = sum(s for _, s in missing) / 2**30
        print(f"  lake: copying {len(missing)} delta/residual files ({gb:.1f} GB) to {MIRROR_DIR}", flush=True)
    t0 = time.time()
    with ThreadPoolExecutor(MIRROR_THREADS) as ex:
        local = dict(zip([u for u, _ in todo], ex.map(lambda a: _mirror_file(*a), todo)))
    if missing:
        print(f"  lake: copied in {time.time() - t0:.0f}s", flush=True)
    keep = {MIRROR_DIR / u[len(DATA_ROOT):] for u, _ in todo}
    for f in MIRROR_DIR.rglob("*"):                # dropped files, and .part/.lock left by killed processes
        if f.is_file() and f not in keep and time.time() - f.stat().st_mtime > 86400:
            try:
                f.unlink()
            except OSError:
                pass                              # still open in another process
    return local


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
        rows = con.execute(
            "SELECT CASE WHEN path_is_relative THEN ? || path ELSE path END, file_size_bytes FROM lakemeta.ducklake_data_file "
            "WHERE table_id = ? AND end_snapshot IS NULL ORDER BY data_file_id", [DATA_ROOT, table_id]).fetchall()
        local = _mirror(rows) if _mirror_on() and table == "match_player" else {}
        files = [local.get(u, u) for u, _ in rows]
        deletes = con.execute("SELECT count(*) FROM lakemeta.ducklake_delete_file WHERE table_id = ? AND end_snapshot IS NULL",
                              [table_id]).fetchone()[0]
        if not rows or deletes:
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
