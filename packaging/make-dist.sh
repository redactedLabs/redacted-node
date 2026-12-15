#!/usr/bin/env bash
# Builds the package operators download from one commit of this repository.
#
#   packaging/make-dist.sh <commit> <outdir>
#
# <outdir> must not exist yet, or be empty. It receives
#
#   redacted-node-<short-commit>.tar.gz  `git archive` of the commit, every path under redacted-node-<short-commit>/ (but reports/,
#                                        the audit runs and their logs, where the commit's .gitattributes says
#                                        `/reports export-ignore`)
#   SHA256SUMS                           the tarball's checksum, in the form `sha256sum --check` reads
#   RELEASE.json                         the commit, its date, the tarball's SHA-256, the Node.js version the
#                                        installer pins and the proxy build checksum the node pins
#   QUICKSTART.md                        docs/QUICKSTART.md of the commit
#
# Everything comes from the commit, never from the working tree or the clock, so the same commit gives the
# same bytes: the entries are in git's tree order (a byte-wise sort, checked below), every entry's time is
# the commit's, owners are root and no entry is writable by group or others (tar.umask 0022). Files that are
# not in the commit (.env, key files, node_modules, local notes) cannot get in, and a commit that holds an
# .env file, a key file or a build directory is refused. The gzip header carries no name and no time
# (gzip -n); byte-for-byte equality across machines holds for the same git and gzip.
set -euo pipefail
export LC_ALL=C GIT_ATTR_NOSYSTEM=1

usage() { echo "usage: packaging/make-dist.sh <commit> <outdir>" >&2; exit 2; }
fail() { echo "make-dist.sh: $*" >&2; exit 1; }

case "${1:-}" in -h | --help) echo "usage: packaging/make-dist.sh <commit> <outdir>"; exit 0 ;; esac
[ "$#" -eq 2 ] || usage
case "$1" in '' | -*) usage ;; esac
[ -n "$2" ] || usage

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
repo="$(git -C "${script_dir}" rev-parse --show-toplevel)" || fail "${script_dir} is not in a git checkout"
commit="$(git -C "${repo}" rev-parse --verify --quiet "$1^{commit}")" || fail "$1 is not a commit of ${repo}"
short="${commit:0:7}"
name="redacted-node-${short}"
tarball="${name}.tar.gz"

# A file of the commit, and the one value a sed expression finds in it.
show() { git -C "${repo}" show "${commit}:$1"; }
pinned() {
  local found count
  found="$(show "$1" | sed -n -E "$2")" || fail "$1 is not in ${commit}"
  count="$(printf '%s' "${found}" | grep -c . || true)"
  [ "${count}" = 1 ] || fail "$3: $1 has ${count} matches in ${commit}, expected one"
  printf '%s' "${found}"
}
sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d ' ' -f 1
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d ' ' -f 1
  else openssl dgst -sha256 "$1" | sed 's/^.*= //'
  fi
}

# What RELEASE.json says, all read from the commit. The commit's own date (UTC), never the time now.
commit_date="$(TZ=UTC git -C "${repo}" show -s --format=%cd --date='format-local:%Y-%m-%dT%H:%M:%SZ' "${commit}")"
printf '%s' "${commit_date}" | grep -Eq '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$' || fail "no commit date in ${commit}"
nodejs="$(pinned packaging/install-linux.sh 's/^node_version=([0-9]+\.[0-9]+\.[0-9]+)$/\1/p' 'the Node.js version the installer pins')"
proxy_build="$(pinned src/v2/node/contract.ts "s/^export const K_NETWORK_REVIEWED_BUILD = '([0-9a-f]{64})';?\$/\\1/p" 'K_NETWORK_REVIEWED_BUILD')"
template_build="$(pinned packaging/runtime.json 's/^ *"REDACTED_NODE_PROXY_CODE_CHECKSUM": "([0-9a-f]{64})",?$/\1/p' 'the proxy build the template pins')"
[ "${template_build}" = "${proxy_build}" ] || fail "packaging/runtime.json pins another proxy build than K_NETWORK_REVIEWED_BUILD in ${commit}"
show docs/QUICKSTART.md >/dev/null 2>&1 || fail "docs/QUICKSTART.md is not in ${commit} (the package carries it)"

out="$2"
created=""
if [ -e "${out}" ]; then
  [ -d "${out}" ] || fail "${out} exists and is not a directory"
  [ -z "$(ls -A "${out}")" ] || fail "${out} is not empty (a package is never overwritten: give a new directory)"
else
  mkdir -p "${out}"
  created=1
fi
out="$(cd "${out}" && pwd -P)"
work=""
cleanup() {
  if [ -n "${work}" ]; then rm -rf "${work}"; fi
  if [ -n "${created}" ]; then rmdir "${out}" 2>/dev/null || true; fi
}
trap cleanup EXIT
work="$(mktemp -d "${out}/.make-dist.XXXXXX")"

# git archive: tree order, the commit's time on every entry, root as owner, modes 0644 and 0755 (git's own
# default tar.umask 0002 would make everything group-writable, which install-linux.sh refuses), no
# conversion of line endings or attributes of this machine. Only a commit is archived, never a bare tree:
# packaging/SOURCE_COMMIT is filled in with the commit (export-subst).
git -C "${repo}" -c tar.umask=0022 -c core.autocrlf=false -c core.eol=lf -c core.attributesFile=/dev/null \
  archive --format=tar --prefix="${name}/" "${commit}" | gzip -n -9 > "${work}/${tarball}" || fail "git archive of ${commit} failed"

# What the archive must be, checked on the finished file: it starts with the prefix directory, holds nothing
# outside it, is sorted byte-wise...
listing="$(tar -tzf "${work}/${tarball}")"
[ "$(printf '%s\n' "${listing}" | sed -n 1p)" = "${name}/" ] || fail "the archive does not start with ${name}/"
[ "$(printf '%s\n' "${listing}" | grep -c -v "^${name}/" || true)" = 0 ] || fail "the archive holds a path outside ${name}/"
printf '%s\n' "${listing}" | sort -c 2>/dev/null || fail "the archive's entries are not sorted"
# ... and exactly the commit's tree: nothing dropped (an export-ignore in this repository's own
# .git/info/attributes would drop files), nothing added. The one path left out is reports/ (the audit runs and their logs), and
# only where the commit's own .gitattributes says `/reports export-ignore`: any other export-ignore, and one that takes reports/
# back in, give another archive and are refused here.
skip_reports=""
attributes="$(show .gitattributes 2> /dev/null || true)"
case $'\n'"${attributes}"$'\n' in *$'\n/reports export-ignore\n'*) skip_reports=1 ;; esac
tree="$(git -C "${repo}" ls-tree -r -t -z "${commit}" | tr '\0' '\n' |
  awk -F '\t' -v prefix="${name}/" -v skip="${skip_reports}" '
    skip != "" && ($2 == "reports" || substr($2, 1, 8) == "reports/") { next }
    { split($1, meta, " "); print prefix $2 (meta[2] == "tree" ? "/" : "") }')"
[ "$(printf '%s\n%s\n' "${name}/" "${tree}" | sort)" = "${listing}" ] || fail "the archive of ${commit} is not the commit's tree"
refused="$(printf '%s\n' "${listing}" | sed "s|^${name}/||" |
  grep -E -i '(^|/)(\.env|\.env\.[^/]*|[^/]*\.(key|pem|p12|pfx|zkey|wasm)|\.DS_Store|node_modules|\.git|dist|\.artifacts)(/|$)' |
  grep -v -i -E '(^|/)\.env\.example$' || true)"
[ -z "${refused}" ] || fail "${commit} holds files that stay on a machine, and none goes into a package: $(printf '%s' "${refused}" | tr '\n' ' ')"
[ "$(tar -xzOf "${work}/${tarball}" "${name}/packaging/SOURCE_COMMIT" 2>/dev/null)" = "${commit}" ] ||
  fail "the package of ${commit} would not name its commit: packaging/SOURCE_COMMIT and its export-subst attribute (.gitattributes) are needed"

tarball_sha256="$(sha256_of "${work}/${tarball}")"
printf '%s  %s\n' "${tarball_sha256}" "${tarball}" > "${work}/SHA256SUMS"
show docs/QUICKSTART.md > "${work}/QUICKSTART.md"
printf '{\n  "commit": "%s",\n  "commitDate": "%s",\n  "tarball": "%s",\n  "tarballSha256": "%s",\n  "nodejs": "%s",\n  "proxyBuildChecksum": "%s"\n}\n' \
  "${commit}" "${commit_date}" "${tarball}" "${tarball_sha256}" "${nodejs}" "${proxy_build}" > "${work}/RELEASE.json"

for file in "${tarball}" SHA256SUMS RELEASE.json QUICKSTART.md; do
  chmod 0644 "${work}/${file}"
  mv "${work}/${file}" "${out}/${file}"
done
rmdir "${work}"
work=""

echo "package of ${commit} (${commit_date}) in ${out}"
echo "  ${tarball}  ${tarball_sha256}"
echo "  SHA256SUMS  RELEASE.json  QUICKSTART.md"
