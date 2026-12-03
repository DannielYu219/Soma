#!/bin/sh
set -eu
target=${1:?Usage: scripts/deploy-sync.sh user@host [LAN-IP] [LOCAL-PAIRING-DIRECTORY]}
address=${2:-${target##*@}}
pairing_root=${3:-${XDG_CONFIG_HOME:-$HOME/.config}/soma-sync/pairings}
umask 077
case "$target" in -*|*[!A-Za-z0-9_.@-]*|'') echo 'Invalid SSH target' >&2; exit 1;; esac
case "$address" in *[!0-9.]*|'') echo "Provide the server's IPv4 address" >&2; exit 1;; esac
if ! printf '%s\n' "$address" | awk -F. 'NF != 4 { exit 1 } { for (i=1;i<=4;i++) if ($i == "" || $i+0 > 255 || length($i)>3) exit 1 }'; then
  echo 'Provide a valid IPv4 address' >&2; exit 1
fi
root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
bundle=$(mktemp "${TMPDIR:-/tmp}/soma-sync.XXXXXX")
pairing_dir=''
cleanup() {
  rm -f "$bundle"
  if [ -n "$pairing_dir" ]; then
    rm -f "$pairing_dir/export.json" "$pairing_dir/soma-sync-device-1.json" "$pairing_dir/soma-sync-device-2.json"
    rmdir "$pairing_dir" 2>/dev/null || :
  fi
}
trap cleanup 0 HUP INT TERM
"$root/node_modules/.bin/esbuild" "$root/sync/service.ts" --bundle --platform=node --target=node22 --format=esm --outfile="$bundle"
# Verify sqlite support before replacing an existing deployment.
ssh "$target" 'node --input-type=module -e '\''import { DatabaseSync } from "node:sqlite"; const db = new DatabaseSync(":memory:"); db.close()'\'' && umask 077 && mkdir -p ~/.local/share/soma-sync/app ~/.config/systemd/user'
rsync -rt "$bundle" "$target:.local/share/soma-sync/app/service.mjs"
ssh "$target" sh -s -- "$address" <<'REMOTE'
set -eu
umask 077
root="$HOME/.local/share/soma-sync"
cd "$root"
node=$(command -v node)
if [ ! -f config.json ]; then
  openssl req -x509 -newkey rsa:3072 -sha256 -nodes -days 365 -keyout server.key -out server.crt \
    -subj '/CN=Soma Sync' -addext "subjectAltName=IP:$1" >/dev/null 2>&1
  "$node" --input-type=module - "$root" "$1" <<'NODE'
import { randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'
const [, , root, host] = process.argv
const config = {
  host, port: 8943, directory: root + '/data',
  key: root + '/server.key', cert: root + '/server.crt',
  tokens: Array.from({ length: 2 }, () => randomBytes(32).toString('hex')),
}
writeFileSync('config.json', JSON.stringify(config), { flag: 'wx', mode: 0o600 })
NODE
fi
chmod 600 config.json server.key server.crt
cat > "$HOME/.config/systemd/user/soma-sync.service" <<UNIT
[Unit]
Description=Soma private sync service
After=network-online.target

[Service]
WorkingDirectory="$root/app"
Environment="SOMA_SYNC_CONFIG=$root/config.json"
ExecStart="$node" "$root/app/service.mjs"
Restart=on-failure
RestartSec=3
UMask=0077
NoNewPrivileges=yes

[Install]
WantedBy=default.target
UNIT
systemctl --user daemon-reload
systemctl --user enable soma-sync.service
systemctl --user restart soma-sync.service
systemctl --user is-active --quiet soma-sync.service
REMOTE
# Export only the public certificate and per-device sync tokens over authenticated SSH.
# Keep credentials out of logs, command arguments and the source checkout by default.
if [ -L "$pairing_root" ]; then echo 'Pairing directory must not be a symlink' >&2; exit 1; fi
mkdir -p "$pairing_root"
chmod 700 "$pairing_root"
pairing_dir=$(mktemp -d "$pairing_root/pairing.XXXXXX")
ssh "$target" sh -s <<'EXPORT' > "$pairing_dir/export.json"
set -eu
node --input-type=module - "$HOME/.local/share/soma-sync/config.json" <<'NODE'
import { readFileSync } from 'node:fs'
const cfg = JSON.parse(readFileSync(process.argv[2], 'utf8'))
process.stdout.write(JSON.stringify({ url: `https://${cfg.host}:${cfg.port || 8943}`, tokens: cfg.tokens, certificate: readFileSync(cfg.cert, 'utf8') }))
NODE
EXPORT
node --input-type=module - "$pairing_dir" "$address" <<'PAIRING'
import { X509Certificate } from 'node:crypto'
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
const [, , directory, address] = process.argv
const exported = join(directory, 'export.json')
const data = JSON.parse(readFileSync(exported, 'utf8'))
const url = new URL(data.url)
if (url.protocol !== 'https:' || url.hostname !== address || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('Invalid pairing URL')
const certificate = new X509Certificate(data.certificate)
if (!certificate.checkIP(address) || Date.parse(certificate.validTo) <= Date.now()) throw new Error('Certificate does not match the server or has expired')
if (!Array.isArray(data.tokens) || data.tokens.length !== 2 || new Set(data.tokens).size !== 2 || data.tokens.some(token => typeof token !== 'string' || !/^[\x21-\x7e]{32,512}$/.test(token))) throw new Error('Invalid pairing tokens')
data.tokens.forEach((token, index) => {
  const pairing = { url: url.origin, token, certificate: data.certificate }
  writeFileSync(join(directory, `soma-sync-device-${index + 1}.json`), JSON.stringify(pairing, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
})
unlinkSync(exported)
PAIRING
printf 'Pairing files saved privately in %s\n' "$pairing_dir"
pairing_dir=''
