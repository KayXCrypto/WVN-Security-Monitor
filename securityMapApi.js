// securityMapApi.js — read-only adapter for the new door/alarms folder.
// Source: PostgreSQL network_monitor, user otkanban (SELECT-only).
// No legacy magnetic-door marker table, no writes, no Honeywell SMB poller here.
import express from 'express';

const routerFor = (pool, logger = console) => {
  const r = express.Router();
  const safe = (fn) => async (req, res) => {
    if (!pool) return res.status(503).json({ ok: false, error: 'Security Map datasource is not configured' });
    try { await fn(req, res); }
    catch (e) {
      // Keep the error handler safe even if a driver rejects without an Error object
      // or the injected application logger is incomplete.
      const detail = e && (e.stack || e.message)
        ? String(e.stack || e.message)
        : String(e);
      try {
        if (typeof logger?.error === 'function') logger.error('[security-map] ' + detail);
        else console.error('[security-map] ' + detail);
      } catch (logError) {
        console.error('[security-map] logging failed:', logError?.message || logError);
        console.error('[security-map] original error:', detail);
      }
      if (!res.headersSent) {
        res.status(503).json({ ok: false, error: 'Security Map datasource unavailable' });
      }
    }
  };
  const id = (v) => {
    const n = Number(v);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  };
  const fmt = (v) => v instanceof Date ? v.toISOString() : v;

  async function resolveMapId(req, res) {
    const requested = id(req.params.mapId);
    if (!requested) {
      res.status(400).json({ ok: false, error: 'Invalid map id' });
      return null;
    }
    const name = String(req.query.name || '').trim();
    const building = String(req.query.building || '').trim();
    if (!name) return requested;

    const byId = await pool.query(
      "SELECT id, name, COALESCE(building, '') AS building FROM camera_map WHERE id = $1",
      [requested]
    );
    const exact = byId.rows[0];
    if (exact &&
        String(exact.name || '').toLowerCase() === name.toLowerCase() &&
        String(exact.building || '').toLowerCase() === building.toLowerCase()) {
      return Number(exact.id);
    }

    const matches = await pool.query(
      building
        ? `SELECT id FROM camera_map
           WHERE LOWER(name) = LOWER($1)
             AND LOWER(COALESCE(building, '')) = LOWER($2)
           ORDER BY id LIMIT 2`
        : `SELECT id FROM camera_map
           WHERE LOWER(name) = LOWER($1)
           ORDER BY id LIMIT 2`,
      building ? [name, building] : [name]
    );
    if (matches.rows.length === 1) return Number(matches.rows[0].id);
    res.status(matches.rows.length ? 409 : 404).json({
      ok: false,
      error: matches.rows.length
        ? 'Floor plan name/building is ambiguous in Security Map'
        : 'Floor plan not found in Security Map'
    });
    return null;
  }

  async function lowBatteryPanels() {
    const q = await pool.query(`
      SELECT panel_mac, name, panel_ip, online, last_seen, last_keypad
      FROM ip_alarm_panels
      WHERE COALESCE(last_keypad, '') ILIKE '%LOBAT%'
      UNION
      SELECT p.panel_mac, p.name, p.panel_ip, p.online, p.last_seen, p.last_keypad
      FROM ip_alarm_panels p
      JOIN (
        SELECT DISTINCT ON (panel_mac) panel_mac, qualifier
        FROM ip_alarm_events
        WHERE cid_code IN ('302', '309')
        ORDER BY panel_mac, occurred_at DESC, id DESC
      ) e ON e.panel_mac = p.panel_mac
      WHERE e.qualifier = 1
      ORDER BY name
    `);
    return q.rows.map((x) => ({ ...x, last_seen: fmt(x.last_seen) }));
  }

  async function activeSnapshot() {
    const [stamp, active, lowBattery] = await Promise.all([
      pool.query(`
        SELECT md5(COALESCE(string_agg(
          id || ':' || state || ':' || COALESCE(EXTRACT(EPOCH FROM updated_at)::bigint::text, '0'),
          ',' ORDER BY id), '')) AS stamp
        FROM ip_alarm_zones
        WHERE state <> 'normal' OR map_id IS NOT NULL OR linked_door_id IS NOT NULL
      `),
      pool.query(`
        SELECT z.id, z.panel_mac, p.name AS panel_name, p.panel_ip,
               z.zone_no, z.name, z.state, z.last_cid, z.last_cid_desc,
               z.active_since, z.last_event_at, z.linked_door_id,
               d.name AS door_name, COALESCE(d.map_id, z.map_id) AS map_id,
               m.name AS map_name, m.building AS map_building, COALESCE(d.x, z.x) AS x, COALESCE(d.y, z.y) AS y
        FROM ip_alarm_zones z
        JOIN ip_alarm_panels p ON p.panel_mac = z.panel_mac
        LEFT JOIN security_door d ON d.id = z.linked_door_id
        LEFT JOIN camera_map m ON m.id = COALESCE(d.map_id, z.map_id)
        WHERE z.state = 'alarm'
        ORDER BY z.active_since DESC NULLS LAST, z.id
      `),
      lowBatteryPanels()
    ]);
    return {
      alarm_stamp: stamp.rows[0]?.stamp || '',
      active_alarms: active.rows.map((x) => ({ ...x, active_since: fmt(x.active_since), last_event_at: fmt(x.last_event_at) })),
      low_battery_panels: lowBattery
    };
  }

  r.get('/health', safe(async (_req, res) => {
    const q = await pool.query('SELECT current_database() AS database, current_user AS username');
    res.json({ ok: true, ...q.rows[0], read_only_adapter: true });
  }));

  r.get('/state', safe(async (_req, res) => {
    res.json({ ok: true, ...(await activeSnapshot()) });
  }));

  r.get('/:mapId/doors', safe(async (req, res) => {
    const mapId = await resolveMapId(req, res);
    if (!mapId) return;
    const q = await pool.query(`
      SELECT d.id, d.map_id, d.x, d.y, d.name, d.source, d.ext_ref,
             COALESCE(d.note, '') AS note,
             COUNT(dc.id)::int AS camera_count,
             COALESCE(
               json_agg(json_build_object(
                 'id', dc.id,
                 'nvr_ip', dc.nvr_ip,
                 'channel_id', dc.channel_id,
                 'camera_name', dc.camera_name,
                 'camera_ip', dc.camera_ip
               ) ORDER BY dc.id) FILTER (WHERE dc.id IS NOT NULL),
               '[]'::json
             ) AS cameras
      FROM security_door d
      LEFT JOIN security_door_camera dc ON dc.door_id = d.id
      WHERE d.map_id = $1
      GROUP BY d.id
      ORDER BY d.name, d.id
    `, [mapId]);
    res.json({ ok: true, source_map_id: mapId, doors: q.rows });
  }));

  r.get('/:mapId/alarms', safe(async (req, res) => {
    const mapId = await resolveMapId(req, res);
    if (!mapId) return;
    const [zones, low] = await Promise.all([
      pool.query(`
        SELECT z.id, z.panel_mac, p.name AS panel_name, p.panel_ip, p.online AS panel_online,
               z.zone_no, z.name, z.state, z.last_cid, z.last_cid_desc,
               z.active_since, z.last_event_at, z.linked_door_id,
               d.name AS door_name, d.map_id AS door_map_id,
               z.map_id AS zone_map_id,
               COALESCE(d.map_id, z.map_id) AS map_id,
               CASE WHEN d.map_id = $1 THEN d.x ELSE z.x END AS x,
               CASE WHEN d.map_id = $1 THEN d.y ELSE z.y END AS y
        FROM ip_alarm_zones z
        JOIN ip_alarm_panels p ON p.panel_mac = z.panel_mac
        LEFT JOIN security_door d ON d.id = z.linked_door_id
        WHERE z.map_id = $1 OR d.map_id = $1
        ORDER BY z.id
      `, [mapId]),
      lowBatteryPanels()
    ]);
    const lowSet = new Set(low.rows.map((x) => x.panel_mac));
    res.json({
      ok: true,
      source_map_id: mapId,
      zones: zones.rows.map((x) => ({
        ...x,
        active_since: fmt(x.active_since),
        last_event_at: fmt(x.last_event_at),
        panel_low_battery: lowSet.has(x.panel_mac),
        merged_on_plan: !!(x.linked_door_id && Number(x.door_map_id) === mapId)
      })),
      low_battery_panels: low.rows
    });
  }));

  r.get('/alarms/:zoneId/events', safe(async (req, res) => {
    const zoneId = id(req.params.zoneId);
    if (!zoneId) return res.status(400).json({ ok: false, error: 'Invalid zone id' });
    const q = await pool.query(`
      SELECT e.id, e.occurred_at, e.cid_code, e.qualifier, e.category,
             e.description, e.simulated, e.ack_by, e.ack_at
      FROM ip_alarm_events e
      JOIN ip_alarm_zones z ON z.panel_mac = e.panel_mac AND z.zone_no = e.zone_no
      WHERE z.id = $1
      ORDER BY e.occurred_at DESC, e.id DESC
      LIMIT 30
    `, [zoneId]);
    res.json({ ok: true, events: q.rows.map((x) => ({ ...x, occurred_at: fmt(x.occurred_at), ack_at: fmt(x.ack_at) })) });
  }));

  return r;
};

export default routerFor;
