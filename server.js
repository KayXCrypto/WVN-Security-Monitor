import express from 'express';
import cors from 'cors';
import pkg from 'pg';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import fs from 'fs';
import mqtt from 'mqtt';
import layoutRouter from './layoutApi.js';
import doorLayoutRouter from './doorLayoutApi.js';
import { signToken, verifyToken } from './authToken.js';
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
    info: (msg, data = '') => console.log(`[${ts()}] ℹ️ INFO: ${msg}`, data),
    success: (msg, data = '') => console.log(`[${ts()}] ✅ SUCCESS: ${msg}`, data),
    warn: (msg, data = '') => console.warn(`[${ts()}] ⚠️ WARN: ${msg}`, data),
    error: (msg, err = '') => console.error(`[${ts()}] ❌ ERROR: ${msg}`, err)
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
const TOPIC = config.mqtt?.baseTopic || 'wvn/security_qas';      // phải khớp với index.html
const MQTT_URL = process.env.MQTT_URL || config.mqtt?.url || 'mqtt://localhost:1883';
const SYNC_INTERVAL_MS = 30 * 1000;

// Các thẻ trên dashboard lấy trực tiếp từ config.queries.dashboard (thêm thẻ mới chỉ cần sửa config).
// Mỗi thẻ có thể có nhiều câu SQL, mỗi câu trả về cột "count":
//   camera: abnormal (offline), normal, covered (bị che), rotated, black, white, exception ...
const DASHBOARD_KEYS = Object.keys(Q.dashboard || {});

// ---------------------------------------------------------------------------
// Câu UPDATE ghi chú camera.
//   - Ghi đè được bằng config.queries.update.exception / .camera_abnormal
//   - Nếu config không có thì dùng câu mặc định bên dưới (giống bản server cũ)
//   Tham số luôn theo thứ tự: $1 = remark, $2 = thời điểm cập nhật, $3 = nvr_ip, $4 = nvr_cameraid
// ---------------------------------------------------------------------------
const CAMERA_TABLE = 'itsec_camera_offline_test';

// Camera bất thường: excludecreatedate chỉ ghi lần đầu (khi chưa có), các lần sau chỉ sửa remark
//
// Trạng thái (cột status): '0' = offline, '1' = bình thường, các giá trị khác = bị che / bị xoay / màn hình đen / màn hình trắng.
// Khi người dùng ghi nguyên nhân (remark không rỗng) cho camera ở các trạng thái KHÔNG phải offline
// (bị che, bị xoay, màn hình đen, màn hình trắng) thì chuyển status sang '1'. Camera offline giữ nguyên.
const STATUS_OFFLINE = '0';
const STATUS_RESOLVED = '1';


// Các cách khớp bản ghi camera, thử lần lượt cho đến khi có dòng (n = số thứ tự tham số đầu tiên của mệnh đề WHERE)
//   1) nvr_ip + nvr_cameraid  (so sánh đúng kiểu dữ liệu của cột)
//   2) như 1) nhưng so sánh dạng chữ đã TRIM (khác khoảng trắng / kiểu cột)
//   3) ipaddress              (IP camera)
//   4) nvr_ip + name          (tên camera)
const MATCHERS = [
    { name: 'nvr_ip + nvr_cameraid', ok: v => v.nvrIp && v.camId,
      where: n => `nvr_ip = $${n} AND nvr_cameraid = $${n + 1}`, args: v => [v.nvrIp, v.camId] },
    { name: 'nvr_ip + nvr_cameraid (text, trim)', ok: v => v.nvrIp && v.camId,
      where: n => `TRIM(nvr_ip::text) = TRIM($${n}::text) AND TRIM(nvr_cameraid::text) = TRIM($${n + 1}::text)`, args: v => [v.nvrIp, v.camId] },
    { name: 'ipaddress', ok: v => !!v.ip,
      where: n => `TRIM(ipaddress::text) = TRIM($${n}::text)`, args: v => [v.ip] },
    { name: 'nvr_ip + name', ok: v => v.nvrIp && v.name,
      where: n => `TRIM(nvr_ip::text) = TRIM($${n}::text) AND TRIM(name::text) = TRIM($${n + 1}::text)`, args: v => [v.nvrIp, v.name] }
];

// Cập nhật 1 camera: thử từng cách khớp. Trả về { rowCount, matchedBy } hoặc { error } (kèm lỗi SQL cuối cùng nếu có)
async function updateCameraRow(action, v) {
    const resolve = action === 'update_camera_abnormal' && v.remark !== null;   // có nguyên nhân -> status = '1' (trừ offline)
    let lastErr = null;

    for (const m of MATCHERS) {
        if (!m.ok(v)) continue;
        try {
            const mArgs = m.args(v);
            const check = await pool.query(
                `SELECT excludecreatedate FROM ${CAMERA_TABLE} WHERE ${m.where(1)} LIMIT 1`, mArgs);
            if (!check.rows.length) {
                logger.warn(`${CAMERA_TABLE}: không có dòng khớp theo [${m.name}]`);
                continue;
            }

            const params = [v.remark];
            const sets = ['excludecamera = $1'];
            if (action === 'update_exception') {
                sets.push(`excludeupdatedate = $${params.push(v.now)}`);
            } else {
                // excludecreatedate chỉ ghi lần đầu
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
            logger.error(`Khớp theo [${m.name}] lỗi`, err.message);
        }
    }
    return { error: lastErr ? lastErr.message : null };
}

// Khi không khớp dòng nào: lấy vài dòng gần giống để biết dữ liệu thật đang lưu thế nào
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
        logger.warn(`${CAMERA_TABLE} có ${total.rows[0].n} dòng. Dòng gần giống: ${rows || '(không có)'}`);
        return `${CAMERA_TABLE} có ${total.rows[0].n} dòng; dòng gần giống: ${rows || 'không có'}`;
    } catch (err) {
        return `không đọc được ${CAMERA_TABLE}: ${err.message}`;
    }
}

// ---------------------------------------------------------------------------
// Bảng bản ghi camera offline + tiến độ xử lý (cùng bảng với app Flask camera_offline_record)
// process_status: 'Not Start' | 'Ongoing' | 'Close'  (chỉ đếm / hiển thị các giá trị này)
// ---------------------------------------------------------------------------
const PROCESS_TABLE = 'itsec_camera_offline_record';
const PROCESS_KEY_BY_STATUS = { 'Not Start': 'not_start', 'Ongoing': 'ongoing', 'Close': 'close' };
const PROCESS_STATUS_LIST = "('Not Start', 'Ongoing', 'Close')";

// Kiểm tra config lúc khởi động để phát hiện thiếu SQL sớm
(function validateConfig() {
    if (!config.db) logger.warn('config.db is missing');
    if (!DASHBOARD_KEYS.length) logger.warn('config.queries.dashboard is empty');

    const cam = Q.dashboard?.camera || {};
    ['abnormal', 'normal', 'covered'].forEach(k => {
        if (!cam[k]) logger.warn(`dashboard.camera.${k} is missing (số trên vòng tròn camera sẽ không có)`);
    });
    ['camera', 'camera_offline', 'camera_covered'].forEach(k => {
        if (!Q.detail?.[k]) logger.warn(`detail.${k} is missing (nút lọc camera sẽ trả bảng trống)`);
    });
    if (!Q.update?.exception) logger.info('queries.update.exception not set -> dùng câu UPDATE mặc định');
    if (Q.update?.camera_abnormal) logger.warn('queries.update.camera_abnormal trong config.json bị BỎ QUA (server dùng logic có đổi status). Có thể xóa mục này.');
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
// Layout cửa từ: upload PDF + gắn vị trí cửa từ. Trạng thái cửa từ lấy từ câu SQL queries.door_status (tùy chọn)
app.use('/api/doorlayout', doorLayoutRouter(pool, logger, { statusSql: Q.door_status }));
app.get('/health', (req, res) => res.json({ ok: true, mqtt: mqttClient.connected, time: nowString() }));

// --- Hỗ trợ so sánh mật khẩu (hiện chưa dùng vì đăng nhập qua LDAP) ---
function safeEqual(a, b) {
    const ha = crypto.createHash('sha256').update(String(a)).digest();
    const hb = crypto.createHash('sha256').update(String(b)).digest();
    return crypto.timingSafeEqual(ha, hb);
}

// ===========================================================================
// 5. ĐẨY DỮ LIỆU ĐỊNH KỲ LÊN MQTT
// ===========================================================================
const pad = n => String(n).padStart(2, '0');
function nowString() {
    const d = new Date();
    return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ` +
        `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

// Gói gửi đi: { camera: { abnormal, normal, covered, ... }, nvr: { abnormal, normal }, ..., updateTime }
// Số lượng bản ghi theo trạng thái xử lý: { not_start, ongoing, close }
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
    if (syncingDashboard) return;        // tránh chạy chồng nếu DB chậm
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
// Gửi { camera: "2026-11-16 09:00:00", ... } để index.html gán vào <key>-time-value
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

// SQL chỉ lấy từ config theo `type` (whitelist) -> client không thể chèn SQL
function resolveReadQuery(action, type, id) {
    switch (action) {
        case 'detail':     // cấp 1: danh sách lỗi. camera / camera_offline / camera_covered ... đều tra ở đây
            return { sql: Q.detail?.[type], params: [] };
        case 'subdetail':  // cấp 2: chi tiết từng người / thiết bị
            return { sql: Q.sub_detail?.[type], params: [id] };
        case 'all_detail': // nút View All
            return { sql: Q.allQueries?.[type], params: [] };
        default:
            return { sql: null, params: [] };
    }
}

// ---------------------------------------------------------------------------
// Ghi chú / lý do loại trừ camera
//   update_exception       : cập nhật excludecamera + excludeupdatedate
//   update_camera_abnormal : cập nhật excludecamera; excludecreatedate chỉ ghi lần đầu;
//                            camera bị che / xoay / đen / trắng có nguyên nhân -> status = '1'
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
    logger.info(`${action} params: nvr_ip=${v.nvrIp}, nvr_cameraid=${v.camId}, ip=${v.ip}, name=${v.name}, remark=${v.remark === null ? '(empty)' : 'có nội dung'}`);

    if (action !== 'update_exception' && action !== 'update_camera_abnormal') {
        return { success: false, error: `${action} is not supported` };
    }

    // Nếu config.json khai báo câu UPDATE riêng cho popup Ngoại lệ thì dùng đúng câu đó (tham số: remark, thời điểm, nvr_ip, nvr_cameraid)
    if (action === 'update_exception' && Q.update?.exception) {
        const r = await pool.query(Q.update.exception, [v.remark, v.now, v.nvrIp, v.camId]);
        return r.rowCount
            ? { success: true, rowCount: r.rowCount }
            : { success: false, error: `Không tìm thấy camera để cập nhật (nvr_ip=${v.nvrIp}, nvr_cameraid=${v.camId})` };
    }

    const result = await updateCameraRow(action, v);
    if (result.rowCount) return { success: true, rowCount: result.rowCount, matchedBy: result.matchedBy };

    const hint = await describeMissing(v);
    return {
        success: false,
        error: `Không tìm thấy camera trong ${CAMERA_TABLE} (nvr_ip=${v.nvrIp}, nvr_cameraid=${v.camId}, ip=${v.ip || '-'}, name=${v.name || '-'}). ` +
            (result.error ? `Lỗi SQL: ${result.error}. ` : '') + hint
    };
}

mqttClient.on('message', async (topic, message) => {
    const prefix = `${TOPIC}/request/`;
    if (!topic.startsWith(prefix)) return;
    const action = topic.slice(prefix.length);

    // Client yêu cầu làm mới thời gian cập nhật (không có requestId)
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

            // Cập nhật ngay số liệu dashboard + thời gian để người dùng thấy kết quả mới
            if (result.success) {
                await syncDashboardData();
                await syncGettime();
            }
            return;
        }

        // --- Đọc dữ liệu chi tiết ---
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
        // Luôn trả lời để giao diện không bị treo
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

        // Bước 1: Kiểm tra AD
        const isAuthenticated = await authenticateLDAP(username, password);
        if (!isAuthenticated) {
            return res.status(401).json({ success: false, message: 'Incorrect domain account or password' });
        }

        // Bước 2: Kiểm tra user trong DB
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

        // Bước 3: So sánh username
        if (user.empid.trim().toLowerCase() !== username.trim().toLowerCase()) {
            return res.status(403).json({ success: false, message: 'Account information does not match' });
        }

        return res.json({
            success: true,
            message: 'Login successful',
            token: signToken({ empid: user.empid }),   // dùng cho các API chỉnh sửa (upload layout, gắn cửa từ)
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

        const cameraIp = String(req.query.ip || '').trim().slice(0, 64);
        const nvrIp = String(req.query.nvr || '').trim().slice(0, 64);
        if (!cameraIp || !nvrIp) {
            return res.status(400).json({ success: false, message: 'Missing camera IP / NVR IP' });
        }

        const result = await pool.query(
            `SELECT nvr_ip, channel
               FROM itsec_camera_health
              WHERE TRIM(camera_ip::text) = $1
                AND TRIM(nvr_ip::text) = $2
                AND channel IS NOT NULL
              LIMIT 1`,
            [cameraIp, nvrIp]
        );

        if (!result.rows.length) {
            return res.status(404).json({ success: false, message: 'Camera channel not found in itsec_camera_health' });
        }

        const row = result.rows[0];
        const sourceNvr = String(row.nvr_ip || '').trim();
        const channel = String(row.channel || '').trim();
        if (!sourceNvr || !channel) {
            return res.status(404).json({ success: false, message: 'Camera NVR IP / channel is empty' });
        }

        const imageUrl = `https://qp.69.22.130/api/v1/camera-image/${encodeURIComponent(sourceNvr)}/${encodeURIComponent(channel)}`;
        const imageResponse = await fetch(imageUrl, {
            method: 'GET',
            headers: { 'Accept': 'image/*' },
            redirect: 'follow'
        });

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
// API số lượng bản ghi theo trạng thái xử lý (làm mới biểu đồ mini ngay sau khi sửa ở popup)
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
// Kiểm tra ngầm quyền chỉnh sửa theo mã nhân viên (dashboard dùng để ẩn cột ✎ trước khi đăng nhập)
// Chỉ phục vụ việc ẩn / hiện giao diện. Việc lưu dữ liệu vẫn phải đăng nhập (LDAP) và kiểm tra ở server.
// Quyền = emptype là 'admin' hoặc 'user_admin' trong itsec_itcontactlist (giống /api/login)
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
// 7. KHỞI CHẠY / TẮT
// ===========================================================================
const PORT = process.env.PORT || 3001;
const server = app.listen(PORT, () => {
    console.log('\n' + '='.repeat(50));
    logger.success(`🚀 SERVER RUNNING ON http://localhost:${PORT}`);
    logger.info(`Múi giờ hệ thống: ${process.env.TZ}`);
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