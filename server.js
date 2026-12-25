import express from 'express';
import cors from 'cors';
import pkg from 'pg';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import fs from 'fs';
import mqtt from 'mqtt';
import layoutRouter from './layoutApi.js';
import securityMapRouter from './securityMapApi.js';
import { signToken, verifyToken } from './authToken.js';
import ldap from 'ldapjs';
import { Agent } from 'undici';


process.env.TZ = 'Asia/Ho_Chi_Minh';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const { Pool } = pkg;

// ===========================================================================
// 1. LOGGER
// ===========================================================================
const ts = () => new Date().toLocaleString();
const logger = {
    info: (msg, data = '') => console.log(`[${ts()}] ?? INFO: ${msg}`, data),
    success: (msg, data = '') => console.log(`[${ts()}] ? SUCCESS: ${msg}`, data),
    warn: (msg, data = '') => console.warn(`[${ts()}] ?? WARN: ${msg}`, data),
    error: (msg, err = '') => console.error(`[${ts()}] ? ERROR: ${msg}`, err)
};

const cameraAgent = new Agent({
    connect: {
        rejectUnauthorized: false,
        timeout: 10000
    }
});

// ===========================================================================
// 2. CONFIG
// ===========================================================================
let config;
try {
    config = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
    logger.success('Loaded config.json');
} catch (err) {
    logger.error('Could not read config.json', err.message);
    process.exit(1);
}

const Q = config.queries || {};
const TOPIC = config.mqtt?.baseTopic || 'wvn/security_qas';      // ph?i kh?p v?i index.html
const MQTT_URL = process.env.MQTT_URL || config.mqtt?.url || 'mqtt://localhost:1883';
const SYNC_INTERVAL_MS = 30 * 1000;

// Các th? trên dashboard l?y tr?c ti?p t? config.queries.dashboard (thêm th? m?i ch? c?n s?a config).
// M?i th? có th? có nhi?u câu SQL, m?i câu tr? v? c?t "count":
//   camera: abnormal (offline), normal, covered (b? che), rotated, black, white, exception ...
const DASHBOARD_KEYS = Object.keys(Q.dashboard || {});

// ---------------------------------------------------------------------------
// Câu UPDATE ghi chú camera.
//   - Ghi dè du?c b?ng config.queries.update.exception / .camera_abnormal
//   - N?u config không có thì dùng câu m?c d?nh bên du?i (gi?ng b?n server cu)
//   Tham s? luôn theo th? t?: $1 = remark, $2 = th?i di?m c?p nh?t, $3 = nvr_ip, $4 = nvr_cameraid
// ---------------------------------------------------------------------------
const CAMERA_TABLE = 'itsec_camera_offline';

// Camera b?t thu?ng: excludecreatedate ch? ghi l?n d?u (khi chua có), các l?n sau ch? s?a remark
//
// Tr?ng thái (c?t status): '0' = offline, '1' = bình thu?ng, các giá tr? khác = b? che / b? xoay / màn hình den / màn hình tr?ng.
// Khi ngu?i dùng ghi nguyên nhân (remark không r?ng) cho camera ? các tr?ng thái KHÔNG ph?i offline
// (b? che, b? xoay, màn hình den, màn hình tr?ng) thì chuy?n status sang '1'. Camera offline gi? nguyên.
const STATUS_OFFLINE = '0';
const STATUS_RESOLVED = '1';


// Các cách kh?p b?n ghi camera, th? l?n lu?t cho d?n khi có dòng (n = s? th? t? tham s? d?u tiên c?a m?nh d? WHERE)
//   1) nvr_ip + nvr_cameraid  (so sánh dúng ki?u d? li?u c?a c?t)
//   2) nhu 1) nhung so sánh d?ng ch? dã TRIM (khác kho?ng tr?ng / ki?u c?t)
//   3) ipaddress              (IP camera)
//   4) nvr_ip + name          (tên camera)
const MATCHERS = [
    {
        name: 'nvr_ip + nvr_cameraid', ok: v => v.nvrIp && v.camId,
        where: n => `nvr_ip = $${n} AND nvr_cameraid = $${n + 1}`, args: v => [v.nvrIp, v.camId]
    },
    {
        name: 'nvr_ip + nvr_cameraid (text, trim)', ok: v => v.nvrIp && v.camId,
        where: n => `TRIM(nvr_ip::text) = TRIM($${n}::text) AND TRIM(nvr_cameraid::text) = TRIM($${n + 1}::text)`, args: v => [v.nvrIp, v.camId]
    },
    {
        name: 'ipaddress', ok: v => !!v.ip,
        where: n => `TRIM(ipaddress::text) = TRIM($${n}::text)`, args: v => [v.ip]
    },
    {
        name: 'nvr_ip + name', ok: v => v.nvrIp && v.name,
        where: n => `TRIM(nvr_ip::text) = TRIM($${n}::text) AND TRIM(name::text) = TRIM($${n + 1}::text)`, args: v => [v.nvrIp, v.name]
    }
];

// C?p nh?t 1 camera: th? t?ng cách kh?p. Tr? v? { rowCount, matchedBy } ho?c { error } (kèm l?i SQL cu?i cùng n?u có)
async function updateCameraRow(action, v) {
    const resolve = action === 'update_camera_abnormal' && v.remark !== null;   // có nguyên nhân -> status = '1' (tr? offline)
    let lastErr = null;

    for (const m of MATCHERS) {
        if (!m.ok(v)) continue;
        try {
            const mArgs = m.args(v);
            const check = await pool.query(
                `SELECT excludecreatedate FROM ${CAMERA_TABLE} WHERE ${m.where(1)} LIMIT 1`, mArgs);
            if (!check.rows.length) {
                logger.warn(`${CAMERA_TABLE}: không có dòng kh?p theo [${m.name}]`);
                continue;
            }

            const params = [v.remark];
            const sets = ['excludecamera = $1'];
            if (action === 'update_exception') {
                sets.push(`excludeupdatedate = $${params.push(v.now)}`);
            } else {
                // excludecreatedate ch? ghi l?n d?u
                if (!check.rows[0].excludecreatedate) sets.push(`excludecreatedate = $${params.push(v.now)}`);
                if (resolve) {
                    sets.push(`status = CASE WHEN status::text <> '${STATUS_OFFLINE}' THEN '${STATUS_RESOLVED}' ELSE status END`);
                }
            }

            const r = await pool.query(
                `UPDATE ${CAMERA_TABLE} SET ${sets.join(', ')} WHERE ${m.where(params.length + 1)}`,
                params.concat(mArgs));
            logger.info(`UPDATE ${CAMERA_TABLE} theo [${m.name}] rows=${r.rowCount} | resolve=${resolve}`);
            if (r.rowCount) return { rowCount: r.rowCount, matchedBy: m.name };
        } catch (err) {
            lastErr = err;
            logger.error(`Kh?p theo [${m.name}] l?i`, err.message);
        }
    }
    return { error: lastErr ? lastErr.message : null };
}

// Khi không kh?p dòng nào: l?y vài dòng g?n gi?ng d? bi?t d? li?u th?t dang luu th? nào
async function describeMissing(v) {
    try {
        const total = await pool.query(`SELECT COUNT(*)::int AS n FROM ${CAMERA_TABLE}`);
        const near = await pool.query(
            `SELECT nvr_ip::text AS nvr_ip, nvr_cameraid::text AS nvr_cameraid, ipaddress::text AS ipaddress, name
               FROM ${CAMERA_TABLE}
              WHERE TRIM(ipaddress::text) = TRIM($1::text) OR nvr_ip::text LIKE $2
              LIMIT 3`,
            [v.ip || '', String(v.nvrIp || '') + '%']);
        const rows = near.rows.map(r => `[${r.nvr_ip} | ${r.nvr_cameraid} | ${r.ipaddress} | ${r.name}]`).join(' ');
        logger.warn(`${CAMERA_TABLE} có ${total.rows[0].n} dòng. Dòng g?n gi?ng: ${rows || '(không có)'}`);
        return `${CAMERA_TABLE} có ${total.rows[0].n} dòng; dòng g?n gi?ng: ${rows || 'không có'}`;
    } catch (err) {
        return `không d?c du?c ${CAMERA_TABLE}: ${err.message}`;
    }
}

// ---------------------------------------------------------------------------
// B?ng b?n ghi camera offline + ti?n d? x? lý (cùng b?ng v?i app Flask camera_offline_record)
// process_status: 'Not Start' | 'Ongoing' | 'Close'  (ch? d?m / hi?n th? các giá tr? này)
// ---------------------------------------------------------------------------
const PROCESS_TABLE = 'itsec_camera_offline_record';
const PROCESS_KEY_BY_STATUS = { 'Not Start': 'not_start', 'Ongoing': 'ongoing', 'Close': 'close' };
const PROCESS_STATUS_LIST = "('Not Start', 'Ongoing', 'Close')";

// Ki?m tra config lúc kh?i d?ng d? phát hi?n thi?u SQL s?m
(function validateConfig() {
    if (!config.db) logger.warn('config.db is missing');
    if (!DASHBOARD_KEYS.length) logger.warn('config.queries.dashboard is empty');

    const cam = Q.dashboard?.camera || {};
    ['abnormal', 'normal', 'covered'].forEach(k => {
        if (!cam[k]) logger.warn(`dashboard.camera.${k} is missing (s? trên vòng tròn camera s? không có)`);
    });
    ['camera', 'camera_offline', 'camera_covered'].forEach(k => {
        if (!Q.detail?.[k]) logger.warn(`detail.${k} is missing (nút l?c camera s? tr? b?ng tr?ng)`);
    });
    if (!Q.update?.exception) logger.info('queries.update.exception not set -> dùng câu UPDATE m?c d?nh');
    if (Q.update?.camera_abnormal) logger.warn('queries.update.camera_abnormal trong config.json b? B? QUA (server dùng logic có d?i status). Có th? xóa m?c này.');
})();

// ===========================================================================
// 3. DATABASE
// ===========================================================================
const pool = new Pool({
    ...config.db,
    options: '-c timezone=Asia/Ho_Chi_Minh'
});
pool.on('error', err => logger.error('Unexpected PG pool error', err.message));

// ---- LDAP ----
function authenticateLDAP(username, password) {
    return new Promise((resolve) => {
        const client = ldap.createClient({ url: 'ldap://10.69.22.12' });
        const userPrincipalName = `WIH\\${username}`;

        client.bind(userPrincipalName, password, (err) => {
            if (err) {
                console.error('LDAP Login Failed:', err.message);
                client.destroy();
                return resolve(false);
            }
            client.unbind();
            resolve(true);
        });
    });
}

// ===========================================================================
// 4. HTTP (static + API)
// ===========================================================================
const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
app.use('/api/layout', layoutRouter(pool, logger, Q.getTimes?.camera));
app.use('/api/security-map', securityMapRouter(pool, logger));
app.get('/health', (req, res) => res.json({ ok: true, mqtt: mqttClient.connected, time: nowString() }));

// --- H? tr? so sánh m?t kh?u (hi?n chua dùng vì dang nh?p qua LDAP) ---
function safeEqual(a, b) {
    const ha = crypto.createHash('sha256').update(String(a)).digest();
    const hb = crypto.createHash('sha256').update(String(b)).digest();
    return crypto.timingSafeEqual(ha, hb);
}

// ===========================================================================
// 5. Ð?Y D? LI?U Ð?NH K? LÊN MQTT
// ===========================================================================
const pad = n => String(n).padStart(2, '0');
function nowString() {
    const d = new Date();
    return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ` +
        `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

// Gói g?i di: { camera: { abnormal, normal, covered, ... }, nvr: { abnormal, normal }, ..., updateTime }
// S? lu?ng b?n ghi theo tr?ng thái x? lý: { not_start, ongoing, close }
async function getProcessCounts() {
    const r = await pool.query(
        `SELECT process_status, COUNT(*) AS total
           FROM ${PROCESS_TABLE}
          WHERE process_status IN ${PROCESS_STATUS_LIST}
          GROUP BY process_status
          ORDER BY process_status`);
    const out = { not_start: 0, ongoing: 0, close: 0 };
    r.rows.forEach(x => {
        const k = PROCESS_KEY_BY_STATUS[x.process_status];
        if (k) out[k] += parseInt(x.total, 10) || 0;
    });
    return out;
}

let syncingDashboard = false;
async function syncDashboardData() {
    if (syncingDashboard) return;        // tránh ch?y ch?ng n?u DB ch?m
    syncingDashboard = true;
    try {
        const dashboardData = {};

        for (const key of DASHBOARD_KEYS) {
            const queries = Q.dashboard[key];
            try {
                const fields = Object.keys(queries);
                const results = await Promise.all(fields.map(f => pool.query(queries[f])));

                dashboardData[key] = {};
                fields.forEach((f, i) => {
                    dashboardData[key][f] = parseInt(results[i].rows[0]?.count || 0, 10);
                });
            } catch (err) {
                logger.error(`Dashboard query failed for [${key}]`, err.message);
            }
        }

        try {
            dashboardData.camera_process = await getProcessCounts();
        } catch (err) {
            logger.error(`Process counts query failed [${PROCESS_TABLE}]`, err.message);
        }

        dashboardData.updateTime = nowString();
        mqttClient.publish(`${TOPIC}/dashboard`, JSON.stringify(dashboardData), { retain: true });
    } finally {
        syncingDashboard = false;
    }
}

async function syncContacts() {
    if (!Q.it_contact) return;
    try {
        const r = await pool.query(Q.it_contact);
        mqttClient.publish(`${TOPIC}/contacts`, JSON.stringify(r.rows), { retain: true });
    } catch (err) {
        logger.error('Contact query failed', err.message);
    }
}

// config.queries.getTimes = { camera: "select ... as updatedate ...", ... }
// G?i { camera: "2026-11-16 09:00:00", ... } d? index.html gán vào <key>-time-value
async function syncGettime() {
    const out = {};
    for (const [key, sql] of Object.entries(Q.getTimes || {})) {
        if (!sql || String(sql).trim() === '') continue;
        try {
            const r = await pool.query(sql);
            out[key] = r.rows[0]?.updatedate || 'N/A';
        } catch (err) {
            logger.error(`Get time query failed for [${key}]`, err.message);
        }
    }
    if (Object.keys(out).length) {
        mqttClient.publish(`${TOPIC}/gettimes`, JSON.stringify(out), { retain: true });
    }
}

const syncAll = () => Promise.allSettled([syncDashboardData(), syncContacts(), syncGettime()]);

// ===========================================================================
// 6. MQTT REQUEST / RESPONSE
// ===========================================================================
const mqttClient = mqtt.connect(MQTT_URL);
const REQUEST_ACTIONS = ['detail', 'subdetail', 'all_detail', 'gettime', 'update_camera_abnormal', 'update_exception'];

mqttClient.on('connect', () => {
    logger.success(`Backend connected to MQTT Broker (${MQTT_URL}) | base topic: ${TOPIC}`);
    REQUEST_ACTIONS.forEach(a => mqttClient.subscribe(`${TOPIC}/request/${a}`));
    syncAll();
});
mqttClient.on('error', err => logger.error('MQTT error', err.message));
mqttClient.on('reconnect', () => logger.warn('MQTT reconnecting...'));

setInterval(syncAll, SYNC_INTERVAL_MS);

// SQL ch? l?y t? config theo `type` (whitelist) -> client không th? chèn SQL
function resolveReadQuery(action, type, id) {
    switch (action) {
        case 'detail':     // c?p 1: danh sách l?i. camera / camera_offline / camera_covered ... d?u tra ? dây
            return { sql: Q.detail?.[type], params: [] };
        case 'subdetail':  // c?p 2: chi ti?t t?ng ngu?i / thi?t b?
            return { sql: Q.sub_detail?.[type], params: [id] };
        case 'all_detail': // nút View All
            return { sql: Q.allQueries?.[type], params: [] };
        default:
            return { sql: null, params: [] };
    }
}

// ---------------------------------------------------------------------------
// Ghi chú / lý do lo?i tr? camera
//   update_exception       : c?p nh?t excludecamera + excludeupdatedate
//   update_camera_abnormal : c?p nh?t excludecamera; excludecreatedate ch? ghi l?n d?u;
//                            camera b? che / xoay / den / tr?ng có nguyên nhân -> status = '1'
// ---------------------------------------------------------------------------
async function handleUpdate(action, p) {
    const { nvr_ip, nvr_cameraid, ipaddress, name, remark } = p;
    if (!nvr_ip && !ipaddress) {
        return { success: false, error: 'Missing nvr_ip / ipaddress' };
    }

    const v = {
        remark: (typeof remark === 'string' && remark.trim() !== '') ? remark.trim() : null,
        now: new Date(),
        nvrIp: nvr_ip ? String(nvr_ip).trim() : '',
        camId: (nvr_cameraid === undefined || nvr_cameraid === null) ? '' : String(nvr_cameraid).trim(),
        ip: ipaddress ? String(ipaddress).trim() : '',
        name: name ? String(name).trim() : ''
    };
    logger.info(`${action} params: nvr_ip=${v.nvrIp}, nvr_cameraid=${v.camId}, ip=${v.ip}, name=${v.name}, remark=${v.remark === null ? '(empty)' : 'có n?i dung'}`);

    if (action !== 'update_exception' && action !== 'update_camera_abnormal') {
        return { success: false, error: `${action} is not supported` };
    }

    // N?u config.json khai báo câu UPDATE riêng cho popup Ngo?i l? thì dùng dúng câu dó (tham s?: remark, th?i di?m, nvr_ip, nvr_cameraid)
    if (action === 'update_exception' && Q.update?.exception) {
        const r = await pool.query(Q.update.exception, [v.remark, v.now, v.nvrIp, v.camId]);
        return r.rowCount
            ? { success: true, rowCount: r.rowCount }
            : { success: false, error: `Không tìm th?y camera d? c?p nh?t (nvr_ip=${v.nvrIp}, nvr_cameraid=${v.camId})` };
    }

    const result = await updateCameraRow(action, v);
    if (result.rowCount) return { success: true, rowCount: result.rowCount, matchedBy: result.matchedBy };

    const hint = await describeMissing(v);
    return {
        success: false,
        error: `Không tìm th?y camera trong ${CAMERA_TABLE} (nvr_ip=${v.nvrIp}, nvr_cameraid=${v.camId}, ip=${v.ip || '-'}, name=${v.name || '-'}). ` +
            (result.error ? `L?i SQL: ${result.error}. ` : '') + hint
    };
}

mqttClient.on('message', async (topic, message) => {
    const prefix = `${TOPIC}/request/`;
    if (!topic.startsWith(prefix)) return;
    const action = topic.slice(prefix.length);

    // Client yêu c?u làm m?i th?i gian c?p nh?t (không có requestId)
    if (action === 'gettime') {
        await syncGettime();
        return;
    }

    let payload;
    try {
        payload = JSON.parse(message.toString());
    } catch {
        logger.warn(`Failed to parse JSON on topic: ${topic}`);
        return;
    }

    const { type, id, requestId } = payload;
    if (!requestId) return;
    const responseTopic = `${TOPIC}/response/${requestId}`;

    try {
        // --- Ghi chú camera ---
        if (action === 'update_camera_abnormal' || action === 'update_exception') {
            let result;
            try {
                result = await handleUpdate(action, payload);
            } catch (err) {
                logger.error(`${action} failed`, err.message);
                result = { success: false, error: err.message };
            }

            mqttClient.publish(responseTopic, JSON.stringify({ requestId, ...result }));
            logger.info(`${action} ${payload.nvr_ip}/${payload.nvr_cameraid} -> ${result.success ? `OK (rows: ${result.rowCount})` : result.error}`);

            // C?p nh?t ngay s? li?u dashboard + th?i gian d? ngu?i dùng th?y k?t qu? m?i
            if (result.success) {
                await syncDashboardData();
                await syncGettime();
            }
            return;
        }

        // --- Ð?c d? li?u chi ti?t ---
        const { sql, params } = resolveReadQuery(action, type, id);
        logger.info(`REQUEST => action=${action}, type=${type}`);

        if (!sql) {
            logger.warn(`No query configured for ${action} [${type}]`);
            mqttClient.publish(responseTopic, JSON.stringify({
                requestId, rows: [], success: false, error: `Missing SQL config for ${type}`
            }));
            return;
        }

        let rows = [];
        try {
            const res = await pool.query(sql, params);
            rows = Array.isArray(res?.rows) ? res.rows.map(o => Object.values(o)) : [];  // Object -> Array cho renderTable
            logger.info(`[${type}] returned ${rows.length} rows`);
        } catch (sqlErr) {
            logger.error(`SQL execution error [${type}]`, sqlErr.message);
            mqttClient.publish(responseTopic, JSON.stringify({
                requestId, rows: [], success: false, error: sqlErr.message
            }));
            return;
        }

        mqttClient.publish(responseTopic, JSON.stringify({ requestId, rows }));
        logger.info(`Replied ${action} [${type}] - Rows: ${rows.length}`);
    } catch (err) {
        logger.error(`Error handling ${action} [${type}]`, err.message);
        // Luôn tr? l?i d? giao di?n không b? treo
        mqttClient.publish(responseTopic, JSON.stringify({ requestId, rows: [], success: false, error: err.message }));
    }
});

// =================================================
// LDAP LOGIN API
// =================================================
app.post('/api/login', async (req, res) => {
    try {
        const { username, password } = req.body;

        if (!username || !password) {
            return res.status(400).json({ success: false, message: 'Missing username or password' });
        }

        // Bu?c 1: Ki?m tra AD
        const isAuthenticated = await authenticateLDAP(username, password);
        if (!isAuthenticated) {
            return res.status(401).json({ success: false, message: 'Incorrect domain account or password' });
        }

        // Bu?c 2: Ki?m tra user trong DB
        const userResult = await pool.query(
            `SELECT *
             FROM itsec_itcontactlist
             WHERE LOWER(empid) = LOWER($1)
               AND emptype in ('admin','user_admin')`,
            [username]
        );
        if (userResult.rows.length === 0) {
            return res.status(403).json({ success: false, message: 'The account has not been granted permission to use the system' });
        }

        const user = userResult.rows[0];

        // Bu?c 3: So sánh username
        if (user.empid.trim().toLowerCase() !== username.trim().toLowerCase()) {
            return res.status(403).json({ success: false, message: 'Account information does not match' });
        }

        return res.json({
            success: true,
            message: 'Login successful',
            token: signToken({ empid: user.empid }),   // dùng cho các API ch?nh s?a (upload layout, g?n c?a t?)
            user: {
                empid: user.empid,
                username: user.username,
                fullname: user.fullname,
                department: user.department,
                role: user.role
            }
        });
    } catch (err) {
        console.error(err);
        return res.status(500).json({ success: false, message: err.message });
    }
});

// =================================================
// Camera image: LDAP-protected proxy to the camera image service.
// Camera IP is used only to locate nvr_ip + channel in itsec_camera_health.
// =================================================
app.get('/api/camera-image', async (req, res) => {
    try {
        const token = verifyToken(String(req.headers['x-auth-token'] || ''));
        if (!token) return res.status(401).json({ success: false, message: 'Login required' });

        const nvrIp = String(req.query.nvr_ip || '').trim().slice(0, 64);
        const channelId = String(req.query.channel || '').trim().slice(0, 64);
        if (!nvrIp || !channelId) {
            return res.status(400).json({ success: false, message: 'Missing NVR IP / Channel' });
        }

        const result = await pool.query(
            `SELECT nvr_ip, channel_id
               FROM itsec_camera_health
              WHERE nvr_ip = $1
                AND channel_id = $2
              LIMIT 1`,
            [nvrIp, channelId]
        );

        if (!result.rows.length) {
            return res.status(404).json({ success: false, message: 'Camera channel not found in itsec_camera_health' });
        }

        const row = result.rows[0];
        console.log(row)
        const sourceNvr = String(row.nvr_ip || '').trim();
        const channel = String(row.channel_id || '').trim();
        if (!sourceNvr || !channel) {
            return res.status(404).json({ success: false, message: 'Camera NVR IP / channel is empty' });
        }

        const imageUrl = `https://10.69.240.130/api/v1/camera-image/${encodeURIComponent(sourceNvr)}/${encodeURIComponent(channel)}`;
        const imageResponse = await fetch(imageUrl, {
            method: 'GET',
            headers: {
                'Accept': '*/*',
                'X-API-Key': 'camimg_Lfh3Zr7dxhO-qko7P182Q-_wGJsblYeB'
            },
            dispatcher: cameraAgent,
            redirect: 'follow',
            signal: AbortSignal.timeout(15000),
            redirect: 'follow'
        });
        console.log(imageResponse)

        if (!imageResponse.ok) {
            logger.warn(`Camera image service returned HTTP ${imageResponse.status}`, imageUrl);
            return res.status(502).json({
                success: false,
                message: `Camera image service returned HTTP ${imageResponse.status}`
            });
        }

        const contentType = imageResponse.headers.get('content-type') || 'image/jpeg';
        if (!contentType.toLowerCase().startsWith('image/')) {
            logger.warn('Camera image service returned non-image content', contentType);
            return res.status(502).json({ success: false, message: 'Camera image service did not return an image' });
        }

        const imageBuffer = Buffer.from(await imageResponse.arrayBuffer());
        if (!imageBuffer.length) {
            return res.status(502).json({ success: false, message: 'Camera image service returned an empty image' });
        }

        res.set({
            'Content-Type': contentType,
            'Cache-Control': 'private, no-store',
            'X-Content-Type-Options': 'nosniff'
        });
        return res.send(imageBuffer);
    } catch (err) {
        logger.error('camera-image failed', err.message);
        return res.status(502).json({ success: false, message: 'Cannot load image from camera service' });
    }
});

// =================================================
// API s? lu?ng b?n ghi theo tr?ng thái x? lý (làm m?i bi?u d? mini ngay sau khi s?a ? popup)
// =================================================
app.get('/api/process/counts', async (req, res) => {
    try {
        res.json({ success: true, counts: await getProcessCounts() });
    } catch (err) {
        logger.error('process/counts failed', err.message);
        res.status(500).json({ success: false, message: err.message });
    }
});

// =================================================
// Ki?m tra ng?m quy?n ch?nh s?a theo mã nhân viên (dashboard dùng d? ?n c?t ? tru?c khi dang nh?p)
// Ch? ph?c v? vi?c ?n / hi?n giao di?n. Vi?c luu d? li?u v?n ph?i dang nh?p (LDAP) và ki?m tra ? server.
// Quy?n = emptype là 'admin' ho?c 'user_admin' trong itsec_itcontactlist (gi?ng /api/login)
// =================================================
app.get('/api/can-edit', async (req, res) => {
    try {
        const empid = String(req.query.empid || '').trim();
        if (!/^[A-Za-z0-9._-]{1,50}$/.test(empid)) {
            return res.json({ success: true, canEdit: false });
        }
        const r = await pool.query(
            `SELECT 1
               FROM itsec_itcontactlist
              WHERE LOWER(empid) = LOWER($1)
                AND emptype in ('admin','user_admin')
              LIMIT 1`,
            [empid]
        );
        res.json({ success: true, canEdit: r.rows.length > 0 });
    } catch (err) {
        logger.error('can-edit failed', err.message);
        res.status(500).json({ success: false, message: err.message });
    }
});

// ===========================================================================
// 7. KH?I CH?Y / T?T
// ===========================================================================
const PORT = process.env.PORT || 3001;
const server = app.listen(PORT, () => {
    console.log('\n' + '='.repeat(50));
    logger.success(`?? SERVER RUNNING ON http://localhost:${PORT}`);
    logger.info(`Múi gi? h? th?ng: ${process.env.TZ}`);
    console.log('='.repeat(50) + '\n');
});
server.on('error', err => { logger.error('HTTP server error', err.message); process.exit(1); });

process.on('unhandledRejection', err => logger.error('Unhandled rejection', err?.message || err));

async function shutdown() {
    logger.info('Shutting down...');
    server.close();
    mqttClient.end(true);
    await pool.end().catch(() => { });
    process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
