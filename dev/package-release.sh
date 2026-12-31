#!/bin/sh
# Puts the built plugins into release/, ready to publish. Usage: dev/package-release.sh v0.1.0 OWNER/REPO
set -eu
tag=$1
repo=$2
version=${tag#v}
cd "$(dirname "$0")/.."

# A release whose plugins report another version would confuse both servers.
grep -q "\"version\": \"$version\"" plugins/navidrome/manifest.json || { echo "plugins/navidrome/manifest.json is not $version"; exit 1; }
grep -q "\"version\": \"$version.0\"" plugins/jellyfin/meta.json || { echo "plugins/jellyfin/meta.json is not $version.0"; exit 1; }
grep -q "<Version>$version.0</Version>" plugins/jellyfin/Backspin.csproj || { echo "Backspin.csproj is not $version.0"; exit 1; }
grep -q "\"version\": \"$version\"" server/package.json || { echo "server/package.json is not $version"; exit 1; }

rm -rf release
mkdir release
cp plugins/navidrome/dist/backspin.ndp release/
zip -q -j "release/backspin-jellyfin-$version.zip" plugins/jellyfin/dist/Backspin.dll plugins/jellyfin/dist/meta.json

# Jellyfin installs plugins from a catalogue like this one, and checks the MD5 it names.
jq --arg version "$version.0" --arg time "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --arg url "https://github.com/$repo/releases/download/$tag/backspin-jellyfin-$version.zip" \
  --arg sum "$(md5sum "release/backspin-jellyfin-$version.zip" | cut -d' ' -f1)" \
  '[{guid, name, description, overview, owner, category, versions: [{
      version: $version, changelog: "See the release page.", targetAbi, sourceUrl: $url, checksum: $sum, timestamp: $time}]}]' \
  plugins/jellyfin/meta.json > release/jellyfin-manifest.json
ls -l release
