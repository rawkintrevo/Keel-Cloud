#!/usr/bin/env bash
# Assemble a review/test package only. Never installs, publishes, or restarts services.
set -euo pipefail
KEEL_SOURCE_COMMIT=9af13cb1703c350fdab077e2ed70e3849b4f0589
KEEL_BASE_VERSION=0.130.1
KEEL_BASE_INTEGRITY='sha512-4GjHXiQK8m425yUM4jOSO5uBH/Su5rOdEdlif4AO0Du95Cn4KKaI+S6xscrucrOVLUlpkQG5nqgtikXSf2PPXw=='
OUTPUT_DIR="${1:?usage: build-keel-persistence.sh OUTPUT_DIR}"
mkdir -p "$OUTPUT_DIR"
OUTPUT_DIR="$(cd "$OUTPUT_DIR" && pwd)"
BUILD_DIR="$(mktemp -d)"
trap 'rm -rf "$BUILD_DIR"' EXIT

git init -q "$BUILD_DIR/source"
git -C "$BUILD_DIR/source" remote add origin https://github.com/rawkintrevo/keel.git
git -C "$BUILD_DIR/source" fetch --depth 1 origin "$KEEL_SOURCE_COMMIT"
git -C "$BUILD_DIR/source" checkout -q --detach FETCH_HEAD
test "$(git -C "$BUILD_DIR/source" rev-parse HEAD)" = "$KEEL_SOURCE_COMMIT"
(
  cd "$BUILD_DIR/source"
  npm ci --ignore-scripts --no-audit --no-fund
  npm run build
)
# Retain the matching published package's native assets and install hooks. Replacing
# only the compiled app avoids silently shipping a source-only native runtime.
(
  cd "$BUILD_DIR"
  npm pack "keel-agent@$KEEL_BASE_VERSION" --ignore-scripts --json > base-pack.json
)
node --input-type=module - "$BUILD_DIR" "$KEEL_BASE_INTEGRITY" <<'JS'
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
const [directory, expected] = process.argv.slice(2);
const [info] = JSON.parse(readFileSync(join(directory, 'base-pack.json'), 'utf8'));
if (info.filename !== 'keel-agent-0.130.1.tgz') throw new Error('Unexpected base package');
const actual = 'sha512-' + createHash('sha512').update(readFileSync(join(directory, info.filename))).digest('base64');
if (actual !== expected) throw new Error('Base package integrity mismatch');
JS
tar -xzf "$BUILD_DIR/keel-agent-$KEEL_BASE_VERSION.tgz" -C "$BUILD_DIR"
for subtree in server shared packages; do
  test -d "$BUILD_DIR/source/dist/$subtree"
  rm -rf "$BUILD_DIR/package/dist/$subtree"
  cp -a "$BUILD_DIR/source/dist/$subtree" "$BUILD_DIR/package/dist/$subtree"
done
rm -rf "$BUILD_DIR/package/web/dist"
cp -a "$BUILD_DIR/source/web/dist" "$BUILD_DIR/package/web/dist"
node --input-type=module - "$BUILD_DIR/package/package.json" "$KEEL_SOURCE_COMMIT" <<'JS'
import {readFileSync, writeFileSync} from 'node:fs';
const [path, commit] = process.argv.slice(2);
const pkg = JSON.parse(readFileSync(path, 'utf8'));
pkg.version = `0.130.1-cloud.7.${commit.slice(0, 12)}`;
pkg.keelCloudSource = {repository:'https://github.com/rawkintrevo/keel',commit,issue:7};
writeFileSync(path, JSON.stringify(pkg, null, 2) + '\n');
JS
test -f "$BUILD_DIR/package/dist/shared/portal-storage.js"
test -f "$BUILD_DIR/package/dist/server/device-center/portal-storage.js"
(
  cd "$BUILD_DIR/package"
  npm pack --ignore-scripts --pack-destination "$OUTPUT_DIR"
)
PACKAGE_PATH="$OUTPUT_DIR/keel-agent-0.130.1-cloud.7.${KEEL_SOURCE_COMMIT:0:12}.tgz"
sha256sum "$PACKAGE_PATH" > "$PACKAGE_PATH.sha256"
printf 'Built review artifact: %s\nNo service was installed or deployed.\n' "$PACKAGE_PATH"
