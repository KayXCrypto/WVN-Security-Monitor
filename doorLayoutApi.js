// doorLayoutApi.js — API layout cửa từ: upload PDF -> ảnh nền, gắn / di chuyển / xóa vị trí cửa từ.
// Xem: GET (ai cũng xem được).  Sửa: bắt buộc token đăng nhập (header X-Auth-Token, xem authToken.js).
// Chuyển PDF -> PNG: ưu tiên script Python (pdf_to_png.py, thư viện PyMuPDF: pip install pymupdf),
// không có thì dùng pdftoppm (gói poppler-utils). Chọn bằng biến môi trường:
//   PDF_CONVERTER = auto (mặc định) | python | pdftoppm        PYTHON_BIN = python3 (hoặc đường dẫn python trong venv)
import express from 'express';
import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { verifyToken } from './authToken.js';

const MAX_PDF_BYTES = 50 * 1024 * 1024;

const DDL = `
CREATE TABLE IF NOT EXISTS itsec_camera_map_door_marker (
    id SERIAL PRIMARY KEY,
    map_id INT NOT NULL REFERENCES itsec_camera_map(id) ON DELETE CASCADE,
    door_ref TEXT NOT NULL DEFAULT '',
    label TEXT NOT NULL DEFAULT '',
    x DOUBLE PRECISION NOT NULL CHECK (x >= 0 AND x <= 1),
    y DOUBLE PRECISION NOT NULL CHECK (y >= 0 AND y <= 1),
    note TEXT NOT NULL DEFAULT '',
    created_by TEXT,
    updated_by TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_camera_map_door_marker_map
    ON itsec_camera_map_door_marker(map_id);
`;

const OFFLINE = new Set(['offline', '0', 'abnormal', 'error', 'fault', 'disconnected', 'down', 'false', 'f']);
const ONLINE = new Set(['online', '1', 'normal', 'ok', 'connected', 'up', 'true', 't']);
function normStatus(v) {
    const s = String(v ?? '').trim().toLowerCase();
    if (OFFLINE.has(s)) return 'offline';
    if (ONLINE.has(s)) return 'online';
    return 'unknown';
}
const normRef = (v) => String(v ?? '').trim().toLowerCase();

const clampInt = (v, lo, hi, def) => {
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def;
};
const text = (v, max) => String(v ?? '').trim().slice(0, max);

function runCmd(cmd, args, timeout) {
    return new Promise((resolve, reject) => {
        execFile(cmd, args, { timeout, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
            if (err) { err.stderr = String(stderr || ''); return reject(err); }
            resolve(stdout);
        });
    });
}

function pngSize(buf) {
    if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error('Kết quả chuyển đổi không phải ảnh PNG');
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

const PDF_CONVERTER = String(process.env.PDF_CONVERTER || 'auto').toLowerCase();
const PYTHON_BIN = process.env.PYTHON_BIN || 'python';
const PY_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'pdf_to_png.py');

const firstLine = (t) => String(t || '').split('\n').map((x) => x.trim()).find(Boolean) || '';

// Bộ chuyển 1: Python + PyMuPDF. Gắn noConverter = true nếu thiếu python / thiếu PyMuPDF (để chuyển sang bộ dự phòng)
async function convertWithPython(inFile, outFile, page, size) {
    try {
        await runCmd(PYTHON_BIN, [PY_SCRIPT, inFile, outFile, String(page), String(size)], 90000);
    } catch (e) {
        if (e.code === 'ENOENT' || e.code === 3) { e.noConverter = true; e.why = e.code === 3 ? 'PyMuPDF chưa được cài (pip install pymupdf)' : `không tìm thấy ${PYTHON_BIN}`; throw e; }
        throw new Error('Không chuyển được PDF: ' + (firstLine(e.stderr) || e.message));
    }
}

// Bộ chuyển 2: pdftoppm (poppler-utils)
async function convertWithPdftoppm(inFile, outFile, page, size) {
    try {
        await runCmd('pdftoppm', ['-png', '-singlefile', '-f', String(page), '-l', String(page),
            '-scale-to', String(size), inFile, outFile.replace(/\.png$/, '')], 90000);
    } catch (e) {
        if (e.code === 'ENOENT') { e.noConverter = true; e.why = 'chưa cài pdftoppm (gói poppler-utils)'; throw e; }
        throw new Error('Không chuyển được PDF: ' + (firstLine(e.stderr) || e.message));
    }
}

// Chuyển 1 trang PDF thành PNG, cạnh dài nhất = size pixel
async function pdfToPng(pdf, page, size) {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'doorpdf-'));
    try {
        const inFile = path.join(dir, 'in.pdf');
        const outFile = path.join(dir, 'out.png');
        await fs.promises.writeFile(inFile, pdf);

        const steps = [];
        if (PDF_CONVERTER !== 'pdftoppm') steps.push(['python', convertWithPython]);
        if (PDF_CONVERTER !== 'python') steps.push(['pdftoppm', convertWithPdftoppm]);

        const missing = [];
        let done = false;
        for (const [name, fn] of steps) {
            try {
                await fn(inFile, outFile, page, size);
                done = true;
                break;
            } catch (e) {
                if (!e.noConverter) throw e;            // lỗi do file PDF -> báo ngay, không thử bộ khác
                missing.push(`${name}: ${e.why}`);
            }
        }
        if (!done) throw new Error('Server chưa có bộ chuyển PDF (' + missing.join('; ') + ')');

        const data = await fs.promises.readFile(outFile);
        return { data, ...pngSize(data) };
    } finally {
        fs.promises.rm(dir, { recursive: true, force: true }).catch(() => { });
    }
}

export default function doorLayoutRouter(pool, logger = console, opts = {}) {
    const r = express.Router();
    const statusSql = opts.statusSql || '';

    pool.query(DDL).catch((e) => logger.error?.('[doorlayout] không tạo được bảng itsec_camera_map_door_marker: ' + e.message));

    const safe = (fn) => async (req, res) => {
        try { await fn(req, res); }
        catch (e) {
            logger.error?.('[doorlayout] ' + e.message);
            res.status(500).json({ ok: false, error: e.message });
        }
    };

    function auth(req, res, next) {
        const t = verifyToken(String(req.headers['x-auth-token'] || ''));
        if (!t) return res.status(401).json({ ok: false, error: 'Login required' });
        req.user = String(t.empid || '');
        next();
    }
    const num = (v) => (v === null || v === undefined ? null : Number(v));

    // ───────── Xem ─────────
    r.get('/maps', safe(async (req, res) => {
        const { rows } = await pool.query(`
            SELECT m.id, m.name, m.building, m.sort_order, m.width, m.height, m.mime,
                   EXTRACT(EPOCH FROM m.updated_at)::bigint AS version, m.image_rev,
                   (SELECT COUNT(*) FROM itsec_camera_map_door_marker k WHERE k.map_id = m.id)::int AS pins
            FROM itsec_camera_map m
            ORDER BY m.building, m.sort_order, m.name`);
        res.json({ ok: true, maps: rows.map((m) => ({ ...m, version: num(m.version) })) });
    }));

    r.get('/:id/image', safe(async (req, res) => {
        const id = Number(req.params.id);
        if (!Number.isInteger(id)) return res.sendStatus(400);
        const { rows } = await pool.query(
            `SELECT image, mime, image_rev, EXTRACT(EPOCH FROM updated_at)::bigint AS v FROM itsec_camera_map WHERE id = $1`, [id]);
        if (!rows.length) return res.sendStatus(404);
        const { image, mime, image_rev, v } = rows[0];
        const etag = `"door${id}-${image_rev}-${v}"`;
        res.set({ ETag: etag, 'Cache-Control': 'private, no-cache', 'X-Content-Type-Options': 'nosniff' });
        if (req.headers['if-none-match'] === etag) return res.sendStatus(304);
        res.type(mime).send(image);
    }));

    r.get('/:id/markers', safe(async (req, res) => {
        const id = Number(req.params.id);
        if (!Number.isInteger(id)) return res.status(400).json({ ok: false, error: 'bad id' });
        const { rows } = await pool.query(
            `SELECT id, map_id, door_ref, label, x, y, note FROM itsec_camera_map_door_marker WHERE map_id = $1 ORDER BY id`, [id]);

        // Mapping door_ref = ipaddress trong itsec_magnetdoor_offline.
        // Có thể override bằng queries.door_status (phải trả ref, name, ipaddress, status, offlineminute, offlinetime, updatedate).
        let infoMap = new Map();
        try {
            if (statusSql) {
                const mapped = (await pool.query(statusSql)).rows;
                mapped.forEach((item) => infoMap.set(normRef(item.ref), item));
            } else if (rows.length) {
                const refs = rows.map((m) => String(m.door_ref || '').trim()).filter(Boolean);
                if (refs.length) {
                    const info = await pool.query(
                        `SELECT ipaddress AS ref, name, ipaddress, status,
                                round(offlineminute::numeric / 60, 1) AS hours,
                                TO_CHAR(offlinetime, 'YYYY-MM-DD HH24:MI:SS') AS offlinetime,
                                TO_CHAR(updatedate, 'YYYY-MM-DD HH24:MI:SS') AS updatedate
                           FROM itsec_magnetdoor_offline
                          WHERE ipaddress::text = ANY($1::text[])
                          ORDER BY updatedate DESC`,
                        [refs]
                    );
                    info.rows.forEach((item) => {
                        const key = normRef(item.ref);
                        if (!infoMap.has(key)) infoMap.set(key, item);
                    });
                }
            }
        } catch (e) {
            logger.error?.('[doorlayout] mapping magnet door lỗi: ' + e.message);
        }
        res.json({
            ok: true,
            markers: rows.map((m) => {
                const info = infoMap.get(normRef(m.door_ref)) || {};
                return {
                    ...m, ...info,
                    status: info.status == null ? 'unknown' : (String(info.status) === '1' ? 'normal' : 'offline')
                };
            })
        });
    }));

    // ───────── Upload PDF (cần đăng nhập) ─────────
    //  POST /upload?name=...&building=...&page=1&size=4000[&replace=<id>]   body = nội dung file PDF
    r.post('/upload', auth, express.raw({ type: () => true, limit: MAX_PDF_BYTES }), safe(async (req, res) => {
        const pdf = req.body;
        if (!Buffer.isBuffer(pdf) || pdf.length < 8 || pdf.subarray(0, 5).toString('latin1') !== '%PDF-') {
            return res.status(400).json({ ok: false, error: 'File không phải PDF' });
        }
        const page = clampInt(req.query.page, 1, 999, 1);
        const size = clampInt(req.query.size, 1000, 8000, 4000);
        const replaceId = req.query.replace ? Number(req.query.replace) : null;

        const img = await pdfToPng(pdf, page, size);

        if (replaceId) {
            const up = await pool.query(
                `UPDATE itsec_camera_map SET image = $1, width = $2, height = $3, mime = 'image/png',
                        image_rev = COALESCE(image_rev, 0) + 1, updated_at = now() WHERE id = $4 RETURNING id`,
                [img.data, img.width, img.height, replaceId]);
            if (!up.rows.length) return res.status(404).json({ ok: false, error: 'Không tìm thấy layout cần thay' });
            logger.info?.(`[doorlayout] ${req.user} thay ảnh layout #${replaceId} (${img.width}x${img.height})`);
            return res.json({ ok: true, id: replaceId, width: img.width, height: img.height });
        }

        const name = text(req.query.name, 100);
        if (!name) return res.status(400).json({ ok: false, error: 'Thiếu tên layout' });
        const ins = await pool.query(
            `INSERT INTO itsec_camera_map (name, building, width, height, mime, image, image_rev, updated_at)
             VALUES ($1, $2, $3, $4, 'image/png', $5, 1, now()) RETURNING id`,
            [name, text(req.query.building, 100), img.width, img.height, img.data]);
        logger.info?.(`[doorlayout] ${req.user} tạo layout #${ins.rows[0].id} "${name}" (${img.width}x${img.height})`);
        res.json({ ok: true, id: ins.rows[0].id, width: img.width, height: img.height });
    }));

    // ───────── Sửa tên / xóa layout ─────────
    r.patch('/:id', auth, safe(async (req, res) => {
        const id = Number(req.params.id);
        if (!Number.isInteger(id)) return res.status(400).json({ ok: false, error: 'bad id' });
        const name = text(req.body?.name, 100);
        if (!name) return res.status(400).json({ ok: false, error: 'Thiếu tên layout' });
        const up = await pool.query(
            `UPDATE itsec_camera_map SET name = $1, building = $2, updated_at = now() WHERE id = $3 RETURNING id`,
            [name, text(req.body?.building, 100), id]);
        if (!up.rows.length) return res.status(404).json({ ok: false, error: 'Không tìm thấy layout' });
        res.json({ ok: true });
    }));

    r.delete('/:id', auth, safe(async (req, res) => {
        const id = Number(req.params.id);
        if (!Number.isInteger(id)) return res.status(400).json({ ok: false, error: 'bad id' });
        const del = await pool.query(`DELETE FROM itsec_camera_map WHERE id = $1 RETURNING id`, [id]);
        if (!del.rows.length) return res.status(404).json({ ok: false, error: 'Không tìm thấy layout' });
        logger.info?.(`[doorlayout] ${req.user} xóa layout #${id}`);
        res.json({ ok: true });
    }));

    // ───────── Vị trí cửa từ ─────────
    function readMarker(body) {
        const x = Number(body?.x), y = Number(body?.y);
        if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) return null;
        return { x, y, label: text(body?.label, 100), door_ref: text(body?.door_ref, 100), note: text(body?.note, 500) };
    }

    r.post('/:id/markers', auth, safe(async (req, res) => {
        const id = Number(req.params.id);
        if (!Number.isInteger(id)) return res.status(400).json({ ok: false, error: 'bad id' });
        const m = readMarker(req.body);
        if (!m) return res.status(400).json({ ok: false, error: 'Vị trí không hợp lệ' });
        const ins = await pool.query(
            `INSERT INTO itsec_camera_map_door_marker (map_id, door_ref, label, x, y, note, created_by, updated_by)
             SELECT id, $2, $3, $4, $5, $6, $7, $7 FROM itsec_camera_map WHERE id = $1 RETURNING id`,
            [id, m.door_ref, m.label, m.x, m.y, m.note, req.user]);
        if (!ins.rows.length) return res.status(404).json({ ok: false, error: 'Không tìm thấy layout' });
        res.json({ ok: true, id: ins.rows[0].id });
    }));

    r.put('/markers/:mid', auth, safe(async (req, res) => {
        const mid = Number(req.params.mid);
        if (!Number.isInteger(mid)) return res.status(400).json({ ok: false, error: 'bad id' });
        const m = readMarker(req.body);
        if (!m) return res.status(400).json({ ok: false, error: 'Vị trí không hợp lệ' });
        const up = await pool.query(
            `UPDATE itsec_camera_map_door_marker SET door_ref = $1, label = $2, x = $3, y = $4, note = $5,
                    updated_by = $6, updated_at = now() WHERE id = $7 RETURNING id`,
            [m.door_ref, m.label, m.x, m.y, m.note, req.user, mid]);
        if (!up.rows.length) return res.status(404).json({ ok: false, error: 'Không tìm thấy cửa từ' });
        res.json({ ok: true });
    }));

    r.delete('/markers/:mid', auth, safe(async (req, res) => {
        const mid = Number(req.params.mid);
        if (!Number.isInteger(mid)) return res.status(400).json({ ok: false, error: 'bad id' });
        const del = await pool.query(`DELETE FROM itsec_camera_map_door_marker WHERE id = $1 RETURNING id`, [mid]);
        if (!del.rows.length) return res.status(404).json({ ok: false, error: 'Không tìm thấy cửa từ' });
        res.json({ ok: true });
    }));

    // Lỗi từ middleware (ví dụ file vượt giới hạn) -> JSON thay vì trang HTML
    r.use((err, req, res, next) => {
        const tooBig = err.type === 'entity.too.large';
        res.status(tooBig ? 413 : (err.status || 500)).json({
            ok: false,
            error: tooBig ? `File quá lớn (tối đa ${MAX_PDF_BYTES / 1024 / 1024} MB)` : err.message
        });
    });

    return r;
}