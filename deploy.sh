#!/bin/bash
# Build the Puddle page and copy it into apps.primbs.ca/public/puddle/.
# With --publish it also uploads apps.primbs.ca right away (otherwise the
# reading-room daily job publishes the whole site the next morning).
#
# The board server's address is baked into the build; deploy the server
# first (server/deploy.sh) if it changed.
set -euo pipefail
cd "$(dirname "$0")"

SERVER="${PUDDLE_SERVER:-wss://puddle-server-465882250194.northamerica-northeast2.run.app}"
SITE="$HOME/Documents/websites/apps.primbs.ca"
TARGET="$SITE/public/puddle"

(cd web && VITE_PUDDLE_SERVER="$SERVER" npm run build)

mkdir -p "$TARGET"
rsync -a --delete web/dist/ "$TARGET/"

# Every board address (/puddle/b/<name>) is the same single page.
cat > "$TARGET/.htaccess" <<'HTACCESS'
# Written by code/puddle/deploy.sh.
RewriteEngine On
RewriteBase /puddle/
RewriteRule ^b/[a-z0-9-]+/?$ index.html [L]

<IfModule mod_headers.c>
    # The page itself always fresh; built assets carry a hash and never change.
    # The page may run only its own scripts and styles, talk only to the board
    # server and frame only the intro video, so nothing slipped into it could
    # load or run anything else. Sheet addresses are not passed on to other sites.
    <FilesMatch "\.html$">
        Header set Cache-Control "no-cache"
        Header set Content-Security-Policy "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self' __SERVER__; frame-src https://www.youtube-nocookie.com; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'"
        Header set X-Content-Type-Options "nosniff"
        Header set Referrer-Policy "same-origin"
    </FilesMatch>
    <FilesMatch "\.(js|css)$">
        Header set Cache-Control "public, max-age=31536000, immutable"
    </FilesMatch>
</IfModule>
HTACCESS
sed -i "s|__SERVER__|$SERVER|" "$TARGET/.htaccess"

echo "Copied to $TARGET ($(du -sh "$TARGET" | cut -f1)), board server $SERVER"

if [ "${1:-}" == "--publish" ]; then
    (cd "$SITE" && ./publish.sh --deploy)
fi
