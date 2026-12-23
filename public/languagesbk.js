// languages.js
const i18n = {
    zh: {
        title: "WVN安防设备异常状态监控看板",
        camera: "摄像头离线数量",
        face: "人脸机离线数量",
        nvr: "NVR主机离线数量",
        hr_face: "人事资料同步异常数(人脸)",
        hr_door: "人事资料同步异常数(门禁)",
        accesscontrol: "门禁控制器离线数量",
        magnetdoor: "门磁主机离线数量",
        visitor: "访客未出厂异常数",
        perm: "人脸权限同步异常数",
        abnormal: "异常数",
        normal: "正常数",
        unit_tai: "台",
        unit_ren: "人",
        export: "导出 Excel",
        loading: "加载中...",
        no_data: "暂无数据",
        contact_title: "IT人员联系方式",
        abnormal_detail: "异常详情",
        section_label: "异常项目:",
        update_time:"资料更新时间",
        cols_map: {
            camera: ['编号','NVR主机','NVR IP','通道名','摄像头名称','IP地址','离线小时','离线时间', '资料更新时间','备注'],
            face: ['编号', '名称', '终端号', 'IP地址', '离线小时', '离线时间', '资料更新时间'],
            nvr: ['编号', '名称', 'IP地址', '离线小时', '离线时间', '资料更新时间'],
            hr_face: ['编号', '部门/名称', '未同步数', '资料更新时间'],
            hr_door: ['编号', '部门/名称', '未同步数', '资料更新时间'],
            perm: ['编号', '名称', '终端号', 'IP地址', '未同步数', '资料更新时间'],
            accesscontrol: ['编号', '名称', 'IP地址', '离线小时', '离线时间', '资料更新时间'],
            magnetdoor: ['编号','名称',	'IP地址','离线小时','离线时间',	'资料更新时间'],
            visitor: ['编号','单号','受访人','受访部','访客姓名','登记进入时间','登记出去时间','大门访客证编号','大门访客卡号','资料更新时间']
        },
        cols_map_sub :{
            hr_face:["编号","部门名称","工号","姓名","下发时间","权限状态","同步时间","备注"],
            hr_door:["编号","部门名称","工号","姓名","下发时间","权限状态","同步时间","备注"],
            perm:["编号","名称","编号","IP地址","部门名称","工号","姓名","下发时间","权限状态","同步时间","备注"]
        }
    },
    vi: {
        title: "Bảng Giám Sát Trạng Thái Thiết Bị An Ninh WVN",
        camera: "Số lượng Camera Ngoại tuyến",
        face: "Số lượng Máy Khuôn mặt Ngoại tuyến",
        nvr: "Số lượng Máy chủ NVR Ngoại tuyến",
        hr_face: "Đồng bộ Nhân sự (Khuôn mặt)",
        hr_door: "Đồng bộ Nhân sự (Cửa từ)",
        accesscontrol: "Số lượng Bộ điều khiển Cửa Ngoại tuyến",
        magnetdoor: "Số lượng thiết bị cửa từ ngoại tuyến",
        visitor: "Số lượng khách chưa rời khỏi nhà máy",
        perm: "Lỗi Phân quyền Thiết bị",
        abnormal: "Bất thường",
        normal: "Bình thường",
        unit_tai: "Thiết bị",
        unit_ren: "Người",
        export: "Xuất Excel",
        loading: "Đang tải...",
        no_data: "Không có dữ liệu",
        contact_title: "Thông tin liên hệ hỗ trợ IT",
        abnormal_detail: "Chi tiết Bất thường",
        section_label: "Hạng mục lỗi:",
        update_time:"Thời gian cập nhật dữ liệu",
        cols_map: {
            camera: ['STT','Đầu ghi NVR','NVR IP','Tên kênh','Tên camera','Địa chỉ IP','Số giờ ngoại tuyến','Thời gian ngoại tuyến', 'Thời gian cập nhật', 'Ghi chú'],
            face: ['STT', 'Tên thiết bị', 'Mã đầu cuối', 'Địa chỉ IP', 'Số giờ offline', 'Thời gian', 'Thời gian cập nhật'],
            nvr: ['STT', 'Tên thiết bị', 'Địa chỉ IP', 'Số giờ offline', 'Thời gian', 'Thời gian cập nhật'],
            hr_face: ['STT', 'Bộ phận/Họ tên', 'Số lỗi đồng bộ', 'Thời gian cập nhật'],
            hr_door: ['STT', 'Bộ phận/Họ tên', 'Số lỗi đồng bộ', 'Thời gian cập nhật'],
            perm: ['STT', 'Tên thiết bị', 'Mã đầu cuối', 'Địa chỉ IP', 'Số lỗi đồng bộ', 'Thời gian', 'Thời gian cập nhật'],
            accesscontrol: ['STT', 'Tên thiết bị', 'Địa chỉ IP', 'Số giờ offline', 'Thời gian', 'Thời gian cập nhật'],
            magnetdoor: [ 'STT','Tên thiết bị', 'Địa chỉ IP', 'Số giờ ngoại tuyến', 'Thời gian ngoại tuyến', 'Thời gian cập nhật dữ liệu'],
            visitor: ['STT', 'Số phiếu', 'Người được thăm', 'Bộ phận được thăm', 'Tên khách', 'Thời gian vào', 'Thời gian ra', 'Mã thẻ khách', 'Số thẻ khách', 'Thời gian cập nhật dữ liệu']
        },
        cols_map_sub: {
        hr_face: ["STT", "Bộ phận", "Mã NV", "Họ tên", "Thời gian gửi", "Trạng thái", "Thời gian đồng bộ", "Ghi chú"],
        hr_door: ["STT", "Bộ phận", "Mã NV", "Họ tên", "Thời gian gửi", "Trạng thái", "Thời gian đồng bộ", "Ghi chú"],
        perm: ["STT", "Tên thiết bị", "Mã TB", "IP", "Bộ phận", "Mã NV", "Họ tên", "Thời gian gửi", "Trạng thái", "Thời gian đồng bộ", "Ghi chú"]
    }
    },
    en: {
        title: "WVN Security Equipment Status Monitoring Dashboard",
        camera: "Offline Camera Count",
        face: "Offline Face Terminal Count",
        nvr: "Offline NVR Host Count",
        hr_face: "HR Data Sync (Face)",
        hr_door: "HR Data Sync (Access Control)",
        accesscontrol: "Offline Access Controller Count",
        magnetdoor: "Offline Door Sensor Controllers Count",
        perm: "Device Permission Errors",
        visitor: "Abnormal count of visitors who have not checked out",
        abnormal: "Abnormal",
        normal: "Normal",
        unit_tai: "Unit(s)",
        unit_ren: "Pax",
        export: "Export Excel",
        loading: "Loading...",
        no_data: "No data",
        contact_title: "IT Support Contact Information",
        abnormal_detail: "Abnormal Details",
        section_label: "Abnormal Item:",
        update_time:"Update Time",
        cols_map: {
            camera: ['No.','NVR Host','NVR IP','Channel Name','Camera Name','IP Address','Offline Hours','Offline Time', 'Update Time', 'Remark'],
            face: ['No.', 'Device Name', 'Terminal ID', 'IP Address', 'Offline Hours', 'Time', 'Update Time'],
            nvr: ['No.', 'Device Name', 'IP Address', 'Offline Hours', 'Time', 'Update Time'],
            hr_face: ['No.', 'Dept/Name', 'Sync Errors', 'Update Time'],
            hr_door: ['No.', 'Dept/Name', 'Sync Errors', 'Update Time'],
            perm: ['No.', 'Device Name', 'Terminal ID', 'IP Address', 'Sync Errors', 'Time', 'Update Time'],
            accesscontrol: ['No.', 'Device Name', 'IP Address', 'Offline Hours', 'Time', 'Update Time'],
            magnetdoor: ['No.', 'Device Name', 'IP Address', 'Offline Hours', 'Offline Time', 'Data Update Time'],
            visitor: ['ID', 'Request No.', 'Host', 'Department Visited', 'Visitor Name', 'Check-in Time', 'Check-out Time', 'Visitor Pass ID', 'Visitor Card No.', 'Data Update Time']
        },
        cols_map_sub: {
    hr_face: ["No.", "Department", "Staff ID", "Full Name", "Dispatch Time", "Status", "Sync Time", "Remark"],
    hr_door: ["No.", "Department", "Staff ID", "Full Name", "Dispatch Time", "Status", "Sync Time", "Remark"],
    perm: ["No.", "Device Name", "Terminal ID", "IP Address", "Department", "Staff ID", "Full Name", "Dispatch Time", "Status", "Sync Time", "Remark"]
}
    }
};

window.i18n = i18n;
