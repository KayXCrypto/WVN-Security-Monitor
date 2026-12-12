// authToken.js — token đăng nhập ký số (HMAC), không cần lưu trên server.
// Server cấp token sau khi đăng nhập LDAP thành công (và đã kiểm tra quyền admin / user_admin);
// các API chỉnh sửa (upload layout, gắn cửa từ) kiểm tra token này ở header X-Auth-Token.
//
// Khóa ký: đặt biến môi trường AUTH_SECRET (chuỗi ngẫu nhiên dài). Không đặt thì mỗi lần khởi động
// server sinh khóa mới -> mọi token cũ mất hiệu lực khi restart (an toàn nhưng phải đăng nhập lại).
import crypto from 'crypto';

const SECRET = process.env.AUTH_SECRET || crypto.randomBytes(32).toString('hex');
export const TOKEN_TTL_MS = 30 * 60 * 1000;

const b64 = (buf) => Buffer.from(buf).toString('base64url');

export function signToken(payload, ttlMs = TOKEN_TTL_MS) {
    const body = b64(JSON.stringify({ ...payload, exp: Date.now() + ttlMs }));
    const sig = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
    return `${body}.${sig}`;
}

// Trả về payload ({ empid, exp, ... }) nếu token hợp lệ và còn hạn, ngược lại null
export function verifyToken(token) {
    if (typeof token !== 'string') return null;
    const [body, sig] = token.split('.');
    if (!body || !sig) return null;

    const expect = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
    const a = Buffer.from(sig), b = Buffer.from(expect);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

    try {
        const data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
        if (!data.exp || data.exp < Date.now()) return null;
        return data;
    } catch (e) {
        return null;
    }
}