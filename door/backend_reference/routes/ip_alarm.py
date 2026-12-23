"""
routes/ip_alarm.py
Blueprint exposing Honeywell IP Alarm II panels, zones, real-time alarm state,
door/map linking, acknowledgement, and admin-only alarm simulation on /camera_map.
"""
from flask import Blueprint, jsonify, request, session

from routes.camera_map import _DELETERS, _EDITORS, _VIEWERS
from services import ip_alarm_poller as poller
from services import ip_alarm_service as svc
from services import security_capture_service as cap
from services.viewer_acl_service import hides_nvr, it_only_nvrs, sees_it_only
from utils.logger import write_log
from utils.role_utils import role_required

ip_alarm_bp = Blueprint("ip_alarm", __name__)


def _filter_nvr(rows):
    role = session.get("role")
    if sees_it_only(role):
        return rows
    hidden = it_only_nvrs()
    return [r for r in rows if not hides_nvr(role, r["nvr_ip"], hidden)]


def _user():
    return session.get("username") or ""


def _body():
    return request.get_json(silent=True) or request.form


def _float01(val):
    try:
        f = float(val)
    except (TypeError, ValueError):
        return None
    return f if 0.0 <= f <= 1.0 else None


@ip_alarm_bp.route("/camera_map/alarms/catalog")
@role_required(*_VIEWERS)
def alarm_catalog():
    return jsonify({"ok": True, **svc.list_catalog()})


@ip_alarm_bp.route("/camera_map/<int:map_id>/alarms")
@role_required(*_VIEWERS)
def map_alarms(map_id):
    zones = svc.list_map_zones(map_id)
    for z in zones:
        z["cameras"] = _filter_nvr(z.get("cameras") or [])
    return jsonify({
        "ok": True,
        "zones": zones,
        **svc.alarm_state_snapshot(),
    })


@ip_alarm_bp.route("/camera_map/alarms/<int:zone_id>/cameras")
@role_required(*_VIEWERS)
def alarm_cameras(zone_id):
    return jsonify({"ok": True, "cameras": _filter_nvr(cap.list_alarm_cameras(zone_id))})


@ip_alarm_bp.route("/camera_map/alarms/<int:zone_id>/cameras", methods=["POST"])
@role_required(*_EDITORS)
def link_alarm_camera(zone_id):
    f = _body()
    nvr_ip = (f.get("nvr_ip") or "").strip()
    channel = f.get("channel_id")
    if not nvr_ip or channel is None or str(channel).strip() == "":
        return jsonify({"ok": False, "error": "nvr_ip and channel_id are required"}), 400
    try:
        channel = int(channel)
    except (TypeError, ValueError):
        return jsonify({"ok": False, "error": "channel_id must be an integer"}), 400
    if hides_nvr(session.get("role"), nvr_ip):
        return jsonify({"ok": False, "error": "camera not available"}), 403
    link_id = cap.link_alarm_camera(
        zone_id, nvr_ip, channel,
        (f.get("camera_name") or "").strip() or None,
        (f.get("camera_ip") or "").strip() or None,
        _user(),
    )
    write_log("ip_alarm", f"link camera {nvr_ip} CH{channel} to alarm zone {zone_id}", username=_user())
    return jsonify({"ok": True, "id": link_id})


@ip_alarm_bp.route("/camera_map/alarm_cameras/<int:link_id>/delete", methods=["POST"])
@role_required(*_EDITORS)
def unlink_alarm_camera(link_id):
    if not cap.unlink_alarm_camera(link_id):
        return jsonify({"ok": False, "error": "link not found"}), 404
    write_log("ip_alarm", f"unlink alarm camera {link_id}", username=_user())
    return jsonify({"ok": True})


@ip_alarm_bp.route("/camera_map/alarm_cameras/<int:link_id>/region", methods=["POST"])
@role_required(*_EDITORS)
def set_alarm_camera_region(link_id):
    nvr_ip = cap.alarm_camera_link_nvr(link_id)
    if nvr_ip is None:
        return jsonify({"ok": False, "error": "link not found"}), 404
    if hides_nvr(session.get("role"), nvr_ip):
        return jsonify({"ok": False, "error": "camera not available"}), 403
    try:
        ok, normalized = cap.set_alarm_camera_region(link_id, _body().get("door_region"))
    except ValueError as exc:
        return jsonify({"ok": False, "error": str(exc)}), 400
    if not ok:
        return jsonify({"ok": False, "error": "link not found"}), 404
    write_log("ip_alarm", f"set region on alarm camera link {link_id}: {normalized or 'cleared'}", username=_user())
    return jsonify({"ok": True, "door_region": normalized})


@ip_alarm_bp.route("/camera_map/alarms/<int:zone_id>/evidence")
@role_required(*_VIEWERS)
def alarm_evidence(zone_id):
    return jsonify({
        "ok": True,
        "evidence": _filter_nvr(cap.list_alarm_evidence(zone_id, request.args.get("limit", 30))),
    })


@ip_alarm_bp.route("/camera_map/alarms/<int:zone_id>/link_door", methods=["POST"])
@role_required(*_EDITORS)
def link_zone_door(zone_id):
    f = _body()
    raw = f.get("door_id")
    door_id = None if raw in (None, "", 0, "0") else int(raw)
    if not svc.link_zone_door(zone_id, door_id, _user()):
        return jsonify({"ok": False, "error": "zone not found"}), 404
    write_log("ip_alarm", f"zone {zone_id} linked to door {door_id}", username=_user())
    return jsonify({"ok": True})


@ip_alarm_bp.route("/camera_map/alarms/<int:zone_id>/place", methods=["POST"])
@role_required(*_EDITORS)
def place_zone(zone_id):
    f = _body()
    try:
        map_id = int(f.get("map_id"))
    except (TypeError, ValueError):
        return jsonify({"ok": False, "error": "valid map_id is required"}), 400
    x, y = _float01(f.get("x")), _float01(f.get("y"))
    if x is None or y is None:
        return jsonify({"ok": False, "error": "x and y must be between 0 and 1"}), 400
    if not svc.place_zone(zone_id, map_id, x, y, _user()):
        return jsonify({"ok": False, "error": "zone not found"}), 404
    write_log("ip_alarm", f"place zone {zone_id} on map {map_id}", username=_user())
    return jsonify({"ok": True})


@ip_alarm_bp.route("/camera_map/alarms/<int:zone_id>/unplace", methods=["POST"])
@role_required(*_DELETERS)
def unplace_zone(zone_id):
    if not svc.unplace_zone(zone_id, _user()):
        return jsonify({"ok": False, "error": "zone not found"}), 404
    write_log("ip_alarm", f"unplace zone {zone_id}", username=_user())
    return jsonify({"ok": True})


@ip_alarm_bp.route("/camera_map/alarms/<int:zone_id>/ack", methods=["POST"])
@role_required(*_VIEWERS)
def ack_zone(zone_id):
    if not svc.acknowledge_zone(zone_id, _user()):
        return jsonify({"ok": False, "error": "zone not found"}), 404
    write_log("ip_alarm", f"acknowledge zone {zone_id}", username=_user())
    return jsonify({"ok": True, **svc.alarm_state_snapshot()})


@ip_alarm_bp.route("/camera_map/alarms/<int:zone_id>/events")
@role_required(*_VIEWERS)
def zone_events(zone_id):
    return jsonify({"ok": True, "events": svc.list_zone_events(zone_id, limit=30)})


@ip_alarm_bp.route("/camera_map/alarms/<int:zone_id>/simulate", methods=["POST"])
@role_required("admin")
def simulate_zone_alarm(zone_id):
    f = _body()
    raw = f.get("active", True)
    active = str(raw).lower() not in ("0", "false", "no", "off")
    if not svc.simulate_alarm(zone_id, active, _user()):
        return jsonify({"ok": False, "error": "zone not found"}), 404
    write_log("ip_alarm", f"simulate alarm zone {zone_id} active={active}", username=_user())
    return jsonify({"ok": True, **svc.alarm_state_snapshot()})


@ip_alarm_bp.route("/camera_map/alarms/sync", methods=["POST"])
@role_required(*_EDITORS)
def sync_alarm_catalog():
    try:
        res = poller.sync_catalog_from_smb()
    except Exception as exc:  # noqa: BLE001
        return jsonify({"ok": False, "error": str(exc)}), 502
    if not res.get("ok"):
        return jsonify(res), 400
    write_log("ip_alarm", f"manual catalog sync: {res['panels']} panels, {res['zones']} zones", username=_user())
    return jsonify(res)
