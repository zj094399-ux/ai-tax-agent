#!/bin/bash
set -Eeuo pipefail

WARN_SECONDS="${TLS_CERT_WARN_SECONDS:-2592000}"
CERT_ROOT="${LETSENCRYPT_LIVE_DIR:-/etc/letsencrypt/live}"
read -r -a DOMAINS <<< "${TLS_CERT_DOMAINS:-tax.example www.tax.example app.tax.example}"

check_certificate() {
  local domain="$1"
  local certificate="$2"
  if ! openssl x509 -checkend "$WARN_SECONDS" -noout < "$certificate"; then
    echo "TLS_CERTIFICATE_EXPIRING domain=$domain threshold_seconds=$WARN_SECONDS" >&2
    return 1
  fi
  echo "TLS_CERTIFICATE_OK domain=$domain"
}

if [ "${1:-}" = "--remote" ]; then
  for domain in "${DOMAINS[@]}"; do
    temporary_certificate="$(mktemp)"
    trap 'rm -f "$temporary_certificate"' EXIT
    if ! openssl s_client -connect "$domain:443" -servername "$domain" </dev/null 2>/dev/null \
      | openssl x509 -outform PEM > "$temporary_certificate" 2>/dev/null; then
      echo "TLS_CERTIFICATE_FETCH_FAILED domain=$domain" >&2
      rm -f "$temporary_certificate"
      trap - EXIT
      exit 1
    fi
    check_certificate "$domain" "$temporary_certificate"
    rm -f "$temporary_certificate"
    trap - EXIT
  done
  exit 0
fi

for certificate in \
  "$CERT_ROOT/tax.example/fullchain.pem" \
  "$CERT_ROOT/app.tax.example/fullchain.pem"; do
  if [ ! -r "$certificate" ]; then
    echo "TLS_CERTIFICATE_LOCAL_PATH_UNAVAILABLE path=$certificate; using remote SNI validation" >&2
    exec "$0" --remote
  fi
done

check_certificate tax.example "$CERT_ROOT/tax.example/fullchain.pem"
check_certificate app.tax.example "$CERT_ROOT/app.tax.example/fullchain.pem"
