#!/usr/bin/env bash
set -euo pipefail
release_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec "${release_dir}/runtime/bin/node" "${release_dir}/bootstrap.cjs" --relay
