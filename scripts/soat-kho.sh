#!/usr/bin/env bash
# Soát kho tri thức (G5-05, PLAN.md D58): chạy scripts/soat-kho.mjs trong container tạm từ image OpenClaw đã ghim.
# Container: --rm, không mạng, hệ tệp chỉ đọc, bỏ mọi capability, user 1000; kho và script gắn chỉ đọc.
# Báo cáo ra màn hình và ~/khai-logs/soat-kho-<yyyymmdd-HHMM>.txt. Mã thoát: 0 sạch, 1 cần xem, 2 mức cao, 3 lỗi chạy.
# Dùng: scripts/soat-kho.sh [--kho /mnt/d/KhoTriThuc] [--qua-cu 180]
set -uo pipefail

KHO=/mnt/d/KhoTriThuc
QUA_CU=180

die() {
  echo "LỖI CHẠY: $*" >&2
  exit 3
}

while [ $# -gt 0 ]; do
  case "$1" in
    --kho | --qua-cu)
      [ $# -ge 2 ] || die "thiếu giá trị sau $1"
      if [ "$1" = --kho ]; then KHO=$2; else QUA_CU=$2; fi
      shift 2
      ;;
    -h | --help)
      sed -n '2,5p' "$0"
      exit 0
      ;;
    *) die "tham số không hợp lệ: $1 (chỉ nhận --kho, --qua-cu)" ;;
  esac
done

[[ "$QUA_CU" =~ ^[1-9][0-9]{0,4}$ ]] || die "--qua-cu phải là số ngày nguyên dương"
[ -d "$KHO" ] || die "không có thư mục kho: $KHO"
KHO=$(cd "$KHO" && pwd -P) || die "không vào được thư mục kho: $KHO"
case "$KHO" in *,*) die "đường dẫn kho không được chứa dấu phẩy" ;; esac

REPO=$(cd "$(dirname "$0")/.." && pwd -P)
SCRIPT="$REPO/scripts/soat-kho.mjs"
[ -f "$SCRIPT" ] || die "không có $SCRIPT"

# Chỉ đọc đúng dòng OPENCLAW_IMAGE, không nạp cả tệp .env, không in giá trị.
IMG=$(grep -m1 '^OPENCLAW_IMAGE=' "$HOME/apps/openclaw/.env" 2>/dev/null | cut -d= -f2-)
[[ "$IMG" =~ ^[a-z0-9./_-]+@sha256:[0-9a-f]{64}$ ]] || die "không đọc được OPENCLAW_IMAGE dạng digest trong ~/apps/openclaw/.env"

LOG_DIR="$HOME/khai-logs"
mkdir -p "$LOG_DIR" || die "không tạo được $LOG_DIR"
LOG="$LOG_DIR/soat-kho-$(TZ=Asia/Ho_Chi_Minh date +%Y%m%d-%H%M).txt"
( umask 077 && : > "$LOG" ) || die "không ghi được $LOG"

start=$(date +%s)
docker run --rm --pull never --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges -u 1000:1000 --entrypoint node \
  --mount "type=bind,src=$KHO,dst=/kho,readonly" \
  --mount "type=bind,src=$SCRIPT,dst=/soat-kho.mjs,readonly" \
  "$IMG" /soat-kho.mjs --kho /kho --qua-cu "$QUA_CU" 2>&1 | tee "$LOG"
code=${PIPESTATUS[0]}
case "$code" in 0 | 1 | 2 | 3) ;; *) echo "LỖI CHẠY: docker run trả mã $code" | tee -a "$LOG"; code=3 ;; esac
echo "Thời gian chạy: $(($(date +%s) - start)) giây. Mã thoát: $code. Báo cáo: $LOG" | tee -a "$LOG"
exit "$code"
