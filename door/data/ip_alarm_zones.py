import psycopg2
from psycopg2 import sql
import json
import sys

try:
    sys.stdout.reconfigure(encoding='utf-8')
    sys.stderr.reconfigure(encoding='utf-8')
except:
    pass
# Thông tin kết nối cho cơ sở dữ liệu nguồn
db_source_params = {
    "database": "network_monitor",
    "user": "otkanban",
    "password": "WVN@OTKANBAN",
    "host": "10.69.22.130",
    "port": "5432",
}

# Thông tin kết nối cho cơ sở dữ liệu đích
db_dest_params = {
    "database": "VNCCISQ1",
    "user": "itdmd",
    "password": "T_cTe09pVM^Ijyvw",
    "host": "10.69.20.68",
    "port": "5433",
}

# Tên bảng nguồn và bảng đích
source_table_name = "ip_alarm_zones"
destination_table_name = "itsec_ip_alarm_zones"

# Các cột bạn muốn chọn từ bảng nguồn và chèn vào bảng đích
# Giả định: Thứ tự các cột ở đây phải tương ứng với thứ tự cột trong câu lệnh INSERT
columns_to_copy = ["id","panel_mac","zone_no","mdl_id","name","linked_door_id","map_id","x","y","state","last_cid","last_cid_desc","active_since","last_event_at","ack_by","ack_at","updated_by","updated_at"]

def copy_data_between_dbs(source_params, dest_params, src_table, dest_table, columns):
    conn_source = None
    conn_dest = None
    cur_source = None
    cur_dest = None
    try:
        # 1. Kết nối tới cơ sở dữ liệu nguồn
        print("Đang kết nối tới cơ sở dữ liệu nguồn...")
        conn_source = psycopg2.connect(**source_params)
        cur_source = conn_source.cursor()
        print("Kết nối tới cơ sở dữ liệu nguồn thành công.")

        # 2. Kết nối tới cơ sở dữ liệu đích
        print("Đang kết nối tới cơ sở dữ liệu đích...")
        conn_dest = psycopg2.connect(**dest_params)
        cur_dest = conn_dest.cursor()
        print("Kết nối tới cơ sở dữ liệu đích thành công.")

        # --- BẮT ĐẦU THÊM LỆNH XÓA DỮ LIỆU CŨ ---
        print(f"Đang xóa dữ liệu cũ trong bảng '{dest_table}'...")
        delete_query = sql.SQL("DELETE FROM {}").format(sql.Identifier(dest_table))
        cur_dest.execute(delete_query)
        print(f"Đã xóa {cur_dest.rowcount} bản ghi cũ khỏi bảng '{dest_table}'.")
        # --- KẾT THÚC THÊM LỆNH XÓA DỮ LIỆU CŨ ---

        # 3. Lấy dữ liệu từ bảng nguồn
        print(f"Đang lấy dữ liệu từ bảng '{src_table}'...")
        select_query = sql.SQL("SELECT {} FROM {}").format(
            sql.SQL(', ').join(map(sql.Identifier, columns)),
            sql.Identifier(src_table)
        )
        cur_source.execute(select_query)
        rows = cur_source.fetchall()
        print(f"Đã lấy được {len(rows)} bản ghi từ bảng nguồn.")

        if not rows:
            print("Không có dữ liệu để sao chép.")
            return

        # Xử lý dữ liệu trước khi chèn để tương thích với kiểu dữ liệu đích
        processed_rows = []
        for row in rows:
            processed_row = list(row) # Chuyển tuple thành list để có thể sửa đổi
            # Giả định cột 'metrics' là cột có kiểu dict và cần chuyển đổi sang JSON
            # Tìm chỉ số của cột 'metrics'
            try:
                metrics_col_index = columns.index("metrics")
                if isinstance(processed_row[metrics_col_index], dict):
                    # Chuyển dict thành chuỗi JSON
                    processed_row[metrics_col_index] = json.dumps(processed_row[metrics_col_index])
            except ValueError:
                # Nếu cột 'metrics' không có trong danh sách columns_to_copy, bỏ qua
                pass
            except TypeError:
                # Xử lý trường hợp giá trị là None hoặc không phải dict
                if processed_row[metrics_col_index] is None:
                    processed_row[metrics_col_index] = None # Giữ nguyên None
                else:
                    # Nếu không phải dict và không phải None, có thể cần xử lý thêm
                    # Tạm thời chuyển thành chuỗi để tránh lỗi
                    try:
                        processed_row[metrics_col_index] = str(processed_row[metrics_col_index])
                    except Exception as e:
                        print(f"Cảnh báo: Không thể xử lý giá trị cột 'metrics': {processed_row[metrics_col_index]}. Lỗi: {e}")
                        processed_row[metrics_col_index] = None # Đặt thành None để tránh lỗi

            processed_rows.append(tuple(processed_row)) # Chuyển lại thành tuple cho executemany

        # 4. Chèn dữ liệu vào bảng đích
        print(f"Đang chèn dữ liệu vào bảng '{dest_table}'...")
        insert_query_template = sql.SQL("INSERT INTO {} ({}) VALUES ({})")
        placeholders = sql.SQL(', ').join(sql.Placeholder() * len(columns))
        insert_query = insert_query_template.format(
            sql.Identifier(dest_table),
            sql.SQL(', ').join(map(sql.Identifier, columns)),
            placeholders
        )

        # Sử dụng executemany với dữ liệu đã xử lý
        cur_dest.executemany(insert_query, processed_rows)

        # 5. Commit các thay đổi vào cơ sở dữ liệu đích
        conn_dest.commit()
        print(f"Đã chèn thành công {len(processed_rows)} bản ghi vào bảng '{dest_table}'.")

    except psycopg2.OperationalError as e:
        print(f"Lỗi kết nối cơ sở dữ liệu: {e}")
    except psycopg2.Error as e:
        print(f"Lỗi cơ sở dữ liệu: {e}")
        if conn_dest:
            conn_dest.rollback() # Hoàn tác nếu có lỗi khi chèn
    except Exception as e:
        print(f"Đã xảy ra lỗi không mong muốn: {e}")
    finally:
        # 6. Đóng kết nối
        if cur_source:
            cur_source.close()
        if conn_source:
            conn_source.close()
            print("Đã đóng kết nối cơ sở dữ liệu nguồn.")
        if cur_dest:
            cur_dest.close()
        if conn_dest:
            conn_dest.close()
            print("Đã đóng kết nối cơ sở dữ liệu đích.")

# Gọi hàm để thực hiện sao chép dữ liệu
if __name__ == "__main__":
    copy_data_between_dbs(
        db_source_params,
        db_dest_params,
        source_table_name,
        destination_table_name,
        columns_to_copy
    )