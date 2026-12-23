# Node.js Camera Layout – Door Management

This module extends the existing Node.js Camera Layout. It does **not** create a second floor-plan table: camera and magnetic-door markers use the same `itsec_camera_map` plans.

## Deploy

1. Apply `door/db/migrations/itsec_camera_map_door_marker.sql` to the PostgreSQL database used by WVN Security Monitor. The application account needs normal DML permissions on the marker table; a DBA should run the migration if the app account cannot create tables.
2. Set a stable random `AUTH_SECRET` environment variable (at least 32 random bytes). Do not rely on the generated fallback in production, because tokens become invalid after a restart.
3. Install a PDF renderer on the Node host. Preferred: install PyMuPDF for the Python executable configured by `PYTHON_BIN` (default `python`): `python -m pip install pymupdf`. Alternative: install Poppler `pdftoppm` and set `PDF_CONVERTER=pdftoppm`. The API accepts PDF files up to 50 MB and renders the selected first page to PNG.
4. Restart the existing Node.js service. No Flask service is required for this module.

## Permissions

Read endpoints are available under the existing dashboard access policy. Upload, rename, delete, create, move, edit, and delete door markers require an HMAC token issued only after the existing LDAP login and the existing `itsec_itcontactlist.emptype IN ('admin','user_admin')` authorization check. The browser sends the token in `X-Auth-Token`.

## Door status mapping

By default, `door_ref` is matched to `itsec_magnetdoor_offline.ipaddress`. The API returns door name, IP, status, offline duration, offline time, last update, and note. If the database uses another source, set `config.queries.door_status` to a read-only query returning `ref, name, ipaddress, status, offlineminute, offlinetime, updatedate`.

## API

- `GET /api/doorlayout/:mapId/markers` – read door markers and status.
- `POST /api/doorlayout/:mapId/markers` – create a marker.
- `PUT /api/doorlayout/markers/:markerId` – update mapping, note, or position.
- `DELETE /api/doorlayout/markers/:markerId` – delete a marker.
- `POST /api/doorlayout/upload` – upload a PDF as a new shared floor plan.

Coordinates are normalized fractions (0..1), so door pins stay aligned when the floor plan is re-rendered. The existing camera layer, camera search, camera status, pan/zoom, and camera PDF export remain in `public/js/layout.js`.

## Integration boundary

This Node module currently maps the magnetic-door status source available to the dashboard (`itsec_magnetdoor_offline`). It does not yet claim to synchronize the full Honeywell WIN-PAK controller/reader/cardholder/event database. That requires the approved SQL Server/Access connection details and the actual WIN-PAK table/view schema; those systems should be connected through a separate read-only adapter rather than changing the camera layout APIs.
