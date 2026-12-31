#!/bin/sh
# Builds plugins/navidrome/dist/backspin.ndp. Needs only Docker.
set -eu
cd "$(dirname "$0")"
mkdir -p dist
docker build -q --target package --output type=local,dest=dist .
ls -l dist/backspin.ndp
