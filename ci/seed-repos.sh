#!/usr/bin/env bash
# seed-repos.sh — put the four repositories into the Gitea server.
#
# It runs on the CI host, AFTER install-gitea.sh, and it reads:
#
#     /etc/hku-ci/gitea.env        the admin password
#     /etc/hku-ci/gitea-token.txt  the hku-ci token
#     /etc/hku-ci/scm.conf         the address of the server
#     repos/                       the bundles made by make-repo-bundles.sh
#
# and it produces, in the Gitea server:
#
#     kgadmin/webapp-t      one squashed root commit
#     devt/webapp-dev       one squashed root commit
#     devt/webapp-uat       one squashed root commit
#     devt/webapp-prod      one squashed root commit
#
# each carrying the tag v1.0-handover.
#
# WHY ONE SQUASHED COMMIT. The four mirrors on the lab Gitea each hold a
# single root commit — no parent — and that is the convention this project
# settled on. The seed is a handover: one state, one commit, one tag that
# says "this is what was tested".
#
# The squash is the SEED, not the POLICY. After the tag the repositories
# carry NORMAL history, so HKU's first push is a normal fast-forward and
# they can contribute back. Under a permanent squash convention their push
# would be rejected for unrelated histories and they would never be able to.
#
# It is idempotent. Run it again and the same squashed commit comes out —
# the commit date is taken from the branch it came from, so the SHA does
# not move and the push becomes a no-op.
#
# Usage:
#
#     sudo bash seed-repos.sh [REPOS_DIR]
#
# REPOS_DIR is the folder the bundles were copied into. It defaults to the
# "repos" folder next to this script.
#
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

ENV_DIR="/etc/hku-ci"
ENV_FILE="${ENV_DIR}/gitea.env"
TOKEN_FILE="${ENV_DIR}/gitea-token.txt"
SCM_CONF="${ENV_DIR}/scm.conf"
OWNER_FILE="${ENV_DIR}/gitea-owners.env"

REPOS_DIR="${1:-${REPOS_DIR:-${HERE}/repos}}"

# The service account the pipeline clones with. It is also what the push
# uses, and it needs write on every repository to push into them.
GITEA_CI_USER="${GITEA_CI_USER:-hku-ci}"
GITEA_CI_MAIL="${GITEA_CI_MAIL:-hku-ci@intranet.hku}"

# The author of the squashed commit. It is fixed, because a fixed author
# and a fixed date are what make the seed reproducible.
COMMIT_AUTHOR_NAME="${COMMIT_AUTHOR_NAME:-HKU CI}"
COMMIT_AUTHOR_MAIL="${COMMIT_AUTHOR_MAIL:-hku-ci@intranet.hku}"

GITEA_BASE_URL="${GITEA_BASE_URL:-http://127.0.0.1:8083}"

# The row the last seeded repository produced. It is a global and not a
# command substitution, because a substitution would swallow the log lines
# the function prints.
SEED_ROW=""

log() { echo "[seed] $*"; }
die() { echo "[seed] ERROR: $*" >&2; exit 1; }

# ---------------------------------------------------------------------------
# 0. The host prerequisites
#
#   curl      the Gitea API
#   git       the bundle, the squash and the push
#   python3   the JSON answers are parsed with it
# ---------------------------------------------------------------------------
for tool in curl git python3; do
    command -v "${tool}" >/dev/null 2>&1 || die "${tool} is not installed on this host"
done

[ "$(id -u)" -eq 0 ] || die "run this as root"

[ -d "${REPOS_DIR}" ] || die "no such folder: ${REPOS_DIR}"
[ -f "${REPOS_DIR}/manifest.txt" ] || die "no manifest.txt in ${REPOS_DIR}"
[ -f "${TOKEN_FILE}" ] || die "${TOKEN_FILE} is missing — run install-gitea.sh first"

# The admin password and the server address come from what
# install-gitea.sh wrote. Both files are KEY=VALUE and are safe to source.
if [ -f "${ENV_FILE}" ]; then
    # shellcheck disable=SC1090
    . "${ENV_FILE}"
fi
if [ -f "${SCM_CONF}" ]; then
    # shellcheck disable=SC1090
    . "${SCM_CONF}"
fi

ADMIN_USER="${GITEA_ADMIN_USER:-admin}"
ADMIN_PASSWORD="${GITEA__admin__PASSWORD:-}"
[ -n "${ADMIN_PASSWORD}" ] || die "${ENV_FILE} carries no admin password"

GITEA_BASE_URL="${GITEA_BASE_URL:-http://127.0.0.1:8083}"
GITEA_BASE_URL="${GITEA_BASE_URL%/}"

log "server     : ${GITEA_BASE_URL}"
log "bundles    : ${REPOS_DIR}"

# ---------------------------------------------------------------------------
# 1. The checksums
#
# The artefact is carried on a laptop and onto a USB stick. A file that is
# truncated in transit fails in a way that looks like a git problem, so the
# transfer is checked BEFORE the server is touched.
# ---------------------------------------------------------------------------
if [ -f "${REPOS_DIR}/SHA256SUMS" ]; then
    ( cd "${REPOS_DIR}" && sha256sum -c SHA256SUMS ) >/dev/null \
        || die "the bundles do not match SHA256SUMS — the transfer is broken"
    log "the bundles match SHA256SUMS"
fi

# ---------------------------------------------------------------------------
# 2. The API helper
#
# gitea_api METHOD PATH [JSON-BODY] — the HTTP status code comes back on
# stdout and the body is dropped. The callers switch on the code, because
# the code is the answer and the body is a paragraph.
#
# A connection failure is 000 and not a crash: the caller then reports the
# code, and one unreachable call does not take the whole run down.
# ---------------------------------------------------------------------------
gitea_api() {
    local method="$1" path="$2" body="${3:-}" out
    if [ -n "${body}" ]; then
        out="$(curl -sS -o /dev/null -w '%{http_code}' \
            -u "${ADMIN_USER}:${ADMIN_PASSWORD}" \
            -X "${method}" -H 'Content-Type: application/json' \
            -d "${body}" "${GITEA_BASE_URL}${path}" 2>/dev/null)" || out="000"
    else
        out="$(curl -sS -o /dev/null -w '%{http_code}' \
            -u "${ADMIN_USER}:${ADMIN_PASSWORD}" \
            -X "${method}" "${GITEA_BASE_URL}${path}" 2>/dev/null)" || out="000"
    fi
    printf '%s' "${out}"
}

# ---------------------------------------------------------------------------
# 3. The push credential
#
# The token is asked for through GIT_ASKPASS rather than written into the
# URL, because a URL with a password in it shows up in the process list of
# every user on the host. The helper answers the two prompts git raises.
# ---------------------------------------------------------------------------
ASKPASS_DIR="$(mktemp -d)"
WORK_DIR="$(mktemp -d)"
cleanup() { rm -rf "${ASKPASS_DIR}" "${WORK_DIR}"; }
trap cleanup EXIT

cat > "${ASKPASS_DIR}/askpass.sh" <<'ASKPASS'
#!/usr/bin/env bash
case "$1" in
    *sername*) printf '%s\n' "${GITEA_CI_USER}" ;;
    *)         printf '%s' "$(cat "${GITEA_TOKEN_FILE}")" ;;
esac
ASKPASS
chmod 0700 "${ASKPASS_DIR}/askpass.sh"
export GIT_ASKPASS="${ASKPASS_DIR}/askpass.sh"
export GIT_TERMINAL_PROMPT=0
export GITEA_CI_USER
export GITEA_TOKEN_FILE="${TOKEN_FILE}"

# ---------------------------------------------------------------------------
# 4. The owner accounts
#
# The four repositories sit under two owners, and the names are the ones the
# lab Gitea uses: kgadmin owns the application, devt owns the three pipeline
# repositories. They are created here rather than by install-gitea.sh,
# because they exist for the repositories and not for the server.
#
# The passwords land in /etc/hku-ci/gitea-owners.env, mode 0600, because
# the handover gives HKU a way in as the owner of the repositories.
# ---------------------------------------------------------------------------
gen_password() {
    local out
    out="$(LC_ALL=C tr -dc 'a-zA-Z0-9' < /dev/urandom | head -c 25 || true)"
    printf '%saA1' "${out}"
}

ensure_owner() {
    local owner="$1" mail pw code
    mail="${owner}@intranet.hku"
    pw="$(gen_password)"

    code="$(gitea_api POST "/api/v1/admin/users/${owner}" \
        "{\"login_name\":\"${owner}\",\"email\":\"${mail}\",\"password\":\"${pw}\",\"must_change_password\":false,\"send_notify\":false}")"

    case "${code}" in
        201)
            log "created the owner account ${owner}"
            {
                echo "GITEA_OWNER_${owner^^}_USER=${owner}"
                echo "GITEA_OWNER_${owner^^}_MAIL=${mail}"
                echo "GITEA_OWNER_${owner^^}_PASSWORD=${pw}"
            } >> "${OWNER_FILE}"
            ;;
        422) log "the owner account ${owner} already exists" ;;
        *)   die "could not create the owner account ${owner} — the API answered ${code}" ;;
    esac
}

install -d -m 0700 "${ENV_DIR}"
touch "${OWNER_FILE}"
chmod 0600 "${OWNER_FILE}"

# ---------------------------------------------------------------------------
# 5. The commit message
#
# One per repository, and they are the messages the lab mirrors carry, so
# that the handover reads the same on site as it did in the lab.
# ---------------------------------------------------------------------------
commit_message() {
    case "$1" in
        webapp-t)
            echo "The HKU ENGG Intranet application and its per-site configuration, squashed into one commit. Every site is served on port 8095, and the installers are patched for Ubuntu 26.04."
            ;;
        webapp-dev)
            echo "The DEV tier of the HKU ENGG Intranet pipeline: the CI band (Jenkins, the image registry, Trivy), the DEV site with its own database, and the intranet application, squashed into one commit. The site is served on port 8095, and the installer is patched for Ubuntu 26.04."
            ;;
        webapp-uat)
            echo "The UAT tier of the HKU ENGG Intranet pipeline: the UAT site with its own database, the promotion record it writes for the PROD job, and the intranet application, squashed into one commit. The site is served on port 8095, and the installer is patched for Ubuntu 26.04."
            ;;
        webapp-prod)
            echo "The PROD tier of the HKU ENGG Intranet pipeline: the PROD site with its own database, the promotion job that pulls the tag the UAT job tested, and the intranet application, squashed into one commit. The site is served on port 8095, and the installer is patched for Ubuntu 26.04."
            ;;
        *)
            echo "${1} - the HKU ENGG Intranet source, squashed into one commit. It is the state that was tested and handed over."
            ;;
    esac
}

# ---------------------------------------------------------------------------
# 6. One repository
# ---------------------------------------------------------------------------
seed_one() {
    local bundle="$1" owner_repo="$2" src_branch="$3" dst_branch="$4" tag="$5"

    local owner repo
    owner="${owner_repo%%/*}"
    repo="${owner_repo#*/}"

    local bundle_path="${REPOS_DIR}/${bundle}"
    [ -f "${bundle_path}" ] || die "no such bundle: ${bundle_path}"

    log "--- ${owner_repo}"

    ensure_owner "${owner}"

    # The repository itself. It is created PRIVATE and without an initial
    # commit, because the seed pushes the squashed commit and a commit of
    # its own would be a second history.
    local code
    code="$(gitea_api GET "/api/v1/repos/${owner}/${repo}")"
    if [ "${code}" = "200" ]; then
        log "the repository ${owner_repo} already exists"
    else
        code="$(gitea_api POST "/api/v1/users/${owner}/repos" \
            "{\"name\":\"${repo}\",\"private\":true,\"auto_init\":false,\"default_branch\":\"${dst_branch}\",\"description\":\"HKU ENGG Intranet - seeded by seed-repos.sh\"}")"
        case "${code}" in
            201) log "created the repository ${owner_repo}" ;;
            409) log "the repository ${owner_repo} already exists" ;;
            *)   die "could not create ${owner_repo} — the API answered ${code}" ;;
        esac
    fi

    # The service account has to be able to write, because it is what the
    # push uses. Adding a collaborator is idempotent.
    code="$(gitea_api PUT "/api/v1/repos/${owner}/${repo}/collaborators/${GITEA_CI_USER}" \
        '{"permission":"write"}')"
    case "${code}" in
        200|201|204) log "${GITEA_CI_USER} can write ${owner_repo}" ;;
        *) log "WARNING: could not give ${GITEA_CI_USER} write access to ${owner_repo} (${code})" ;;
    esac

    # --- the squash ------------------------------------------------------
    local work="${WORK_DIR}/${repo}"
    rm -rf "${work}"
    git clone --quiet --branch "${src_branch}" "${bundle_path}" "${work}"

    local tree_sha date commit
    tree_sha="$(git -C "${work}" rev-parse "${src_branch}^{tree}")"
    date="$(git -C "${work}" log -1 --format='%aI' "${src_branch}")"

    commit="$(GIT_AUTHOR_NAME="${COMMIT_AUTHOR_NAME}" \
              GIT_AUTHOR_EMAIL="${COMMIT_AUTHOR_MAIL}" \
              GIT_AUTHOR_DATE="${date}" \
              GIT_COMMITTER_NAME="${COMMIT_AUTHOR_NAME}" \
              GIT_COMMITTER_EMAIL="${COMMIT_AUTHOR_MAIL}" \
              GIT_COMMITTER_DATE="${date}" \
              git -C "${work}" commit-tree "${tree_sha}" -m "$(commit_message "${repo}")")"

    local parents
    parents="$(git -C "${work}" log -1 --format='%P' "${commit}")"
    [ -z "${parents}" ] || die "the squash of ${repo} has a parent — the tree was wrong"

    # --- the push --------------------------------------------------------
    # --force-with-lease, not --force: the push succeeds only if the branch
    # on the server is still the one this run read. If somebody pushed to
    # it in the meantime, the push is refused instead of overwriting.
    local remote="${GITEA_BASE_URL}/${owner}/${repo}.git"
    local old_branch old_tag

    old_branch="$(git ls-remote "${remote}" "refs/heads/${dst_branch}" | cut -f1)"
    git -C "${work}" push --quiet \
        --force-with-lease="refs/heads/${dst_branch}:${old_branch}" \
        "${remote}" "${commit}:refs/heads/${dst_branch}"
    log "pushed ${dst_branch} -> ${commit}"

    # The tag is LIGHTWEIGHT, so the server holds one ref for it and not a
    # tag object and a peeled commit. The lease is taken on that one ref.
    git -C "${work}" tag -f "${tag}" "${commit}" >/dev/null
    old_tag="$(git ls-remote "${remote}" "refs/tags/${tag}" | grep -v -F '^{}' | cut -f1)"
    git -C "${work}" push --quiet \
        --force-with-lease="refs/tags/${tag}:${old_tag}" \
        "${remote}" "refs/tags/${tag}:refs/tags/${tag}"
    log "pushed the tag ${tag}"

    SEED_ROW="${owner_repo}|${dst_branch}|${commit}|${tag}"
}

# ---------------------------------------------------------------------------
# 7. The four repositories
#
# The manifest is read, the comment lines are skipped, and each row is
# seeded in turn. The summary rows are collected for the closing table.
# ---------------------------------------------------------------------------
SUMMARY=""
SEEDED=0
HANDOVER_TAG=""

while IFS='|' read -r bundle owner_repo src_branch dst_branch tag; do
    case "${bundle}" in
        ''|'#'*) continue ;;
    esac
    [ -n "${owner_repo}" ] || continue

    seed_one "${bundle}" "${owner_repo}" "${src_branch}" "${dst_branch}" "${tag}"
    SUMMARY="${SUMMARY}${SEED_ROW}
"
    SEEDED=$((SEEDED + 1))
    HANDOVER_TAG="${tag}"
done < "${REPOS_DIR}/manifest.txt"

[ "${SEEDED}" -gt 0 ] || die "the manifest listed no repository"

# ---------------------------------------------------------------------------
# 8. What is left
# ---------------------------------------------------------------------------
cat <<EOF

The four repositories are seeded.

$(printf '%s' "${SUMMARY}" | sed 's/^/  /')

  server    ${GITEA_BASE_URL}

The owner accounts and their passwords are in ${OWNER_FILE}, mode 0600.
The service account token is in ${TOKEN_FILE}, mode 0600, and the pipeline
reads it through the Jenkins credential "gitea-scm".

The repositories carry ONE squashed commit each, tagged ${HANDOVER_TAG},
and the tag marks the state that was tested. From here the history is
normal: HKU's first push is a fast-forward, not a rewrite.

EOF
