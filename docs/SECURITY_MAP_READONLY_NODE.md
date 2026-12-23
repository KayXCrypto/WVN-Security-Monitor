# Node.js Camera Layout — Security Map read-only layer

This integration replaces the legacy magnetic-door marker implementation. It reads the new `door/` handover model and overlays its access-control doors and Honeywell IP Alarm II zones on the existing Node.js Camera Layout.

## Design

- The existing `/api/layout` API, camera marker rendering, search, status, zoom/pan, floor-plan picker and PDF export are preserved.
- Door and alarm data are read from the source PostgreSQL database `network_monitor` using the SELECT-only `otkanban` account.
- The Node dashboard does not write to Security Map tables and does not run a second Honeywell poller.
- The existing Network Monitor Honeywell poller continues reading IP Alarm II logs and updating `ip_alarm_panels`, `ip_alarm_zones` and `ip_alarm_events`.
- Door locations come from `security_door`; alarm locations/state come from `ip_alarm_zones`. A zone linked to a door is merged into that door pin when both are on the same floor plan.

## Environment

Configure the Node service environment (do not put passwords in `config.json`, source code or Git):

```ini
SECURITY_MAP_DB_HOST=10.69.22.130
SECURITY_MAP_DB_PORT=5432
SECURITY_MAP_DB_NAME=network_monitor
SECURITY_MAP_DB_USER=otkanban
SECURITY_MAP_DB_PASSWORD=<secret from your credential vault>
SECURITY_MAP_DB_SSL=false
```

The Security Map layer remains disabled if `SECURITY_MAP_DB_PASSWORD` is not set; the Camera Layout continues to work normally. Restart the Node service after setting the environment variables.

## Read-only API

- `GET /api/security-map/health` — test the separate read-only database connection.
- `GET /api/security-map/state` — global active alarms, alarm fingerprint and low-battery panels.
- `GET /api/security-map/:mapId/doors` — door pins on the selected plan.
- `GET /api/security-map/:mapId/alarms` — alarm zones on the selected plan, including zones merged into doors.
- `GET /api/security-map/alarms/:zoneId/events` — latest 30 Contact-ID / keypad events for a zone.

All endpoints are SELECT-only. No migration, upload, marker CRUD, SMB credentials or Honeywell file access is required on the dashboard host.

## Map identity

The existing Node Camera Layout reads floor-plan IDs from `itsec_camera_map`; the new Security Map data references `camera_map.id`. The adapter verifies the requested plan ID against its name/building in the source database. If the ID differs, it resolves by exact floor-plan name + building; ambiguous or missing matches are rejected rather than drawing pins on a guessed floor.

## Display behavior

- Door positions: blue rounded-square door pins.
- Standalone alarm zones: orange diamond pins.
- Alarm: red flashing pin with expanding radar ring; global HUD shows the active alarm and can jump to its floor.
- Trouble: dark-grey pin with yellow wrench / fault badge.
- Bypass: grey pin.
- A zone linked to a door is not drawn twice; the door pin receives the alarm state badge and changes to red while alarming.
- Low backup battery (`SYSTEM LOBAT` or the latest un-restored CID `302/309`) appears in the HUD.
- Active alarms are polled every 2.5 seconds. The browser siren loops until alarms clear or the operator mutes it; browser audio begins after a user gesture.

## Honeywell and data scope

This Node module is a viewer only. It intentionally does not duplicate the source poller or write/acknowledge alarms. The source system owns live state, event parsing, fault recovery and evidence capture. The map viewer reads positions, state, low-battery indicators and recent event history.

The first deployment validation should confirm that `otkanban` can connect from the Node host and can SELECT the tables listed in `door/db/grant_otkanban_readonly.sql`. The UI should then be checked on a floor with a linked door alarm, a standalone perimeter zone, a CHECK/FAULT trouble zone, a bypass zone and a low-battery panel.


## Optional data-copy scripts

The viewer does not execute `door/data/*.py`. If an operator runs those scripts manually, they must provide `DOOR_SOURCE_DB_*` and `DOOR_DEST_DB_*` variables through the credential vault. The scripts copy into the destination and include a delete-before-insert step; validate the destination and take a backup first. Credentials must never be committed to Git.
