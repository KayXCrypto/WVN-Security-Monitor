-- Cap quyen chi doc (SELECT) cho tai khoan otkanban tren DB network_monitor
-- Da chay tren production ngay 2026-12-23, chay lai khong bi loi.
-- Khong cap quyen cac bang chua mat khau (infra_nvr_credentials, local_users, switch_credentials).

GRANT SELECT ON TABLE
    public.camera_map,
    public.camera_map_marker,
    public.camera_map_layer,
    public.camera_map_region,
    public.camera_health,
    public.camera_locations,
    public.infra_nvr_camera_status,
    public.infra_nvr_targets,
    public.security_door,
    public.security_door_camera,
    public.security_evidence,
    public.ip_alarm_panels,
    public.ip_alarm_zones,
    public.ip_alarm_zone_camera,
    public.ip_alarm_events
TO otkanban;
