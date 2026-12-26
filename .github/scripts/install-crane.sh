#!/usr/bin/env bash
set -euo pipefail
cd "$RUNNER_TEMP"
curl --fail --silent --show-error --location --retry 3 \
  https://github.com/google/go-containerregistry/releases/download/v0.22.1/go-containerregistry_Linux_x86_64.tar.gz -o crane.tar.gz
echo '0ab7a1d6932a213aed964ce97666c3077fe691c8606413674a8b3e0b9ec4cda0  crane.tar.gz' | sha256sum -c -
mkdir -p crane-bin
tar -xzf crane.tar.gz -C crane-bin crane
echo "$PWD/crane-bin" >> "$GITHUB_PATH"
