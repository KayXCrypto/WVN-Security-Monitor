"""
services/security_capture_service.py
Security Map phase 3: camera ↔ door links and evidence capture.

A door that the owner marks "record evidence" is polled for new card/face swipes
(the same WIN-PAK / OCS reads the door-history uses). Each new open becomes a
pending row per linked camera; a while later the linked camera's NVR is played
back at the swipe second and the frame is filed as evidence.

Capture is deliberately OFF by default and per door — a factory has hundreds of
thousands of swipes a week, so only the doors that matter are watched. The frame
is pulled by RTSP playback (not a live snapshot) so it shows the door at the
moment it opened; that path, its ~10-minute settle wait and its ≤1-stream-per-NVR
cost are reused wholesale from services/mdf/mdf_capture.
"""
import concurrent.futures
import threading
from datetime import datetime, timedelta

from psycopg2.extras import RealDictCursor

from core.db import get_db, get_migration_db
from services.mdf import mdf_capture
from utils.env import env_int
from utils.logging_utils import get_logger

log = get_logger("security-capture")

# Reuse the MDF camera tuning - same NVR family, same playback path.
MIN_AGE_SECONDS = mdf_capture.MIN_AGE_SECONDS
MAX_AGE_HOURS = mdf_capture.MAX_AGE_HOURS
MAX_TRIES = mdf_capture.MAX_TRIES
BATCH = mdf_capture.BATCH
# Parallel across DIFFERENT NVRs, while a per-NVR semaphore keeps strictly <= 1
# playback stream per NVR so concurrent RTSP bursts never corrupt a recorder's frames.
WORKERS = env_int("SECURITY_CAPTURE_WORKERS", 6)
grab_frame = mdf_capture.grab_frame

# Cap new opens taken from one door in one pass, so enabling a busy door cannot
# flood the queue. shortcut: a door busier than this per pass lags behind; raise
# SECURITY_CAPTURE_POLL_LIMIT or shorten the interval if that happens.
POLL_LIMIT = env_int("SECURITY_CAPTURE_POLL_LIMIT", 50)
RETENTION_DAYS = env_int("SECURITY_EVIDENCE_RETENTION_DAYS", 30)
# Ignore back-to-back repeat swipes/triggers on the same door within this window
# (measured: double-taps 1s apart queued two byte-identical 247 KB evidence frames).
DEBOUNCE_SECONDS = env_int("SECURITY_CAPTURE_DEBOUNCE_SECONDS", 8)
# Resize & re-encode stored evidence frames so 100+ alarm doors stay light on disk
# (~90-110 KB instead of ~260 KB) while keeping faces sharp in the lightbox.
EVIDENCE_MAX_WIDTH = env_int("SECURITY_EVIDENCE_MAX_WIDTH", 1280)
EVIDENCE_JPEG_QUALITY = env_int("SECURITY_EVIDENCE_JPEG_QUALITY", 82)

_MIGRATION_PREFIX = {"winpak": "WINPAK", "ocs": "OCS"}

# New opens at a door since the cursor, oldest first (so the cursor advances
# monotonically). LEFT JOIN keeps an open whose cardholder is unknown - an
# unidentified entry is exactly what evidence is for.
_POLL_SQL = {
    "winpak": (
        "SELECT TOP (?) dc.UserDate, ce.EnName, ce.ChName, dc.ICNo "
        "FROM DA_Clock dc LEFT JOIN co_employees ce "
        "ON TRY_CONVERT(bigint, dc.ICNo) = TRY_CONVERT(bigint, ce.ICNo) "
        "WHERE dc.Seq = ? AND dc.UserDate > ? ORDER BY dc.UserDate ASC"),
    # RecDate bound lets OCSTD_EventRecord seek its index instead of scanning 86M rows.
    "ocs": (
        "SELECT TOP (?) e.ServerTime, e.card_no, e.Rinout, m.NAME "
        "FROM OCSTD_EventRecord e LEFT JOIN OCS_Emp m ON m.ID = e.emp_Id "
        "WHERE e.terminal_no = ? AND e.RecDate >= ? AND e.ServerTime > ? "
        "ORDER BY e.ServerTime ASC"),
}


def _fmt(v):
    return "" if v is None else str(v).strip()


def _poll_rows(source, ext_ref, since):
    """New opens at a door since `since` (naive local), as
    [(event_time, person, card, direction), …]."""
    sql = _POLL_SQL[source]
    con = get_migration_db(_MIGRATION_PREFIX[source])
    try:
        cur = con.cursor()
        if source == "winpak":
            cur.execute(sql, (POLL_LIMIT, ext_ref, since))
            return [(t, _fmt(en) or _fmt(ch), _fmt(ic), "")
                    for t, en, ch, ic in cur.fetchall()]
        cur.execute(sql, (POLL_LIMIT, ext_ref, since.date(), since))
        return [(t, _fmt(name), _fmt(card), {"1": "IN", "2": "OUT"}.get(_fmt(rin), ""))
                for t, card, rin, name in cur.fetchall()]
    finally:
        con.close()


# camera links (Postgres)
def list_cameras(door_id):
    con = get_db()
    try:
        cur = con.cursor(cursor_factory=RealDictCursor)
        cur.execute("SELECT id, nvr_ip, channel_id, camera_name, camera_ip, door_region "
                    "FROM security_door_camera WHERE door_id = %s ORDER BY id", (door_id,))
        return [dict(r) for r in cur.fetchall()]
    finally:
        con.close()


def camera_link_nvr(link_id):
    """Return the nvr_ip of a security_door_camera link, or None if not found."""
    con = get_db()
    try:
        cur = con.cursor()
        cur.execute("SELECT nvr_ip FROM security_door_camera WHERE id = %s", (link_id,))
        row = cur.fetchone()
        return row[0] if row else None
    finally:
        con.close()


def _normalize_region(region_spec):
    """Validate and normalize 'x1,y1,x2,y2' (0..1 fractions or pixel ints), or None."""
    raw = (region_spec or "").strip() if region_spec is not None else ""
    if not raw:
        return None
    parsed = mdf_capture.parse_region(raw)
    if not parsed:
        raise ValueError("Invalid door_region: expected 'x1,y1,x2,y2'.")
    if parsed[2] <= 1.0 and parsed[3] <= 1.0:
        return ",".join(f"{v:.4f}" for v in parsed)
    return ",".join(str(int(v)) for v in parsed)


def set_door_region(link_id, region_spec):
    """Set or clear the MDF-style door ROI on a linked camera.
    Accepts normalized 0..1 'x1,y1,x2,y2' (or pixel ints), or empty/None to clear.
    Raises ValueError if non-empty input is malformed."""
    normalized = _normalize_region(region_spec)
    con = get_db()
    try:
        cur = con.cursor()
        cur.execute("UPDATE security_door_camera SET door_region = %s WHERE id = %s RETURNING id",
                    (normalized, link_id))
        ok = cur.fetchone() is not None
        con.commit()
        return ok, normalized
    finally:
        con.close()


# standalone IP alarm camera links (Postgres)
def list_alarm_cameras(zone_id):
    con = get_db()
    try:
        cur = con.cursor(cursor_factory=RealDictCursor)
        cur.execute("SELECT id, nvr_ip, channel_id, camera_name, camera_ip, door_region "
                    "FROM ip_alarm_zone_camera WHERE zone_id = %s ORDER BY id", (zone_id,))
        return [dict(r) for r in cur.fetchall()]
    finally:
        con.close()


def alarm_camera_link_nvr(link_id):
    """Return the nvr_ip of an ip_alarm_zone_camera link, or None if not found."""
    con = get_db()
    try:
        cur = con.cursor()
        cur.execute("SELECT nvr_ip FROM ip_alarm_zone_camera WHERE id = %s", (link_id,))
        row = cur.fetchone()
        return row[0] if row else None
    finally:
        con.close()


def link_alarm_camera(zone_id, nvr_ip, channel_id, camera_name, camera_ip, user):
    con = get_db()
    try:
        cur = con.cursor()
        cur.execute(
            "INSERT INTO ip_alarm_zone_camera "
            "(zone_id, nvr_ip, channel_id, camera_name, camera_ip, created_by) "
            "VALUES (%s,%s,%s,%s,%s,%s) "
            "ON CONFLICT (zone_id, nvr_ip, channel_id) DO NOTHING RETURNING id",
            (zone_id, nvr_ip, int(channel_id), camera_name or None, camera_ip or None, user))
        row = cur.fetchone()
        con.commit()
        return row[0] if row else None
    finally:
        con.close()


def unlink_alarm_camera(link_id):
    con = get_db()
    try:
        cur = con.cursor()
        cur.execute("DELETE FROM ip_alarm_zone_camera WHERE id = %s RETURNING id", (link_id,))
        ok = cur.fetchone() is not None
        con.commit()
        return ok
    finally:
        con.close()


def set_alarm_camera_region(link_id, region_spec):
    """Set or clear the MDF-style AI ROI box on a camera linked to an IP Alarm zone."""
    normalized = _normalize_region(region_spec)
    con = get_db()
    try:
        cur = con.cursor()
        cur.execute("UPDATE ip_alarm_zone_camera SET door_region = %s WHERE id = %s RETURNING id",
                    (normalized, link_id))
        ok = cur.fetchone() is not None
        con.commit()
        return ok, normalized
    finally:
        con.close()


def list_alarm_evidence(zone_id, limit=30):
    """Recent alarm-triggered evidence rows for a standalone IP Alarm zone."""
    limit = max(1, min(int(limit), 200))
    con = get_db()
    try:
        cur = con.cursor(cursor_factory=RealDictCursor)
        cur.execute(
            "SELECT id, nvr_ip, channel_id, event_time, person, card, direction, "
            "capture_state, people_seen, (image IS NOT NULL) AS has_image, captured_at "
            "FROM security_evidence WHERE alarm_zone_id = %s "
            "ORDER BY event_time DESC LIMIT %s", (zone_id, limit))
        out = []
        for r in cur.fetchall():
            d = dict(r)
            d["event_time"] = d["event_time"].strftime("%Y-%m-%d %H:%M:%S") if d["event_time"] else ""
            out.append(d)
        return out
    finally:
        con.close()


def capture_enabled(door_id):
    con = get_db()
    try:
        cur = con.cursor()
        cur.execute("SELECT capture_enabled FROM security_door WHERE id = %s", (door_id,))
        row = cur.fetchone()
        return bool(row and row[0])
    finally:
        con.close()


def link_camera(door_id, nvr_ip, channel_id, camera_name, camera_ip, user):
    con = get_db()
    try:
        cur = con.cursor()
        cur.execute(
            "INSERT INTO security_door_camera "
            "(door_id, nvr_ip, channel_id, camera_name, camera_ip, created_by) "
            "VALUES (%s,%s,%s,%s,%s,%s) "
            "ON CONFLICT (door_id, nvr_ip, channel_id) DO NOTHING RETURNING id",
            (door_id, nvr_ip, int(channel_id), camera_name or None, camera_ip or None, user))
        row = cur.fetchone()
        con.commit()
        return row[0] if row else None
    finally:
        con.close()


def unlink_camera(link_id):
    con = get_db()
    try:
        cur = con.cursor()
        cur.execute("DELETE FROM security_door_camera WHERE id = %s RETURNING id", (link_id,))
        ok = cur.fetchone() is not None
        con.commit()
        return ok
    finally:
        con.close()


class NoLinkedCameraError(ValueError):
    """Raised when enabling evidence capture on a door with no linked camera."""


def set_capture(door_id, enabled, user, require_camera=True):
    """Turn evidence capture on/off for a door. Enabling seeds the cursor to now,
    so it captures opens from here on, not a backlog of history. Refuses to enable
    when no camera is linked so the map never shows a 'guarded' door that cannot
    capture anything."""
    con = get_db()
    try:
        cur = con.cursor()
        if enabled:
            if require_camera:
                cur.execute("SELECT COUNT(*) FROM security_door_camera WHERE door_id = %s", (door_id,))
                if cur.fetchone()[0] == 0:
                    raise NoLinkedCameraError("Link at least one camera before enabling guard mode.")
            cur.execute(
                "UPDATE security_door SET capture_enabled = true, "
                "last_event_at = COALESCE(last_event_at, %s), updated_by = %s, "
                "updated_at = now() WHERE id = %s RETURNING id",
                (datetime.now(), user, door_id))
        else:
            cur.execute("UPDATE security_door SET capture_enabled = false, "
                        "updated_by = %s, updated_at = now() WHERE id = %s RETURNING id",
                        (user, door_id))
        ok = cur.fetchone() is not None
        con.commit()
        return ok
    finally:
        con.close()


def search_camera_channels(search, limit=50, map_id=None):
    """Recording channels for the link picker, one row per (NVR, channel) — the
    granularity grab_frame plays back. Matches camera name, camera IP, NVR IP.
    When map_id is given, cameras pinned on that floor plan sort first."""
    like = f"%{(search or '').strip().lower()}%"
    con = get_db()
    try:
        cur = con.cursor(cursor_factory=RealDictCursor)
        if map_id is not None:
            cur.execute(
                "SELECT host(c.nvr_ip) AS nvr_ip, c.channel_id, "
                "COALESCE(c.camera_name, '') AS camera_name, host(c.camera_ip) AS camera_ip, "
                "COALESCE(c.online, false) AS online, "
                "EXISTS (SELECT 1 FROM camera_map_marker k "
                "        WHERE k.map_id = %s AND k.last_ip = host(c.camera_ip)) AS on_this_map "
                "FROM infra_nvr_camera_status c "
                "WHERE LOWER(COALESCE(c.camera_name,'')) LIKE %s OR host(c.camera_ip) LIKE %s "
                "OR host(c.nvr_ip) LIKE %s "
                "ORDER BY on_this_map DESC, online DESC, c.camera_name NULLS LAST, c.nvr_ip, c.channel_id LIMIT %s",
                (int(map_id), like, like, like, max(1, min(int(limit), 200))))
        else:
            cur.execute(
                "SELECT host(nvr_ip) AS nvr_ip, channel_id, "
                "COALESCE(camera_name, '') AS camera_name, host(camera_ip) AS camera_ip, "
                "COALESCE(online, false) AS online, false AS on_this_map "
                "FROM infra_nvr_camera_status "
                "WHERE LOWER(COALESCE(camera_name,'')) LIKE %s OR host(camera_ip) LIKE %s "
                "OR host(nvr_ip) LIKE %s "
                "ORDER BY online DESC, camera_name NULLS LAST, nvr_ip, channel_id LIMIT %s",
                (like, like, like, max(1, min(int(limit), 200))))
        return [dict(r) for r in cur.fetchall()]
    finally:
        con.close()


# evidence (Postgres)
def list_evidence(door_id, limit=30):
    limit = max(1, min(int(limit), 200))
    con = get_db()
    try:
        cur = con.cursor(cursor_factory=RealDictCursor)
        cur.execute(
            "SELECT id, nvr_ip, channel_id, event_time, person, card, direction, "
            "capture_state, people_seen, (image IS NOT NULL) AS has_image, captured_at "
            "FROM security_evidence WHERE door_id = %s "
            "ORDER BY event_time DESC LIMIT %s", (door_id, limit))
        out = []
        for r in cur.fetchall():
            d = dict(r)
            d["event_time"] = d["event_time"].strftime("%Y-%m-%d %H:%M:%S") if d["event_time"] else ""
            out.append(d)
        return out
    finally:
        con.close()


def evidence_image(evidence_id):
    """(JPEG bytes, nvr_ip) for one evidence frame, or (None, None) if absent.
    The nvr_ip lets the route keep IT-only recorders out of non-IT hands."""
    con = get_db()
    try:
        cur = con.cursor()
        cur.execute("SELECT image, nvr_ip FROM security_evidence WHERE id = %s", (evidence_id,))
        row = cur.fetchone()
        if not row or row[0] is None:
            return None, None
        return bytes(row[0]), row[1]
    finally:
        con.close()


# the scheduler job: poll new opens, then capture the ones old enough
def _enabled_doors():
    """Capture-enabled doors that have at least one linked camera."""
    con = get_db()
    try:
        cur = con.cursor()
        cur.execute(
            "SELECT d.id, d.source, d.ext_ref, d.last_event_at "
            "FROM security_door d "
            "WHERE d.capture_enabled = true "
            "AND EXISTS (SELECT 1 FROM security_door_camera c WHERE c.door_id = d.id)")
        return cur.fetchall()
    finally:
        con.close()


def _dedupe_events(rows, window_seconds=None):
    """Collapse back-to-back events on the same door within `window_seconds`
    (rows must be sorted oldest-first) so double-swipes don't pull duplicate bursts."""
    win = DEBOUNCE_SECONDS if window_seconds is None else int(window_seconds)
    if win <= 0 or len(rows) <= 1:
        return list(rows)
    kept = []
    last_t = None
    for row in rows:
        t = row[0]
        if last_t is not None and t is not None and (t - last_t).total_seconds() < win:
            continue
        kept.append(row)
        last_t = t
    return kept


def _queue_door(door_id, source, ext_ref, since):
    """Read new opens for one door and insert a pending evidence row per linked
    camera. Returns how many opens were queued. Advances the door cursor."""
    if source not in _POLL_SQL:
        return 0
    raw_rows = _poll_rows(source, ext_ref, since)
    if not raw_rows:
        return 0
    rows = _dedupe_events(raw_rows)
    cams = list_cameras(door_id)
    con = get_db()
    try:
        cur = con.cursor()
        for event_time, person, card, direction in rows:
            for cam in cams:
                cur.execute(
                    "INSERT INTO security_evidence "
                    "(door_id, nvr_ip, channel_id, event_time, person, card, direction) "
                    "VALUES (%s,%s,%s,%s,%s,%s,%s) "
                    "ON CONFLICT (door_id, nvr_ip, channel_id, event_time) DO NOTHING",
                    (door_id, cam["nvr_ip"], cam["channel_id"], event_time,
                     person or None, card or None, direction or None))
        # raw_rows come oldest-first, so the last is the newest open seen.
        cur.execute("UPDATE security_door SET last_event_at = %s WHERE id = %s",
                    (raw_rows[-1][0], door_id))
        con.commit()
        return len(rows)
    finally:
        con.close()


def poll_events():
    """Turn new door opens into pending evidence rows. Returns opens queued."""
    queued = 0
    for door_id, source, ext_ref, cursor in _enabled_doors():
        if cursor is None:
            # No cursor yet (door enabled out-of-band); seed to now, skip backfill.
            set_capture(door_id, True, "scheduler")
            continue
        try:
            queued += _queue_door(door_id, source, ext_ref, cursor)
        except Exception as exc:
            log.error("queueing opens for door %s failed: %s", door_id, exc)
    return queued


_DUE_SQL = """
WITH neighbours AS (
    SELECT id,
           LAG(event_time)  OVER (
               PARTITION BY COALESCE(door_id, -alarm_zone_id), nvr_ip, channel_id
               ORDER BY event_time
           ) AS prev_at,
           LEAD(event_time) OVER (
               PARTITION BY COALESCE(door_id, -alarm_zone_id), nvr_ip, channel_id
               ORDER BY event_time
           ) AS next_at
    FROM security_evidence
    WHERE event_time >= %s - interval '1 hour'
)
SELECT e.id, e.nvr_ip, e.channel_id, e.event_time, e.direction, e.capture_tries,
       COALESCE(c.door_region, ac.door_region) AS door_region, n.prev_at, n.next_at
FROM security_evidence e
LEFT JOIN security_door_camera c
       ON e.door_id IS NOT NULL AND c.door_id = e.door_id
      AND c.nvr_ip = e.nvr_ip AND c.channel_id = e.channel_id
LEFT JOIN ip_alarm_zone_camera ac
       ON e.alarm_zone_id IS NOT NULL AND ac.zone_id = e.alarm_zone_id
      AND ac.nvr_ip = e.nvr_ip AND ac.channel_id = e.channel_id
LEFT JOIN neighbours n ON n.id = e.id
WHERE e.capture_state IS NULL AND e.event_time <= %s AND e.event_time >= %s
  AND e.capture_tries < %s
ORDER BY e.event_time DESC LIMIT %s
"""


def _compress_evidence(jpeg_bytes, max_width=None, quality=None):
    """Downscale wide evidence frames to `max_width` and re-encode JPEG so long-term
    storage stays compact (~100 KB vs ~260 KB) without losing clarity."""
    if not jpeg_bytes:
        return jpeg_bytes
    mw = EVIDENCE_MAX_WIDTH if max_width is None else int(max_width)
    q = EVIDENCE_JPEG_QUALITY if quality is None else int(quality)
    try:
        import cv2
        import numpy as np

        img = cv2.imdecode(np.frombuffer(jpeg_bytes, np.uint8), cv2.IMREAD_COLOR)
        if img is None:
            return jpeg_bytes
        h, w = img.shape[:2]
        if w > mw > 0:
            nh = max(1, int(round(h * (mw / float(w)))))
            img = cv2.resize(img, (mw, nh), interpolation=cv2.INTER_AREA)
        ok, buf = cv2.imencode(".jpg", img, [int(cv2.IMWRITE_JPEG_QUALITY), q])
        if ok:
            out = buf.tobytes()
            return out if len(out) < len(jpeg_bytes) else jpeg_bytes
    except Exception:
        pass
    return jpeg_bytes


def _mark(evidence_id, state, bump_try=False, image=None, people=None):
    import psycopg2
    con = get_db()
    try:
        cur = con.cursor()
        if image is not None:
            cur.execute(
                "UPDATE security_evidence SET capture_state = %s, "
                "capture_tries = capture_tries + %s, image = %s, people_seen = %s, "
                "captured_at = now() WHERE id = %s",
                (state, 1 if bump_try else 0, psycopg2.Binary(image), people, evidence_id))
        else:
            cur.execute(
                "UPDATE security_evidence SET capture_state = %s, "
                "capture_tries = capture_tries + %s WHERE id = %s",
                (state, 1 if bump_try else 0, evidence_id))
        con.commit()
    except Exception as exc:
        con.rollback()
        log.error("marking evidence %s failed: %s", evidence_id, exc)
    finally:
        con.close()


def _capture_one(ev, nvr_gate=None):
    """Grab and store one evidence frame. Returns 'captured' / 'failed'. Never
    raises — one unreachable NVR must not abandon the batch.

    When the linked camera has a drawn `door_region`, grab_frame runs the full
    MDF YOLOv4 + person-tracking selection across the 16-frame burst; otherwise
    it keeps the frame nearest the event timestamp."""
    try:
        if nvr_gate is not None:
            nvr_gate.acquire()
        try:
            blob, people = grab_frame(
                ev["nvr_ip"], ev["channel_id"], ev["event_time"],
                door_region=ev.get("door_region"),
                direction=ev["direction"] or "IN",
                prev_swipe=ev.get("prev_at"),
                next_swipe=ev.get("next_at"),
            )
        finally:
            if nvr_gate is not None:
                nvr_gate.release()
        if not blob:
            tries = ev["capture_tries"] + 1
            _mark(ev["id"], None if tries < MAX_TRIES else "failed", bump_try=True)
            return "failed"
        blob = _compress_evidence(blob)
        _mark(ev["id"], "done", image=blob, people=people)
        return "captured"
    except Exception as exc:
        log.error("evidence capture failed for %s: %s", ev.get("id"), exc)
        _mark(ev["id"], None, bump_try=True)
        return "failed"


def capture_due(limit=None):
    """Capture every pending evidence row old enough to have settled on the NVR.
    Runs up to WORKERS captures concurrently across DIFFERENT NVRs while holding
    strictly <= 1 RTSP playback stream per NVR."""
    stats = {"captured": 0, "failed": 0}
    now = datetime.now()
    window_start = now - timedelta(hours=MAX_AGE_HOURS)
    con = get_db()
    try:
        cur = con.cursor(cursor_factory=RealDictCursor)
        cur.execute(_DUE_SQL, (window_start,
                               now - timedelta(seconds=MIN_AGE_SECONDS),
                               window_start,
                               MAX_TRIES, limit or BATCH))
        events = [dict(r) for r in cur.fetchall()]
    finally:
        con.close()
    if events:
        gates = {ev["nvr_ip"]: threading.Semaphore(1) for ev in events}
        workers = max(1, min(WORKERS, len(events)))
        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
            for outcome in pool.map(lambda ev: _capture_one(ev, gates[ev["nvr_ip"]]), events):
                stats[outcome] += 1
    return stats


def purge(days=None):
    """Delete evidence older than the retention window. Returns rows removed."""
    days = days or RETENTION_DAYS
    con = get_db()
    try:
        cur = con.cursor()
        cur.execute("DELETE FROM security_evidence "
                    "WHERE created_at < now() - make_interval(days => %s)", (int(days),))
        n = cur.rowcount
        con.commit()
        return n
    finally:
        con.close()


def run():
    """One scheduler pass: capture settled IP Alarm evidence frames and trim expired rows.

    Routine card/face swipe capture is intentionally disabled — only IP Alarm triggers
    (via ip_alarm_service.ingest_events) enqueue evidence frames.
    """
    shot = capture_due()
    purged = purge()
    if shot["captured"] or shot["failed"]:
        log.info("security capture: captured=%s failed=%s purged=%s",
                 shot["captured"], shot["failed"], purged)
    return {"queued": 0, **shot, "purged": purged}
