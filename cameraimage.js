import https from 'https';
import net from 'net';
import express from 'express';

const TIMEOUT_MS = 10 * 1000;
const MAX_BYTES = 5 * 1024 * 1024;

export default function cameraImageRouter(logger, options = {}) {
    const baseUrl = options.baseUrl || 'https://10.69.22.130';
    const apiKey = process.env.CAMERA_IMAGE_API_KEY || options.apiKey;
    // Tương đương curl -k, chỉ áp dụng cho các request lấy ảnh
    const agent = new https.Agent({ rejectUnauthorized: false, keepAlive: true, maxSockets: 8 });

    if (!apiKey) logger.warn('cameraImage.apiKey is missing (không lấy được ảnh camera)');

    // Lấy ảnh thumb của 1 camera, trả về { buffer, contentType }
    function camera_image(nvrIp, cameraId) {
        return new Promise((resolve, reject) => {
            const url = new URL(`/api/v1/camera-image/${nvrIp}/${cameraId}`, baseUrl);
            const req = https.get(url, {
                agent,
                headers: { 'X-API-Key': apiKey },
                signal: AbortSignal.timeout(TIMEOUT_MS) // giới hạn tổng thời gian
            }, res => {
                const contentType = res.headers['content-type'] || '';
                if (res.statusCode !== 200 || !contentType.startsWith('image/')) {
                    res.resume();
                    const err = new Error(`Camera API trả về HTTP ${res.statusCode} (${contentType || 'không có content-type'})`);
                    err.status = res.statusCode === 404 ? 404 : 502;
                    return reject(err);
                }

                const chunks = [];
                let size = 0;
                res.on('data', chunk => {
                    size += chunk.length;
                    if (size > MAX_BYTES) return req.destroy(new Error('Ảnh quá lớn'));
                    chunks.push(chunk);
                });
                res.on('end', () => resolve({ buffer: Buffer.concat(chunks), contentType }));
                res.on('error', reject);
            });
            req.on('error', reject);
        });
    }

    const router = express.Router();

    // GET /api/camera-image?nvr_ip=...&channel=...
    // GET /api/camera-image/:nvrIp/:cameraId
    router.get(['/', '/:nvrIp/:cameraId'], async (req, res) => {
        const nvrIp = String(req.params.nvrIp || req.query.nvr_ip || '').trim();
        const cameraId = String(req.params.cameraId || req.query.channel || '').trim();

        // Chỉ nhận IPv4 + số kênh, tránh chèn đường dẫn lạ sang API nội bộ
        if (!net.isIPv4(nvrIp) || !/^\d{1,4}$/.test(cameraId)) {
            return res.status(400).json({ success: false, message: 'Invalid nvr_ip / nvr_cameraid' });
        }
        if (!apiKey) {
            return res.status(500).json({ success: false, message: 'Camera API key is not configured' });
        }

        try {
            const { buffer, contentType } = await camera_image(nvrIp, cameraId);
            res.set('Content-Type', contentType);
            res.set('Cache-Control', 'private, max-age=60'); // trình duyệt giữ ảnh 60 giây
            res.send(buffer);
        } catch (err) {
            logger.error(`camera_image ${nvrIp}/${cameraId} failed`, err.message);
            res.status(err.status || 502).json({ success: false, message: err.message });
        }
    });

    return router;
}