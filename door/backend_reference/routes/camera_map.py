"""
routes/camera_map.py
Camera Map: upload a floor plan per area, pin each camera where it hangs and
aim its view cone; the pins are coloured by the camera's live status. Thin
blueprint — SQL lives in services/camera_map_service.py.

Viewing is one capability (camera_map.view) and changing plans or pins another
(camera_map.edit), so the permissions page can open the map to a role without
letting it move cameras. Searches are POSTed: a camera name or serial is not
something to leave in a URL.
"""
from flask import Blueprint, Response, abort, jsonify, render_template, request, session
from flask_babel import gettext as _

from services import camera_map_region_service as regions
from services import camera_map_service as svc
from services import ip_alarm_service as alarm_svc
from services import security_map_service as dsvc
from services.camera_map_geometry import clean_geom
from utils.logger import write_log
from utils.logging_utils import get_logger
from utils.role_utils import can_access, role_required

camera_map_bp = Blueprint("camera_map", __name__)
log = get_logger("camera_map")

# "mapper" is the role for people outside IT who draw the layout for us; it may
# do everything here except delete a whole plan (and its pins) in one click.
_EDITORS = ("admin", "operator", "mapper", "security")
_VIEWERS = ("admin", "operator", "mapper", "security")
# "security" may view and edit but never delete (see delete_marker/delete_region
# and security_map.remove_door, which use _DELETERS instead of _EDITORS).
_DELETERS = ("admin", "operator", "mapper")
_PLAN_DELETERS = ("admin", "operator")

# A plan opened directly (not through <img>) must not run anything an SVG might
# carry; uploads with script are already refused, this is the second fence.
_SVG_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox"


def _user():
    return session.get("username") or ""


def _int(value, default=None):
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _float(value):
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _error(message, status=400):
    return jsonify({"ok": False, "error": message}), status


def _stale():
    """Someone replaced or turned the plan while this page still showed the old
    picture; the page reloads it and the person redoes the step."""
    return jsonify({"ok": False, "stale": True,
                    "error": _("Someone else just turned or replaced this plan. It has been "
                               "reloaded; please do that step again.")}), 409


@camera_map_bp.route("/camera_map")
@role_required(*_VIEWERS)
def index():
    return render_template("camera_map.html",
                           maps=svc.list_maps(),
                           can_edit=can_access("camera_map.place_marker"),
                           can_delete=can_access("camera_map.delete_marker"),
                           can_delete_plan=can_access("camera_map.delete_map"),
                           can_open_cameras=can_access("cameras.index"),
                           is_admin=(session.get("role") == "admin"),
                           max_mb=svc.MAX_IMAGE_BYTES // (1024 * 1024))


@camera_map_bp.route("/camera_map/maps.json")
@role_required(*_VIEWERS)
def maps():
    return jsonify({"ok": True, "maps": svc.list_maps()})


@camera_map_bp.route("/camera_map/<int:map_id>/image")
@role_required(*_VIEWERS)
def image(map_id):
    return image_response(map_id)


def image_response(map_id):
    """The plan's picture with its ETag; shared with the Wistron View API."""
    version = svc.map_version(map_id)
    if version is None:
        abort(404)
    # The page asks for ?v=<version>, so a replaced plan is a new URL; the ETag
    # lets a plain reload revalidate without pulling megabytes again.
    etag = f'"map{map_id}-{version}"'
    headers = {"ETag": etag, "Cache-Control": "private, no-cache",
               "X-Content-Type-Options": "nosniff"}
    if request.headers.get("If-None-Match") == etag:
        return Response(status=304, headers=headers)
    data, mime = svc.map_image(map_id)
    if data is None:
        abort(404)
    if mime == "image/svg+xml":
        headers["Content-Security-Policy"] = _SVG_CSP
    return Response(data, mimetype=mime, headers=headers)


@camera_map_bp.route("/camera_map/<int:map_id>/state", methods=["POST"])
@role_required(*_VIEWERS)
def state(map_id):
    """Polled every few seconds: what changed (svc.change_state) and who else is
    here right now. POST because each call also records this tab's presence."""
    body = request.get_json(silent=True) or {}
    tab = str(body.get("tab") or "")[:32]
    people = svc.touch_presence(tab, _user(), map_id, body.get("editing")) if tab else []
    return jsonify({
        "ok": True,
        "people": people,
        **svc.change_state(map_id),
        **alarm_svc.alarm_state_snapshot(),
    })


@camera_map_bp.route("/camera_map/<int:map_id>/markers")
@role_required(*_VIEWERS)
def markers(map_id):
    return jsonify({"ok": True, "markers": svc.map_markers(map_id)})


@camera_map_bp.route("/camera_map/search", methods=["POST"])
@role_required(*_VIEWERS)
def search():
    """Two searches behind one route: `locate` finds pinned cameras on any plan
    (the search box), `place` lists cameras to drag onto the plan (edit panel)."""
    body = request.get_json(silent=True) or {}
    q = str(body.get("q") or "")[:100]
    if body.get("mode") == "place":
        if not can_access("camera_map.place_marker"):
            abort(403)
        rows = svc.search_cameras(q, nvr=str(body.get("nvr") or "")[:45],
                                  unplaced_only=bool(body.get("unplaced")))
    else:
        rows = svc.locate_markers(q)
        doors = dsvc.search_doors(q)
        return jsonify({"ok": True, "rows": rows, "doors": doors})
    return jsonify({"ok": True, "rows": rows})


def _read_plan_upload():
    """(bytes, mime, width, height, file name) from the upload form, or raises
    ValueError with a message for the person uploading."""
    f = request.files.get("file")
    if not f:
        raise ValueError(_("Choose a plan file."))
    data = f.read(svc.MAX_IMAGE_BYTES + 1)
    if len(data) > svc.MAX_IMAGE_BYTES:
        raise ValueError(_("The plan is larger than %(mb)s MB.", mb=svc.MAX_IMAGE_BYTES // (1024 * 1024)))
    mime = svc.sniff_image(data)
    if not mime:
        raise ValueError(_("This file is not a picture the map can show."))
    width = _int(request.form.get("width"))
    height = _int(request.form.get("height"))
    if not (width and height and 0 < width <= 100000 and 0 < height <= 100000):
        raise ValueError(_("The plan's size could not be read. Try another file."))
    return data, mime, width, height, (request.form.get("file_name") or f.filename or "")[:255]


def _plan_fields():
    name = (request.form.get("name") or "").strip()[:120]
    if not name:
        raise ValueError(_("Give the plan a name."))
    building = (request.form.get("building") or "").strip()[:64]
    return name, building, _int(request.form.get("sort_order"), 0)


@camera_map_bp.route("/camera_map/maps", methods=["POST"])
@role_required(*_EDITORS)
def add_map():
    try:
        name, building, sort_order = _plan_fields()
        data, mime, width, height, file_name = _read_plan_upload()
    except ValueError as exc:
        return _error(str(exc))
    map_id = svc.create_map(name, building, sort_order, data, mime, width, height, file_name, _user())
    write_log("CAMERA_MAP_ADD", f"plan #{map_id} '{name}' ({building or '-'}), {file_name}, "
                                f"{width}x{height}, {len(data) // 1024} KB")
    return jsonify({"ok": True, "id": map_id})


@camera_map_bp.route("/camera_map/maps/<int:map_id>", methods=["POST"])
@role_required(*_EDITORS)
def edit_map(map_id):
    try:
        name, building, sort_order = _plan_fields()
        upload = _read_plan_upload() if request.files.get("file") else None
    except ValueError as exc:
        return _error(str(exc))
    if upload:
        data, mime, width, height, file_name = upload
        # Set only when the new picture is the current one turned in the browser.
        turn_pins = _int(request.form.get("turn_pins"), 0)
        try:
            found = svc.update_map(map_id, name, building, sort_order, _user(), data, mime,
                                   width, height, file_name, turn_pins=turn_pins,
                                   image_rev=_int(request.form.get("image_rev")))
        except svc.StalePlan:
            return _stale()
    else:
        found = svc.update_map(map_id, name, building, sort_order, _user())
    if not found:
        return _error(_("That plan no longer exists."), 404)
    write_log("CAMERA_MAP_EDIT", f"plan #{map_id} '{name}' ({building or '-'})"
                                 + (f", new picture {upload[4]}" if upload else "")
                                 + (f", turned {request.form.get('turn_pins')}°"
                                    if upload and request.form.get("turn_pins") else ""))
    return jsonify({"ok": True})


@camera_map_bp.route("/camera_map/maps/<int:map_id>/delete", methods=["POST"])
@role_required(*_PLAN_DELETERS)
def delete_map(map_id):
    gone = svc.delete_map(map_id)
    if not gone:
        return _error(_("That plan no longer exists."), 404)
    write_log("CAMERA_MAP_DELETE", f"plan #{map_id} '{gone[0]}' with {gone[1]} pins")
    return jsonify({"ok": True})


@camera_map_bp.route("/camera_map/markers", methods=["POST"])
@role_required(*_EDITORS)
def place_marker():
    body = request.get_json(silent=True) or {}
    map_id = _int(body.get("map_id"))
    key = str(body.get("camera_key") or "")[:200]
    x, y = _float(body.get("x")), _float(body.get("y"))
    if not (map_id and key and x is not None and y is not None):
        return _error(_("Incomplete request."))
    try:
        marker_id = svc.place_marker(map_id, key, x, y, _user(), image_rev=_int(body.get("rev")))
    except svc.StalePlan:
        return _stale()
    if not marker_id:
        return _error(_("That camera or plan no longer exists."), 404)
    write_log("CAMERA_MAP_PIN", f"pin #{marker_id} camera {key} on plan #{map_id}")
    return jsonify({"ok": True, "id": marker_id})


@camera_map_bp.route("/camera_map/markers/<int:marker_id>", methods=["POST"])
@role_required(*_EDITORS)
def edit_marker(marker_id):
    """Move or re-aim a pin. Not written to the activity log: a drag or a turn of
    the cone fires this many times, and the pin itself records who touched it last."""
    body = request.get_json(silent=True) or {}
    fields = {k: _float(body.get(k)) for k in ("x", "y", "direction", "fov", "view_range")
              if body.get(k) is not None}
    if any(v is None for v in fields.values()):
        return _error(_("Incomplete request."))
    if body.get("label") is not None:
        fields["label"] = _label(body)
    try:
        found = svc.update_marker(marker_id, _user(), image_rev=_int(body.get("rev")), **fields)
    except svc.StalePlan:
        return _stale()
    if not found:
        return _error(_("That pin no longer exists."), 404)
    return jsonify({"ok": True})


def _label(body):
    return " ".join(str(body.get("label") or "").split())[:svc.LABEL_MAX]


@camera_map_bp.route("/camera_map/planned", methods=["POST"])
@role_required(*_EDITORS)
def add_planned():
    """A planned position: where a camera will hang, drawn before it exists."""
    body = request.get_json(silent=True) or {}
    map_id = _int(body.get("map_id"))
    label = _label(body)
    x, y = _float(body.get("x")), _float(body.get("y"))
    if not (map_id and x is not None and y is not None):
        return _error(_("Incomplete request."))
    if not label:
        return _error(_("Give the planned position a name."))
    try:
        marker_id = svc.add_planned(map_id, label, x, y, _user(), image_rev=_int(body.get("rev")))
    except svc.StalePlan:
        return _stale()
    if not marker_id:
        return _error(_("That plan no longer exists."), 404)
    write_log("CAMERA_MAP_PLAN_PIN", f"planned pin #{marker_id} '{label}' on plan #{map_id}")
    return jsonify({"ok": True, "id": marker_id})


@camera_map_bp.route("/camera_map/markers/<int:marker_id>/assign", methods=["POST"])
@role_required(*_EDITORS)
def assign_camera(marker_id):
    """Put the real camera on a planned position once it is installed."""
    body = request.get_json(silent=True) or {}
    key = str(body.get("camera_key") or "")[:200]
    if not key:
        return _error(_("Incomplete request."))
    try:
        status, left_map = svc.assign_camera(marker_id, key, _user(), image_rev=_int(body.get("rev")))
    except svc.StalePlan:
        return _stale()
    if status == "gone":
        return _error(_("That pin no longer exists."), 404)
    if status == "taken":
        return _error(_("Someone already put a camera on this position."), 409)
    if status == "unknown":
        return _error(_("That camera or plan no longer exists."), 404)
    write_log("CAMERA_MAP_ASSIGN", f"pin #{marker_id} <- camera {key}"
                                   + (f" (moved from plan #{left_map})" if left_map else ""))
    return jsonify({"ok": True})


@camera_map_bp.route("/camera_map/markers/<int:marker_id>/unassign", methods=["POST"])
@role_required(*_EDITORS)
def unassign_camera(marker_id):
    body = request.get_json(silent=True) or {}
    try:
        label = svc.unassign_camera(marker_id, _user(), image_rev=_int(body.get("rev")))
    except svc.StalePlan:
        return _stale()
    if label is None:
        return _error(_("That pin no longer exists."), 404)
    write_log("CAMERA_MAP_UNASSIGN", f"pin #{marker_id} back to planned '{label}'")
    return jsonify({"ok": True})


@camera_map_bp.route("/camera_map/markers/<int:marker_id>/delete", methods=["POST"])
@role_required(*_DELETERS)
def delete_marker(marker_id):
    gone = svc.delete_marker(marker_id)
    if not gone:
        return _error(_("That pin no longer exists."), 404)
    write_log("CAMERA_MAP_UNPIN", f"pin #{marker_id} {gone[0] or ''} {gone[1] or ''}".strip())
    return jsonify({"ok": True})


# Regions ("vung"): painted areas in layers, for map editors only
# Not open to plain viewers even though they may see the plan: the regions carry
# notes and counts meant for the people who maintain the map.

def _editor_only():
    if not can_access("camera_map.place_marker"):
        abort(403)


def _region_fields(body, partial):
    """Validated region fields from a request body. Raises ValueError with a
    message for the person; `partial` allows a body that carries only some."""
    fields = {}
    if "geom" in body or not partial:
        geom = clean_geom(body.get("kind"), body.get("geom"))
        if geom is None:
            raise ValueError(_("The drawing is not usable — draw it again."))
        fields.update(kind=body.get("kind"), geom=geom)
    if "layer_id" in body or not partial:
        if not _int(body.get("layer_id")):
            raise ValueError(_("Pick a layer."))
        fields["layer_id"] = _int(body.get("layer_id"))
    if "name" in body:
        fields["name"] = " ".join(str(body.get("name") or "").split())[:120]
    if "note" in body:
        fields["note"] = str(body.get("note") or "").strip()[:2000]
    if "color" in body:
        color = body.get("color")
        if color and not regions.valid_color(str(color)):
            raise ValueError(_("A region colour looks like #1f77b4."))
        fields["color"] = color or None
    return fields


@camera_map_bp.route("/camera_map/<int:map_id>/regions")
@role_required(*_EDITORS)
def list_regions(map_id):
    _editor_only()
    return jsonify({"ok": True, "layers": regions.list_layers(), "regions": regions.list_regions(map_id)})


@camera_map_bp.route("/camera_map/<int:map_id>/regions/add", methods=["POST"])
@role_required(*_EDITORS)
def add_region(map_id):
    _editor_only()
    body = request.get_json(silent=True) or {}
    try:
        f = _region_fields(body, partial=False)
    except ValueError as exc:
        return _error(str(exc))
    try:
        region_id = regions.create_region(map_id, f["layer_id"], f["kind"], f["geom"], f.get("name", ""),
                                          f.get("note", ""), f.get("color"), _user(),
                                          image_rev=_int(body.get("rev")))
    except svc.StalePlan:
        return _stale()
    if not region_id:
        return _error(_("That plan or layer no longer exists."), 404)
    write_log("CAMERA_MAP_REGION_ADD", f"region #{region_id} {f['kind']} '{f.get('name', '')}' on plan #{map_id}")
    return jsonify({"ok": True, "id": region_id, "region": (regions.list_regions(map_id, region_id) or [None])[0]})


@camera_map_bp.route("/camera_map/regions/<int:region_id>", methods=["POST"])
@role_required(*_EDITORS)
def edit_region(region_id):
    """Not logged per call: a drag of a vertex saves many times."""
    _editor_only()
    body = request.get_json(silent=True) or {}
    try:
        fields = _region_fields(body, partial=True)
        map_id = regions.update_region(region_id, _user(), image_rev=_int(body.get("rev")), **fields) if fields else None
    except ValueError as exc:
        return _error(str(exc))
    except svc.StalePlan:
        return _stale()
    if not fields:
        return _error(_("Incomplete request."))
    if not map_id:
        return _error(_("That region no longer exists."), 404)
    return jsonify({"ok": True, "region": (regions.list_regions(map_id, region_id) or [None])[0]})


@camera_map_bp.route("/camera_map/regions/<int:region_id>/delete", methods=["POST"])
@role_required(*_DELETERS)
def delete_region(region_id):
    _editor_only()
    body = request.get_json(silent=True) or {}
    try:
        gone = regions.delete_region(region_id, image_rev=_int(body.get("rev")))
    except svc.StalePlan:
        return _stale()
    if not gone:
        return _error(_("That region no longer exists."), 404)
    write_log("CAMERA_MAP_REGION_DELETE", f"region #{region_id} '{gone[1]}' on plan #{gone[0]}")
    return jsonify({"ok": True})


@camera_map_bp.route("/camera_map/layers", methods=["POST"])
@role_required(*_EDITORS)
def save_layer():
    _editor_only()
    body = request.get_json(silent=True) or {}
    name = " ".join(str(body.get("name") or "").split())[:60]
    color = str(body.get("color") or "")
    opacity = _float(body.get("opacity"))
    if not name or not regions.valid_color(color) or opacity is None:
        return _error(_("A layer needs a name and a colour."))
    try:
        layer_id = regions.save_layer(_int(body.get("id")), name, color, min(1.0, max(0.0, opacity)),
                                      bool(body.get("visible_default", True)), _user())
    except Exception:
        return _error(_("A layer with that name already exists."))
    if not layer_id:
        return _error(_("That layer no longer exists."), 404)
    write_log("CAMERA_MAP_LAYER", f"layer #{layer_id} '{name}' {color}")
    return jsonify({"ok": True, "id": layer_id, "layers": regions.list_layers()})


@camera_map_bp.route("/camera_map/layers/<int:layer_id>/delete", methods=["POST"])
@role_required(*_DELETERS)
def delete_layer(layer_id):
    _editor_only()
    if not regions.delete_layer(layer_id):
        return _error(_("This layer still holds regions (or is gone); move or delete those first."), 409)
    write_log("CAMERA_MAP_LAYER_DELETE", f"layer #{layer_id}")
    return jsonify({"ok": True, "layers": regions.list_layers()})
