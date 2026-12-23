// --- BIẾN TOÀN CỤC (FIX LỖI DEFINED) ---[cite: 2]
        let CURRENT_DETAIL_DATA = null;
        let CURRENT_TYPE = "";
        let PREVIOUS_TYPE = "";
        let CURRENT_LANG = localStorage.getItem('lang') || 'zh';

        // --- QUẢN LÝ NGÔN NGỮ ---[cite: 2, 3]
        function setLanguage(lang) {
            CURRENT_LANG = lang;
            localStorage.setItem('lang', lang);
            const dict = window.i18n[lang];
            if (!dict) return;

            document.getElementById('contact-title-text').textContent = dict.contact_title;
            document.getElementById('title').textContent = dict.title;

            const keys = ['camera', 'nvr', 'face', 'hr_face', 'perm', 'accesscontrol', 'hr_door'];
            keys.forEach(key => {
                const titleEl = document.getElementById(`${key}-title-text`);
                if (titleEl) titleEl.textContent = dict[key];

                const unit = key.includes('hr') ? dict.unit_ren : dict.unit_tai;
                const abnormalLabel = document.querySelector(`#${key}-abnormal + .circle-label`);
                if (abnormalLabel) abnormalLabel.textContent = `${dict.abnormal}(${unit})`;

                const normalLabel = document.querySelector(`#${key}-normal + .circle-label`);
                if (normalLabel) normalLabel.textContent = `${dict.normal}(${unit})`;

                // THAY ĐỔI TẠI ĐÂY: Chỉ ghi đè phần chữ, không ảnh hưởng phần số thời gian
                const timeTitleEl = document.getElementById(`${key}-time-title-text`);
                if (timeTitleEl && dict.update_time) {
                    timeTitleEl.textContent = dict.update_time;
                }
            });

            document.querySelectorAll('.lang-switch span').forEach(el => el.classList.remove('active'));
            document.getElementById(`lang-${lang}`).classList.add('active');
        }


        // --- KẾT NỐI MQTT ---[cite: 2, 4]
        const mqttClient = mqtt.connect('wss://wvnitsec.wistron.com/mqtt');

        mqttClient.on('connect', () => {
            console.log("MQTT Connected");
            mqttClient.subscribe('wvn/security/dashboard');
            mqttClient.subscribe('wvn/security/contacts');
            mqttClient.subscribe('wvn/security/response/#');
        });

        mqttClient.on('message', (topic, message) => {
            const data = JSON.parse(message.toString());
            if (topic === 'wvn/security/dashboard') {
                updateDashboardUI(data);
            } else if (topic === 'wvn/security/contacts') {
                renderContacts(data);
            }
        });

        // --- CẬP NHẬT GIAO DIỆN CHÍNH (FIX LỖI UNDEFINED) ---[cite: 2]
        function updateDashboardUI(data) {
            Object.keys(data).forEach(key => {
                const abnormalEl = document.getElementById(`${key}-abnormal`);
                const normalEl = document.getElementById(`${key}-normal`);
                if (abnormalEl && normalEl) {
                    abnormalEl.textContent = data[key].abnormal;
                    normalEl.textContent = data[key].normal;
                    if (data[key].abnormal > 0) {
                        abnormalEl.classList.add('blink');
                        abnormalEl.classList.remove('is-zero');
                    } else {
                        abnormalEl.classList.remove('blink');
                        abnormalEl.classList.add('is-zero');
                    }
                }
            });
        }


        async function viewAllDetail() {
            console.log('View all data')
            // Chỉ áp dụng cho các loại có dữ liệu phân tầng
            const supportAll = ['hr_face', 'hr_door', 'perm'];
            if (!supportAll.includes(CURRENT_TYPE)) return;

            const dict = window.i18n[CURRENT_LANG];
            const titleEl = document.getElementById('modal-title');
            const typeMapping = {
                'hr_face': 'all_hrface',
                'hr_door': 'all_hrdoor',
                'perm': 'all_perm'
            };

            const allType = typeMapping[CURRENT_TYPE];

            // Đổi tiêu đề Modal để người dùng biết đang xem tất cả
            titleEl.innerHTML = `
        <button onclick="openModal(PREVIOUS_TYPE)" class="btn-back"> ← Back </button> 
        <span style="margin-left:10px">ALL - ${dict[CURRENT_TYPE]} - ${dict.abnormal_detail}</span>`;

            try {
                // Gửi yêu cầu lấy TOÀN BỘ dữ liệu chi tiết qua MQTT
                const data = await getMqttData('wvn/security/request/all_detail', { type: allType });
                CURRENT_DETAIL_DATA = data;
                console.log(data)

                // Vẽ lại bảng với dữ liệu chi tiết đầy đủ (isSub = true để lấy đúng cột)
                renderTable(data.rows, CURRENT_TYPE, true);
            } catch (e) {
                console.error("View All Error:", e);
            }
        }

        function renderContacts(data) {
            document.getElementById('contact-body').innerHTML = data.map(r =>
                `<tr><td>${r.function}</td><td>${r.name}</td><td>${r.teams}</td><td>${r.phone}</td><td>${r.remark}</td></tr>`
            ).join('');
        }

        // --- REQUEST DATA QUA MQTT ---
        function getMqttData(requestTopic, payload) {
            return new Promise((resolve) => {
                const requestId = Math.random().toString(36).substring(7);
                const handler = (topic, message) => {
                    const data = JSON.parse(message.toString());
                    if (data.requestId === requestId) {
                        mqttClient.off('message', handler);
                        resolve(data);
                    }
                };
                mqttClient.on('message', handler);
                mqttClient.publish(requestTopic, JSON.stringify({ ...payload, requestId }));
            });
        }

        // --- MODAL LOGIC ---[cite: 2, 3]
        async function openModal(type) {
            const dict = window.i18n[CURRENT_LANG];
            PREVIOUS_TYPE = type;
            CURRENT_TYPE = type;
            document.getElementById('overlay').classList.add('active');
            document.getElementById('modal-title').textContent = `${dict[type]} - ${dict.abnormal_detail}`;

            try {
                const data = await getMqttData('wvn/security/request/detail', { type });
                CURRENT_DETAIL_DATA = data;
                renderTable(data.rows, type);
            } catch (e) { console.error(e); }
        }

        async function openPersonnelDetail(subType, id) {
            const dict = window.i18n[CURRENT_LANG];
            const titleEl = document.getElementById('modal-title');
            titleEl.innerHTML = `<button onclick="openModal(PREVIOUS_TYPE)" class="btn-back"> ← Back </button> <span style="margin-left:10px">${id} - ${dict.abnormal_detail}</span>`;

            try {
                const data = await getMqttData('wvn/security/request/subdetail', { type: subType, id });
                CURRENT_DETAIL_DATA = data;
                renderTable(data.rows, subType, true);
            } catch (e) { console.error(e); }
        }

        function renderTable(rows, type, isSub = false) {
            const dict = window.i18n[CURRENT_LANG];
            const countVal = document.getElementById('section-count-val');

            // --- LOGIC KHÓA CLICK VÀO SỐ LƯỢNG ---
            if (isSub) {
                // Nếu đang xem chi tiết (sub) hoặc xem ALL, không cho click vào số lượng nữa
                countVal.onclick = null;
                countVal.style.cursor = "default";
                countVal.style.textDecoration = "none";
            } else {
                // Nếu ở tầng 1, kiểm tra xem loại này có hỗ trợ xem "Tất cả" không
                const supportAll = ['hr_face', 'hr_door', 'perm'];
                if (supportAll.includes(type)) {
                    countVal.onclick = viewAllDetail;
                    countVal.style.cursor = "pointer";
                    countVal.style.textDecoration = "underline";
                } else {
                    countVal.onclick = null;
                    countVal.style.cursor = "default";
                    countVal.style.textDecoration = "none";
                }
            }

            // Mapping lại key để lấy đúng cột trong languages.js
            let colKey = type.replace('sub_', '').replace('all_', '').replace('hrface', 'hr_face').replace('hrdoor', 'hr_door');
            const cols = isSub ? dict.cols_map_sub[colKey] : dict.cols_map[type];

            // Hiển thị tổng số lượng
            let total = 0;
            if (!isSub && type.includes('hr')) {
                // Tầng 1 của nhân sự: cộng dồn số lượng từ cột thứ 2 (index 1)
                rows.forEach(r => total += (parseInt(r[1]) || 0));
            } else {
                // Các trường hợp khác: đếm số dòng
                total = rows.length;
            }

            // Cập nhật text hiển thị số lượng và đơn vị (Người/Đài)
            countVal.textContent = `${total} ${type.includes('hr') || isSub ? dict.unit_ren : dict.unit_tai}`;

            // Tạo HTML bảng
            let html = `<table class="detail-table">
                    <thead>
                        <tr>${cols.map(c => `<th>${c}</th>`).join('')}</tr>
                    </thead>
                    <tbody>`;

            if (rows.length === 0) {
                html += `<tr><td colspan="${cols.length}" style="text-align:center;">${dict.no_data}</td></tr>`;
            } else {
                html += rows.map((row, index) => {
                    let trAttr = "";
                    // Chỉ cho phép nhấn vào dòng nếu đang ở tầng 1 (để vào tầng Sub)
                    if (!isSub && ['perm', 'hr_face', 'hr_door'].includes(type)) {
                        let subType = type === 'perm' ? 'sub_perm' : (type === 'hr_face' ? 'sub_hrface' : 'sub_hrdoor');
                        let identifier = (type === 'perm') ? row[1] : row[0];
                        trAttr = `onclick="openPersonnelDetail('${subType}', '${identifier}')" style="cursor:pointer" class="clickable-row"`;
                    }

                    // Render các ô dữ liệu (thêm số thứ tự ở cột đầu tiên)
                    return `<tr ${trAttr}>
                        <td>${index + 1}</td>
                        ${row.map(cell => `<td>${cell ?? ''}</td>`).join('')}
                    </tr>`;
                }).join('');
            }

            document.getElementById('modal-table-container').innerHTML = html + `</tbody></table>`;
        }

        function formatLocalTime(isoString) {
            if (!isoString) return '';
            const date = new Date(isoString);
            return date.toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
        }

        function updateClock() {
            const now = new Date();
            const hours = String(now.getHours()).padStart(2, '0');
            const minutes = String(now.getMinutes()).padStart(2, '0');
            const seconds = String(now.getSeconds()).padStart(2, '0');

            // Lấy ngày, tháng, năm
            const day = String(now.getDate()).padStart(2, '0');
            const month = String(now.getMonth() + 1).padStart(2, '0'); // Tháng trong JS chạy từ 0-11
            const year = now.getFullYear();

            // Định dạng chuỗi hiển thị: Giờ:Phút:Giây - Ngày/Tháng/Năm
            const timeString = `${year}/${month}/${day} ${hours}:${minutes}:${seconds}`;
            //const timeString = `${hours}:${minutes}:${seconds} — ${day}/${month}/${year}`;

            // Ghi vào thẻ div HTML
            document.getElementById('current-time').textContent = timeString;
        }

        updateClock();

        setInterval(updateClock, 1000);


        function closeModal() { document.getElementById('overlay').classList.remove('active'); }

        function downloadCSV() {
            if (!CURRENT_DETAIL_DATA) return;
            const dict = window.i18n[CURRENT_LANG];
            let colKey = CURRENT_TYPE.replace('sub_', '').replace('hrface', 'hr_face').replace('hrdoor', 'hr_door');
            const cols = CURRENT_TYPE.startsWith('sub_') ? dict.cols_map_sub[colKey] : dict.cols_map[CURRENT_TYPE];

            let csv = '\uFEFF' + cols.join(',') + '\n';
            CURRENT_DETAIL_DATA.rows.forEach((r, i) => {
                csv += [i + 1, ...r].map(v => `"${(v || '').toString().replace(/"/g, '""')}"`).join(',') + '\n';
            });
            const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
            const link = document.createElement('a');
            link.href = URL.createObjectURL(blob);
            link.download = `Export_${CURRENT_TYPE}.csv`;
            link.click();
        }

        document.addEventListener('DOMContentLoaded', () => setLanguage(CURRENT_LANG));