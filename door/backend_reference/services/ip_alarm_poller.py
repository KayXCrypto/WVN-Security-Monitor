"""
services/ip_alarm_poller.py
Read-only SMB2/SMB3 live tailer for Honeywell IP Alarm II on Windows.

Reads ONLY:
  - EMap\\mdls.xml + IPMSDK.log (catalog sync: 14 VISTA/IPM panels, 271 zones)
  - IPM_LOG\\YYYY-MM-DD.log (live Contact-ID alarm tail, seeked from last byte offset)

Never touches acsdb_enu.mdb, never locks files (share_access='rwd'), and never
writes anything to the Windows host. Credentials come strictly from .env.
"""
import datetime
import os
import threading
import time

from services import ip_alarm_service as svc
from utils.env import env_bool, env_int
from utils.logging_utils import get_logger

log = get_logger("ip-alarm-poller")

_started = False
_lock = threading.Lock()


def _smb_config():
    host = (os.getenv("IP_ALARM_SMB_HOST") or "").strip()
    share = (os.getenv("IP_ALARM_SMB_SHARE") or "c").strip().strip("\\/")
    path = (os.getenv("IP_ALARM_SMB_PATH") or r"IP2.0\IP Alarm II").strip().strip("\\/")
    user = (os.getenv("IP_ALARM_SMB_USER") or "").strip()
    pw = os.getenv("IP_ALARM_SMB_PASS") or ""
    if not (host and user and pw):
        return None
    return {
        "host": host,
        "base": rf"\\{host}\{share}\{path}",
        "user": user,
        "pass": pw,
        "poll_seconds": max(1, env_int("IP_ALARM_POLL_SECONDS", 2)),
        "catalog_seconds": max(120, env_int("IP_ALARM_CATALOG_SYNC_SECONDS", 900)),
    }


def _read_smb_file(smbclient, full_path):
    with smbclient.open_file(full_path, mode="rb", share_access="rwd") as fh:
        return fh.read()


def sync_catalog_from_smb():
    """Fetch EMap\\mdls.xml + IPMSDK.log over read-only SMB and upsert panels/zones."""
    cfg = _smb_config()
    if not cfg:
        return {"ok": False, "error": "IP_ALARM_SMB_* not configured in .env"}
    import smbclient

    smbclient.register_session(cfg["host"], username=cfg["user"], password=cfg["pass"], connection_timeout=6)
    mdls = _read_smb_file(smbclient, rf"{cfg['base']}\EMap\mdls.xml")
    try:
        sdk_log = _read_smb_file(smbclient, rf"{cfg['base']}\IPMSDK.log")
    except Exception as exc:  # noqa: BLE001 - IPMSDK.log optional if rotated
        log.warning("Could not read IPMSDK.log: %s", exc)
        sdk_log = b""
    panels, zones = svc.parse_catalog(mdls, sdk_log)
    res = svc.sync_catalog(panels, zones)
    log.info("IP Alarm catalog synced: %d panels, %d zones from %s", res["panels"], res["zones"], cfg["host"])
    return {"ok": True, **res}


def poll_once(cfg=None):
    """Read new bytes appended to today's IPM_LOG\\YYYY-MM-DD.log and ingest events."""
    cfg = cfg or _smb_config()
    if not cfg:
        return 0
    import smbclient

    today = datetime.date.today().strftime("%Y-%m-%d")
    log_path = rf"{cfg['base']}\IPM_LOG\{today}.log"
    smbclient.register_session(cfg["host"], username=cfg["user"], password=cfg["pass"], connection_timeout=6)

    try:
        st = smbclient.stat(log_path)
    except FileNotFoundError:
        return 0
    file_size = int(st.st_size)
    cur_date, cur_off = svc.get_cursor()

    # First-ever startup: seek to current EOF so historical events from hours ago
    # don't replay as fresh alarms. On midnight rollover (cur_date != today) start at 0.
    if cur_date is None:
        svc.set_cursor(today, file_size)
        log.info("IP Alarm tailer initialized at EOF (%s, offset=%d)", today, file_size)
        return 0
    if cur_date != today or file_size < cur_off:
        cur_off = 0

    if file_size <= cur_off:
        return 0

    # Cap each read to 256 KB so reconnects after long downtime stay gentle on memory.
    read_len = min(file_size - cur_off, 262144)
    with smbclient.open_file(log_path, mode="rb", share_access="rwd") as fh:
        fh.seek(cur_off)
        chunk = fh.read(read_len)

    # Keep only complete newline-terminated lines so a partial trailing line waits for next tick.
    nl = chunk.rfind(b"\n")
    if nl == -1:
        return 0
    complete = chunk[: nl + 1]
    new_off = cur_off + len(complete)

    events = []
    for raw in complete.decode("gbk", errors="replace").splitlines():
        ev = svc.parse_ipm_line(raw, today)
        if ev:
            events.append(ev)

    if events:
        res = svc.ingest_events(events)
        if res["alarms"]:
            log.warning("IP Alarm: %d active alarm trigger(s), %d evidence frame(s) queued",
                        res["alarms"], res["evidence_queued"])
    svc.set_cursor(today, new_off)
    return len(events)


def backfill_recent_keypad_faults(cfg=None, tail_bytes=262144, window_minutes=10):
    """Scan the tail of today's IPM log once at startup for active CHECK/FAULT keypad cycles.

    Only ingests keypad notices within `window_minutes` of the latest timestamp in the log
    so pre-existing broken sensors appear immediately on the map without replaying old alarms.
    """
    cfg = cfg or _smb_config()
    if not cfg:
        return 0
    import smbclient

    today = datetime.date.today().strftime("%Y-%m-%d")
    log_path = rf"{cfg['base']}\IPM_LOG\{today}.log"
    smbclient.register_session(cfg["host"], username=cfg["user"], password=cfg["pass"], connection_timeout=6)
    try:
        st = smbclient.stat(log_path)
    except FileNotFoundError:
        return 0
    file_size = int(st.st_size)
    if file_size <= 0:
        return 0

    start = max(0, file_size - int(tail_bytes))
    with smbclient.open_file(log_path, mode="rb", share_access="rwd") as fh:
        fh.seek(start)
        chunk = fh.read(file_size - start)

    lines = chunk.decode("gbk", errors="replace").splitlines()
    if start > 0 and lines:
        lines = lines[1:]  # drop partial first line after mid-file seek

    kp_events = []
    latest_ts = None
    for raw in lines:
        ev = svc.parse_ipm_line(raw, today)
        if not ev:
            continue
        if latest_ts is None or ev["occurred_at"] > latest_ts:
            latest_ts = ev["occurred_at"]
        if ev["kind"] == "keypad":
            kp_events.append(ev)

    if not kp_events or latest_ts is None:
        return 0
    cutoff = latest_ts - datetime.timedelta(minutes=max(1, int(window_minutes)))
    recent = [e for e in kp_events if e["occurred_at"] >= cutoff]
    if not recent:
        return 0
    res = svc.ingest_events(recent)
    log.info("IP Alarm keypad fault backfill: scanned %d recent keypad line(s), %d zone fault update(s)",
             len(recent), res.get("faults", 0))
    return res.get("faults", 0)


def _loop():
    cfg = _smb_config()
    if not cfg:
        log.info("IP Alarm poller disabled (missing IP_ALARM_SMB_* env vars)")
        return
    next_catalog_at = 0.0
    next_expire_at = 0.0
    did_backfill = False
    backoff = cfg["poll_seconds"]
    log.info("IP Alarm live SMB tailer started -> %s (poll=%ds)", cfg["host"], cfg["poll_seconds"])

    while True:
        now = time.monotonic()
        try:
            if now >= next_catalog_at:
                sync_catalog_from_smb()
                next_catalog_at = now + cfg["catalog_seconds"]
            if not did_backfill:
                backfill_recent_keypad_faults(cfg)
                did_backfill = True
            poll_once(cfg)
            if now >= next_expire_at:
                cleared = svc.expire_stale_keypad_faults(minutes=15)
                if cleared:
                    log.info("IP Alarm: auto-cleared %d recovered keypad fault(s)", cleared)
                next_expire_at = now + 120.0
            backoff = cfg["poll_seconds"]
        except Exception as exc:  # noqa: BLE001 - reconnect gracefully on transient SMB error
            log.warning("IP Alarm SMB poll error (%s); retrying in %ds", exc, min(backoff, 30))
            try:
                import smbclient
                smbclient.reset_connection_cache()
            except Exception:
                pass
            backoff = min(max(backoff * 2, 5), 30)
            time.sleep(backoff)
            continue
        time.sleep(cfg["poll_seconds"])


def start_background_poller():
    """Start the daemon thread once inside scanner_cron.py when IP_ALARM_ENABLED=true."""
    global _started
    if not env_bool("IP_ALARM_ENABLED", False):
        return False
    with _lock:
        if _started:
            return False
        _started = True
        t = threading.Thread(target=_loop, name="ip-alarm-poller", daemon=True)
        t.start()
        return True
