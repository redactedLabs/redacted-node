#!/usr/bin/env bash
set -euo pipefail
# The Node.js runtime this installer pins (an LTS release), with the npm that ships in it and the SHA-256 of its
# linux-x64 archive: the line of https://nodejs.org/dist/v22.23.3/SHASUMS256.txt that names
# node-v22.23.3-linux-x64.tar.xz. A new version changes these three values together, and the places
# packaging/node-runtime-pin.test.cjs lists (the test fails while any of them is left behind).
node_version=22.23.3
npm_version=10.9.9
node_sha256=df450af89261115ef9f9e3830c3eeb2cc9213b63c720b1af623cb5dcbe2e02de
release_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
# Run as root: the Node.js runtime and node_modules this installs are then
# owned by root and writable by no other account, like the staged files. Root
# runs redacted-node from this release and the service only reads it (audit:
# an install as the service account let that account's files run as root).
if [ "$(id -u)" != 0 ]; then
  echo "install-linux.sh: run as root (sudo ${release_dir}/install-linux.sh), never as the service account" >&2
  exit 1
fi
unsafe_paths() {
  find "$1" \( ! -user 0 -o \( ! -type l \( -perm -020 -o -perm -002 \) \) \) -print
}
dir="${release_dir}"
while :; do
  if [ -n "$(find "${dir}" -maxdepth 0 \( ! -user 0 -o -perm -020 -o -perm -002 \) -print)" ]; then
    echo "install-linux.sh: ${dir} must be owned by root and writable by no other account" >&2
    exit 1
  fi
  [ "${dir}" = / ] && break
  dir="$(dirname "${dir}")"
done
if [ -n "$(unsafe_paths "${release_dir}")" ]; then
  echo "install-linux.sh: the staged release has files another account owns or can write (stage it as root, or chown -R root:root it)" >&2
  exit 1
fi
test "$(uname -s)" = Linux
test "$(uname -m)" = x86_64
test -x /usr/bin/getfacl # Runtime dependency: the Linux acl package.
test ! -e "${release_dir}/runtime"
archive="$(mktemp "${release_dir}/node-download.XXXXXX")"
curl --fail --show-error --silent --proto '=https' --tlsv1.2 \
  "https://nodejs.org/dist/v${node_version}/node-v${node_version}-linux-x64.tar.xz" -o "${archive}"
printf '%s  %s\n' "${node_sha256}" "${archive}" | sha256sum --check --status
mkdir "${release_dir}/runtime"
# Root's tar would keep the archive's owner (the Node.js builder's uid): never.
tar --no-same-owner -xJf "${archive}" --strip-components=1 -C "${release_dir}/runtime"
rm -f "${archive}"
export PATH="${release_dir}/runtime/bin:${PATH}"
test "$(node --version)" = "v${node_version}"
test "$(npm --version)" = "${npm_version}"
cd "${release_dir}/source"
npm ci --include=dev --ignore-scripts --no-audit --no-fund
chmod -R go-w "${release_dir}"
node "${release_dir}/verify-runtime.cjs"
node --test "${release_dir}/gas-policy.test.cjs" "${release_dir}/credential-policy.test.cjs" "${release_dir}/submission-policy.test.cjs"
node node_modules/typescript/bin/tsc --noEmit --incremental false
# Nothing in the release may be owned or writable by another account.
chmod -R go-w "${release_dir}"
if [ -n "$(unsafe_paths "${release_dir}")" ]; then
  echo "install-linux.sh: the installed release has files another account owns or can write" >&2
  exit 1
fi
