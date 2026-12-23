"""
services/camera_map_region_service.py
Camera Map regions: layers (global, like net_map_type) and the painted regions
on each plan, with the camera count of every region computed here from the
plan's pins. Geometry rules are in services/camera_map_geometry.py.
"""
import json
import re

from psycopg2.extras import RealDictCursor

from core.db import get_db
from services import camera_map_service as plans
from services.camera_map_geometry import count_cameras

_COLOR = re.compile(r"^#[0-9a-fA-F]{6}$")


def valid_color(color):
    return bool(color and _COLOR.match(color))


def _rows(sql, params=()):
    conn = get_db()
    try:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute(sql, params)
            return [dict(r) for r in cur.fetchall()]
    finally:
        conn.close()


def list_layers():
    return _rows("""SELECT l.id, l.name, l.color, l.opacity, l.sort_order, l.visible_default,
                           (SELECT COUNT(*) FROM camera_map_region r WHERE r.layer_id = l.id) AS used
                    FROM camera_map_layer l ORDER BY l.sort_order, l.id""")


def list_regions(map_id, only_id=None):
    """The plan's regions, each with its camera count ({total, online, offline,
    planned, cameras}). `only_id` limits to one region (the reply to an edit)."""
    rows = _rows("""SELECT id, map_id, layer_id, kind, geom, name, note, color, COALESCE(updated_by, '') AS updated_by,
                           to_char(updated_at, 'YYYY-MM-DD HH24:MI') AS updated_at
                    FROM camera_map_region WHERE map_id = %s AND (%s::int IS NULL OR id = %s) ORDER BY id""",
                 (map_id, only_id, only_id))
    if not rows:
        return []
    dims = _rows("SELECT width, height FROM camera_map WHERE id = %s", (map_id,))
    if not dims:
        return []
    w, h = dims[0]["width"] or 1, dims[0]["height"] or 1
    markers = plans.map_markers(map_id)
    for r in rows:
        r["counts"] = count_cameras(r["kind"], r["geom"], markers, w, h)
    return rows


def create_region(map_id, layer_id, kind, geom, name, note, color, user, image_rev=None):
    """New region id, or None when the plan or layer is gone. Raises StalePlan."""
    conn = get_db()
    try:
        with conn.cursor() as cur:
            plans._check_rev(cur, map_id, image_rev)
            cur.execute("""INSERT INTO camera_map_region
                             (map_id, layer_id, kind, geom, name, note, color, created_by, updated_by)
                           SELECT m.id, l.id, %s, %s, %s, %s, %s, %s, %s
                           FROM camera_map m, camera_map_layer l WHERE m.id = %s AND l.id = %s
                           RETURNING id""",
                        (kind, json.dumps(geom), name, note, color, user, user, map_id, layer_id))
            row = cur.fetchone()
        conn.commit()
        return row[0] if row else None
    finally:
        conn.close()


def update_region(region_id, user, image_rev=None, **fields):
    """Change layer_id / name / note / color / (kind + geom). Returns the map id,
    or None when the region is gone. Raises StalePlan."""
    sets, params = [], []
    for col in ("layer_id", "name", "note", "color", "kind"):
        if col in fields:
            sets.append(f"{col} = %s")
            params.append(fields[col])
    if "geom" in fields:
        sets.append("geom = %s")
        params.append(json.dumps(fields["geom"]))
    conn = get_db()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT map_id FROM camera_map_region WHERE id = %s", (region_id,))
            row = cur.fetchone()
            if not row:
                return None
            plans._check_rev(cur, row[0], image_rev)
            cur.execute(f"""UPDATE camera_map_region SET {', '.join(sets + ['updated_by = %s', 'updated_at = now()'])}
                            WHERE id = %s""", params + [user, region_id])
        conn.commit()
        return row[0]
    finally:
        conn.close()


def delete_region(region_id, image_rev=None):
    """(map_id, name) of the removed region, or None. Raises StalePlan."""
    conn = get_db()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT map_id FROM camera_map_region WHERE id = %s", (region_id,))
            row = cur.fetchone()
            if not row:
                return None
            plans._check_rev(cur, row[0], image_rev)
            cur.execute("DELETE FROM camera_map_region WHERE id = %s RETURNING map_id, name", (region_id,))
            gone = cur.fetchone()
        conn.commit()
        return gone
    finally:
        conn.close()


def save_layer(layer_id, name, color, opacity, visible_default, user):
    """Create (layer_id None) or change a layer. Returns its id (None if gone)."""
    conn = get_db()
    try:
        with conn.cursor() as cur:
            if layer_id:
                cur.execute("""UPDATE camera_map_layer SET name = %s, color = %s, opacity = %s,
                                      visible_default = %s, updated_by = %s, updated_at = now()
                               WHERE id = %s RETURNING id""",
                            (name, color, opacity, visible_default, user, layer_id))
            else:
                cur.execute("""INSERT INTO camera_map_layer (name, color, opacity, visible_default, sort_order,
                                                             created_by, updated_by)
                               VALUES (%s, %s, %s, %s,
                                       (SELECT COALESCE(MAX(sort_order), 0) + 10 FROM camera_map_layer), %s, %s)
                               RETURNING id""", (name, color, opacity, visible_default, user, user))
            row = cur.fetchone()
        conn.commit()
        return row[0] if row else None
    finally:
        conn.close()


def delete_layer(layer_id):
    """Only a layer no region uses; False otherwise (or when it is gone)."""
    conn = get_db()
    try:
        with conn.cursor() as cur:
            cur.execute("""DELETE FROM camera_map_layer l WHERE l.id = %s
                           AND NOT EXISTS (SELECT 1 FROM camera_map_region r WHERE r.layer_id = l.id)
                           RETURNING id""", (layer_id,))
            row = cur.fetchone()
        conn.commit()
        return bool(row)
    finally:
        conn.close()
