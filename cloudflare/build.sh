#!/usr/bin/env bash
# Assemble cloudflare/dist from the upload bundles: welcome site at /, app at /app/.
# APP_BUNDLE defaults to the version that was live on Hostinger at the move (v72).
set -euo pipefail
cd "$(dirname "$0")/.."
APP_BUNDLE="${APP_BUNDLE:-_upload/inkvoice-app-COMPLETE-v72}"
rm -rf cloudflare/dist && mkdir -p cloudflare/dist/app
cp -r _upload/inkvoice-welcome-site/. cloudflare/dist/
cp -r "$APP_BUNDLE"/. cloudflare/dist/app/
find cloudflare/dist \( -name '*.php' -o -name '.htaccess' \) -delete
echo "built cloudflare/dist from $APP_BUNDLE"
