"""
services/ip_alarm_service.py
Honeywell IP Alarm II integration: pure Contact-ID / IPM log parsers, catalog
sync (14 VISTA/IPM panels, 271 AlarmZones), live alarm state management, and
automatic Security Map evidence capture queuing on alarm triggers.

Depends one-way on core.db and services.security_capture_service (no circular imports).
"""
import re
import xml.etree.ElementTree as ET
from datetime import datetime

from psycopg2.extras import RealDictCursor

from core.db import get_db
from services import security_capture_service as sec_cap
from utils.logging_utils import get_logger

log = get_logger("ip-alarm")

# Standard Ademco Contact ID codes handled by Honeywell IP_Alarm_II_S.exe.
# Each entry maps CID code -> (category, short English label).
# Only category == "alarm" triggers red flashing + camera evidence capture.
CID_CATALOG = {
    "110": ("alarm", "Fire alarm"),
    "121": ("alarm", "Duress alarm"),
    "122": ("alarm", "Silent panic"),
    "123": ("alarm", "Audible panic"),
    "130": ("alarm", "Burglary alarm"),
    "131": ("alarm", "Perimeter door alarm"),
    "132": ("alarm", "Interior alarm"),
    "134": ("alarm", "Entry/exit door alarm"),
    "135": ("alarm", "Day/night alarm"),
    "150": ("alarm", "24-hour auxiliary alarm"),
    "301": ("trouble", "AC power loss"),
    "302": ("trouble", "Low system battery"),
    "309": ("trouble", "Battery test failure"),
    "373": ("trouble", "Fire loop trouble"),
    "380": ("trouble", "Sensor trouble"),
    "381": ("trouble", "RF supervision loss"),
    "382": ("trouble", "Sensor supervision loss"),
    "383": ("trouble", "Sensor tamper"),
    "384": ("trouble", "RF low battery"),
    "401": ("arm", "Arm/disarm by user"),
    "406": ("cancel", "Alarm cancelled"),
    "408": ("arm", "Quick arm"),
    "409": ("arm", "Keyswitch arm/disarm"),
    "441": ("arm", "Armed stay"),
    "570": ("bypass", "Zone bypassed"),
    "602": ("test", "Periodic test report"),
}

# Keypad trouble codes emitted continuously by VISTA panels in OnVistaKeypadInfo.
KEYPAD_FAULT_DESC = {
    "CHECK": "Sensor wiring / supervision fault (CHECK)",
    "FAULT": "Sensor open / contact or beam fault (FAULT)",
}

_RE_LINE = re.compile(r"^\[(\d{2}:\d{2}:\d{2})\]:\s+([A-Za-z0-9_]+):?\s*(.*)$")
_RE_MAC = re.compile(r"^([0-9A-Fa-f]{2}(?:-[0-9A-Fa-f]{2}){5})$")
_RE_ZONE_TAIL = re.compile(r"(\d+)\s*$")
_RE_KP_ZONE = re.compile(r"^(ALARM|BYPAS|FAULT|CHECK)\s+(\d{2,3})\b")
_RE_SDK_IP = re.compile(r"A Device through ([0-9.]+) connected")
_RE_SDK_MAC = re.compile(r"Device ([0-9A-Fa-f-]{17}) set as connected")
_RE_HOST_IP = re.compile(r"(\d+\.\d+\.\d+\.\d+)")


def _norm_mac(mac):
    return (mac or "").strip().upper()


def parse_ipm_line(line, date_str):
    """Parse one line from IPM_LOG/YYYY-MM-DD.log into a structured dict, or None.

    Pure function (no DB, no I/O) so unit tests can replay real log files directly.
    Supported callbacks:
      - OnVistaCIDReport: MAC, ch, acct, qualifier(1=new/0=restore), cid, part, is_zone, zone
      - OnDeviceConnected / OnDeviceDisConnected: MAC
      - OnVistaKeypadInfo: MAC, ch, flags, text, ... (only ALARM/BYPAS/CHECK/FAULT zone notices)
    """
    m = _RE_LINE.match((line or "").strip())
    if not m:
        return None
    hms, cb, rest = m.group(1), m.group(2), m.group(3)
    ts_str = f"{date_str} {hms}"
    try:
        occurred_at = datetime.strptime(ts_str, "%Y-%m-%d %H:%M:%S")
    except ValueError:
        return None

    if cb == "OnVistaCIDReport":
        parts = [p.strip() for p in rest.split(",")]
        if len(parts) < 8:
            return None
        mac = _norm_mac(parts[0])
        if not _RE_MAC.match(mac):
            return None
        try:
            qualifier = 1 if int(parts[3]) != 0 else 0
            cid_code = parts[4].zfill(3)
            is_zone = int(parts[6]) == 1
            num = int(parts[7])
        except ValueError:
            return None
        category, desc = CID_CATALOG.get(cid_code, ("other", f"CID {cid_code}"))
        if category == "test":
            return None
        return {
            "kind": "cid",
            "occurred_at": occurred_at,
            "panel_mac": mac,
            "zone_no": num if (is_zone and num > 0) else None,
            "cid_code": cid_code,
            "qualifier": qualifier,
            "category": category,
            "description": desc,
            "raw_line": line.strip()[:300],
        }

    if cb in ("OnDeviceConnected", "OnDeviceDisConnected"):
        mac = _norm_mac(rest.split(",")[0])
        if not _RE_MAC.match(mac):
            return None
        online = cb == "OnDeviceConnected"
        return {
            "kind": "panel",
            "occurred_at": occurred_at,
            "panel_mac": mac,
            "online": online,
            "raw_line": line.strip()[:300],
        }

    if cb == "OnVistaKeypadInfo":
        parts = [p.strip() for p in rest.split(",")]
        if len(parts) < 4:
            return None
        mac = _norm_mac(parts[0])
        if not _RE_MAC.match(mac):
            return None
        text = parts[3].strip()
        km = _RE_KP_ZONE.match(text)
        return {
            "kind": "keypad",
            "occurred_at": occurred_at,
            "panel_mac": mac,
            "text": text[:120],
            "kp_tag": km.group(1) if km else None,
            "zone_no": int(km.group(2)) if km else None,
        }

    return None


def parse_catalog(mdls_xml_bytes, ipmsdk_log_bytes=b""):
    """Parse EMap/mdls.xml + IPMSDK.log into (panels, zones) lists.

    Matches each IPM_AlarmHost's IP (embedded in its name, e.g. 'F1_172.17.64.241')
    to the hardware MAC recorded in IPMSDK.log.
    """
    ip_to_mac = {}
    if ipmsdk_log_bytes:
        last_ip = None
        for line in ipmsdk_log_bytes.decode("gbk", errors="replace").splitlines():
            m_ip = _RE_SDK_IP.search(line)
            if m_ip:
                last_ip = m_ip.group(1)
                continue
            m_mac = _RE_SDK_MAC.search(line)
            if m_mac and last_ip:
                ip_to_mac[last_ip] = _norm_mac(m_mac.group(1))

    xml_text = mdls_xml_bytes.decode("gbk", errors="replace")
    xml_text = re.sub(r'encoding="[^"]+"', 'encoding="utf-8"', xml_text, count=1)
    root = ET.fromstring(xml_text)

    panels = []
    zones = []
    for host in root.findall(".//node[@type='IPM_AlarmHost']"):
        hname = (host.attrib.get("name") or "").strip()
        hid = int(host.attrib.get("id") or 0) or None
        ip_m = _RE_HOST_IP.search(hname)
        ip = ip_m.group(1) if ip_m else None
        mac = ip_to_mac.get(ip) if ip else None
        if not mac:
            # Stable fallback key if IPMSDK.log has not seen this panel yet
            mac = f"IP-{ip}" if ip else f"MDL-{hid or hname}"
        clean_name = hname.replace(f"_{ip}", "") if ip else hname
        panels.append({
            "panel_mac": mac,
            "panel_ip": ip,
            "name": clean_name or hname,
            "mdl_id": hid,
        })
        for znode in host.findall(".//node[@type='AlarmZone']"):
            zname = (znode.attrib.get("name") or "").strip()
            zid = int(znode.attrib.get("id") or 0) or None
            zm = _RE_ZONE_TAIL.search(zname)
            if not zm:
                continue
            zone_no = int(zm.group(1))
            zones.append({
                "panel_mac": mac,
                "zone_no": zone_no,
                "mdl_id": zid,
                "name": zname,
            })
    return panels, zones


def sync_catalog(panels, zones):
    """Idempotently upsert 14 panels + 271 zones while preserving door links & map pins."""
    if not panels:
        return {"panels": 0, "zones": 0}
    conn = get_db()
    try:
        with conn.cursor() as cur:
            for p in panels:
                cur.execute(
                    """
                    INSERT INTO ip_alarm_panels (panel_mac, panel_ip, name, mdl_id, updated_at)
                    VALUES (%s, %s, %s, %s, NOW())
                    ON CONFLICT (panel_mac) DO UPDATE SET
                        panel_ip = COALESCE(EXCLUDED.panel_ip, ip_alarm_panels.panel_ip),
                        name = EXCLUDED.name,
                        mdl_id = COALESCE(EXCLUDED.mdl_id, ip_alarm_panels.mdl_id),
                        updated_at = NOW()
                    """,
                    (p["panel_mac"], p["panel_ip"], p["name"], p["mdl_id"]),
                )
            for z in zones:
                cur.execute(
                    """
                    INSERT INTO ip_alarm_zones (panel_mac, zone_no, mdl_id, name, updated_at)
                    VALUES (%s, %s, %s, %s, NOW())
                    ON CONFLICT (panel_mac, zone_no) DO UPDATE SET
                        mdl_id = COALESCE(EXCLUDED.mdl_id, ip_alarm_zones.mdl_id),
                        name = EXCLUDED.name,
                        updated_at = NOW()
                    """,
                    (z["panel_mac"], z["zone_no"], z["mdl_id"], z["name"]),
                )
        conn.commit()
        return {"panels": len(panels), "zones": len(zones)}
    finally:
        conn.close()


def _queue_zone_alarm_evidence(cur, zone_id, occurred_at, cid_code, zone_name):
    """Enqueue pending security_evidence for every camera linked directly to a standalone IP Alarm zone."""
    cams = sec_cap.list_alarm_cameras(zone_id)
    if not cams:
        return 0
    label = f"IP Alarm CID {cid_code}"
    queued = 0
    for cam in cams:
        cur.execute(
            """
            INSERT INTO security_evidence
                (door_id, alarm_zone_id, nvr_ip, channel_id, event_time, person, card, direction)
            VALUES (NULL, %s, %s, %s, %s, %s, %s, 'ALARM')
            ON CONFLICT (alarm_zone_id, nvr_ip, channel_id, event_time)
            WHERE alarm_zone_id IS NOT NULL DO NOTHING
            """,
            (zone_id, cam["nvr_ip"], cam["channel_id"], occurred_at, label, zone_name[:64]),
        )
        queued += cur.rowcount
    return queued


def _queue_door_alarm_evidence(cur, door_id, occurred_at, cid_code, zone_name):
    """Enqueue a pending security_evidence capture for every camera linked to door_id.

    Reuses the existing security_capture_service RTSP playback + AI door ROI worker.
    """
    cams = sec_cap.list_cameras(door_id)
    if not cams:
        return 0
    label = f"IP Alarm CID {cid_code}"
    queued = 0
    for cam in cams:
        cur.execute(
            """
            INSERT INTO security_evidence
                (door_id, nvr_ip, channel_id, event_time, person, card, direction)
            VALUES (%s, %s, %s, %s, %s, %s, 'ALARM')
            ON CONFLICT (door_id, nvr_ip, channel_id, event_time) DO NOTHING
            """,
            (door_id, cam["nvr_ip"], cam["channel_id"], occurred_at, label, zone_name[:64]),
        )
        queued += cur.rowcount
    return queued


def _is_keypad_ready_clear(text):
    """True when a VISTA keypad line says the panel has no active CHECK/FAULT zones."""
    up = (text or "").upper()
    return ("READY TO ARM" in up) and ("CHECK" not in up) and ("FAULT" not in up) and ("ALARM" not in up)


def ingest_events(events):
    """Apply parsed IPM events to PostgreSQL and trigger evidence capture on alarms."""
    if not events:
        return {"cid": 0, "alarms": 0, "evidence_queued": 0, "faults": 0}
    cid_count = 0
    alarm_triggers = 0
    evidence_queued = 0
    fault_updates = 0
    panel_last_keypad = {}
    panel_online = {}

    conn = get_db()
    try:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            for ev in events:
                kind = ev.get("kind")
                mac = ev.get("panel_mac")
                if not mac:
                    continue
                if kind == "panel":
                    panel_online[mac] = (ev["online"], ev["occurred_at"])
                    continue
                if kind == "keypad":
                    text = ev.get("text") or ""
                    ts = ev["occurred_at"]
                    panel_last_keypad[mac] = (text, ts)
                    kp_tag = ev.get("kp_tag")
                    kp_zone = ev.get("zone_no")
                    if kp_tag in KEYPAD_FAULT_DESC and kp_zone:
                        fault_desc = KEYPAD_FAULT_DESC[kp_tag]
                        cur.execute(
                            """
                            UPDATE ip_alarm_zones z
                            SET state = CASE WHEN z.state = 'alarm' THEN 'alarm' ELSE 'trouble' END,
                                last_cid = CASE
                                    WHEN z.state = 'alarm' THEN z.last_cid
                                    WHEN z.state = 'trouble' AND z.last_cid NOT IN ('CHECK', 'FAULT') AND z.last_cid IS NOT NULL THEN z.last_cid
                                    ELSE %s
                                END,
                                last_cid_desc = CASE
                                    WHEN z.state = 'alarm' THEN z.last_cid_desc
                                    WHEN z.state = 'trouble' AND z.last_cid NOT IN ('CHECK', 'FAULT') AND z.last_cid IS NOT NULL THEN z.last_cid_desc
                                    ELSE %s
                                END,
                                active_since = CASE
                                    WHEN z.state = 'alarm' THEN z.active_since
                                    WHEN z.state = 'trouble' THEN COALESCE(z.active_since, %s)
                                    ELSE %s
                                END,
                                last_event_at = GREATEST(COALESCE(z.last_event_at, %s), %s),
                                updated_at = CASE
                                    WHEN z.state <> 'alarm' AND (z.state <> 'trouble' OR z.last_cid IS NULL) THEN NOW()
                                    ELSE z.updated_at
                                END
                            FROM (
                                SELECT id, state AS prev_state
                                FROM ip_alarm_zones
                                WHERE panel_mac = %s AND zone_no = %s
                            ) old
                            WHERE z.id = old.id
                            RETURNING old.prev_state
                            """,
                            (kp_tag, fault_desc, ts, ts, ts, ts, mac, kp_zone),
                        )
                        row = cur.fetchone()
                        if row:
                            fault_updates += 1
                            if row.get("prev_state") not in ("alarm", "trouble"):
                                cur.execute(
                                    """
                                    INSERT INTO ip_alarm_events
                                        (occurred_at, panel_mac, zone_no, cid_code, qualifier, category, description, raw_line, simulated)
                                    VALUES (%s, %s, %s, %s, 1, 'trouble', %s, %s, FALSE)
                                    """,
                                    (ts, mac, kp_zone, kp_tag, fault_desc, f"Keypad: {text}"[:300]),
                                )
                    elif _is_keypad_ready_clear(text):
                        cur.execute(
                            """
                            UPDATE ip_alarm_zones
                            SET state = 'normal',
                                active_since = NULL,
                                last_cid = NULL,
                                last_cid_desc = NULL,
                                updated_at = NOW()
                            WHERE panel_mac = %s
                              AND state = 'trouble'
                              AND last_cid IN ('CHECK', 'FAULT')
                            RETURNING zone_no
                            """,
                            (mac,),
                        )
                        for clr in cur.fetchall() or []:
                            cur.execute(
                                """
                                INSERT INTO ip_alarm_events
                                    (occurred_at, panel_mac, zone_no, cid_code, qualifier, category, description, raw_line, simulated)
                                VALUES (%s, %s, %s, 'READY', 0, 'trouble', 'Sensor fault cleared (READY TO ARM)', %s, FALSE)
                                """,
                                (ts, mac, clr["zone_no"], f"Keypad: {text}"[:300]),
                            )
                    continue
                if kind != "cid":
                    continue

                cid_count += 1
                zone_no = ev.get("zone_no")
                cat = ev["category"]
                qual = ev["qualifier"]
                cid_code = ev["cid_code"]
                desc = ev["description"]
                ts = ev["occurred_at"]

                # Ensure panel row exists even if catalog has not synced yet.
                cur.execute(
                    """
                    INSERT INTO ip_alarm_panels (panel_mac, name, online, last_seen, updated_at)
                    VALUES (%s, %s, TRUE, %s, NOW())
                    ON CONFLICT (panel_mac) DO UPDATE SET
                        online = TRUE,
                        last_seen = GREATEST(COALESCE(ip_alarm_panels.last_seen, EXCLUDED.last_seen), EXCLUDED.last_seen),
                        updated_at = NOW()
                    """,
                    (mac, mac, ts),
                )

                cur.execute(
                    """
                    INSERT INTO ip_alarm_events
                        (occurred_at, panel_mac, zone_no, cid_code, qualifier, category, description, raw_line, simulated)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)
                    """,
                    (ts, mac, zone_no, cid_code, qual, cat, desc, ev.get("raw_line"), bool(ev.get("simulated"))),
                )

                # Alarm Cancel (CID 406) or Panel Disarm (CID 401 qualifier=1) clears
                # active alarm flashing on this panel's zones automatically.
                if (cat == "cancel" and qual == 1) or (cid_code == "401" and qual == 1):
                    cur.execute(
                        """
                        UPDATE ip_alarm_zones
                        SET state = 'normal',
                            active_since = NULL,
                            last_cid = %s,
                            last_cid_desc = %s,
                            last_event_at = %s,
                            updated_at = NOW()
                        WHERE panel_mac = %s AND state = 'alarm'
                        """,
                        (cid_code, desc, ts, mac),
                    )
                    continue

                if zone_no is None:
                    continue

                # Compute next zone state from CID category + qualifier.
                if cat == "alarm":
                    next_state = "alarm" if qual == 1 else "normal"
                elif cat == "trouble":
                    next_state = "trouble" if qual == 1 else "normal"
                elif cat == "bypass":
                    next_state = "bypass" if qual == 1 else "normal"
                else:
                    continue

                cur.execute(
                    """
                    INSERT INTO ip_alarm_zones (panel_mac, zone_no, name, state, last_cid, last_cid_desc,
                                                active_since, last_event_at, updated_at)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, NOW())
                    ON CONFLICT (panel_mac, zone_no) DO UPDATE SET
                        state = CASE
                            WHEN ip_alarm_zones.state = 'alarm' AND EXCLUDED.state = 'trouble' THEN 'alarm'
                            ELSE EXCLUDED.state
                        END,
                        last_cid = EXCLUDED.last_cid,
                        last_cid_desc = EXCLUDED.last_cid_desc,
                        active_since = CASE
                            WHEN EXCLUDED.state = 'alarm' THEN
                                CASE WHEN ip_alarm_zones.state = 'alarm'
                                     THEN COALESCE(ip_alarm_zones.active_since, EXCLUDED.last_event_at)
                                     ELSE EXCLUDED.last_event_at END
                            WHEN EXCLUDED.state = 'trouble' THEN
                                CASE WHEN ip_alarm_zones.state = 'trouble'
                                     THEN COALESCE(ip_alarm_zones.active_since, EXCLUDED.last_event_at)
                                     ELSE EXCLUDED.last_event_at END
                            WHEN EXCLUDED.state = 'normal' THEN NULL
                            ELSE ip_alarm_zones.active_since
                        END,
                        last_event_at = EXCLUDED.last_event_at,
                        ack_by = CASE WHEN EXCLUDED.state = 'alarm' THEN NULL ELSE ip_alarm_zones.ack_by END,
                        ack_at = CASE WHEN EXCLUDED.state = 'alarm' THEN NULL ELSE ip_alarm_zones.ack_at END,
                        updated_at = NOW()
                    RETURNING id, name, linked_door_id
                    """,
                    (mac, zone_no, f"Zone {zone_no}", next_state, cid_code, desc,
                     ts if next_state in ("alarm", "trouble") else None, ts),
                )
                zrow = cur.fetchone()
                if cat == "alarm" and qual == 1:
                    alarm_triggers += 1
                    if zrow and not ev.get("simulated"):
                        if zrow["linked_door_id"]:
                            evidence_queued += _queue_door_alarm_evidence(
                                cur, zrow["linked_door_id"], ts, cid_code, zrow["name"])
                        else:
                            evidence_queued += _queue_zone_alarm_evidence(
                                cur, zrow["id"], ts, cid_code, zrow["name"])

            for mac, (online, ts) in panel_online.items():
                cur.execute(
                    """
                    UPDATE ip_alarm_panels
                    SET online = %s, last_seen = %s, updated_at = NOW()
                    WHERE panel_mac = %s
                    """,
                    (online, ts, mac),
                )
            for mac, (text, ts) in panel_last_keypad.items():
                cur.execute(
                    """
                    UPDATE ip_alarm_panels
                    SET last_keypad = %s, last_seen = GREATEST(COALESCE(last_seen, %s), %s), updated_at = NOW()
                    WHERE panel_mac = %s
                    """,
                    (text, ts, ts, mac),
                )
        conn.commit()
    finally:
        conn.close()
    return {"cid": cid_count, "alarms": alarm_triggers, "evidence_queued": evidence_queued, "faults": fault_updates}


def expire_stale_keypad_faults(minutes=15):
    """Clear keypad CHECK/FAULT trouble states once an online panel stops cycling them."""
    mins = max(2, int(minutes))
    conn = get_db()
    try:
        with conn.cursor() as cur:
            cur.execute(
                """
                UPDATE ip_alarm_zones z
                SET state = 'normal',
                    active_since = NULL,
                    last_cid = NULL,
                    last_cid_desc = NULL,
                    updated_at = NOW()
                FROM ip_alarm_panels p
                WHERE p.panel_mac = z.panel_mac
                  AND p.online = TRUE
                  AND p.last_seen >= NOW() - INTERVAL '5 minutes'
                  AND z.state = 'trouble'
                  AND z.last_cid IN ('CHECK', 'FAULT')
                  AND (z.last_event_at IS NULL OR z.last_event_at < NOW() - make_interval(mins => %s))
                RETURNING z.panel_mac, z.zone_no
                """,
                (mins,),
            )
            cleared_rows = cur.fetchall() or []
            now_ts = datetime.now().replace(microsecond=0)
            for pmac, zno in cleared_rows:
                cur.execute(
                    """
                    INSERT INTO ip_alarm_events
                        (occurred_at, panel_mac, zone_no, cid_code, qualifier, category, description, raw_line, simulated)
                    VALUES (%s, %s, %s, 'AUTO', 0, 'trouble', 'Sensor fault cleared (no longer reported on keypad)', NULL, FALSE)
                    """,
                    (now_ts, pmac, zno),
                )
        conn.commit()
        return len(cleared_rows)
    finally:
        conn.close()


# cursor persistence for the SMB log tailer
def get_cursor():
    conn = get_db()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT log_date, byte_offset FROM ip_alarm_cursor WHERE id = 1")
            row = cur.fetchone()
            return (row[0], int(row[1])) if row else (None, 0)
    finally:
        conn.close()


def set_cursor(log_date, byte_offset):
    conn = get_db()
    try:
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO ip_alarm_cursor (id, log_date, byte_offset, updated_at)
                VALUES (1, %s, %s, NOW())
                ON CONFLICT (id) DO UPDATE SET
                    log_date = EXCLUDED.log_date,
                    byte_offset = EXCLUDED.byte_offset,
                    updated_at = NOW()
                """,
                (log_date, int(byte_offset)),
            )
        conn.commit()
    finally:
        conn.close()


# UI queries & management helpers
def _fmt_ts(dt):
    return dt.strftime("%Y-%m-%d %H:%M:%S") if dt else ""


def alarm_state_snapshot():
    """Compact fingerprint + all currently active alarms across every floor plan.

    Included in /camera_map/<id>/state so any open browser tab flips doors red
    within ~2–3 seconds without extra polling endpoints.
    """
    conn = get_db()
    try:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute(
                """
                SELECT md5(COALESCE(string_agg(
                    id || ':' || state || ':' || COALESCE(EXTRACT(EPOCH FROM updated_at)::bigint::text, '0'),
                    ',' ORDER BY id), '')) AS stamp
                FROM ip_alarm_zones
                WHERE state <> 'normal' OR map_id IS NOT NULL OR linked_door_id IS NOT NULL
                """
            )
            stamp = (cur.fetchone() or {}).get("stamp") or ""
            cur.execute(
                """
                SELECT z.id, z.panel_mac, p.name AS panel_name, p.panel_ip,
                       z.zone_no, z.name, z.state, z.last_cid, z.last_cid_desc,
                       z.active_since, z.last_event_at,
                       z.linked_door_id, d.name AS door_name,
                       COALESCE(d.map_id, z.map_id) AS map_id,
                       m.name AS map_name,
                       COALESCE(d.x, z.x) AS x,
                       COALESCE(d.y, z.y) AS y
                FROM ip_alarm_zones z
                JOIN ip_alarm_panels p ON p.panel_mac = z.panel_mac
                LEFT JOIN security_door d ON d.id = z.linked_door_id
                LEFT JOIN camera_map m ON m.id = COALESCE(d.map_id, z.map_id)
                WHERE z.state = 'alarm'
                ORDER BY z.active_since DESC NULLS LAST, z.id
                """
            )
            active = []
            for r in cur.fetchall():
                item = dict(r)
                item["active_since"] = _fmt_ts(item["active_since"])
                item["last_event_at"] = _fmt_ts(item["last_event_at"])
                active.append(item)
            return {"alarm_stamp": stamp, "active_alarms": active}
    except Exception as exc:  # noqa: BLE001 - never break /camera_map/<id>/state
        log.warning("alarm_state_snapshot failed: %s", exc)
        return {"alarm_stamp": "", "active_alarms": []}
    finally:
        conn.close()


def _panel_low_battery_set(cur):
    """Return set of panel_macs with active low-battery trouble (SYSTEM LOBAT or latest CID 302/309=1)."""
    low = set()
    cur.execute("SELECT panel_mac FROM ip_alarm_panels WHERE last_keypad ILIKE '%LOBAT%'")
    for r in cur.fetchall():
        low.add(r["panel_mac"])
    cur.execute(
        """
        SELECT DISTINCT ON (panel_mac) panel_mac, qualifier
        FROM ip_alarm_events
        WHERE cid_code IN ('302', '309')
        ORDER BY panel_mac, occurred_at DESC, id DESC
        """
    )
    for r in cur.fetchall():
        if r["qualifier"] == 1:
            low.add(r["panel_mac"])
    return low


def list_catalog():
    """Return all panels + all zones (used by Door Drawer zone picker & Edit Alarms tab)."""
    conn = get_db()
    try:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            low_bat = _panel_low_battery_set(cur)
            cur.execute(
                """
                SELECT panel_mac, panel_ip, name, online, last_seen, last_keypad
                FROM ip_alarm_panels
                ORDER BY name
                """
            )
            panels = []
            for r in cur.fetchall():
                d = dict(r)
                d["last_seen"] = _fmt_ts(d["last_seen"])
                d["low_battery"] = d["panel_mac"] in low_bat
                panels.append(d)

            cur.execute(
                """
                SELECT z.id, z.panel_mac, p.name AS panel_name, p.panel_ip, p.online AS panel_online,
                       z.zone_no, z.name, z.state, z.last_cid, z.last_cid_desc,
                       z.active_since, z.last_event_at,
                       z.linked_door_id, d.name AS door_name,
                       z.map_id, m.name AS map_name, z.x, z.y,
                       d.map_id AS door_map_id, dm.name AS door_map_name
                FROM ip_alarm_zones z
                JOIN ip_alarm_panels p ON p.panel_mac = z.panel_mac
                LEFT JOIN security_door d ON d.id = z.linked_door_id
                LEFT JOIN camera_map m ON m.id = z.map_id
                LEFT JOIN camera_map dm ON dm.id = d.map_id
                ORDER BY p.name, z.zone_no
                """
            )
            zones = []
            for r in cur.fetchall():
                d = dict(r)
                d["active_since"] = _fmt_ts(d["active_since"])
                d["last_event_at"] = _fmt_ts(d["last_event_at"])
                d["panel_low_battery"] = d["panel_mac"] in low_bat
                zones.append(d)
            return {"panels": panels, "zones": zones}
    finally:
        conn.close()


def list_map_zones(map_id):
    """Standalone alarm pins on this plan + zones linked to doors on this plan,
    enriched with direct camera links, panel battery status, and alarm evidence counters."""
    conn = get_db()
    try:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            low_bat = _panel_low_battery_set(cur)
            cur.execute(
                """
                SELECT z.id, z.panel_mac, p.name AS panel_name, p.panel_ip, p.online AS panel_online,
                       z.zone_no, z.name, z.state, z.last_cid, z.last_cid_desc,
                       z.active_since, z.last_event_at,
                       z.linked_door_id, d.name AS door_name, d.map_id AS door_map_id,
                       z.map_id, z.x, z.y
                FROM ip_alarm_zones z
                JOIN ip_alarm_panels p ON p.panel_mac = z.panel_mac
                LEFT JOIN security_door d ON d.id = z.linked_door_id
                WHERE z.map_id = %s OR d.map_id = %s
                ORDER BY z.id
                """,
                (map_id, map_id),
            )
            out = []
            by_id = {}
            for r in cur.fetchall():
                d = dict(r)
                d["active_since"] = _fmt_ts(d["active_since"])
                d["last_event_at"] = _fmt_ts(d["last_event_at"])
                d["panel_low_battery"] = d["panel_mac"] in low_bat
                d["cameras"] = []
                d["evidence_done"] = 0
                d["evidence_pending"] = 0
                d["evidence_failed"] = 0
                out.append(d)
                by_id[d["id"]] = d

            if by_id:
                zids = list(by_id.keys())
                cur.execute(
                    """
                    SELECT id, zone_id, nvr_ip, channel_id, camera_name, camera_ip, door_region
                    FROM ip_alarm_zone_camera
                    WHERE zone_id = ANY(%s)
                    ORDER BY id
                    """,
                    (zids,),
                )
                for c in cur.fetchall():
                    item = dict(c)
                    zid = item.pop("zone_id")
                    if zid in by_id:
                        by_id[zid]["cameras"].append(item)

                cur.execute(
                    """
                    SELECT alarm_zone_id, capture_state, COUNT(*) AS cnt
                    FROM security_evidence
                    WHERE alarm_zone_id = ANY(%s)
                    GROUP BY alarm_zone_id, capture_state
                    """,
                    (zids,),
                )
                for evr in cur.fetchall():
                    z = by_id.get(evr["alarm_zone_id"])
                    if not z:
                        continue
                    st = evr["capture_state"]
                    if st == "done":
                        z["evidence_done"] = int(evr["cnt"])
                    elif st == "failed":
                        z["evidence_failed"] = int(evr["cnt"])
                    else:
                        z["evidence_pending"] += int(evr["cnt"])
            return out
    finally:
        conn.close()


def link_zone_door(zone_id, door_id, user):
    """Link an alarm zone to a security_door (or pass door_id=None to unlink).

    When merging a standalone alarm zone into a door, any direct alarm camera links
    (and their AI door_region boxes) are carried over to security_door_camera so no
    camera setup is lost.
    """
    conn = get_db()
    try:
        with conn.cursor() as cur:
            if door_id is not None:
                # One door links to at most one primary zone; clear any previous link on this door.
                cur.execute(
                    "UPDATE ip_alarm_zones SET linked_door_id = NULL, updated_by = %s, updated_at = NOW() "
                    "WHERE linked_door_id = %s AND id <> %s",
                    (user, door_id, zone_id),
                )
                # Carry over standalone alarm camera links & AI ROI regions into the target door.
                cur.execute(
                    """
                    INSERT INTO security_door_camera
                        (door_id, nvr_ip, channel_id, camera_name, camera_ip, door_region, created_by)
                    SELECT %s, nvr_ip, channel_id, camera_name, camera_ip, door_region, %s
                    FROM ip_alarm_zone_camera
                    WHERE zone_id = %s
                    ON CONFLICT (door_id, nvr_ip, channel_id) DO NOTHING
                    """,
                    (door_id, user, zone_id),
                )
            cur.execute(
                "UPDATE ip_alarm_zones SET linked_door_id = %s, updated_by = %s, updated_at = NOW() "
                "WHERE id = %s RETURNING id",
                (door_id, user, zone_id),
            )
            ok = cur.fetchone() is not None
        conn.commit()
        return ok
    finally:
        conn.close()


def place_zone(zone_id, map_id, x, y, user):
    conn = get_db()
    try:
        with conn.cursor() as cur:
            cur.execute(
                "UPDATE ip_alarm_zones SET map_id = %s, x = %s, y = %s, updated_by = %s, updated_at = NOW() "
                "WHERE id = %s RETURNING id",
                (map_id, x, y, user, zone_id),
            )
            ok = cur.fetchone() is not None
        conn.commit()
        return ok
    finally:
        conn.close()


def unplace_zone(zone_id, user):
    conn = get_db()
    try:
        with conn.cursor() as cur:
            cur.execute(
                "UPDATE ip_alarm_zones SET map_id = NULL, x = NULL, y = NULL, updated_by = %s, updated_at = NOW() "
                "WHERE id = %s RETURNING id",
                (user, zone_id),
            )
            ok = cur.fetchone() is not None
        conn.commit()
        return ok
    finally:
        conn.close()


def acknowledge_zone(zone_id, user):
    """Acknowledge an active alarm (stops red flashing and records operator)."""
    conn = get_db()
    try:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute(
                """
                UPDATE ip_alarm_zones
                SET state = 'normal', active_since = NULL, ack_by = %s, ack_at = NOW(), updated_at = NOW()
                WHERE id = %s
                RETURNING id, panel_mac, zone_no
                """,
                (user, zone_id),
            )
            row = cur.fetchone()
            if not row:
                return False
            cur.execute(
                """
                UPDATE ip_alarm_events
                SET ack_by = %s, ack_at = NOW()
                WHERE panel_mac = %s AND zone_no = %s AND ack_at IS NULL
                """,
                (user, row["panel_mac"], row["zone_no"]),
            )
        conn.commit()
        return True
    finally:
        conn.close()


def list_zone_events(zone_id, limit=30):
    limit = max(1, min(int(limit), 100))
    conn = get_db()
    try:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute("SELECT panel_mac, zone_no FROM ip_alarm_zones WHERE id = %s", (zone_id,))
            z = cur.fetchone()
            if not z:
                return []
            cur.execute(
                """
                SELECT id, occurred_at, cid_code, qualifier, category, description, simulated, ack_by, ack_at
                FROM ip_alarm_events
                WHERE panel_mac = %s AND zone_no = %s
                ORDER BY occurred_at DESC, id DESC
                LIMIT %s
                """,
                (z["panel_mac"], z["zone_no"], limit),
            )
            out = []
            for r in cur.fetchall():
                d = dict(r)
                d["occurred_at"] = _fmt_ts(d["occurred_at"])
                d["ack_at"] = _fmt_ts(d["ack_at"])
                out.append(d)
            return out
    finally:
        conn.close()


def simulate_alarm(zone_id, active, user):
    """Admin-only synthetic CID 131 trigger/restore to test map flashing safely."""
    conn = get_db()
    try:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute("SELECT panel_mac, zone_no, name FROM ip_alarm_zones WHERE id = %s", (zone_id,))
            z = cur.fetchone()
            if not z:
                return False
    finally:
        conn.close()
    ev = {
        "kind": "cid",
        "occurred_at": datetime.now().replace(microsecond=0),
        "panel_mac": z["panel_mac"],
        "zone_no": z["zone_no"],
        "cid_code": "131",
        "qualifier": 1 if active else 0,
        "category": "alarm",
        "description": f"Simulated perimeter alarm ({user})",
        "raw_line": f"[SIMULATED by {user}] OnVistaCIDReport: {z['panel_mac']}, 0, SIM, {1 if active else 0}, 131, 01, 1, {z['zone_no']:03d}",
        "simulated": True,
    }
    ingest_events([ev])
    return True
