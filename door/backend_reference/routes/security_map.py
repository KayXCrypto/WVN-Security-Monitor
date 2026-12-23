"""
routes/security_map.py
Security Map phase 1: door markers on a Camera Map floor plan + each door's
swipe history. Thin blueprint — SQL lives in services/security_map_service.py.
Mounted in the /camera_map URL space because a door is a layer on the same
plans; it reuses the Camera Map's view/edit roles so the permissions page needs
no new capability for phase 1.
"""
from flask import Blueprint, Response, jsonify, request, session
from flask_babel import gettext as _

from routes.camera_map import _DELETERS, _EDITORS, _VIEWERS
from services import security_capture_service as cap
from services import security_map_service as svc
from services.viewer_acl_service import hides_nvr, it_only_nvrs, sees_it_only
from utils.logger import write_log
from utils.role_utils import role_required

security_map_bp = Blueprint("security_map", __name__)


def _user():
    return session.get("username") or ""


def _filter_nvr(rows):
    """Drop rows on IT-only recorders for non-IT roles (the "security" role is one),
    so machine-room NVRs stay hidden — see memory mdf-cameras-it-only."""
    role = session.get("role")
    if sees_it_only(role):
        return rows
    hidden = it_only_nvrs()
    return [r for r in rows if not hides_nvr(role, r["nvr_ip"], hidden)]


def _body():
    # camera_map.js posts JSON (X-CSRFToken header); fall back to form for curl/tests.
    return request.get_json(silent=True) or request.form


def _float01(value):
    try:
        f = float(value)
    except (TypeError, ValueError):
        return None
    return f if 0.0 <= f <= 1.0 else None


def _error(message, status=400):
    return jsonify({"ok": False, "error": message}), status


@security_map_bp.route("/camera_map/<int:map_id>/doors")
@role_required(*_VIEWERS)
def list_doors(map_id):
    doors = svc.list_doors(map_id)
    for d in doors:
        d["cameras"] = _filter_nvr(d.get("cameras") or [])
    return jsonify({"ok": True, "doors": doors})


@security_map_bp.route("/camera_map/<int:map_id>/doors", methods=["POST"])
@role_required(*_EDITORS)
def add_door(map_id):
    f = _body()
    x, y = _float01(f.get("x")), _float01(f.get("y"))
    name = (f.get("name") or "").strip()
    source = (f.get("source") or "").strip()
    ext_ref = (f.get("ext_ref") or "").strip()
    if x is None or y is None:
        return _error("x and y must be fractions between 0 and 1")
    if not name or not ext_ref:
        return _error("name and ext_ref are required")
    if source not in svc.SOURCES:
        return _error("source must be one of: " + ", ".join(svc.SOURCES))
    door_id = svc.create_door(map_id, x, y, name, source, ext_ref,
                              (f.get("note") or "").strip() or None, _user())
    write_log("security_map", f"add door {door_id} on map {map_id} ({source}:{ext_ref})", username=_user())
    return jsonify({"ok": True, "id": door_id})


@security_map_bp.route("/camera_map/doors/<int:door_id>", methods=["POST"])
@role_required(*_EDITORS)
def edit_door(door_id):
    f = _body()
    fields = {}
    if f.get("x") is not None or f.get("y") is not None:
        x, y = _float01(f.get("x")), _float01(f.get("y"))
        if x is None or y is None:
            return _error("x and y must be fractions between 0 and 1")
        fields["x"], fields["y"] = x, y
    if (f.get("name") or "").strip():
        fields["name"] = f.get("name").strip()
    if (f.get("source") or "").strip():
        src = f.get("source").strip()
        if src not in svc.SOURCES:
            return _error("source must be one of: " + ", ".join(svc.SOURCES))
        fields["source"] = src
    if (f.get("ext_ref") or "").strip():
        fields["ext_ref"] = f.get("ext_ref").strip()
    if f.get("note") is not None:
        fields["note"] = (f.get("note") or "").strip() or None
    if not svc.update_door(door_id, _user(), **fields):
        return _error("door not found or nothing to update", 404)
    write_log("security_map", f"edit door {door_id}", username=_user())
    return jsonify({"ok": True})


@security_map_bp.route("/camera_map/doors/<int:door_id>/delete", methods=["POST"])
@role_required(*_DELETERS)
def remove_door(door_id):
    if not svc.delete_door(door_id):
        return _error("door not found", 404)
    write_log("security_map", f"delete door {door_id}", username=_user())
    return jsonify({"ok": True})


@security_map_bp.route("/camera_map/doors/<int:door_id>/history")
@role_required(*_VIEWERS)
def door_history(door_id):
    limit = request.args.get("limit", 50)
    events = svc.door_history(door_id, limit)
    if events is None:
        return _error("door not found", 404)
    return jsonify({"ok": True, "events": events})


@security_map_bp.route("/camera_map/door_readers")
@role_required(*_EDITORS)
def door_readers():
    source = (request.args.get("source") or "").strip()
    if source not in svc.SOURCES:
        return _error("source must be one of: " + ", ".join(svc.SOURCES))
    return jsonify({"ok": True, "readers": svc.available_readers(source)})


# phase 3: camera links + evidence
@security_map_bp.route("/camera_map/doors/<int:door_id>/cameras")
@role_required(*_VIEWERS)
def door_cameras(door_id):
    return jsonify({"ok": True, "cameras": _filter_nvr(cap.list_cameras(door_id)),
                    "capture_enabled": cap.capture_enabled(door_id)})


@security_map_bp.route("/camera_map/doors/<int:door_id>/cameras", methods=["POST"])
@role_required(*_EDITORS)
def link_door_camera(door_id):
    f = _body()
    nvr_ip = (f.get("nvr_ip") or "").strip()
    channel = f.get("channel_id")
    if not nvr_ip or channel is None or str(channel).strip() == "":
        return _error("nvr_ip and channel_id are required")
    try:
        channel = int(channel)
    except (TypeError, ValueError):
        return _error("channel_id must be an integer")
    if hides_nvr(session.get("role"), nvr_ip):
        return _error("camera not available", 403)
    link_id = cap.link_camera(door_id, nvr_ip, channel,
                              (f.get("camera_name") or "").strip() or None,
                              (f.get("camera_ip") or "").strip() or None, _user())
    write_log("security_map", f"link camera {nvr_ip} CH{channel} to door {door_id}", username=_user())
    return jsonify({"ok": True, "id": link_id})


@security_map_bp.route("/camera_map/door_cameras/<int:link_id>/delete", methods=["POST"])
@role_required(*_EDITORS)
def unlink_door_camera(link_id):
    if not cap.unlink_camera(link_id):
        return _error("link not found", 404)
    write_log("security_map", f"unlink camera {link_id}", username=_user())
    return jsonify({"ok": True})


@security_map_bp.route("/camera_map/door_cameras/<int:link_id>/region", methods=["POST"])
@role_required(*_EDITORS)
def set_door_camera_region(link_id):
    nvr_ip = cap.camera_link_nvr(link_id)
    if nvr_ip is None:
        return _error("link not found", 404)
    if hides_nvr(session.get("role"), nvr_ip):
        return _error("camera not available", 403)
    raw = _body().get("door_region")
    try:
        ok, normalized = cap.set_door_region(link_id, raw)
    except ValueError as exc:
        return _error(str(exc), 400)
    if not ok:
        return _error("link not found", 404)
    write_log("security_map", f"set door region on link {link_id}: {normalized or 'cleared'}", username=_user())
    return jsonify({"ok": True, "door_region": normalized})


@security_map_bp.route("/camera_map/doors/<int:door_id>/capture", methods=["POST"])
@role_required(*_EDITORS)
def door_capture(door_id):
    enabled = bool(_body().get("enabled"))
    try:
        ok = cap.set_capture(door_id, enabled, _user())
    except cap.NoLinkedCameraError:
        return _error(_("Link at least one camera to this door before enabling guard mode."), 400)
    if not ok:
        return _error("door not found", 404)
    write_log("security_map", f"evidence capture {'on' if enabled else 'off'} for door {door_id}", username=_user())
    return jsonify({"ok": True, "capture_enabled": enabled})


@security_map_bp.route("/camera_map/doors/<int:door_id>/evidence")
@role_required(*_VIEWERS)
def door_evidence(door_id):
    return jsonify({"ok": True,
                    "evidence": _filter_nvr(cap.list_evidence(door_id, request.args.get("limit", 30)))})


@security_map_bp.route("/camera_map/evidence/<int:evidence_id>/image")
@role_required(*_VIEWERS)
def evidence_image(evidence_id):
    blob, nvr_ip = cap.evidence_image(evidence_id)
    if blob is None or hides_nvr(session.get("role"), nvr_ip):
        return _error("image not found", 404)
    return Response(blob, mimetype="image/jpeg",
                    headers={"Cache-Control": "private, max-age=86400",
                             "X-Content-Type-Options": "nosniff"})


@security_map_bp.route("/camera_map/camera_channels")
@role_required(*_EDITORS)
def camera_channels():
    map_id = request.args.get("map_id", type=int)
    return jsonify({"ok": True, "cameras": _filter_nvr(cap.search_camera_channels(
        request.args.get("q", ""), request.args.get("limit", 50), map_id=map_id))})
