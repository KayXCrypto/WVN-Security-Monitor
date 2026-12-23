"""
services/camera_map_service.py
Floor plans and the cameras pinned on them, for the Camera Map page.

A pin is stored under the same key as a camera's purchase record (its serial, or
'ip:<address>' while it reports none — camera_list_service.CAMERA_KEY), so it
follows a camera that is re-addressed or moved to another recorder. Status is
never stored on the pin: it is read from infra_nvr_camera_status every time the
map asks, so the map is exactly as current as the camera list.
"""
import re

from psycopg2 import Binary
from psycopg2.extras import RealDictCursor

from core.db import get_db
from services.camera_list_service import CAMERA_KEY

# Largest plan accepted. nginx stops bodies at 50 MB; a plan rendered from a PDF
# at full resolution is a few MB, so this is room to spare, not a target.
MAX_IMAGE_BYTES = 40 * 1024 * 1024

# What the browser can draw in an <img>. Anything else (PDF, TIFF, BMP) is turned
# into PNG in the browser before it is sent, so the server never has to.
_RASTER_SIGNATURES = (
    (b"\x89PNG\r\n\x1a\n", "image/png"),
    (b"\xff\xd8\xff", "image/jpeg"),
    (b"GIF87a", "image/gif"),
    (b"GIF89a", "image/gif"),
)

# A camera seen on two channels (two recorders recording it) is one pin. It is
# online if any recorder can reach it - the question the map answers is "is the
# spot covered", not "is every recording healthy".
_STATUS_CASE = """
    CASE
        WHEN c.online IS TRUE THEN 'online'
        WHEN c.online IS FALSE THEN 'offline'
        WHEN LOWER(COALESCE(c.detect_result, '')) IN ('online','connect','connected','up') THEN 'online'
        WHEN LOWER(COALESCE(c.detect_result, '')) IN ('offline','disconnect','disconnected','down','failed') THEN 'offline'
        ELSE 'warning'
    END
"""

_CAMERAS_CTE = f"""
    cams_raw AS (
        SELECT {CAMERA_KEY} AS camera_key,
               c.camera_name, host(c.camera_ip) AS camera_ip, COALESCE(c.serial, '') AS serial,
               COALESCE(c.model, '') AS model, host(c.nvr_ip) AS nvr_ip, c.channel_id,
               {_STATUS_CASE} AS status, COALESCE(t.customs, false) AS customs,
               COALESCE(h.state, '') AS health, COALESCE(h.reason, '') AS health_reason, h.since AS health_since
        FROM infra_nvr_camera_status c
        -- what Camera Health found on this channel (services/camhealth), when it watches it
        LEFT JOIN camera_health h ON h.nvr_ip = c.nvr_ip AND h.channel_id = c.channel_id
        -- customs recorders draw their cameras yellow (nvr_customs_001.sql)
        LEFT JOIN infra_nvr_targets t ON t.management_ip = host(c.nvr_ip)
    ),
    cams AS (
        SELECT camera_key,
               (ARRAY_AGG(camera_name ORDER BY (status = 'online') DESC, nvr_ip, channel_id))[1] AS name,
               (ARRAY_AGG(camera_ip ORDER BY (status = 'online') DESC, nvr_ip, channel_id))[1] AS ip,
               MAX(serial) AS serial,
               MAX(model) AS model,
               STRING_AGG(nvr_ip || ' CH' || channel_id, ', ' ORDER BY nvr_ip, channel_id) AS channels,
               CASE WHEN BOOL_OR(status = 'online') THEN 'online'
                    WHEN BOOL_OR(status = 'warning') THEN 'warning'
                    ELSE 'offline' END AS status,
               -- on several recorders: customs if any of them is
               BOOL_OR(customs) AS customs,
               -- a camera on two channels shows the channel that has a problem
               (ARRAY_AGG(health ORDER BY (health NOT IN ('', 'ok')) DESC, nvr_ip, channel_id))[1] AS health,
               (ARRAY_AGG(health_reason ORDER BY (health NOT IN ('', 'ok')) DESC, nvr_ip, channel_id))[1] AS health_reason,
               (ARRAY_AGG(health_since ORDER BY (health NOT IN ('', 'ok')) DESC, nvr_ip, channel_id))[1] AS health_since
        FROM cams_raw
        GROUP BY camera_key
    )
"""


def sniff_image(data, declared_mime=""):
    """The MIME type to store `data` under, or None when it is not a plan we can
    show. The bytes decide, not the file name or what the browser claimed."""
    for magic, mime in _RASTER_SIGNATURES:
        if data.startswith(magic):
            return mime
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    head = data[:4096].lstrip(b"\xef\xbb\xbf \t\r\n").lower()
    if head.startswith(b"<") and b"<svg" in data[:65536].lower():
        # The plan is only ever drawn through <img>, where scripts do not run,
        # and served with a sandboxing CSP for anyone opening it directly. A
        # drawing export never carries script, so one that does is refused
        # outright rather than trusted to those two fences.
        if re.search(rb"<script|javascript:|<foreignobject", data, re.I):
            return None
        return "image/svg+xml"
    return None


# Plans

def list_maps():
    """Every plan without its picture, with how many pins it carries and how many
    of those cameras are offline, for the plan picker."""
    sql = f"""
        WITH {_CAMERAS_CTE}
        SELECT m.id, m.name, COALESCE(m.building, '') AS building, m.sort_order,
               m.width, m.height, m.mime, COALESCE(m.file_name, '') AS file_name,
               EXTRACT(EPOCH FROM m.updated_at)::bigint AS version, m.image_rev,
               COUNT(k.id) AS pins,
               COUNT(k.id) FILTER (WHERE k.camera_key IS NOT NULL
                                     AND COALESCE(cams.status, 'missing') <> 'online') AS not_online,
               COUNT(k.id) FILTER (WHERE k.camera_key IS NULL) AS planned
        FROM camera_map m
        LEFT JOIN camera_map_marker k ON k.map_id = m.id
        LEFT JOIN cams ON cams.camera_key = k.camera_key
        GROUP BY m.id
        ORDER BY COALESCE(m.building, ''), m.sort_order, m.name
    """
    conn = get_db()
    try:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute(sql)
            return [dict(r) for r in cur.fetchall()]
    finally:
        conn.close()


class StalePlan(Exception):
    """The edit was made against a picture that has since been replaced or
    turned, so its fractions would land somewhere else on the new one."""


def _check_rev(cur, map_id, image_rev):
    """Raise StalePlan when the caller saw another revision of the plan's picture.
    None means the caller did not say (older page), which is let through."""
    if image_rev is None:
        return
    # FOR SHARE: a picture swap committing meanwhile waits for this edit, or vice versa.
    cur.execute("SELECT image_rev FROM camera_map WHERE id = %s FOR SHARE", (map_id,))
    row = cur.fetchone()
    if row and row[0] != image_rev:
        raise StalePlan()


def change_state(map_id):
    """Small fingerprints the page polls every few seconds so several people
    editing at once see each other's work: the plan list, this plan's picture
    revision and the pins (all plans — a camera moved to another plan changes
    the 'placed' list too). Nothing heavy is read; the page fetches the real
    data only when a fingerprint changes."""
    conn = get_db()
    try:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute("""
                SELECT (SELECT md5(COALESCE(string_agg(id || ':' || EXTRACT(EPOCH FROM updated_at), ','
                                                       ORDER BY id), ''))
                          FROM camera_map) AS maps_stamp,
                       (SELECT md5(COALESCE(string_agg(id || ':' || map_id || ':' || EXTRACT(EPOCH FROM updated_at), ','
                                                       ORDER BY id), ''))
                          FROM camera_map_marker) AS pins_stamp,
                       -- a camera's health changing (services/camhealth) repaints its pin
                       (SELECT md5(COALESCE(string_agg(host(nvr_ip) || '/' || channel_id || ':' || state, ','
                                                       ORDER BY nvr_ip, channel_id), ''))
                          FROM camera_health WHERE state <> 'ok')
                       -- a recorder flagged or unflagged as customs recolours its pins
                       || (SELECT md5(COALESCE(string_agg(management_ip, ',' ORDER BY management_ip), ''))
                             FROM infra_nvr_targets WHERE customs) AS health_stamp,
                       -- painted regions and their layers (opaque: leaks nothing to a viewer)
                       (SELECT md5(COALESCE(string_agg('r' || id || ':' || map_id || ':' || EXTRACT(EPOCH FROM updated_at), ','
                                                       ORDER BY id), ''))
                          FROM camera_map_region)
                       || (SELECT md5(COALESCE(string_agg('l' || id || ':' || EXTRACT(EPOCH FROM updated_at), ','
                                                          ORDER BY id), ''))
                             FROM camera_map_layer) AS regions_stamp,
                       m.image_rev, m.updated_by
                  FROM (SELECT 1) one
                  LEFT JOIN camera_map m ON m.id = %s""", (map_id,))
            return dict(cur.fetchone())
    finally:
        conn.close()


# A tab that has not polled for this long has been closed or hidden.
PRESENCE_SECONDS = 15


def touch_presence(tab_id, username, map_id, editing):
    """Record that this browser tab is on `map_id` (in edit mode or not), and
    return everyone currently on the page: [{username, map_id, editing}], one
    row per person (several tabs of one person fold together)."""
    conn = get_db()
    try:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute("DELETE FROM camera_map_presence WHERE seen_at < now() - interval '1 minute'")
            cur.execute("""
                INSERT INTO camera_map_presence (tab_id, username, map_id, editing, seen_at)
                VALUES (%s, %s, %s, %s, now())
                ON CONFLICT (tab_id) DO UPDATE
                SET username = EXCLUDED.username, map_id = EXCLUDED.map_id,
                    editing = EXCLUDED.editing, seen_at = now()""",
                        (tab_id, username, map_id, bool(editing)))
            # One row per person and plan; editing wins over viewing.
            cur.execute("""
                SELECT p.username, p.map_id, BOOL_OR(p.editing) AS editing
                  FROM camera_map_presence p
                 WHERE p.seen_at >= now() - make_interval(secs => %s)
                 GROUP BY p.username, p.map_id
                 ORDER BY BOOL_OR(p.editing) DESC, p.username""", (PRESENCE_SECONDS,))
            rows = [dict(r) for r in cur.fetchall()]
        conn.commit()
        return rows
    finally:
        conn.close()


def map_version(map_id):
    """The plan's last-change stamp (epoch seconds), or None if it is gone. Lets
    the image route answer a cached request without reading megabytes."""
    conn = get_db()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT EXTRACT(EPOCH FROM updated_at)::bigint FROM camera_map WHERE id = %s",
                        (map_id,))
            row = cur.fetchone()
            return row[0] if row else None
    finally:
        conn.close()


def map_image(map_id):
    """(bytes, mime) of the plan, or (None, None)."""
    conn = get_db()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT image, mime FROM camera_map WHERE id = %s", (map_id,))
            row = cur.fetchone()
            return (bytes(row[0]), row[1]) if row else (None, None)
    finally:
        conn.close()


def create_map(name, building, sort_order, image, mime, width, height, file_name, user):
    conn = get_db()
    try:
        with conn.cursor() as cur:
            cur.execute(
                """INSERT INTO camera_map (name, building, sort_order, image, mime, width, height,
                                           file_name, updated_by)
                   VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s) RETURNING id""",
                (name, building or None, sort_order, Binary(image), mime, width, height,
                 file_name or None, user))
            map_id = cur.fetchone()[0]
        conn.commit()
        return map_id
    finally:
        conn.close()


# Where a pin lands when its plan is turned clockwise by a quarter-turn multiple.
_TURN_XY = {90: ("1 - y", "x"), 180: ("1 - x", "1 - y"), 270: ("y", "1 - x")}


def update_map(map_id, name, building, sort_order, user, image=None, mime=None,
               width=None, height=None, file_name=None, turn_pins=0, image_rev=None):
    """Rename / regroup a plan, and replace its picture when one is given. Pins
    are fractions of the picture, so a sharper export of the same drawing keeps
    them in place. `turn_pins` (90/180/270) says the new picture is the old one
    turned clockwise, so the pins and their cones turn with it. `image_rev` is
    the picture revision the editor saw; a new picture made against an older one
    raises StalePlan (two people turning at once would turn the pins twice).
    Returns False when the plan does not exist."""
    sets = ["name = %s", "building = %s", "sort_order = %s", "updated_by = %s", "updated_at = now()"]
    params = [name, building or None, sort_order, user]
    if image is not None:
        sets += ["image = %s", "mime = %s", "width = %s", "height = %s", "file_name = %s",
                 "image_rev = image_rev + 1"]
        params += [Binary(image), mime, width, height, file_name or None]
    conn = get_db()
    try:
        with conn.cursor() as cur:
            # The row lock serialises two saves of the same plan, so the second
            # one sees the first one's revision and is refused.
            cur.execute("SELECT width FROM camera_map WHERE id = %s FOR UPDATE", (map_id,))
            row = cur.fetchone()
            if image is not None:
                _check_rev(cur, map_id, image_rev)
            cur.execute(f"UPDATE camera_map SET {', '.join(sets)} WHERE id = %s", params + [map_id])
            found = cur.rowcount == 1
            if found and image is not None and turn_pins in _TURN_XY:
                new_x, new_y = _TURN_XY[turn_pins]
                # view_range is a fraction of the plan's width; keep the cone's
                # real length when the width changes under it.
                scale = (row[0] or width) / width
                cur.execute(f"""
                    UPDATE camera_map_marker
                       SET x = {new_x}, y = {new_y},
                           direction = mod((direction + %s)::numeric, 360)::real,
                           view_range = LEAST(0.5, GREATEST(0.005, view_range * %s)),
                           updated_at = now(), updated_by = %s
                     WHERE map_id = %s""", (turn_pins, scale, user, map_id))
        conn.commit()
        return found
    finally:
        conn.close()


def delete_map(map_id):
    """Delete a plan and its pins. Returns (name, pins removed) or None."""
    conn = get_db()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT COUNT(*) FROM camera_map_marker WHERE map_id = %s", (map_id,))
            pins = cur.fetchone()[0]
            cur.execute("DELETE FROM camera_map WHERE id = %s RETURNING name", (map_id,))
            row = cur.fetchone()
        conn.commit()
        return (row[0], pins) if row else None
    finally:
        conn.close()


# Pins

_MARKER_SELECT = """
    SELECT k.id, k.map_id, k.camera_key, k.x, k.y, k.direction, k.fov, k.view_range,
           (k.camera_key IS NULL) AS planned, COALESCE(k.label, '') AS label,
           COALESCE(cams.name, byip.name, k.last_name, k.label, '') AS name,
           COALESCE(cams.ip, byip.ip, k.last_ip, '') AS ip,
           COALESCE(cams.serial, byip.serial, '') AS serial,
           COALESCE(cams.model, byip.model, '') AS model,
           COALESCE(cams.channels, byip.channels, '') AS channels,
           CASE WHEN k.camera_key IS NULL THEN 'planned'
                ELSE COALESCE(cams.status, byip.status, 'missing') END AS status,
           COALESCE(cams.customs, byip.customs, false) AS customs,
           (cams.camera_key IS NULL AND byip.camera_key IS NOT NULL) AS matched_by_ip,
           COALESCE(cams.health, byip.health, '') AS health,
           COALESCE(cams.health_reason, byip.health_reason, '') AS health_reason,
           EXTRACT(EPOCH FROM COALESCE(cams.health_since, byip.health_since))::bigint AS health_since,
           COALESCE(loc.switch_name, '') AS switch_name, COALESCE(loc.port, '') AS switch_port,
           COALESCE(NULLIF(loc.nms_room, ''), loc.room, '') AS room,
           COALESCE(k.updated_by, '') AS updated_by,
           EXTRACT(EPOCH FROM k.updated_at)::bigint AS updated_at
    FROM camera_map_marker k
    LEFT JOIN cams ON cams.camera_key = k.camera_key
    -- A pin whose camera no longer reports under its key (a replaced camera has a
    -- new serial) falls back to whatever now answers at the address it last had,
    -- and says so, so the page can mark it for checking.
    LEFT JOIN LATERAL (SELECT * FROM cams b
                       WHERE k.camera_key IS NOT NULL AND cams.camera_key IS NULL
                         AND b.ip = k.last_ip LIMIT 1) byip ON TRUE
    LEFT JOIN camera_locations loc ON loc.camera_ip = COALESCE(cams.ip, byip.ip, k.last_ip)
"""


def map_markers(map_id):
    """Every pin on one plan with the camera's current name, address and status."""
    conn = get_db()
    try:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute(f"WITH {_CAMERAS_CTE} {_MARKER_SELECT} WHERE k.map_id = %s ORDER BY k.id",
                        (map_id,))
            return [dict(r) for r in cur.fetchall()]
    finally:
        conn.close()


def _like(search):
    return f"%{(search or '').strip().lower()}%"


def search_cameras(search="", nvr="", unplaced_only=False, limit=300):
    """Cameras for the placing list: one row per camera, with the plan it is
    already pinned on (if any). Matches name, IP, serial and recorder/channel."""
    where, params = ["1 = 1"], []
    if (search or "").strip():
        where.append("""(LOWER(COALESCE(cams.name, '')) LIKE %s OR cams.ip LIKE %s
                         OR LOWER(cams.serial) LIKE %s OR LOWER(cams.channels) LIKE %s)""")
        params += [_like(search)] * 4
    if nvr:
        where.append("cams.channels LIKE %s")
        params.append(f"%{nvr} CH%")
    if unplaced_only:
        where.append("k.id IS NULL")
    sql = f"""
        WITH {_CAMERAS_CTE}
        SELECT cams.camera_key, COALESCE(cams.name, '') AS name, cams.ip, cams.serial, cams.model,
               cams.channels, cams.status, cams.customs, k.id AS marker_id, k.map_id, COALESCE(m.name, '') AS map_name
        FROM cams
        LEFT JOIN camera_map_marker k ON k.camera_key = cams.camera_key
        LEFT JOIN camera_map m ON m.id = k.map_id
        WHERE {' AND '.join(where)}
        ORDER BY (k.id IS NOT NULL), cams.name NULLS LAST, cams.ip
        LIMIT %s
    """
    conn = get_db()
    try:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute(sql, params + [limit])
            return [dict(r) for r in cur.fetchall()]
    finally:
        conn.close()


def locate_markers(search, limit=50):
    """Pins on any plan whose camera matches `search` — the map's search box."""
    if not (search or "").strip():
        return []
    sql = f"""
        WITH {_CAMERAS_CTE}
        SELECT * FROM ({_MARKER_SELECT}) p
        WHERE LOWER(p.name) LIKE %s OR p.ip LIKE %s OR LOWER(p.serial) LIKE %s
              OR LOWER(p.channels) LIKE %s OR LOWER(p.label) LIKE %s
        ORDER BY p.name
        LIMIT %s
    """
    conn = get_db()
    try:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute(sql, [_like(search)] * 5 + [limit])
            rows = [dict(r) for r in cur.fetchall()]
            names = {}
            if rows:
                cur.execute("SELECT id, name FROM camera_map WHERE id = ANY(%s)",
                            (list({r["map_id"] for r in rows}),))
                names = {r["id"]: r["name"] for r in cur.fetchall()}
            for r in rows:
                r["map_name"] = names.get(r["map_id"], "")
            return rows
    finally:
        conn.close()


def _clamp01(v):
    return min(1.0, max(0.0, float(v)))


def _camera_identity(cur, camera_key):
    """(name, ip) the camera reports right now, or None for a key no recorder
    knows — only real cameras can be pinned, so a typo cannot leave an orphan."""
    cur.execute(f"""
        SELECT (ARRAY_AGG(c.camera_name ORDER BY c.online DESC NULLS LAST))[1],
               (ARRAY_AGG(host(c.camera_ip) ORDER BY c.online DESC NULLS LAST))[1]
        FROM infra_nvr_camera_status c WHERE {CAMERA_KEY} = %s""", (camera_key,))
    row = cur.fetchone()
    return row if row and row[1] is not None else None


def place_marker(map_id, camera_key, x, y, user, image_rev=None):
    """Pin a camera at (x, y) on a plan. A camera already pinned elsewhere moves
    here — it hangs in one place. Returns the pin id, or None when the camera or
    the plan is unknown. Raises StalePlan when placed on an outdated picture."""
    conn = get_db()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT 1 FROM camera_map WHERE id = %s", (map_id,))
            if not cur.fetchone():
                return None
            _check_rev(cur, map_id, image_rev)
            row = _camera_identity(cur, camera_key)
            if not row:
                return None
            cur.execute(
                """INSERT INTO camera_map_marker (map_id, camera_key, x, y, last_ip, last_name, updated_by)
                   VALUES (%s, %s, %s, %s, %s, %s, %s)
                   ON CONFLICT (camera_key) DO UPDATE
                   SET map_id = EXCLUDED.map_id, x = EXCLUDED.x, y = EXCLUDED.y,
                       last_ip = EXCLUDED.last_ip, last_name = EXCLUDED.last_name,
                       updated_by = EXCLUDED.updated_by, updated_at = now()
                   RETURNING id""",
                (map_id, camera_key, _clamp01(x), _clamp01(y), row[1], row[0], user))
            marker_id = cur.fetchone()[0]
        conn.commit()
        return marker_id
    finally:
        conn.close()


def update_marker(marker_id, user, x=None, y=None, direction=None, fov=None, view_range=None,
                  label=None, image_rev=None):
    """Move, re-aim or rename a pin. Only the fields given change. Returns False
    when the pin does not exist; raises StalePlan when made on an outdated picture."""
    sets, params = [], []
    if label is not None:
        # A planned pin is known only by its label, so it cannot be emptied there.
        sets.append("label = COALESCE(%s, CASE WHEN camera_key IS NULL THEN label END)")
        params.append(label or None)
    if x is not None:
        sets.append("x = %s"); params.append(_clamp01(x))
    if y is not None:
        sets.append("y = %s"); params.append(_clamp01(y))
    if direction is not None:
        sets.append("direction = %s"); params.append(float(direction) % 360)
    if fov is not None:
        sets.append("fov = %s"); params.append(min(360.0, max(5.0, float(fov))))
    if view_range is not None:
        sets.append("view_range = %s"); params.append(min(0.5, max(0.005, float(view_range))))
    if not sets:
        return True
    sets += ["updated_by = %s", "updated_at = now()"]
    params.append(user)
    conn = get_db()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT map_id FROM camera_map_marker WHERE id = %s", (marker_id,))
            row = cur.fetchone()
            if row:
                _check_rev(cur, row[0], image_rev)
            cur.execute(f"UPDATE camera_map_marker SET {', '.join(sets)} WHERE id = %s",
                        params + [marker_id])
            found = cur.rowcount == 1
        conn.commit()
        return found
    finally:
        conn.close()


LABEL_MAX = 60


def add_planned(map_id, label, x, y, user, image_rev=None):
    """Draw a planned position: a pin with no camera yet, named by `label`.
    Returns the pin id, or None when the plan is gone."""
    conn = get_db()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT 1 FROM camera_map WHERE id = %s", (map_id,))
            if not cur.fetchone():
                return None
            _check_rev(cur, map_id, image_rev)
            cur.execute(
                """INSERT INTO camera_map_marker (map_id, label, x, y, updated_by)
                   VALUES (%s, %s, %s, %s, %s) RETURNING id""",
                (map_id, label, _clamp01(x), _clamp01(y), user))
            marker_id = cur.fetchone()[0]
        conn.commit()
        return marker_id
    finally:
        conn.close()


def assign_camera(marker_id, camera_key, user, image_rev=None):
    """Put a real camera on a planned position, keeping the position and aim
    that were drawn. A camera already pinned somewhere else loses that pin — it
    hangs in one place, and the planned spot is where it was installed.

    Returns (status, info): ("ok", map_id of the pin it left or None),
    ("gone", None) for a pin that no longer exists, ("taken", None) when the
    position already has a camera, ("unknown", None) for a camera no recorder
    reports. Raises StalePlan when made on an outdated picture."""
    conn = get_db()
    try:
        with conn.cursor() as cur:
            # The lock stops two people filling the same spot at once.
            cur.execute("SELECT map_id, camera_key FROM camera_map_marker WHERE id = %s FOR UPDATE",
                        (marker_id,))
            row = cur.fetchone()
            if not row:
                return "gone", None
            if row[1] is not None:
                return "taken", None
            _check_rev(cur, row[0], image_rev)
            ident = _camera_identity(cur, camera_key)
            if not ident:
                return "unknown", None
            cur.execute("DELETE FROM camera_map_marker WHERE camera_key = %s RETURNING map_id",
                        (camera_key,))
            left = cur.fetchone()
            cur.execute("""UPDATE camera_map_marker
                              SET camera_key = %s, last_name = %s, last_ip = %s,
                                  updated_by = %s, updated_at = now()
                            WHERE id = %s""", (camera_key, ident[0], ident[1], user, marker_id))
        conn.commit()
        return "ok", (left[0] if left else None)
    finally:
        conn.close()


def unassign_camera(marker_id, user, image_rev=None):
    """Turn a camera's pin back into a planned position (wrong camera assigned,
    or the camera was taken down). The spot keeps its label, or takes the
    camera's name as one. Returns the label, or None when the pin is gone."""
    conn = get_db()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT map_id FROM camera_map_marker WHERE id = %s FOR UPDATE", (marker_id,))
            row = cur.fetchone()
            if not row:
                return None
            _check_rev(cur, row[0], image_rev)
            cur.execute("""UPDATE camera_map_marker
                              SET label = COALESCE(label, LEFT(last_name, %s), 'P'),
                                  camera_key = NULL, last_name = NULL, last_ip = NULL,
                                  updated_by = %s, updated_at = now()
                            WHERE id = %s RETURNING label""", (LABEL_MAX, user, marker_id))
            label = cur.fetchone()[0]
        conn.commit()
        return label
    finally:
        conn.close()


def delete_marker(marker_id):
    """Take a pin off its plan. Returns (camera name, ip) or None."""
    conn = get_db()
    try:
        with conn.cursor() as cur:
            cur.execute("""DELETE FROM camera_map_marker WHERE id = %s
                           RETURNING COALESCE(last_name, label), last_ip""",
                        (marker_id,))
            row = cur.fetchone()
        conn.commit()
        return row
    finally:
        conn.close()


def markers_by_key(keys):
    """{camera_key: (map_id, marker_id)} for the given cameras — lets the camera
    list link a row to its pin."""
    if not keys:
        return {}
    conn = get_db()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT camera_key, map_id, id FROM camera_map_marker WHERE camera_key = ANY(%s)",
                        (list(keys),))
            return {k: (m, i) for k, m, i in cur.fetchall()}
    finally:
        conn.close()
