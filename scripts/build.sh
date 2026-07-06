#!/bin/bash
# Build script: copy extension to global pi extensions directory
set -e

DEST="$HOME/.pi/agent/extensions/pi-extensions"

echo "📦 Building pi-extensions → $DEST"

mkdir -p "$DEST"
cp package.json "$DEST/"
cp -r src "$DEST/"

echo "✅ Extension installed to global pi extensions directory."
echo "   Restart pi or reload extensions to pick up changes."
