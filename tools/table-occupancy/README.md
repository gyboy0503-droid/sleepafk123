# 相機自動計時

核心系統可直接使用手動計時。啟用辨識需要有權使用的相機來源及可信任的模型。

- 安裝 Python、OpenCV、NumPy 與相容的 PyTorch 環境。可用 TABLE_OCCUPANCY_PYTHON 指定 Python。
- 將官方 Ultralytics 安裝檔放進專案的 .data/table-occupancy-live。版本和 SHA-256 由 live_camera.py 核對。
- 座位模式使用 seat-best.pt，模型必須有 empty_seat 和 occupied_seat 標籤。在本機 .env 設定 TABLE_SEAT_MODEL_SHA256 為自行核對的權重指紋。
- 若使用顧客與服務生模式，權重名稱為 customer-staff.pt，模型須有 Customer 和 Staff 標籤。以 TABLE_CUSTOMER_STAFF_MODEL_SHA256 提供核對值。
- 人物試用模式使用官方 yolo26n.pt。用 node scripts/start-table-occupancy-live-trial.mjs --person 啟動試用。
- 權重同樣放在 .data/table-occupancy-live。企業端「餐桌計時器 → 相機自動計時」可選來源、存桌框並開始辨識。
