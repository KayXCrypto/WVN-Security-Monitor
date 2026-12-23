"""
services/security_map_service.py
Security Map phase 1: pin access-control doors on a Camera Map floor plan and
read each door's recent card/face swipe history. The plan picture and the
view/edit permissions are the Camera Map's — a door is just another marker on
it (table security_door).

Swipe history is read live, read-only, from the access systems already wired
for the Migration console: WIN-PAK (DA_Clock by reader Seq, joined to
co_employees like winpak_service does) and OCS (OCSTD_EventRecord by
terminal_no, joined to OCS_Emp for the person). No new DB connection or creds.
"""
from psycopg2.extras import RealDictCursor

from core.db import get_db, get_migration_db

SOURCES = ("winpak", "ocs")
_MAX_HISTORY = 500


# door markers (Postgres)
def list_doors(map_id):
    """Doors on one plan, enriched with linked cameras and evidence counts so
    the map can draw door↔camera link lines and status badges in one round-trip."""
    con = get_db()
    try:
        cur = con.cursor(cursor_factory=RealDictCursor)
        cur.execute("SELECT id, map_id, x, y, name, source, ext_ref, note, capture_enabled "
                    "FROM security_door WHERE map_id = %s ORDER BY id", (map_id,))
        doors = [dict(r) for r in cur.fetchall()]
        if not doors:
            return doors
        ids = [d["id"] for d in doors]
        cams_by_door = {did: [] for did in ids}
        cur.execute("SELECT id, door_id, nvr_ip, channel_id, camera_name, camera_ip, door_region "
                    "FROM security_door_camera WHERE door_id = ANY(%s) ORDER BY id", (ids,))
        for r in cur.fetchall():
            item = dict(r)
            did = item.pop("door_id")
            cams_by_door[did].append(item)
        counts_by_door = {did: {"done": 0, "pending": 0, "failed": 0} for did in ids}
        cur.execute("SELECT door_id, capture_state, COUNT(*) AS cnt "
                    "FROM security_evidence WHERE door_id = ANY(%s) "
                    "GROUP BY door_id, capture_state", (ids,))
        for r in cur.fetchall():
            bucket = counts_by_door[r["door_id"]]
            st = r["capture_state"]
            if st == "done":
                bucket["done"] = r["cnt"]
            elif st is None:
                bucket["pending"] = r["cnt"]
            elif st == "failed":
                bucket["failed"] = r["cnt"]
        for d in doors:
            d["cameras"] = cams_by_door[d["id"]]
            ev = counts_by_door[d["id"]]
            d["evidence_done"] = ev["done"]
            d["evidence_pending"] = ev["pending"]
            d["evidence_failed"] = ev["failed"]
        return doors
    finally:
        con.close()


def search_doors(search, limit=25):
    """Find pinned doors across all floor plans by name, reader ref, or note."""
    term = (search or "").strip().lower()
    if not term:
        return []
    like = f"%{term}%"
    con = get_db()
    try:
        cur = con.cursor(cursor_factory=RealDictCursor)
        cur.execute("""
            SELECT d.id, d.map_id, m.name AS map_name, COALESCE(m.building, '') AS building,
                   d.x, d.y, d.name, d.source, d.ext_ref, COALESCE(d.note, '') AS note,
                   d.capture_enabled,
                   (SELECT COUNT(*) FROM security_door_camera c WHERE c.door_id = d.id) AS camera_count
            FROM security_door d
            JOIN camera_map m ON m.id = d.map_id
            WHERE LOWER(d.name) LIKE %s OR LOWER(d.ext_ref) LIKE %s
               OR LOWER(COALESCE(d.note, '')) LIKE %s
            ORDER BY d.capture_enabled DESC, m.building, m.sort_order, d.name
            LIMIT %s
        """, (like, like, like, max(1, min(int(limit), 100))))
        return [dict(r) for r in cur.fetchall()]
    finally:
        con.close()


def create_door(map_id, x, y, name, source, ext_ref, note, user):
    con = get_db()
    try:
        cur = con.cursor()
        cur.execute("INSERT INTO security_door "
                    "(map_id, x, y, name, source, ext_ref, note, created_by, updated_by) "
                    "VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING id",
                    (map_id, x, y, name, source, ext_ref, note, user, user))
        door_id = cur.fetchone()[0]
        con.commit()
        return door_id
    finally:
        con.close()


def update_door(door_id, user, x=None, y=None, name=None, source=None, ext_ref=None, note=None):
    sets, vals = [], []
    for col, val in (("x", x), ("y", y), ("name", name), ("source", source), ("ext_ref", ext_ref), ("note", note)):
        if val is not None:
            sets.append(f"{col} = %s")
            vals.append(val)
    if not sets:
        return False
    sets.append("updated_by = %s")
    vals.append(user)
    sets.append("updated_at = now()")
    vals.append(door_id)
    con = get_db()
    try:
        cur = con.cursor()
        cur.execute(f"UPDATE security_door SET {', '.join(sets)} WHERE id = %s RETURNING id", vals)
        ok = cur.fetchone() is not None
        con.commit()
        return ok
    finally:
        con.close()


def delete_door(door_id):
    con = get_db()
    try:
        cur = con.cursor()
        cur.execute("DELETE FROM security_door WHERE id = %s RETURNING id", (door_id,))
        ok = cur.fetchone() is not None
        con.commit()
        return ok
    finally:
        con.close()


def _door(door_id):
    con = get_db()
    try:
        cur = con.cursor()
        cur.execute("SELECT source, ext_ref FROM security_door WHERE id = %s", (door_id,))
        return cur.fetchone()
    finally:
        con.close()


# swipe history (live, read-only)
def _fmt(v):
    return "" if v is None else str(v).strip()


def _ocs_direction(rinout):
    return {"1": "IN", "2": "OUT"}.get(_fmt(rinout), "")


def _winpak_event(row):
    """DA_Clock row -> normalized event. row = UserDate, EmpNo, ChName, EnName, ICNo."""
    t, emp_no, ch_name, en_name, ic = row
    return {"time": _fmt(t), "person": _fmt(en_name) or _fmt(ch_name),
            "emp_no": _fmt(emp_no), "card": _fmt(ic), "direction": ""}


def _ocs_event(row):
    """OCSTD_EventRecord row -> normalized event. row = ServerTime, card_no, Rinout, EMP_NO, NAME."""
    t, card, rinout, emp_no, name = row
    return {"time": _fmt(t), "person": _fmt(name), "emp_no": _fmt(emp_no),
            "card": _fmt(card), "direction": _ocs_direction(rinout)}


_HISTORY = {
    "winpak": (
        "WINPAK", _winpak_event,
        "SELECT TOP (?) dc.UserDate, ce.EmpNo, ce.ChName, ce.EnName, ce.ICNo "
        "FROM DA_Clock dc JOIN co_employees ce "
        "ON TRY_CONVERT(bigint, dc.ICNo) = TRY_CONVERT(bigint, ce.ICNo) "
        "WHERE dc.Seq = ? ORDER BY dc.UserDate DESC"),
    "ocs": (
        "OCS", _ocs_event,
        # OCSTD_EventRecord is 86M rows with no index on terminal_no; without a
        # date bound this full-scans (~40s per door). The RecDate window lets it
        # seek the UK_OCSTD_EventRecord index (keyed on RecDate) instead.
        "SELECT TOP (?) e.ServerTime, e.card_no, e.Rinout, m.EMP_NO, m.NAME "
        "FROM OCSTD_EventRecord e LEFT JOIN OCS_Emp m ON m.ID = e.emp_Id "
        "WHERE e.terminal_no = ? AND e.RecDate >= DATEADD(day, -30, GETDATE()) "
        "ORDER BY e.ServerTime DESC"),
}


def door_history(door_id, limit=50):
    """Recent swipes at a door, newest first; None if the door is gone."""
    d = _door(door_id)
    if not d:
        return None
    source, ext_ref = d
    spec = _HISTORY.get(source)
    if not spec:
        return []
    prefix, mapper, sql = spec
    limit = max(1, min(int(limit), _MAX_HISTORY))
    con = get_migration_db(prefix)
    try:
        cur = con.cursor()
        cur.execute(sql, (limit, ext_ref))
        return [mapper(r) for r in cur.fetchall()]
    finally:
        con.close()


# Reader/terminal pickers for the door editor - the same lists the Migration
# console uses. shortcut: OCS value is the face terminal's Termac; it matches
# OCSTD_EventRecord.terminal_no in practice. Verify if an OCS door shows no
# history, then store terminal_no directly.
_READERS = {
    "winpak": ("WINPAK", "SELECT DISTINCT Seq AS v, Seq AS n FROM DA_Clock ORDER BY Seq"),
    "ocs": ("OCS", "SELECT Termac AS v, Tername AS n FROM OCSFAC_Terminal ORDER BY Termac"),
}


def _placed_readers(source):
    """Map of ext_ref -> sorted unique plan names where this reader is already pinned."""
    con = get_db()
    try:
        cur = con.cursor()
        cur.execute("""
            SELECT d.ext_ref, m.name
            FROM security_door d
            JOIN camera_map m ON m.id = d.map_id
            WHERE d.source = %s
            ORDER BY m.name
        """, (source,))
        placed = {}
        for ext_ref, map_name in cur.fetchall():
            lst = placed.setdefault(ext_ref, [])
            if map_name not in lst:
                lst.append(map_name)
        return placed
    finally:
        con.close()


def available_readers(source):
    spec = _READERS.get(source)
    if not spec:
        return []
    prefix, sql = spec
    con = get_migration_db(prefix)
    try:
        cur = con.cursor()
        cur.execute(sql)
        raw = cur.fetchall()
    finally:
        con.close()
    placed = _placed_readers(source)
    return [
        {
            "value": _fmt(v),
            "name": _fmt(n) or _fmt(v),
            "placed_on": placed.get(_fmt(v), []),
        }
        for v, n in raw
    ]
