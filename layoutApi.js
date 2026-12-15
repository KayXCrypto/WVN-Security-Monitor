// layoutApi.js — API của Camera Layout cho dashboard (thay cho Flask /camera_map).
// Đọc cùng DB: camera_map, camera_map_marker, infra_nvr_camera_status, camera_health, camera_locations.
// Chỉ đọc (xem layout). Việc vẽ/sửa layout vẫn làm ở app Flask.
import express from 'express';
import { verifyToken } from './authToken.js';
import { pdfToPng } from './doorLayoutApi.js';
const MAX_PDF_BYTES = 50 * 1024 * 1024;
const DOOR_DDL = `CREATE TABLE IF NOT EXISTS itsec_camera_map_door_marker (id SERIAL PRIMARY KEY, map_id INT NOT NULL REFERENCES itsec_camera_map(id) ON DELETE CASCADE, door_ref TEXT NOT NULL DEFAULT '', label TEXT NOT NULL DEFAULT '', x DOUBLE PRECISION NOT NULL, y DOUBLE PRECISION NOT NULL, note TEXT NOT NULL DEFAULT '', created_by TEXT, updated_by TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()); CREATE INDEX IF NOT EXISTS idx_camera_map_door_marker_map ON itsec_camera_map_door_marker(map_id);`;

const CAMERA_KEY = `CASE WHEN COALESCE(c.serial,'') <> '' THEN c.serial
                         ELSE 'ip:' || host(c.camera_ip::inet) END`;

// Camera hải quan: tên camera bắt đầu bằng HQVN
const CUSTOMS_NAME = '^[[:space:]]*HQVN';
const CUSTOMS_TAG = 'HQVN';

// Các trạng thái health bị tính là "lỗi" (phải khớp với layout.js):
// covered, black, white + bright (quá sáng), moved + colour (lệch màu)
//const BAD_HEALTH_SQL = "('covered','black','white','bright','moved','colour')";
// Các trạng thái health được tính là lỗi hình ảnh (picture_error)
const PICTURE_ERROR_HEALTH_SQL =
    "('covered','black','white','bright','moved','blurred','frozen','colour','contrast','noisy')";

// Các trạng thái health được tính là lỗi
const BAD_HEALTH_SQL = PICTURE_ERROR_HEALTH_SQL;

const DEFAULT_UPDATED_SQL =
    "select TO_CHAR(max(updatedate), 'YYYY-MM-DD HH24:MI:SS') as updatedate from itsec_camera_offline_test";

// Nhiều mức truy vấn: nếu DB thiếu cột/bảng phụ thì tự hạ mức
const TIERS = [
    { detect: true,  health: true,  loc: true  },
    { detect: true,  health: false, loc: false },
    { detect: false, health: false, loc: false },
];

function camerasCte(t) {
    const status = t.detect
        ? `CASE WHEN c.online IS TRUE THEN 'online'
                WHEN c.online IS FALSE THEN 'offline'
                WHEN LOWER(COALESCE(c.detect_result,'')) IN ('online','connect','connected','up') THEN 'online'
                WHEN LOWER(COALESCE(c.detect_result,'')) IN ('offline','disconnect','disconnected','down','failed') THEN 'offline'
                ELSE 'warning' END`
        : `CASE WHEN c.online IS TRUE THEN 'online'
                WHEN c.online IS FALSE THEN 'offline'
                ELSE 'warning' END`;
    const hCols = t.health
        ? `COALESCE(h.state,'') AS health, COALESCE(h.reason,'') AS health_reason, h.since AS health_since,
           COALESCE(h::text ~* '${CUSTOMS_TAG}', FALSE) AS customs`
        : `''::text AS health, ''::text AS health_reason, NULL::timestamptz AS health_since, FALSE AS customs`;
    // Tên camera hải quan (có tiền tố HQVN) nằm ở itsec_camera_health.camera_name -> ưu tiên khi có HQVN
    const nameCol = t.health
        ? `CASE WHEN COALESCE(h.camera_name,'') ~* '${CUSTOMS_NAME}' THEN h.camera_name ELSE c.camera_name END`
        : 'c.camera_name';
    const hJoin = t.health
        ? `LEFT JOIN itsec_camera_health h ON host(h.nvr_ip::inet) = host(c.nvr_ip::inet)
                                    AND h.channel_id::text = c.channel_id::text`
        : '';
    return `
    cams_raw AS (
        SELECT ${CAMERA_KEY} AS camera_key,
               ${nameCol} AS camera_name, host(c.camera_ip::inet) AS camera_ip, COALESCE(c.serial,'') AS serial,
               COALESCE(c.model,'') AS model, host(c.nvr_ip::inet) AS nvr_ip, c.channel_id,
               ${status} AS status, ${hCols}
        FROM itsec_infra_nvr_camera_status c ${hJoin}
    ),
    cams AS (
        SELECT camera_key,
               (ARRAY_AGG(camera_name ORDER BY COALESCE(camera_name ~* '${CUSTOMS_NAME}', FALSE) DESC, (status='online') DESC, nvr_ip, channel_id))[1] AS name,
               (ARRAY_AGG(camera_ip   ORDER BY (status='online') DESC, nvr_ip, channel_id))[1] AS ip,
               MAX(serial) AS serial, MAX(model) AS model,
               STRING_AGG(nvr_ip || ' CH' || channel_id, ', ' ORDER BY nvr_ip, channel_id) AS channels,
               CASE WHEN BOOL_OR(status='online') THEN 'online'
                    WHEN BOOL_OR(status='warning') THEN 'warning' ELSE 'offline' END AS status,
               (ARRAY_AGG(health        ORDER BY (health NOT IN ('','ok')) DESC, nvr_ip, channel_id))[1] AS health,
               (ARRAY_AGG(health_reason ORDER BY (health NOT IN ('','ok')) DESC, nvr_ip, channel_id))[1] AS health_reason,
               (ARRAY_AGG(health_since  ORDER BY (health NOT IN ('','ok')) DESC, nvr_ip, channel_id))[1] AS health_since,
               BOOL_OR(customs) AS customs
        FROM cams_raw GROUP BY camera_key
    )`;
}

function markerSelect(t) {
    const loc = t.loc
        ? `COALESCE(loc.switch_name,'') AS switch_name, COALESCE(loc.port,'') AS switch_port,
           COALESCE(NULLIF(loc.nms_room,''), loc.room, '') AS room`
        : `''::text AS switch_name, ''::text AS switch_port, ''::text AS room`;
    const locJoin = t.loc
        ? `LEFT JOIN itsec_camera_locations loc ON host(loc.camera_ip::inet) = COALESCE(cams.ip, byip.ip, k.last_ip)`
        : '';
    return `
    SELECT k.id, k.map_id, k.camera_key, k.x, k.y, k.direction, k.fov, k.view_range,
           (k.camera_key IS NULL) AS planned, COALESCE(k.label,'') AS label,
           CASE WHEN COALESCE(cams.name, byip.name, '') !~* '${CUSTOMS_NAME}'
                     AND COALESCE(k.last_name, '') ~* '${CUSTOMS_NAME}'
                THEN k.last_name
                ELSE COALESCE(cams.name, byip.name, k.last_name, k.label, '') END AS name,
           (COALESCE(cams.customs, byip.customs, FALSE)
            OR COALESCE(cams.name, byip.name, k.last_name, k.label, '') ~* '${CUSTOMS_NAME}') AS customs,
           COALESCE(cams.ip, byip.ip, k.last_ip, '') AS ip,
           COALESCE(k.last_ip,'')   AS last_ip,
           COALESCE(k.last_name,'') AS last_name,
           COALESCE(cams.serial, byip.serial, '') AS serial,
           COALESCE(cams.model, byip.model, '') AS model,
           COALESCE(cams.channels, byip.channels, '') AS channels,
           CASE WHEN k.camera_key IS NULL THEN 'planned'
                ELSE COALESCE(cams.status, byip.status, 'missing') END AS status,
           COALESCE(cams.health, byip.health, '') AS health,
           COALESCE(cams.health_reason, byip.health_reason, '') AS health_reason,
           EXTRACT(EPOCH FROM COALESCE(cams.health_since, byip.health_since))::bigint AS health_since,
           ${loc}
    FROM itsec_camera_map_marker k
    LEFT JOIN cams ON cams.camera_key = k.camera_key
    LEFT JOIN LATERAL (SELECT * FROM cams b
                       WHERE k.camera_key IS NOT NULL AND cams.camera_key IS NULL
                         AND b.ip = k.last_ip LIMIT 1) byip ON TRUE
    ${locJoin}`;
}

export default function layoutRouter(pool, logger = console, updatedSql = DEFAULT_UPDATED_SQL) {
    const r = express.Router();
    let tier = 0;
    pool.query(DOOR_DDL).catch((e) => logger.error('[layout] cannot create door marker table: ' + e.message));
    function auth(req, res, next) {
        const token = verifyToken(String(req.headers['x-auth-token'] || ''));
        if (!token) return res.status(401).json({ ok: false, error: 'Login required' });
        req.user = String(token.empid || '');
        next();
    }
    const safeWrite = (fn) => async (req, res) => {
        try { await fn(req, res); }
        catch (e) { logger.error('[layout-write] ' + e.message); res.status(500).json({ ok: false, error: e.message }); }
    };
    const txt = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
    const readDoor = (body) => {
        const x = Number(body && body.x), y = Number(body && body.y);
        if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) return null;
        return { x, y, label: txt(body && body.label, 100), door_ref: txt(body && body.door_ref, 100), note: txt(body && body.note, 500) };
    };

    async function run(build, params = []) {
        let lastErr;
        for (let i = tier; i < TIERS.length; i++) {
            try {
                const res = await pool.query(build(TIERS[i]), params);
                if (i !== tier) {
                    tier = i;
                    logger.warn?.(`[layout] dùng truy vấn mức ${i} (DB thiếu cột/bảng phụ): ${lastErr?.message}`);
                }
                return res;
            } catch (e) { lastErr = e; logger.error?.(`[layout] SQL mức ${i} lỗi: ${e.message}`); }
        }
        throw lastErr;
    }

    const num = (v) => (v === null || v === undefined ? null : Number(v));
    const toMarker = (m) => ({ ...m, health_since: num(m.health_since) });
    const safe = (fn) => async (req, res) => {
        try { await fn(req, res); }
        catch (e) { logger.error?.('[layout] ' + e.message); res.status(500).json({ ok: false, error: e.message }); }
    };

    r.get('/maps', safe(async (req, res) => {
        const { rows } = await run((t) => `
            WITH ${camerasCte(t)}
            SELECT m.id, m.name, COALESCE(m.building,'') AS building, m.sort_order, m.width, m.height, m.mime,
                   EXTRACT(EPOCH FROM m.updated_at)::bigint AS version, m.image_rev,
                   COUNT(k.id) AS pins,
                   COUNT(k.id) FILTER (WHERE k.camera_key IS NOT NULL
                                         AND (COALESCE(cams.status,'missing') = 'offline'
                                              OR COALESCE(cams.health,'') IN ${BAD_HEALTH_SQL})) AS not_online
            FROM itsec_camera_map m
            LEFT JOIN itsec_camera_map_marker k ON k.map_id = m.id
            LEFT JOIN cams ON cams.camera_key = k.camera_key
            GROUP BY m.id
            ORDER BY COALESCE(m.building,''), m.sort_order, m.name`);

        let updated = null;
        try {
            updated = (await pool.query(updatedSql)).rows[0]?.updatedate || null;
        } catch (e) {
            logger.error?.('[layout] updated-time SQL lỗi: ' + e.message);
        }

        res.json({
            ok: true,
            updated,
            maps: rows.map((m) => ({ ...m, version: num(m.version), pins: num(m.pins), not_online: num(m.not_online) }))
        });
    }));

    r.get('/find', safe(async (req, res) => {
        const q = `%${String(req.query.q || '').trim().toLowerCase().slice(0, 100)}%`;
        const { rows } = await run((t) => `
            WITH ${camerasCte(t)}
            SELECT p.*, m.name AS map_name FROM (${markerSelect(t)}) p
            JOIN itsec_camera_map m ON m.id = p.map_id
            WHERE LOWER(p.name) LIKE $1 OR p.ip LIKE $1 OR LOWER(p.serial) LIKE $1
                  OR LOWER(p.channels) LIKE $1 OR LOWER(p.label) LIKE $1
                  OR p.last_ip LIKE $1 OR LOWER(p.last_name) LIKE $1
            ORDER BY p.name LIMIT 50`, [q]);
        res.json({ ok: true, rows: rows.map(toMarker) });
    }));

    // Tìm vị trí 1 camera lỗi từ dashboard: ưu tiên IP -> NVR IP + kênh -> tên camera
    r.get('/locate', safe(async (req, res) => {
        const s = (v) => String(v || '').trim().slice(0, 100);
        const ip = s(req.query.ip);
        const name = s(req.query.name).toLowerCase();
        const nvr = s(req.query.nvr);
        const ch = s(req.query.ch);
        const chKey = nvr && ch ? `${nvr} CH${ch}` : '';

        const { rows } = await run((t) => `
            WITH ${camerasCte(t)}
            SELECT * FROM (
                SELECT p.*, m.name AS map_name,
                       CASE WHEN $1::text <> '' AND (p.ip = $1::text OR p.last_ip = $1::text) THEN 1
                            WHEN $3::text <> '' AND $3::text = ANY(string_to_array(p.channels, ', ')) THEN 2
                            WHEN $2::text <> '' AND (LOWER(p.name) = $2::text OR LOWER(p.last_name) = $2::text) THEN 3
                       END AS rank
                FROM (${markerSelect(t)}) p
                JOIN itsec_camera_map m ON m.id = p.map_id
            ) x
            WHERE rank IS NOT NULL
            ORDER BY rank, id
            LIMIT 5`, [ip, name, chKey]);
        res.json({ ok: true, rows: rows.map(toMarker) });
    }));

    r.get('/:id/markers', safe(async (req, res) => {
        const id = Number(req.params.id);
        if (!Number.isInteger(id)) return res.status(400).json({ ok: false, error: 'bad id' });
        const { rows } = await run((t) => `
            WITH ${camerasCte(t)} ${markerSelect(t)} WHERE k.map_id = $1 ORDER BY k.id`, [id]);
        res.json({ ok: true, markers: rows.map(toMarker) });
    }));

    r.get('/:id/image', safe(async (req, res) => {
        const id = Number(req.params.id);
        if (!Number.isInteger(id)) return res.sendStatus(400);
        const { rows } = await pool.query(
            `SELECT image, mime, image_rev, EXTRACT(EPOCH FROM updated_at)::bigint AS v FROM itsec_camera_map WHERE id = $1`, [id]);
        if (!rows.length) return res.sendStatus(404);
        const { image, mime, image_rev, v } = rows[0];
        const etag = `"map${id}-${image_rev}-${v}"`;
        res.set({ ETag: etag, 'Cache-Control': 'private, no-cache', 'X-Content-Type-Options': 'nosniff' });
        if (mime === 'image/svg+xml') {
            res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox");
        }
        if (req.headers['if-none-match'] === etag) return res.sendStatus(304);
        res.type(mime).send(image);
    }));

    return r;
}
// inline door API work in progress
