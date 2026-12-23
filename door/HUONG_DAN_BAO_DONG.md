# Hướng dẫn clone phần Báo động (Honeywell IP Alarm II)

File này ghi cụ thể từng bước để team dev dựng lại phần báo động trên Security Map cho giống bản đang chạy (nhấp nháy radar đỏ, tự nhảy tầng + zoom khi có báo động, còi kêu liên tục đến khi ngắt, gộp 1 pin với cửa, và bấm vào cảm biến hỏng/bypass là thấy rõ nguyên nhân để bảo trì).

## 1. Luồng dữ liệu đang chạy thực tế

```text
Honeywell IP Alarm II (14 tủ VISTA/IPM)
  -> Network Monitor poller đọc log SMB mỗi 2 giây (read-only)
  -> Ghi realtime vào PostgreSQL (network_monitor)
  -> Backend của team dev đọc DB bằng tài khoản otkanban (SELECT)
  -> Frontend poll /camera_map/<id>/state mỗi 2-3 giây để cập nhật UI
```

Team dev **không cần** kết nối SMB sang máy chủ Honeywell. Bên Network Monitor đã có sẵn poller chạy nền 24/7, tự đọc Contact-ID, tự bắt lỗi bàn phím `CHECK`/`FAULT`, tự tắt báo động khi nhận `CID 406/401`, và tự chụp ảnh từ NVR lưu sẵn vào `security_evidence`.

Nếu chỉ làm màn hình xem/giám sát (dùng `otkanban`):
- Set trong `window.CMAPCFG`: `canEdit: false`, `canDelete: false`, `isAdmin: false`.
- Giao diện sẽ tự ẩn các nút sửa/kéo thả/xóa pin, giữ nguyên toàn bộ giám sát realtime, auto-focus, còi báo động, xem lỗi bảo trì và xem ảnh bằng chứng.

Nếu sau này muốn dựng hệ thống độc lập có quyền ghi + poller riêng thì tạo bảng từ các file trong `db/migrations/` (chạy theo thứ tự `001` -> `004`, rồi `ip_alarm_001.sql` -> `ip_alarm_002.sql`) và tham khảo `backend_reference/services/ip_alarm_poller.py` (lưu ý mở SMB luôn dùng `mode="rb", share_access="rwd"` để không khóa file của phần mềm Honeywell).

---

## 2. Bước 1: Kiểm tra kết nối DB và các câu SQL cần dùng

Test thử bằng tài khoản `otkanban` trước:

```sql
SELECT
  (SELECT count(*) FROM public.camera_map)      AS maps,
  (SELECT count(*) FROM public.ip_alarm_panels) AS panels,
  (SELECT count(*) FROM public.ip_alarm_zones)  AS zones,
  (SELECT count(*) FROM public.ip_alarm_events) AS events;
```

Dưới đây là 5 câu query chính backend cần implement (đều đã chạy test OK bằng `otkanban`):

### 2.1. Endpoint `GET /camera_map/<map_id>/state` (polling 2-3 giây/lần)
Cần trả thêm 2 trường `alarm_stamp` và `active_alarms` trong JSON của `/state`. Lưu ý `active_alarms` lấy báo động đang kêu trên **tất cả các tầng**, không lọc theo `map_id` hiện tại, để người dùng đang xem tầng khác vẫn tự nhảy sang tầng có báo động.

```sql
-- 1) Fingerprint để frontend biết khi nào cần gọi lại /alarms
SELECT md5(COALESCE(string_agg(
    id || ':' || state || ':' || COALESCE(EXTRACT(EPOCH FROM updated_at)::bigint::text, '0'),
    ',' ORDER BY id), '')) AS alarm_stamp
FROM public.ip_alarm_zones
WHERE state <> 'normal' OR map_id IS NOT NULL OR linked_door_id IS NOT NULL;

-- 2) Toàn bộ các zone đang kêu báo động (mới nhất lên đầu)
SELECT z.id, z.panel_mac, p.name AS panel_name, p.panel_ip,
       z.zone_no, z.name, z.state, z.last_cid, z.last_cid_desc,
       to_char(z.active_since, 'YYYY-MM-DD HH24:MI:SS') AS active_since,
       to_char(z.last_event_at, 'YYYY-MM-DD HH24:MI:SS') AS last_event_at,
       z.linked_door_id, d.name AS door_name,
       COALESCE(d.map_id, z.map_id) AS map_id,
       m.name AS map_name,
       COALESCE(d.x, z.x) AS x,
       COALESCE(d.y, z.y) AS y
FROM public.ip_alarm_zones z
JOIN public.ip_alarm_panels p ON p.panel_mac = z.panel_mac
LEFT JOIN public.security_door d ON d.id = z.linked_door_id
LEFT JOIN public.camera_map m ON m.id = COALESCE(d.map_id, z.map_id)
WHERE z.state = 'alarm'
ORDER BY z.active_since DESC NULLS LAST, z.id;
```

### 2.2. Kiểm tra tủ nào đang yếu pin dự phòng (`panel_low_battery`)
Lấy danh sách `panel_mac` đang báo `SYSTEM LOBAT` hoặc có sự kiện `CID 302/309` gần nhất chưa phục hồi (`qualifier = 1`):

```sql
SELECT panel_mac FROM public.ip_alarm_panels WHERE last_keypad ILIKE '%LOBAT%'
UNION
SELECT panel_mac FROM (
    SELECT DISTINCT ON (panel_mac) panel_mac, qualifier
    FROM public.ip_alarm_events
    WHERE cid_code IN ('302', '309')
    ORDER BY panel_mac, occurred_at DESC, id DESC
) t WHERE t.qualifier = 1;
```

### 2.3. Endpoint `GET /camera_map/<map_id>/alarms`
Chỗ này nhớ lọc `z.map_id = $1 OR d.map_id = $1` để lấy đủ cả zone đặt pin riêng lẫn zone đã gắn vào cửa trên tầng đó:

```sql
SELECT z.id, z.panel_mac, p.name AS panel_name, p.panel_ip, p.online AS panel_online,
       z.zone_no, z.name, z.state, z.last_cid, z.last_cid_desc,
       to_char(z.active_since, 'YYYY-MM-DD HH24:MI:SS') AS active_since,
       to_char(z.last_event_at, 'YYYY-MM-DD HH24:MI:SS') AS last_event_at,
       z.linked_door_id, d.name AS door_name, d.map_id AS door_map_id,
       z.map_id, z.x, z.y
FROM public.ip_alarm_zones z
JOIN public.ip_alarm_panels p ON p.panel_mac = z.panel_mac
LEFT JOIN public.security_door d ON d.id = z.linked_door_id
WHERE z.map_id = $1 OR d.map_id = $1
ORDER BY z.id;
```

Gắn thêm vào từng object zone trước khi trả JSON:
- `panel_low_battery`: `true`/`false` theo kết quả mục 2.2.
- `cameras`: query từ `ip_alarm_zone_camera WHERE zone_id = ANY($ids) ORDER BY id`.
- `evidence_done`, `evidence_pending`, `evidence_failed`: đếm theo `capture_state` từ `security_evidence WHERE alarm_zone_id = ANY($ids)`.
- Format trả về: `{ "ok": true, "zones": [...], "active_alarms": [...] }`.

### 2.4. Endpoint `GET /camera_map/alarms/<zone_id>/events`
```sql
SELECT e.id,
       to_char(e.occurred_at, 'YYYY-MM-DD HH24:MI:SS') AS occurred_at,
       e.cid_code, e.qualifier, e.category, e.description, e.simulated,
       e.ack_by, to_char(e.ack_at, 'YYYY-MM-DD HH24:MI:SS') AS ack_at
FROM public.ip_alarm_events e
JOIN public.ip_alarm_zones z ON z.panel_mac = e.panel_mac AND z.zone_no = e.zone_no
WHERE z.id = $1
ORDER BY e.occurred_at DESC, e.id DESC
LIMIT 30;
```

### 2.5. Endpoint `GET /camera_map/alarms/<zone_id>/evidence` và xem ảnh
```sql
-- Danh sách bằng chứng (chưa lấy cột image bytea cho nhẹ)
SELECT id, nvr_ip, channel_id,
       to_char(event_time, 'YYYY-MM-DD HH24:MI:SS') AS event_time,
       person, card, direction, capture_state, people_seen,
       (image IS NOT NULL) AS has_image
FROM public.security_evidence
WHERE alarm_zone_id = $1
ORDER BY event_time DESC, id DESC
LIMIT 30;

-- Endpoint GET /camera_map/evidence/<id>/image -> trả binary với Content-Type: image/jpeg
SELECT image FROM public.security_evidence WHERE id = $1 AND image IS NOT NULL;
```

---

## 3. Bước 2: Logic trạng thái, gộp pin và bảng mã lỗi Honeywell

### 3.1. Phân biệt 3 loại pin trên mặt bằng
- Camera: hình tròn (xanh lá / vàng Hải quan / đỏ mất kết nối) + hình nón FOV.
- Cửa ra vào: hình vuông bo góc (nâu / xanh dương).
- Báo động IP Alarm: hình thoi xoay 45 độ:
  - `normal`: màu cam (`#ea580c`), icon chuông.
  - `alarm`: màu đỏ (`#dc2626`), phình to + 2 vòng sóng radar lan rộng, nhãn đỏ hiện cố định.
  - `trouble` (hỏng): nền xám đậm (`#334155`), viền vàng (`#f59e0b`), icon cờ lê vàng + chấm `!` góc trên phải.
  - `bypass` (tạm ngắt): màu xám (`#64748b`), icon chuông.

### 3.2. Gộp 1 pin khi cửa có gắn báo động
Nếu zone có `linked_door_id` và `door_map_id === plan.id` (cửa nằm trên đúng mặt bằng này):
- Không vẽ pin hình thoi riêng của zone nữa (tránh 2 pin chồng lên nhau).
- Vẽ thêm 1 chấm nhỏ `.alarm-badge-mini` ở góc trên phải của pin cửa:
  - Bình thường: chấm cam icon chuông.
  - Khi `state === 'alarm'`: pin cửa đổi sang đỏ nhấp nháy + 2 vòng radar giống pin báo động.
  - Khi `state === 'trouble'`: chấm góc chuyển sang nền xám viền vàng + icon cờ lê; bấm vào cửa thì thanh `#cdd-alarm` trong Door Drawer hiện luôn hộp thông báo lỗi bảo trì.

### 3.3. Bảng map mã lỗi từ `ip_alarm_zones.last_cid`
Khi người dùng click vào pin hỏng hoặc pin bypass, hàm `faultDetails(z)` trong `camera_map_alarms.js` map như sau:

| `state` | `last_cid` | Nguyên nhân thực tế | Gợi ý kiểm tra cho bảo trì |
|---|---|---|---|
| `alarm` | `110, 121-123, 130-135, 150` | Có người mở cửa / xâm nhập / báo cháy | Nhấp nháy đỏ, nhảy tầng, kêu còi, chụp ảnh AI |
| `normal` | `131 (qual=0)`, `406`, `401 (qual=1)` | Đóng cửa / Hủy báo động / Tắt hệ thống trên IP Alarm II | Tự dừng nhấp nháy & tắt còi |
| `trouble` | `CHECK` | Đứt dây tín hiệu hoặc mất giám sát cảm biến (từ bàn phím) | Kiểm tra dây tín hiệu, nguồn, điện trở EOL, module mở rộng |
| `trouble` | `FAULT` | Hở mạch (công tắc từ cửa hoặc tia hồng ngoại) | Kiểm tra nam châm cửa lệch/cửa kẹt mở, hoặc tia IR lệch/bị che |
| `trouble` | `381`, `382` | Mất tín hiệu giám sát cảm biến (tủ không nhận phản hồi) | Kiểm tra dây nối, module địa chỉ hoặc thay cảm biến |
| `trouble` | `383` | Công tắc chống cạy vỏ (Tamper) bị kích hoạt | Kiểm tra nắp vỏ cảm biến có hở không hoặc công tắc tamper hỏng |
| `trouble` | `384` | Cảm biến không dây yếu pin | Thay pin cảm biến |
| `bypass` | `570` | Zone đang bị tắt tạm thời (Bypass) trên IP Alarm II | Sẽ không kêu khi mở cửa (thường bảo vệ bypass do cửa mở liên tục hoặc cảm biến hỏng chờ sửa) |
| (cảnh báo tủ) | `302`, `309`, `SYSTEM LOBAT` | Pin dự phòng tủ trung tâm yếu | Hiện thanh cảnh báo vàng trong Drawer kèm tên & IP tủ |

---

## 4. Bước 3: Ghép Frontend theo đúng thứ tự

Frontend dùng JS/CSS thuần, không cần build tool. Chỉ cần Bootstrap 5 và FontAwesome 6.

### 4.1. Thứ tự nhúng CSS
`dark.css` phải đặt cuối cùng để override biến màu Dark mode:

```html
<link rel="stylesheet" href="/static/css/bootstrap.min.css">
<link rel="stylesheet" href="/static/css/all.min.css">
<link rel="stylesheet" href="/static/css/app.css">
<link rel="stylesheet" href="/static/css/camera_map_doors.css">
<link rel="stylesheet" href="/static/css/camera_map_alarms.css">
<link rel="stylesheet" href="/static/css/dark.css">
```

### 4.2. Các thẻ HTML bắt buộc của phần Báo động (copy từ `frontend/templates/camera_map.html`)
1. Thanh HUD báo động góc trên trái (trong `#cmap-viewport`):
   ```html
   <div class="cmap-hud-alerts" id="cmap-hud-alerts">
     <button type="button" class="cmap-alarm-btn" id="cmap-alarm-next" hidden></button>
     <button type="button" class="cmap-alarm-mute" id="cmap-alarm-mute" hidden></button>
     <button type="button" class="cmap-health-btn" id="cmap-health-next" hidden></button>
   </div>
   ```
2. 2 nút gạt trong menu `Layers -> Display`: `#cmap-alarm-autofocus` và `#cmap-alarm-sound`.
3. Drawer báo động bên phải `#cmap-alarm-drawer`, bên trong có:
   - Header (`#cad-head`, `#cad-icon`, `#cad-name`, `#cad-sub`)
   - Hộp chẩn đoán lỗi (`#cad-fault-wrap`)
   - Thanh chụp ảnh & nút thao tác (`#cad-cap-strip`, `#cad-acts`)
   - 3 tab: `#cad-pane-cams`, `#cad-pane-events`, `#cad-pane-evi`
4. Thanh báo động bên trong Door Drawer: `<div class="cdd-alarm" id="cdd-alarm"></div>`.

### 4.3. Thứ tự nhúng JS (không được đảo thứ tự)
Đặt khối JSON `window.CMAPCFG` trước, rồi load lần lượt:

```html
<script src="/static/js/theme.js"></script>
<script src="/static/js/camera_map.js"></script>        <!-- khởi tạo window.CmapCore -->
<script src="/static/js/camera_map_doors.js"></script>  <!-- khởi tạo window.CmapDoors -->
<script src="/static/js/camera_map_alarms.js"></script> <!-- khởi tạo window.CmapAlarms -->
<script src="/static/js/camera_map_regions.js"></script><!-- bỏ qua nếu không dùng vẽ vùng -->
```

Nếu không dùng Jinja2 thì lấy sẵn bộ chuỗi dịch `en`/`vi`/`zh` từ `frontend/i18n/security_map_i18n.json` nhét vào `window.CMAPCFG.t`.

---

## 5. Bước 4: Cơ chế Auto-Focus và Còi kêu liên tục

Nếu team dev dùng nguyên 3 file JS kèm theo thì phần này đã chạy sẵn. Nếu viết lại bằng React/Vue thì chú ý đúng các luồng sau:

1. **Nhận diện báo động mới:**
   - Lần load trang đầu tiên chỉ lưu snapshot `seenActive[zone.id] = active_since` để không giật màn hình vì báo động cũ đã kêu từ trước.
   - Từ lần poll thứ 2 trở đi, nếu có zone mới xuất hiện trong `active_alarms` (hoặc `active_since` đổi), kích hoạt còi và Auto-Focus.
2. **Auto-Focus khi có báo động:**
   - Nếu đang ở chế độ Edit thì chỉ hiện thông báo toast, không tự nhảy trang tránh mất thao tác kéo thả.
   - Nếu đang bật filter Legend khác (vd đang lọc camera offline) thì tự xóa filter để pin báo động không bị làm mờ.
   - Chuyển sang `top.map_id` và zoom `3.5x` vào đúng tọa độ `(x, y)` của pin/cửa đang báo động. **Không tự mở Drawer** để bảo vệ nhìn thoáng cả mặt bằng và vòng radar đỏ.
3. **Còi Web Audio kêu liên tục + nút Tắt còi:**
   - Dùng `AudioContext` phát 2 tông tần số `880Hz` / `1175Hz` lặp mỗi `1.6 giây` (`setInterval`), không cần tải file mp3.
   - Do trình duyệt chặn âm thanh tự phát trước khi user tương tác, phải lắng nghe `pointerdown` và `keydown` để gọi `audioCtx.resume()` rồi gọi lại `syncAlarmSiren()`.
   - Nút `Tắt còi` (`#cmap-alarm-mute`) cạnh banner đỏ chỉ tắt tiếng cho đợt báo động hiện tại (`sirenSilenced = true`). Khi có **báo động mới** xảy ra thì tự reset `sirenSilenced = false` để còi kêu lại.
   - Khi `active_alarms.length === 0` (đã ngắt trên IP Alarm II hoặc bấm Xác nhận), gọi `clearInterval` dừng còi ngay và ẩn nút `Tắt còi`.

---

## 6. Mấy lỗi dễ dính khi clone lại

- **Báo sai "plan was replaced / reloaded" khi Auto-Focus chuyển tầng:** trong `loadMap()` phải reset `lastRev = null` ngay trước khi fetch tầng mới, và sau khi `poll()` phát event `alarms` phải check lại `if (!plan || plan.id !== polledId) return;` trước khi so sánh `image_rev`.
- **Click vào Drawer báo động mà bị đóng Drawer hoặc kéo bản đồ:** kiểm tra danh sách selector chặn sự kiện click ở `camera_map.js` phải có đủ `.cmap-alarm-drawer` và `.cmap-door-drawer`.
- **Pin lỗi cảm biến bị nhầm với pin bình thường:** giữ đúng phân biệt màu (bình thường = thoi cam, hỏng = thoi xám viền vàng + cờ lê + `!`, báo động = đỏ nhấp nháy + sóng radar).
- **Chưa lọc quyền NVR IT:** nếu app ngoài dành cho bảo vệ không được xem camera phòng máy IT, nhớ lọc `it_only = FALSE` khi join `infra_nvr_targets`.

---

## 7. Kiểm tra nhanh sau khi ghép xong

1. Chạy thử 5 câu SQL ở Bước 1 bằng user `otkanban` xem có ra đủ dữ liệu không, đồng thời thử chạy `DELETE FROM ip_alarm_zones WHERE id = -1` để chắc chắn user bị chặn quyền ghi.
2. Mở một tầng đang có cảm biến hỏng (`F5-2F`, `F5-1F`, `F5-3F`) -> bấm vào pin có biểu tượng cờ lê xem có hiện đủ mã lỗi (`CID 382`/`CHECK`/`FAULT`), nguyên nhân, gợi ý kiểm tra và mốc thời gian không.
3. Mở tầng có zone bypass (`F1-2F`, `F2-1F`) -> bấm vào pin xám xem có hiện hộp giải thích `CID 570` không; bật thử Dark mode kiểm tra độ rõ chữ.
4. Mock trả về 1 phần tử trong `active_alarms` thuộc tầng khác -> xác nhận màn hình tự nhảy tầng, zoom `3.5x`, sóng radar đỏ rộng, còi lặp đều `1.6s`, bấm `Tắt còi` dừng kêu, trả `active_alarms: []` thì tắt nháy và tắt còi hoàn toàn.
