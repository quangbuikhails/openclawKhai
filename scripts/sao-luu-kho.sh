#!/usr/bin/env bash
# Sao lưu kho tri thức lên Drive (G5-06, PLAN.md D59): soát kho → kiểm token Drive → nén → tải lên, giữ N bản.
# Chạy tay mỗi tuần, ngay sau đăng nhập lại Drive (D44). Kho chỉ đọc; tệp nén để trong thư mục tạm dưới ~/.cache, xóa khi xong.
# Báo cáo ra màn hình và ~/khai-logs/sao-luu-kho-<yyyymmdd-HHMM>.txt.
# Mã thoát: 0 xong; 1 xong kèm cảnh báo (soát kho cần xem); 2 dừng vì soát kho mức cao; 3 lỗi chạy.
# Dùng: scripts/sao-luu-kho.sh [--kho /mnt/d/KhoTriThuc] [--giu 8]
set -uo pipefail

KHO=/mnt/d/KhoTriThuc
KEEP=8
MAX_TOKEN_AGE=$((6 * 24 * 3600)) # refresh token chế độ Testing sống 7 ngày; quá 6 ngày thì đăng nhập lại trước
REPO=$(cd "$(dirname "$0")/.." && pwd -P)
# Chỉ để kiểm chứng ngoại tuyến: SAO_LUU_TOKEN_DIR thay thư mục token; SAO_LUU_GIA_LAP là thư mục có google-gia.mjs (Google giả, không mạng).
TOKEN_DIR=${SAO_LUU_TOKEN_DIR:-$REPO/secrets/google}
FAKE_DIR=${SAO_LUU_GIA_LAP:-}

STAMP=$(TZ=Asia/Ho_Chi_Minh date +%Y%m%d-%H%M)
LOG_DIR="$HOME/khai-logs"
mkdir -p "$LOG_DIR" || { echo "LỖI CHẠY: không tạo được $LOG_DIR" >&2; exit 3; }
LOG="$LOG_DIR/sao-luu-kho-$STAMP.txt"
( umask 077 && : > "$LOG" ) || { echo "LỖI CHẠY: không ghi được $LOG" >&2; exit 3; }
start=$(date +%s)
WORK=""
cleanup() { [ -n "$WORK" ] && rm -rf -- "$WORK"; }
trap cleanup EXIT

say() { echo "$*" | tee -a "$LOG"; }
finish() {
  local code=$1 label
  case "$code" in 0) label="XONG" ;; 1) label="XONG KÈM CẢNH BÁO" ;; 2) label="DỪNG (soát kho mức cao, không tải)" ;; *) label="LỖI" ;; esac
  say "Kết quả: $label. Thời gian chạy: $(($(date +%s) - start)) giây. Mã thoát: $code. Báo cáo: $LOG"
  exit "$code"
}
die() {
  say "LỖI CHẠY: $*"
  finish 3
}

while [ $# -gt 0 ]; do
  case "$1" in
    --kho | --giu)
      [ $# -ge 2 ] || die "thiếu giá trị sau $1"
      if [ "$1" = --kho ]; then KHO=$2; else KEEP=$2; fi
      shift 2
      ;;
    -h | --help)
      sed -n '2,6p' "$0"
      exit 0
      ;;
    *) die "tham số không hợp lệ: $1 (chỉ nhận --kho, --giu)" ;;
  esac
done

say "Sao lưu kho $(TZ=Asia/Ho_Chi_Minh date '+%d/%m/%Y %H:%M') (Asia/Ho_Chi_Minh)"
[[ "$KEEP" =~ ^([1-9][0-9]?|100)$ ]] || die "--giu phải là số nguyên từ 1 đến 100"
[ -d "$KHO" ] || die "không có thư mục kho: $KHO"
KHO=$(cd "$KHO" && pwd -P) || die "không vào được thư mục kho: $KHO"
UPLOADER="$REPO/scripts/sao-luu-kho-upload.mjs"
[ -f "$UPLOADER" ] || die "không có $UPLOADER"
TOKEN_DIR=$(cd "$TOKEN_DIR" 2>/dev/null && pwd -P) || die "không vào được thư mục token Drive"
for f in oauth-client.json oauth-token.json; do [ -f "$TOKEN_DIR/$f" ] || die "không có $TOKEN_DIR/$f"; done
if [ -n "$FAKE_DIR" ]; then [ -f "$FAKE_DIR/google-gia.mjs" ] || die "SAO_LUU_GIA_LAP không có google-gia.mjs"; fi
# Chỉ đọc đúng dòng OPENCLAW_IMAGE, không nạp cả tệp .env, không in giá trị.
IMG=$(grep -m1 '^OPENCLAW_IMAGE=' "$HOME/apps/openclaw/.env" 2>/dev/null | cut -d= -f2-)
[[ "$IMG" =~ ^[a-z0-9./_-]+@sha256:[0-9a-f]{64}$ ]] || die "không đọc được OPENCLAW_IMAGE dạng digest trong ~/apps/openclaw/.env"

mkdir -p "$HOME/.cache" || die "không tạo được ~/.cache"
WORK=$(mktemp -d "$HOME/.cache/sao-luu-kho.XXXXXX") || die "không tạo được thư mục tạm"

# (1) Soát kho. Màn hình thấy đủ báo cáo soát kho; báo cáo sao lưu chỉ chép dòng tóm tắt.
"$REPO/scripts/soat-kho.sh" --kho "$KHO" 2>&1 | tee "$WORK/soat-kho.txt"
audit=${PIPESTATUS[0]}
summary=$(grep -m1 '^Soát kho ' "$WORK/soat-kho.txt")
audit_log=$(grep -m1 -o 'Báo cáo: .*$' "$WORK/soat-kho.txt")
say "${summary:-Soát kho: không có dòng tóm tắt.} (mã $audit; ${audit_log:-không rõ báo cáo})"
warn=0
case "$audit" in
  0) ;;
  1) warn=1; say "CẢNH BÁO: soát kho có mục cần xem; vẫn sao lưu. Xem báo cáo soát kho và xử lý trong tuần." ;;
  2) say "Soát kho có mục mức cao: không nén, không tải. Xử lý các mục [CAO] rồi chạy lại."; finish 2 ;;
  *) die "soát kho lỗi (mã $audit): không nén, không tải" ;;
esac

# (2) Tuổi refresh token Drive: chỉ đọc obtained_at, không in token.
age=$(python3 -I - "$TOKEN_DIR/oauth-token.json" <<'PY' 2>/dev/null
import json, sys
from datetime import datetime, timezone
t = json.load(open(sys.argv[1], encoding="utf-8")).get("obtained_at", "")
d = datetime.fromisoformat(t.replace("Z", "+00:00"))
if d.tzinfo is None:
    raise SystemExit(1)
print(int((datetime.now(timezone.utc) - d).total_seconds()))
PY
) || die "không đọc được obtained_at trong oauth-token.json"
[[ "$age" =~ ^-?[0-9]+$ ]] || die "obtained_at trong oauth-token.json không hợp lệ"
if [ "$age" -gt "$MAX_TOKEN_AGE" ]; then
  die "token Drive lấy cách đây $((age / 86400)) ngày $((age % 86400 / 3600)) giờ, quá 6 ngày: đăng nhập lại Drive trước rồi chạy lại"
fi
say "Token Drive: lấy cách đây $((age / 3600)) giờ."

# (3) Nén: gồm .git/, loại .obsidian/ và .trash/ (D59).
NAME="kho-tri-thuc-$STAMP.tar.gz"
ARCHIVE="$WORK/$NAME"
( umask 077 && tar -czf "$ARCHIVE" -C "$KHO" --exclude=./.obsidian --exclude=./.trash . ) || die "tar lỗi khi nén kho"
tar -tzf "$ARCHIVE" > "$WORK/list.txt" || die "không đọc lại được bản nén"
grep -qx './.git/HEAD' "$WORK/list.txt" || die "bản nén không có .git/HEAD"
size=$(stat -c %s "$ARCHIVE")
say "Nén: $NAME, $size byte, $(wc -l < "$WORK/list.txt") mục (gồm .git/, loại .obsidian/ và .trash/)."

# (4) Tải lên trong container tạm: chỉ đọc, bỏ mọi capability, user 1000; chỉ gắn tệp nén, script và hai tệp OAuth.
net=() fake=()
if [ -n "$FAKE_DIR" ]; then
  net=(--network none)
  fake=(--mount "type=bind,src=$(cd "$FAKE_DIR" && pwd -P),dst=/gia" --import /gia/google-gia.mjs)
fi
docker run --rm --pull never "${net[@]}" --read-only --cap-drop ALL \
  --security-opt no-new-privileges -u 1000:1000 --entrypoint node \
  --mount "type=bind,src=$ARCHIVE,dst=/bk/$NAME,readonly" \
  --mount "type=bind,src=$UPLOADER,dst=/sao-luu-kho-upload.mjs,readonly" \
  --mount "type=bind,src=$TOKEN_DIR/oauth-client.json,dst=/run/secrets/oauth-client.json,readonly" \
  --mount "type=bind,src=$TOKEN_DIR/oauth-token.json,dst=/run/secrets/oauth-token.json,readonly" \
  "${fake[@]:0:2}" "$IMG" "${fake[@]:2}" /sao-luu-kho-upload.mjs --tep "/bk/$NAME" --giu "$KEEP" 2>&1 | tee -a "$LOG"
up=${PIPESTATUS[0]}
[ "$up" -eq 0 ] || die "tải lên Drive không xong (mã $up)"

# (5) Tệp nén tạm xóa trong trap khi thoát.
finish "$warn"
