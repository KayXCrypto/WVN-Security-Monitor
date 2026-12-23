"""
services/camera_map_geometry.py
Pure geometry for Camera Map regions (no DB): validating what the page sends and
deciding which pins fall inside a region.

Coordinates are fractions of the plan (0..1). Lengths (circle radius, brush
width) are fractions of the plan WIDTH, so distances are measured in plan pixels
(x*w, y*h): a circle stays a circle on a plan that is not square.
"""
import math

KINDS = ("polygon", "rect", "circle", "stroke")
MAX_POINTS = 4000
# A pin exactly on the outline counts as inside; this absorbs float rounding.
_EPS = 1e-9


def _frac(v):
    return round(min(1.0, max(0.0, float(v))), 5)


def _point(p):
    return [_frac(p[0]), _frac(p[1])]


def clean_geom(kind, geom):
    """The geometry reduced to what is stored, or None when it is unusable."""
    if kind not in KINDS or not isinstance(geom, dict):
        return None
    try:
        if kind == "circle":
            r = float(geom.get("r"))
            if not 0 < r <= 1:
                return None
            return {"center": _point(geom.get("center")), "r": round(r, 5)}
        pts = [_point(p) for p in (geom.get("points") or [])[:MAX_POINTS]]
        if kind == "rect":
            if len(pts) < 2:
                return None
            xs, ys = [p[0] for p in pts], [p[1] for p in pts]
            x1, x2, y1, y2 = min(xs), max(xs), min(ys), max(ys)
            if x1 == x2 or y1 == y2:
                return None
            return {"points": [[x1, y1], [x2, y1], [x2, y2], [x1, y2]]}
        if kind == "stroke":
            width = float(geom.get("width"))
            if len(pts) < 2 or not 0 < width <= 0.2:
                return None
            return {"points": pts, "width": round(width, 5)}
        return {"points": pts} if len(pts) >= 3 else None
    except (TypeError, ValueError, IndexError):
        return None


def _in_polygon(px, py, pts):
    """Ray casting; a point on an edge counts as inside (concave shapes fine)."""
    inside = False
    n = len(pts)
    for i in range(n):
        x1, y1 = pts[i]
        x2, y2 = pts[(i + 1) % n]
        if _seg_dist(px, py, x1, y1, x2, y2) <= _EPS:
            return True
        if (y1 > py) != (y2 > py) and px < (x2 - x1) * (py - y1) / (y2 - y1) + x1:
            inside = not inside
    return inside


def _seg_dist(px, py, x1, y1, x2, y2):
    dx, dy = x2 - x1, y2 - y1
    length2 = dx * dx + dy * dy
    t = 0.0 if length2 == 0 else max(0.0, min(1.0, ((px - x1) * dx + (py - y1) * dy) / length2))
    return math.hypot(px - (x1 + t * dx), py - (y1 + t * dy))


def contains(kind, geom, x, y, w, h):
    """Whether the point (x, y) (fractions) lies in the region on a w x h plan."""
    px, py = x * w, y * h
    if kind == "circle":
        cx, cy = geom["center"]
        return math.hypot(px - cx * w, py - cy * h) <= geom["r"] * w + _EPS
    pts = [(p[0] * w, p[1] * h) for p in geom["points"]]
    if kind == "rect":
        xs, ys = [p[0] for p in pts], [p[1] for p in pts]
        return min(xs) - _EPS <= px <= max(xs) + _EPS and min(ys) - _EPS <= py <= max(ys) + _EPS
    if kind == "stroke":
        half = geom["width"] * w / 2 + _EPS
        return any(_seg_dist(px, py, *pts[i], *pts[i + 1]) <= half for i in range(len(pts) - 1))
    return len(pts) >= 3 and _in_polygon(px, py, pts)


def count_cameras(kind, geom, markers, w, h):
    """{total, online, offline, planned, cameras} for the pins inside a region.
    `total` counts real cameras; planned positions are counted apart; `offline`
    is every real camera that is not online (offline, unknown, not on an NVR)."""
    inside = [m for m in markers if contains(kind, geom, m["x"], m["y"], w, h)]
    real = [m for m in inside if not m.get("planned")]
    online = sum(1 for m in real if m.get("status") == "online")
    return {
        "total": len(real), "online": online, "offline": len(real) - online,
        "planned": len(inside) - len(real),
        "cameras": [{"marker_id": m["id"], "name": m.get("name") or "", "ip": m.get("ip") or "",
                     "status": m.get("status") or "", "channels": m.get("channels") or ""}
                    for m in inside],
    }
