#!/bin/sh
set -eu
set -o pipefail
umask 077

snapshot() {
  file="/archives/orderflow-$(date -u +%Y%m%dT%H%M%SZ)-$(cat /proc/sys/kernel/random/uuid).dump.age"
  pg_dump --no-password --format=custom | age -R /recipients/orderflow.txt -o "$file.partial"
  mv "$file.partial" "$file"
  date +%s > /tmp/last-success
  echo "Encrypted snapshot created: ${file##*/}"
}

case "$1" in
  schedule)
    case "$BACKUP_INTERVAL_SECONDS" in ''|*[!0-9]*) exit 2;; esac
    [ "$BACKUP_INTERVAL_SECONDS" -ge 5 ] || exit 2
    while :; do
      if /bin/sh /backup.sh snapshot; then
        sleep "$BACKUP_INTERVAL_SECONDS"
      else
        echo "Backup failed. Retrying in five minutes." >&2
        sleep 300
      fi
    done
    ;;
  health)
    last=$(cat /tmp/last-success)
    [ "$(( $(date +%s) - last ))" -le "$(( BACKUP_INTERVAL_SECONDS + 300 ))" ]
    ;;
  snapshot) snapshot ;;
  restore)
    file="/archives/$2"
    # Authenticate the archive before opening a database for the restore.
    age -d -i /identity/orderflow.agekey "$file" > /dev/null || exit 42
    database="orderflow_restore_$(cat /proc/sys/kernel/random/uuid | tr -d '-')"
    createdb --no-password --template=template0 "$database"
    age -d -i /identity/orderflow.agekey "$file" | pg_restore --no-password -d "$database" --single-transaction --exit-on-error --no-owner --no-privileges
    echo "$database"
    ;;
  *) exit 2 ;;
esac
