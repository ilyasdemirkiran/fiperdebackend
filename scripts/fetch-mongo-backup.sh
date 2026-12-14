#!/usr/bin/env bash
# ==============================================================================
# Sunucudaki en son (doğrulanmış) MongoDB yedeğini Mac'e indirir, sağlamlığını
# kontrol eder ve istenirse local fiperde-mongodb'ye yükler.
#
#   scripts/fetch-mongo-backup.sh                 # en son yedeği indir + doğrula
#   scripts/fetch-mongo-backup.sh --restore       # ...ve local DB'ye yükle (--drop)
#   scripts/fetch-mongo-backup.sh --restore FILE  # var olan bir dosyayı doğrula + yükle (indirmez)
#
# İndirme rsync ile yapılır: bağlantı koparsa script'i tekrar çalıştırın, kaldığı
# yerden devam eder. İndirme .partial dosyasına yapılır; sha256 tutarsa son adına alınır.
#
# Ayarlar (ortam değişkeni):
#   BACKUP_HOST       root@213.142.132.232
#   REMOTE_DIR        /root/backups/daily  (gece yedekleri; elle alınanlar için /root/backups)
#   LOCAL_DIR         ~/Documents/fisoft/backups
#   LOCAL_ENV_FILE    <repo>/.env.local   (local Mongo kullanıcı/şifresi buradan okunur)
#   LOCAL_MONGO_URI   mongodb://127.0.0.1:2961/?directConnection=true&authSource=admin
# ==============================================================================

set -Eeuo pipefail

BACKUP_HOST="${BACKUP_HOST:-root@213.142.132.232}"
REMOTE_DIR="${REMOTE_DIR:-/root/backups/daily}"
LOCAL_DIR="${LOCAL_DIR:-$HOME/Documents/fisoft/backups}"
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOCAL_ENV_FILE="${LOCAL_ENV_FILE:-$REPO_DIR/.env.local}"
LOCAL_MONGO_URI="${LOCAL_MONGO_URI:-mongodb://127.0.0.1:2961/?directConnection=true&authSource=admin}"

log() { echo "[$(date +"%H:%M:%S")] $*"; }
fail() { log "HATA: $*"; exit 1; }

RESTORE=0
LOCAL_FILE=""
for arg in "$@"; do
  case "$arg" in
    --restore) RESTORE=1 ;;
    -h|--help) sed -n '2,22p' "$0"; exit 0 ;;
    *) LOCAL_FILE="$arg" ;;
  esac
done

mkdir -p "$LOCAL_DIR"

if [[ -z "$LOCAL_FILE" ]]; then
  log "Sunucudaki en son yedek aranıyor ($BACKUP_HOST:$REMOTE_DIR)..."
  # Yalnızca .sha256'sı olan (yani doğrulanıp tamamlanmış) yedekler
  REMOTE_NAME="$(ssh "$BACKUP_HOST" "cd '$REMOTE_DIR' && ls -1t mongo_backup_*.archive.gz.sha256 2>/dev/null | head -1 | sed 's/\.sha256\$//'")"
  [[ -n "$REMOTE_NAME" ]] || fail "Sunucuda doğrulanmış yedek (.sha256 dosyası olan) bulunamadı. Önce sunucuda backup-mongo.sh çalıştırın."
  log "Bulundu: $REMOTE_NAME"

  LOCAL_FILE="$LOCAL_DIR/$REMOTE_NAME"
  if [[ -f "$LOCAL_FILE" && -f "$LOCAL_FILE.sha256" ]] && (cd "$LOCAL_DIR" && shasum -a 256 -c "$REMOTE_NAME.sha256" >/dev/null 2>&1); then
    log "Bu yedek zaten indirilmiş ve sağlam, tekrar indirilmiyor."
  else
    log "İndiriliyor → $LOCAL_FILE.partial"
    rsync --partial --append-verify --progress -e ssh \
      "$BACKUP_HOST:$REMOTE_DIR/$REMOTE_NAME" "$LOCAL_FILE.partial"
    rsync -e ssh "$BACKUP_HOST:$REMOTE_DIR/$REMOTE_NAME.sha256" "$LOCAL_FILE.sha256"

    log "sha256 kontrol ediliyor..."
    EXPECTED="$(cut -d' ' -f1 "$LOCAL_FILE.sha256")"
    ACTUAL="$(shasum -a 256 "$LOCAL_FILE.partial" | cut -d' ' -f1)"
    if [[ "$EXPECTED" != "$ACTUAL" ]]; then
      rm -f "$LOCAL_FILE.partial"
      fail "sha256 tutmuyor, indirilen dosya bozuk ve silindi. Script'i tekrar çalıştırın."
    fi
    mv "$LOCAL_FILE.partial" "$LOCAL_FILE"
    log "İndirme tamam ve sha256 doğru."
  fi
else
  [[ -f "$LOCAL_FILE" ]] || fail "Dosya yok: $LOCAL_FILE"
  if [[ -f "$LOCAL_FILE.sha256" ]]; then
    log "sha256 kontrol ediliyor..."
    (cd "$(dirname "$LOCAL_FILE")" && shasum -a 256 -c "$(basename "$LOCAL_FILE").sha256") || fail "sha256 tutmuyor."
  fi
fi

log "gzip bütünlük testi..."
gzip -t "$LOCAL_FILE" || fail "Dosya kesik/bozuk (gzip testi başarısız): $LOCAL_FILE"
log "Dosya sağlam: $LOCAL_FILE ($(du -h "$LOCAL_FILE" | cut -f1))"

if [[ $RESTORE == 1 ]]; then
  command -v mongorestore >/dev/null || fail "mongorestore yok (brew install mongodb-database-tools)."
  [[ -f "$LOCAL_ENV_FILE" ]] || fail "Local env dosyası yok: $LOCAL_ENV_FILE"
  MONGO_USER="$(grep -E '^MONGO_ROOT_USERNAME=' "$LOCAL_ENV_FILE" | tail -1 | cut -d= -f2- | tr -d '"'"'"'\r')"
  MONGO_PASS="$(grep -E '^MONGO_ROOT_PASSWORD=' "$LOCAL_ENV_FILE" | tail -1 | cut -d= -f2- | tr -d '"'"'"'\r')"

  log "Local DB'ye yükleniyor (--drop: yedekteki koleksiyonlar silinip yeniden yazılır)..."
  CFG="$(mktemp)"
  trap 'rm -f "$CFG"' EXIT
  chmod 600 "$CFG"
  printf 'password: "%s"\n' "${MONGO_PASS//\"/\\\"}" >"$CFG"

  RESTORE_LOG="$(mktemp)"
  mongorestore --uri "$LOCAL_MONGO_URI" --username "$MONGO_USER" --config "$CFG" \
    --gzip --archive="$LOCAL_FILE" --drop \
    --nsExclude='admin.*' --nsExclude='config.*' --nsExclude='local.*' \
    --numInsertionWorkersPerCollection=4 2>&1 | tee "$RESTORE_LOG" | grep -E "document\(s\) (restored|failed)|Failed:|error" || true

  if grep -qE "Failed:|error demultiplexing|archive io error" "$RESTORE_LOG"; then
    fail "Yükleme hatayla bitti, local DB yarım kalmış olabilir. Log: $RESTORE_LOG"
  fi
  rm -f "$RESTORE_LOG"
  log "Local DB'ye yükleme tamam."
fi
