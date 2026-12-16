#!/usr/bin/env bash
set -euo pipefail
# The Redacted node release's installer (hops-release.cjs stages it): the Node.js runtime that install-linux.sh pins (its
# version, its npm and the SHA-256 of its linux-x64 archive are read from that file, which the release carries, so that the
# K and the Redacted node never pin two runtimes), the dependencies from the lock file, then the release's own checks: the
# manifest, the modules load and SLH-DSA signs and verifies (hops-verify-runtime.cjs), and the type check of the source.
release_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
pinned() { sed -n -E "s/^$1=($2)\$/\\1/p" "${release_dir}/install-linux.sh"; }
node_version="$(pinned node_version '[0-9]+\.[0-9]+\.[0-9]+')"
npm_version="$(pinned npm_version '[0-9]+\.[0-9]+\.[0-9]+')"
node_sha256="$(pinned node_sha256 '[0-9a-f]{64}')"
if [ -z "${node_version}" ] || [ -z "${npm_version}" ] || [ -z "${node_sha256}" ]; then
  echo "hops-install-linux.sh: install-linux.sh of this release names no pinned Node.js" >&2
  exit 1
fi
# Run as root: the runtime and node_modules are then root's and writable by no other account, like the staged files (the
# service only reads them; root runs hops-cli from them).
if [ "$(id -u)" != 0 ]; then
  echo "hops-install-linux.sh: run as root (sudo ${release_dir}/hops-install-linux.sh), never as the service account" >&2
  exit 1
fi
unsafe_paths() {
  find "$1" \( ! -user 0 -o \( ! -type l \( -perm -020 -o -perm -002 \) \) \) -print
}
dir="${release_dir}"
while :; do
  if [ -n "$(find "${dir}" -maxdepth 0 \( ! -user 0 -o -perm -020 -o -perm -002 \) -print)" ]; then
    echo "hops-install-linux.sh: ${dir} must be owned by root and writable by no other account" >&2
    exit 1
  fi
  [ "${dir}" = / ] && break
  dir="$(dirname "${dir}")"
done
if [ -n "$(unsafe_paths "${release_dir}")" ]; then
  echo "hops-install-linux.sh: the staged release has files another account owns or can write (stage it as root)" >&2
  exit 1
fi
test "$(uname -s)" = Linux
test "$(uname -m)" = x86_64
test -x /usr/bin/getfacl # The credential checks read ACLs: the Linux acl package.
test ! -e "${release_dir}/runtime"
archive="$(mktemp "${release_dir}/node-download.XXXXXX")"
curl --fail --show-error --silent --proto '=https' --tlsv1.2 \
  "https://nodejs.org/dist/v${node_version}/node-v${node_version}-linux-x64.tar.xz" -o "${archive}"
printf '%s  %s\n' "${node_sha256}" "${archive}" | sha256sum --check --status
mkdir "${release_dir}/runtime"
tar --no-same-owner -xJf "${archive}" --strip-components=1 -C "${release_dir}/runtime"
rm -f "${archive}"
export PATH="${release_dir}/runtime/bin:${PATH}"
test "$(node --version)" = "v${node_version}"
test "$(npm --version)" = "${npm_version}"
cd "${release_dir}/source"
npm ci --include=dev --ignore-scripts --no-audit --no-fund
chmod -R go-w "${release_dir}"
node "${release_dir}/hops-verify-runtime.cjs"
node node_modules/typescript/bin/tsc --noEmit --incremental false
chmod -R go-w "${release_dir}"
if [ -n "$(unsafe_paths "${release_dir}")" ]; then
  echo "hops-install-linux.sh: the installed release has files another account owns or can write" >&2
  exit 1
fi
