#!/bin/bash
# Sign local macOS builds with a stable self-signed identity so Keychain
# "Always Allow" grants survive rebuilds and upgrades.
#
# Usage:
#   ./scripts/codesign.sh setup            Create the signing identity (once)
#   ./scripts/codesign.sh sign [binary]    Sign a binary (default: dist/mcp-cli)
#
# Env:
#   MCP_CODESIGN_IDENTITY   Certificate common name (default: "mcp-cli local")

set -euo pipefail

RED='\033[0;31m'
GREEN='\033[0;32m'
NC='\033[0m'

IDENTITY="${MCP_CODESIGN_IDENTITY:-mcp-cli local}"
IDENTIFIER="com.github.w33ble.mcp-cli"
KEYCHAIN="$HOME/Library/Keychains/login.keychain-db"

die() {
  echo -e "${RED}Error: $1${NC}" >&2
  exit 1
}

has_identity() {
  security find-identity -p codesigning "$KEYCHAIN" | grep -qF "\"$IDENTITY\""
}

setup() {
  if has_identity; then
    echo "Signing identity \"$IDENTITY\" already exists in the login keychain."
    return
  fi

  local work
  work=$(mktemp -d)
  chmod 700 "$work"
  trap 'rm -rf "$work"' EXIT

  cat > "$work/cert.cnf" << EOF
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = $IDENTITY
[ext]
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
EOF

  # LibreSSL's PKCS#12 defaults are the ones `security import` can read.
  local pass
  pass=$(/usr/bin/openssl rand -hex 16)
  /usr/bin/openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
    -config "$work/cert.cnf" -keyout "$work/key" -out "$work/cert" 2> /dev/null
  /usr/bin/openssl pkcs12 -export -name "$IDENTITY" \
    -inkey "$work/key" -in "$work/cert" -out "$work/identity.p12" -passout "pass:$pass"

  echo "Importing \"$IDENTITY\" into the login keychain..."
  security import "$work/identity.p12" -k "$KEYCHAIN" -P "$pass" -T /usr/bin/codesign

  echo "Trusting the certificate for code signing (macOS asks for your password)..."
  security add-trusted-cert -r trustRoot -p codeSign -k "$KEYCHAIN" "$work/cert"

  echo -e "${GREEN}✓ Created signing identity \"$IDENTITY\"${NC}"
}

sign() {
  local binary="${1:-dist/mcp-cli}"
  [ -f "$binary" ] || die "$binary not found; run 'bun run build' first"
  has_identity || die "signing identity \"$IDENTITY\" not found; run '$0 setup' first"

  codesign --force --sign "$IDENTITY" --identifier "$IDENTIFIER" "$binary"
  codesign --verify --strict "$binary"

  echo -e "${GREEN}✓ Signed $binary${NC}"
  codesign --display --requirements - "$binary" 2>&1 | grep designated
}

[ "$(uname -s)" = "Darwin" ] || die "code signing is only needed on macOS"

case "${1:-}" in
  setup) setup ;;
  sign) sign "${2:-}" ;;
  *)
    echo "Usage: $0 setup | sign [binary]" >&2
    exit 1
    ;;
esac
