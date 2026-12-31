#!/bin/sh
# Builds plugins/jellyfin/dist. Needs only Docker.
set -eu
cd "$(dirname "$0")"
mkdir -p dist
docker build -q --target package --output type=local,dest=dist .
ls -l dist
