#!/usr/bin/env bash
# ==============================================================================
# MongoDB yedeği (VPS'te, Docker içindeki fiperde-mongodb'den)
#
#   ./backup-mongo.sh
#
# Yedek önce <ad>.tmp dosyasına yazılır, doğrulanır, sonra son adına taşınır.
# Yani /root/backups'ta gördüğün her mongo_backup_*.archive.gz dosyası tam ve
# doğrulanmış bir yedektir; yarım dosya asla son adıyla görünmez.
#
# Doğrulama:
#   1. mongodump çıkış kodu → dump hatasız bitti mi
#   2. gzip -t              → dosyanın tamamı okunup sıkıştırma bütünlüğü kontrol edilir
#                             (yarıda kesilmiş dosya burada yakalanır)
#   3. <ad>.sha256          → indirdikten sonra aynı dosyanın geldiğini kontrol etmek için
#   (mongorestore --dryRun kullanılmıyor: yalnızca arşivin başını okuyor, kesik dosyayı yakalamıyor.)
#
# Ayarlar (ortam değişkeni ile değiştirilebilir):
#   CONTAINER_NAME   fiperde-mongodb
#   BACKUP_DIR       /root/backups
#   ENV_FILE         /root/fiperdebackend/.env (yoksa script'in yanındaki .env)
#   KEEP_DAYS        0  → eski yedekleri silme. Örn. 30 → 30 günden eski yedekleri sil
#
# Zamanlama: prod'da /etc/cron.d/fiperde-mongo-backup her gece 03:30'da çalıştırır
# (BACKUP_DIR=/root/backups/daily, KEEP_DAYS=10, log: /root/backups/backup.log).
# Elle alınan yedekler /root/backups'ta durur, otomatik silme onlara dokunmaz.
# ==============================================================================

set -Eeuo pipefail

CONTAINER_NAME="${CONTAINER_NAME:-fiperde-mongodb}"
BACKUP_DIR="${BACKUP_DIR:-/root/backups}"
KEEP_DAYS="${KEEP_DAYS:-0}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ -z "${ENV_FILE:-}" ]]; then
  if [[ -f /root/fiperdebackend/.env ]]; then
    ENV_FILE=/root/fiperdebackend/.env
  else
    ENV_FILE="${SCRIPT_DIR}/.env"
  fi
fi

TIMESTAMP="$(date +"%Y-%m-%d_%H-%M-%S")"
BACKUP_NAME="mongo_backup_${TIMESTAMP}.archive.gz"
BACKUP_PATH="${BACKUP_DIR}/${BACKUP_NAME}"
TMP_PATH="${BACKUP_PATH}.tmp"
LOCK_DIR="${BACKUP_DIR}/.backup.lock"

log() { echo "[$(date +"%H:%M:%S")] $*"; }
fail() { log "HATA: $*"; exit 1; }

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi
}
file_size() { wc -c <"$1" | tr -d ' '; }
human_size() { du -h "$1" | cut -f1; }

# .env'den tek değer oku (tırnak ve CR temizlenir)
env_value() {
  [[ -f "$ENV_FILE" ]] || return 0
  grep -E "^$1=" "$ENV_FILE" | tail -1 | cut -d '=' -f2- | tr -d '"' | tr -d "'" | tr -d '\r' || true
}

LOCKED=0
cleanup() {
  local code=$?
  rm -f "$TMP_PATH"
  [[ $LOCKED == 1 ]] && rmdir "$LOCK_DIR" 2>/dev/null || true
  if [[ $code -ne 0 ]]; then
    log "Yedek BAŞARISIZ (çıkış kodu $code). Yarım dosya silindi."
  fi
}
trap cleanup EXIT

mkdir -p "$BACKUP_DIR"

# Aynı anda iki yedek çalışmasın
if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  fail "Başka bir yedekleme çalışıyor ya da önceki yarıda kaldı (kilit: $LOCK_DIR). Çalışan yoksa bu klasörü silin."
fi
LOCKED=1

MONGO_ROOT_USERNAME="${MONGO_ROOT_USERNAME:-$(env_value MONGO_ROOT_USERNAME)}"
MONGO_ROOT_PASSWORD="${MONGO_ROOT_PASSWORD:-$(env_value MONGO_ROOT_PASSWORD)}"

# mongodump'ı container içinde çalıştırır.
# Şifre komut satırına yazılmaz (ps'te görünmesin): container'da geçici bir --config
# dosyasına yazılır ve iş bitince silinir. stdout arşiv akışı için serbest kalır.
mongo_tool() {
  local tool=$1
  shift
  if [[ -n "$MONGO_ROOT_USERNAME" && -n "$MONGO_ROOT_PASSWORD" ]]; then
    local cfg
    cfg="$(docker exec "$CONTAINER_NAME" mktemp)"
    printf 'password: "%s"\n' "${MONGO_ROOT_PASSWORD//\"/\\\"}" \
      | docker exec -i "$CONTAINER_NAME" sh -c "umask 077; cat > '$cfg'"
    local rc=0
    docker exec -i "$CONTAINER_NAME" "$tool" --config "$cfg" \
      --username "$MONGO_ROOT_USERNAME" --authenticationDatabase admin "$@" || rc=$?
    docker exec "$CONTAINER_NAME" rm -f "$cfg" || true
    return $rc
  else
    docker exec -i "$CONTAINER_NAME" "$tool" "$@"
  fi
}

log "=========================================="
log "MongoDB yedeği başlıyor"
log "Container: $CONTAINER_NAME"
log "Hedef:     $BACKUP_PATH"
log "=========================================="

docker ps --format '{{.Names}}' | grep -qx "$CONTAINER_NAME" || fail "'$CONTAINER_NAME' container'ı çalışmıyor."

if [[ -n "$MONGO_ROOT_USERNAME" ]]; then
  log "Kimlik doğrulama: $MONGO_ROOT_USERNAME"
else
  log "Kimlik doğrulama yok (.env'de MONGO_ROOT_* bulunamadı)"
fi

# Disk kontrolü: son yedeğin 1.5 katı kadar boş yer olsun
LAST_BACKUP="$(ls -1t "$BACKUP_DIR"/mongo_backup_*.archive.gz 2>/dev/null | head -1 || true)"
if [[ -n "$LAST_BACKUP" ]]; then
  NEEDED_KB=$(( $(file_size "$LAST_BACKUP") * 3 / 2 / 1024 ))
  FREE_KB=$(df -Pk "$BACKUP_DIR" | awk 'NR==2 {print $4}')
  if (( FREE_KB < NEEDED_KB )); then
    fail "Diskte yer yok: boş $((FREE_KB / 1024)) MB, gereken ~$((NEEDED_KB / 1024)) MB."
  fi
fi

# 1) Dump (.tmp dosyasına)
log "[1/3] mongodump çalışıyor..."
START=$SECONDS
mongo_tool mongodump --archive --gzip --quiet </dev/null >"$TMP_PATH"
[[ -s "$TMP_PATH" ]] || fail "mongodump boş dosya üretti."
log "      tamam: $(human_size "$TMP_PATH") ($((SECONDS - START)) sn)"

# 2) gzip bütünlüğü
log "[2/3] gzip bütünlük testi..."
gzip -t "$TMP_PATH" || fail "gzip testi başarısız: dosya kesik/bozuk."
log "      tamam"

# 3) Checksum + son adına taşı (aynı dosya sisteminde mv atomiktir)
log "[3/3] sha256 hesaplanıyor ve dosya yerine taşınıyor..."
CHECKSUM="$(sha256 "$TMP_PATH")"
SIZE_BYTES="$(file_size "$TMP_PATH")"
mv "$TMP_PATH" "$BACKUP_PATH"
echo "$CHECKSUM  $BACKUP_NAME" >"${BACKUP_PATH}.sha256"

log "=========================================="
log "Yedek hazır"
log "  Dosya:  $BACKUP_PATH"
log "  Boyut:  $(human_size "$BACKUP_PATH") ($SIZE_BYTES bayt)"
log "  SHA256: $CHECKSUM"
log "=========================================="

# Eski yedekleri temizle (yalnızca KEEP_DAYS > 0 ise)
if [[ "$KEEP_DAYS" =~ ^[0-9]+$ ]] && (( KEEP_DAYS > 0 )); then
  log "$KEEP_DAYS günden eski yedekler siliniyor..."
  find "$BACKUP_DIR" -maxdepth 1 -type f \
    \( -name 'mongo_backup_*.archive.gz' -o -name 'mongo_backup_*.archive.gz.sha256' \) \
    -mtime +"$KEEP_DAYS" -print -delete
fi
