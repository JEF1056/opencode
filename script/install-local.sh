#!/usr/bin/env bash
# Build, sign, and install the local opencode CLI to ~/.local/bin/opencode.
#
# Why the signing step matters: macOS keys the "want to let opencode access
# <folder>" (TCC) prompt on a code-signed binary's *certificate*, not its CDHash.
# An ad-hoc (linker-signed) build gets a new CDHash every rebuild, so the prompt
# reappears on every install. Signing every build with the same identity makes the
# TCC identity stable, so a one-time Full Disk Access grant (System Settings >
# Privacy & Security > Full Disk Access) persists across reinstalls.
set -euo pipefail

# Pinned signing identity SHA-1 to avoid ambiguity across duplicate certs with the
# same CN ("ParsecResync Dev CodeSigning") in Keychain. Override with OPENCODE_SIGN_IDENTITY.
IDENTITY="${OPENCODE_SIGN_IDENTITY:-19FB161D62B2C46CFC62035A506C87353F07FF2D}"

root="$(cd "$(dirname "$0")/.." && pwd)"
cli="$root/packages/cli"
bin="$cli/dist/cli-darwin-arm64/bin/opencode"
dest="$HOME/.local/bin/opencode"

# Resolve latest stable version tag so the CLI builds on channel=latest instead of
# channel=<branch> (which writes separate service-<branch>.json and db files).
version="$(git -C "$root" describe --tags --abbrev=0 --match 'v[0-9]*.[0-9]*.[0-9]*' | sed 's/^v//')"
echo "Version: $version (channel=latest)"
echo "Signing identity: $IDENTITY"

cd "$cli"
OPENCODE_TARGET=darwin-arm64 OPENCODE_CHANNEL=latest OPENCODE_VERSION="$version" \
  bun run script/build.ts --single --skip-install --skip-web-ui

# Keep identifier "opencode-cli" matching the bundled OpenCode.app/Contents/Resources/opencode-cli.
codesign --force --sign "$IDENTITY" --identifier opencode-cli "$bin"

mkdir -p "$HOME/.local/bin"
cp -f "$bin" "$dest"
chmod +x "$dest"

echo "Installed: $dest"
"$dest" --version
codesign -d --requirements - "$dest" 2>/dev/null | grep designated || true
