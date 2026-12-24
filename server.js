import express from 'express';
import cors from 'cors';
import pkg from 'pg';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import fs from 'fs';
import https from 'https';
import mqtt from 'mqtt';
import layoutRouter from './layoutApi.js';
import securityMapRouter from './securityMapApi.js';
import ldap from 'ldapjs';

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
const TOPIC = config.mqtt?.baseTopic || 'wvn/security';      // ph?i kh?p v?i index.html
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

const DEFAULT_EXCEPTION_SQL =
    `UPDATE ${CAMERA_TABLE} SET excludecamera = $1, excludeupdatedate = $2 WHERE nvr_ip = $3 AND nvr_cameraid = $4`;

// Camera b?t thu?ng: excludecreatedate ch? ghi l?n d?u (khi chua có), các l?n sau ch? s?a remark
//
// Tr?ng thái (c?t status): '0' = offline, '1' = bình thu?ng, các giá tr? khác = b? che / b? xoay / màn hình den / màn hình tr?ng.
// Khi ngu?i dùng ghi nguyên nhân (remark không r?ng) cho camera ? các tr?ng thái KHÔNG ph?i offline
// (b? che, b? xoay, màn hình den, màn hình tr?ng) thì chuy?n status sang '1'. Camera offline gi? nguyên.
const STATUS_OFFLINE = '0';
const STATUS_RESOLVED = '1';


// D?ng câu UPDATE cho camera b?t thu?ng.
//   first   : true = chua có excludecreatedate -> ghi luôn excludecreatedate
//   resolve : true = chuy?n status sang '1' (ch? v?i camera không ph?i offline)
//   byIp    : true = tìm theo c?t ipaddress (d? phòng khi nvr_ip + nvr_cameraid không kh?p)
function cameraUpdate(first, resolve, byIp, v) {
    const sets = ['excludecamera = $1'];
    const params = [v.remark];
    if (first) { sets.push(`excludecreatedate = $${params.length + 1}`); params.push(v.now); }
    if (resolve) sets.push(`status = CASE WHEN status::text <> '${STATUS_OFFLINE}' THEN '${STATUS_RESOLVED}' ELSE status END`);

    let where;
    if (byIp) {
        params.push(v.ip);
        where = `ipaddress = $${params.length}`;
    } else {
        params.push(v.nvrIp, v.camId);
        where = `nvr_ip = $${params.length - 1} AND nvr_cameraid = $${params.length}`;
    }
    return { sql: `UPDATE ${CAMERA_TABLE} SET ${sets.join(', ')} WHERE ${where}`, params };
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

// Separate read-only connection to Network Monitor Security Map.
// Set SECURITY_MAP_DB_PASSWORD in the service environment; no credentials are stored in Git.
const securityMapPool = process.env.SECURITY_MAP_DB_PASSWORD
    ? new Pool({
        host: process.env.SECURITY_MAP_DB_HOST || '10.69.22.130',
        port: Number(process.env.SECURITY_MAP_DB_PORT || 5432),
        database: process.env.SECURITY_MAP_DB_NAME || 'network_monitor',
        user: process.env.SECURITY_MAP_DB_USER || 'otkanban',
        password: process.env.SECURITY_MAP_DB_PASSWORD,
        ssl: process.env.SECURITY_MAP_DB_SSL === 'true' ? { rejectUnauthorized: false } : false,
        max: 4,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 5000,
        options: '-c timezone=Asia/Ho_Chi_Minh'
    })
    : null;
securityMapPool?.on('error', err => logger.error('Security Map read-only PG pool error', err.message));
if (!securityMapPool) logger.warn('Security Map layer disabled: SECURITY_MAP_DB_PASSWORD is not configured');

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

// Camera server session: GET /login -> extract CSRF + session cookie -> POST /login.
// Credentials and cookies remain server-side; never return them to the browser.
const CAMERA_ORIGIN = (process.env.CAMERA_ORIGIN || 'https://10.69.22.130').replace(/\/+$/, '');
const CAMERA_USERNAME = process.env.CAMERA_USERNAME || '';
const CAMERA_PASSWORD = process.env.CAMERA_PASSWORD || '';
const CAMERA_TLS_REJECT_UNAUTHORIZED = process.env.CAMERA_TLS_REJECT_UNAUTHORIZED !== 'false';
let cameraCookies = new Map();
let cameraSessionReady = false;
let cameraLoginPromise = null;

function cameraRequest(url, method = 'GET', headers = {}, body = null) {
    return new Promise((resolve, reject) => {
        const target = new URL(url);
        const req = https.request(target, {
            method, headers, timeout: 15000,
            rejectUnauthorized: CAMERA_TLS_REJECT_UNAUTHORIZED
        }, response => {
            const chunks = [];
            response.on('data', chunk => chunks.push(chunk));
            response.on('end', () => resolve({
                status: response.statusCode || 0,
                headers: response.headers,
                body: Buffer.concat(chunks)
            }));
        });
        req.on('timeout', () => req.destroy(new Error('Camera server request timeout')));
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });
}

function cameraStoreCookies(headers) {
    const setCookies = headers['set-cookie'] || [];
    for (const line of setCookies) {
        const pair = String(line).split(';', 1)[0];
        const idx = pair.indexOf('=');
        if (idx <= 0) continue;
        const name = pair.slice(0, idx).trim();
        const value = pair.slice(idx + 1).trim();
        if (!value) cameraCookies.delete(name);
        else cameraCookies.set(name, value);
    }
}
function cameraCookieHeader() {
    return [...cameraCookies.entries()].map(([k, v]) => k + '=' + v).join('; ');
}
async function cameraLogin() {
    if (!CAMERA_USERNAME || !CAMERA_PASSWORD) {
        throw new Error('CAMERA_USERNAME/CAMERA_PASSWORD are not configured');
    }
    if (cameraLoginPromise) return cameraLoginPromise;
    cameraLoginPromise = (async () => {
        cameraCookies.clear();
        const loginPage = await cameraRequest(CAMERA_ORIGIN + '/login');
        cameraStoreCookies(loginPage.headers);
        if (loginPage.status < 200 || loginPage.status >= 400) {
            throw new Error('Camera GET /login returned HTTP ' + loginPage.status);
        }
        const html = loginPage.body.toString('utf8');
        const tokenMatch = html.match(/<input\b(?=[^>]*\bname=["']csrf_token["'])(?=[^>]*\bvalue=["']([^"']+)["'])[^>]*>/i)
            || html.match(/<input\b(?=[^>]*\bvalue=["']([^"']+)["'])(?=[^>]*\bname=["']csrf_token["'])[^>]*>/i);
        const csrfToken = tokenMatch && (tokenMatch[1] || tokenMatch[2]);
        if (!csrfToken) throw new Error('CSRF token was not found in camera login form');
        const form = new URLSearchParams({
            username: CAMERA_USERNAME,
            password: CAMERA_PASSWORD,
            csrf_token: csrfToken
        }).toString();
        const login = await cameraRequest(CAMERA_ORIGIN + '/login', 'POST', {
            'Content-Type': 'application/x-www-form-urlencoded',
            'Content-Length': Buffer.byteLength(form),
            'Cookie': cameraCookieHeader(),
            'Referer': CAMERA_ORIGIN + '/login',
            'Origin': CAMERA_ORIGIN
        }, form);
        cameraStoreCookies(login.headers);
        const responseText = login.body.toString('utf8').slice(0, 5000);
        if (login.status < 200 || login.status >= 400 ||
            /csrf token is missing|invalid csrf|incorrect.*password|invalid credentials/i.test(responseText) ||
            !cameraCookies.has('session')) {
            throw new Error('Camera login failed (HTTP ' + login.status + '); check credentials, CSRF and session cookie');
        }
        cameraSessionReady = true;
        logger.success('Camera server session authenticated');
    })().finally(() => { cameraLoginPromise = null; });
    return cameraLoginPromise;
}
async function cameraFetchThumbnail(nvrIp, channelId) {
    const url = CAMERA_ORIGIN + '/cameras/thumb/' + encodeURIComponent(nvrIp) + '/' + encodeURIComponent(channelId);
    for (let attempt = 0; attempt < 2; attempt++) {
        if (!cameraSessionReady) await cameraLogin();
        const result = await cameraRequest(url, 'GET', { 'Cookie': cameraCookieHeader(), 'Accept': 'image/*' });
        cameraStoreCookies(result.headers);
        const type = String(result.headers['content-type'] || '');
        if (result.status >= 200 && result.status < 300 && type.toLowerCase().startsWith('image/')) return result;
        if (attempt === 0 && (result.status === 401 || result.status === 403 || type.includes('text/html'))) {
            cameraSessionReady = false;
            cameraCookies.clear();
            continue;
        }
        throw new Error('Camera thumbnail returned HTTP ' + result.status + ' (' + (type || 'unknown content type') + ')');
    }
    throw new Error('Camera thumbnail authentication failed');
}

// Same-origin proxy keeps the camera session cookie out of browser JavaScript.
app.get('/cameras/thumb/:nvrIp/:channelId', async (req, res) => {
    const nvrIp = req.params.nvrIp, channelId = req.params.channelId;
    if (!/^(?:\d{1,3}\.){3}\d{1,3}$/.test(nvrIp) || !/^\d+$/.test(channelId)) {
        return res.status(400).json({ error: 'Invalid camera/channel identifier' });
    }
    try {
        const image = await cameraFetchThumbnail(nvrIp, channelId);
        res.set('Content-Type', image.headers['content-type'] || 'image/jpeg');
        res.set('Cache-Control', 'private, max-age=10');
        res.status(200).send(image.body);
    } catch (err) {
        logger.error('[camera-auth] Thumbnail proxy failed', err.message);
        res.status(502).json({ error: 'Camera image is temporarily unavailable' });
    }
});
app.use('/api/layout', layoutRouter(pool, logger, Q.getTimes?.camera));
app.use('/api/security-map', securityMapRouter(securityMapPool, logger));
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
    const { nvr_ip, nvr_cameraid, ipaddress, remark } = p;
    if (!nvr_ip || nvr_cameraid === undefined || nvr_cameraid === null || nvr_cameraid === '') {
        return { success: false, error: 'Missing nvr_ip or nvr_cameraid' };
    }

    const remarkVal = (typeof remark === 'string' && remark.trim() !== '') ? remark.trim() : null;
    const camId = String(nvr_cameraid);
    const ip = ipaddress ? String(ipaddress) : '';
    const now = new Date();
    logger.info(`${action} params: nvr_ip=${nvr_ip}, nvr_cameraid=${camId}, ip=${ip}, remark=${remarkVal === null ? '(empty)' : 'có n?i dung'}`);

    if (action === 'update_exception') {
        const sql = Q.update?.exception || DEFAULT_EXCEPTION_SQL;
        const r = await pool.query(sql, [remarkVal, now, nvr_ip, camId]);
        if (!r.rowCount) {
            return { success: false, error: `Không tìm th?y camera d? c?p nh?t (nvr_ip=${nvr_ip}, nvr_cameraid=${camId})` };
        }
        return { success: true, rowCount: r.rowCount };
    }

    if (action === 'update_camera_abnormal') {
        // Ch? chuy?n status sang '1' khi có ghi nguyên nhân (xóa ghi chú thì không d?i status)
        const resolve = remarkVal !== null;

        // Th? kh?p theo nvr_ip + nvr_cameraid tru?c, không kh?p thì th? theo ipaddress
        for (const byIp of (ip ? [false, true] : [false])) {
            try {
                const checkSql = byIp
                    ? `SELECT excludecreatedate FROM ${CAMERA_TABLE} WHERE ipaddress = $1 LIMIT 1`
                    : `SELECT excludecreatedate FROM ${CAMERA_TABLE} WHERE nvr_ip = $1 AND nvr_cameraid = $2 LIMIT 1`;
                const check = await pool.query(checkSql, byIp ? [ip] : [nvr_ip, camId]);
                if (!check.rows.length) {
                    logger.warn(`${CAMERA_TABLE}: không có dòng kh?p (${byIp ? 'ip=' + ip : 'nvr_ip=' + nvr_ip + ', cam=' + camId})`);
                    continue;
                }

                const first = !check.rows[0].excludecreatedate;   // l?n d?u: ghi c? excludecreatedate
                const { sql, params } = cameraUpdate(first, resolve, byIp, { remark: remarkVal, now, ip, nvrIp: nvr_ip, camId });
                const r = await pool.query(sql, params);
                logger.info(`UPDATE ${CAMERA_TABLE} (${byIp ? 'theo ip' : 'theo nvr+cam'}) rows=${r.rowCount} | resolve=${resolve}`);
                if (r.rowCount) return { success: true, rowCount: r.rowCount };
            } catch (err) {
                // Ví d?: c?t status / ipaddress không t?n t?i -> báo l?i th?t ra giao di?n
                if (!byIp) throw err;
                logger.error('Update by ip failed', err.message);
            }
        }
        return {
            success: false,
            error: `Không tìm th?y camera trong ${CAMERA_TABLE} (nvr_ip=${nvr_ip}, nvr_cameraid=${camId}, ip=${ip || '-'})`
        };
    }

    return { success: false, error: `${action} is not supported` };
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

// ===========================================================================
// 7. KH?I CH?Y / T?T
// ===========================================================================
const PORT = process.env.PORT || 3000;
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
    await securityMapPool?.end().catch(() => { });
    process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);