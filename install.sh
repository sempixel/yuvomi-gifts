#!/bin/sh
# Installs the Gifts module for Yuvomi: the module folder, the sidecar container, and prints
# the reverse-proxy block to add. Asks before changing anything (GIFTS_YES=1 skips the question).
# It never edits your reverse proxy: that file is yours.
#
# Run on the machine that runs Yuvomi:
#   GIFTS_REPO=sempixel/yuvomi-gifts YUVOMI_DIR=~/yuvomi sh install.sh
# Optional: GIFTS_REF (branch or tag, default v1.0.0), GIFTS_HTTP_PORT (default 3101),
#           GIFTS_DATA_DIR (default ./gifts-data, relative to YUVOMI_DIR).
set -eu

die() { echo "gifts-install: $*" >&2; exit 1; }
say() { echo "==> $*"; }
for tool in curl tar grep cp; do command -v "$tool" >/dev/null 2>&1 || die "$tool is required"; done

YUVOMI_DIR=$(cd "${YUVOMI_DIR:-$PWD}" 2>/dev/null && pwd) || die "YUVOMI_DIR does not exist"
[ -f "$YUVOMI_DIR/docker-compose.yml" ] || die "no docker-compose.yml in $YUVOMI_DIR (set YUVOMI_DIR)"
grep -q '^  yuvomi:' "$YUVOMI_DIR/docker-compose.yml" || die "$YUVOMI_DIR/docker-compose.yml has no yuvomi service"
PORT=${GIFTS_HTTP_PORT:-3101}
export GIFTS_HTTP_PORT=$PORT

# Docker: the user's own, or sudo when the user is not in the docker group.
DOCKER="docker"
if ! docker info >/dev/null 2>&1; then
  sudo -n docker info >/dev/null 2>&1 || die "Docker is not reachable for this user (docker group or sudo)"
  DOCKER="sudo -n docker"
fi

# Yuvomi's modules folder, as its own .env names it (default ./modules, relative to YUVOMI_DIR).
MODULES_VALUE=$(grep -E '^MODULES_DIR=' "$YUVOMI_DIR/.env" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '"' || true)
case "$MODULES_VALUE" in
  "") MODULES_DIR="$YUVOMI_DIR/modules" ;;
  /*) MODULES_DIR=$MODULES_VALUE ;;
  *)  MODULES_DIR="$YUVOMI_DIR/$MODULES_VALUE" ;;
esac

# Source: the checkout this script sits in, or the GitHub repository.
SRC=""
if [ -f "$0" ] && [ -d "$(dirname "$0")/gifts" ] && [ -f "$(dirname "$0")/docker-compose.gifts.yml" ]; then
  SRC=$(cd "$(dirname "$0")" && pwd)
else
  [ -n "${GIFTS_REPO:-}" ] || die "set GIFTS_REPO=sempixel/yuvomi-gifts"
  SRC=$(mktemp -d)
  say "Downloading $GIFTS_REPO (${GIFTS_REF:-v1.0.0})"
  curl -fsSL "https://codeload.github.com/$GIFTS_REPO/tar.gz/${GIFTS_REF:-v1.0.0}" | tar -xz -C "$SRC" --strip-components=1
fi
[ -f "$SRC/gifts/module.json" ] || die "no gifts/module.json in the source"

say "This will install into $YUVOMI_DIR:"
echo "    module   -> $MODULES_DIR/gifts (an earlier copy is moved to $YUVOMI_DIR/.gifts-backup/)"
echo "    sidecar  -> container yuvomi-gifts on 127.0.0.1:$PORT, data in ${GIFTS_DATA_DIR:-$YUVOMI_DIR/gifts-data}"
if [ "${GIFTS_YES:-0}" != 1 ]; then
  printf 'Continue? [y/N] '
  read -r answer < /dev/tty || answer=""
  case "$answer" in y|Y|yes) ;; *) die "cancelled (set GIFTS_YES=1 to skip this question)" ;; esac
fi

say "Installing the module"
if [ -e "$MODULES_DIR/gifts" ]; then
  # Outside the modules folder: Yuvomi would scan a backup there as a second module with the same id.
  BAK="$YUVOMI_DIR/.gifts-backup/$(date +%Y%m%d%H%M%S)"
  mkdir -p "$BAK"
  mv "$MODULES_DIR/gifts" "$BAK/"
  echo "    earlier copy kept in $BAK"
fi
mkdir -p "$MODULES_DIR"
cp -R "$SRC/gifts" "$MODULES_DIR/gifts"
cp "$SRC/docker-compose.gifts.yml" "$YUVOMI_DIR/docker-compose.gifts.yml"

say "Starting the sidecar"
cd "$YUVOMI_DIR"
# --force-recreate: the code is a mounted folder that Node reads once at start; without it an update keeps the old process.
$DOCKER compose -f docker-compose.yml -f docker-compose.gifts.yml up -d --force-recreate gifts

# 401 with a fake session means: the sidecar runs AND it reached Yuvomi to ask about the session.
say "Checking the sidecar"
tries=0
until [ "$(curl -s -o /dev/null -w '%{http_code}' -H 'Cookie: check=1' "http://127.0.0.1:$PORT/api/extensions/gifts/lists")" = 401 ]; do
  tries=$((tries + 1))
  [ "$tries" -lt 30 ] || die "sidecar does not answer correctly on 127.0.0.1:$PORT (is Yuvomi running? see: $DOCKER logs yuvomi-gifts)"
  sleep 2
done

cat <<EOF

==> Done. Two steps left, by hand:

1. Add this to your reverse proxy, BEFORE the rule that sends everything to Yuvomi.
   Caddy:
       handle /api/extensions/gifts/* {
           reverse_proxy 127.0.0.1:$PORT
       }
   Nginx:
       location /api/extensions/gifts/ { proxy_pass http://127.0.0.1:$PORT; proxy_set_header Host \$host; proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for; }
   Then reload the proxy. Check: curl -i https://<your-yuvomi-address>/api/extensions/gifts/lists answers 401.

2. In Yuvomi, as an admin: Settings -> Modules -> Active modules -> turn "Gifts" on.
   Members get access through Settings -> Household -> Roles and permissions (Gifts: read or write).
EOF
