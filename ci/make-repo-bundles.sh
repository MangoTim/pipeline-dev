#!/usr/bin/env bash
# make-repo-bundles.sh — package the four repositories for the on-site seed.
#
# It runs on OUR machine, not on the CI host, and it produces the artefact
# we carry on site:
#
#     repos/webapp-t.bundle      <- products/Demo_hku/webpage-react
#     repos/webapp-dev.bundle    <- products/Demo_hku/pipeline-dev
#     repos/webapp-uat.bundle    <- products/Demo_hku/pipeline-uat
#     repos/webapp-prod.bundle   <- products/Demo_hku/pipeline-prod
#     repos/manifest.txt         which bundle becomes which repository
#     repos/SHA256SUMS           the checksums of the transfer
#
# WHY A BUNDLE AND NOT A CLONE. On site the network does not reach
# github.com, so the source has to arrive as a FILE. A bundle is that file:
# the git objects of a repository, in one file, with no dependency on any
# server being up. A clone needs one.
#
# The bundle carries the FULL history of the branch. The squash into a single
# root commit happens on site, in seed-repos.sh, so that the file we carry is
# the untampered source and the squash is something the customer watches
# happen.
#
# The manifest is what makes the artefact self-describing: seed-repos.sh
# reads it and needs nothing else to know what to create.
#
# It touches NOTHING on any server. It reads four local clones and writes
# one folder.
#
# Usage:
#
#     bash make-repo-bundles.sh
#     OUT_DIR=/tmp/handover bash make-repo-bundles.sh
#
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# The four repositories.
#
#     bundle name    source directory   owner/repo        branch   gitea branch
#
# The SOURCE branch is the branch the local clone has: "demo" for the
# application, "main" for the three pipeline repositories. The GITEA branch
# is the branch the repository carries ON THE SERVER, and it is "main" for
# all four — the mirrors on the lab Gitea were published that way.
#
# The two differ for the application only, and that is deliberate: the local
# clone is on "demo" because that is the branch the app is developed on,
# while the server branch is the neutral "main" the pipeline reads.
REPO_ROWS=(
    "webapp-t|webpage-react|kgadmin/webapp-t|demo|main"
    "webapp-dev|pipeline-dev|devt/webapp-dev|main|main"
    "webapp-uat|pipeline-uat|devt/webapp-uat|main|main"
    "webapp-prod|pipeline-prod|devt/webapp-prod|main|main"
)

# The tag that marks the handover: the exact state that was tested.
HANDOVER_TAG="${HANDOVER_TAG:-v1.0-handover}"

log() { echo "[bundles] $*"; }
die() { echo "[bundles] ERROR: $*" >&2; exit 1; }

# ---------------------------------------------------------------------------
# 0. The tree the four repositories live in
#
# It is products/Demo_hku, and it is found by walking UP from this script,
# because this script is shipped in two places: pipeline-dev/ci/ and
# webpage-react/pipeline/ci/. Both copies find the same tree and therefore
# write the same folder, whichever copy is run.
# ---------------------------------------------------------------------------
find_tree() {
    local d="${HERE}"
    while [ -n "${d}" ] && [ "${d}" != "/" ]; do
        if [ -d "${d}/webpage-react" ] && [ -d "${d}/pipeline-dev" ]; then
            printf '%s\n' "${d}"
            return 0
        fi
        d="$(dirname "${d}")"
    done
    return 1
}

command -v git >/dev/null 2>&1 || die "git is not on this machine"

TREE="$(find_tree)" || die "cannot find the product tree above ${HERE}"
OUT_DIR="${OUT_DIR:-${TREE}/repos}"

log "tree       : ${TREE}"
log "output     : ${OUT_DIR}"
log "handover   : ${HANDOVER_TAG}"

mkdir -p "${OUT_DIR}"

# ---------------------------------------------------------------------------
# 1. The manifest
#
# It is written FIRST and filled in as the bundles are made, so a run that
# dies half way leaves a manifest that says what is there.
#
# The five fields are:
#
#     bundle | owner/repo | source branch | gitea branch | tag
# ---------------------------------------------------------------------------
MANIFEST="${OUT_DIR}/manifest.txt"
{
    echo "# Written by make-repo-bundles.sh. Read by seed-repos.sh."
    echo "#"
    echo "# bundle | owner/repo | source branch | gitea branch | tag"
    echo "#"
    echo "# The SOURCE branch is what the bundle carries. The GITEA branch is"
    echo "# what the repository is called on the server. They differ for the"
    echo "# application only: the local clone is on \"demo\", the server branch"
    echo "# is the neutral \"main\" the pipeline reads."
} > "${MANIFEST}"

# ---------------------------------------------------------------------------
# 2. The bundles
#
# One per repository, carrying the branch and the tags. The tags are worth
# keeping: demo-v1.0.0 and v1.1.2 are the marks of the application releases
# and HKU will want to see them.
#
# The bundle is created from the LOCAL objects, so it does not need github.com
# to be reachable and it does not need a remote to be configured at all.
# ---------------------------------------------------------------------------
for row in "${REPO_ROWS[@]}"; do
    IFS='|' read -r name dir owner_repo src_branch dst_branch <<< "${row}"

    src="${TREE}/${dir}"
    [ -d "${src}/.git" ] || die "${dir} is not a git repository (${src})"

    git -C "${src}" rev-parse --verify --quiet "${src_branch}" >/dev/null \
        || die "${dir} has no branch called ${src_branch}"

    bundle="${OUT_DIR}/${name}.bundle"
    rm -f "${bundle}"

    git -C "${src}" bundle create "${bundle}" "${src_branch}" --tags
    git bundle verify "${bundle}" >/dev/null

    head_sha="$(git -C "${src}" rev-parse "${src_branch}")"
    size="$(du -h "${bundle}" | cut -f1)"
    count="$(git -C "${src}" rev-list --count "${src_branch}")"

    log "$(printf '%-12s %-6s %4s commits  %6s  %s' "${name}" "${src_branch}" "${count}" "${size}" "${head_sha}")"

    printf '%s|%s|%s|%s|%s\n' \
        "${name}.bundle" "${owner_repo}" "${src_branch}" "${dst_branch}" "${HANDOVER_TAG}" \
        >> "${MANIFEST}"
done

# ---------------------------------------------------------------------------
# 3. The checksums
#
# The artefact is carried on a laptop and onto a USB stick, and a file that
# is truncated in transit fails in a way that looks like a git problem.
# seed-repos.sh verifies these before it touches the server.
# ---------------------------------------------------------------------------
if command -v sha256sum >/dev/null 2>&1; then
    ( cd "${OUT_DIR}" && sha256sum ./*.bundle > SHA256SUMS )
    log "wrote ${OUT_DIR}/SHA256SUMS"
else
    log "sha256sum is not on this machine — no SHA256SUMS written"
fi

# ---------------------------------------------------------------------------
# 4. What is left
# ---------------------------------------------------------------------------
cat <<EOF

The four bundles are ready to carry on site:

  ${OUT_DIR}

    webapp-t.bundle      kgadmin/webapp-t      the application
    webapp-dev.bundle    devt/webapp-dev       the DEV tier
    webapp-uat.bundle    devt/webapp-uat       the UAT tier
    webapp-prod.bundle   devt/webapp-prod      the PROD tier

  manifest.txt          what seed-repos.sh needs to know
  SHA256SUMS            the checksums of the transfer

Copy the whole folder to the CI host and run, on that host:

    sudo bash seed-repos.sh /path/to/repos

which creates the four repositories in the Gitea server, each with ONE
squashed root commit and the tag ${HANDOVER_TAG}.

EOF
