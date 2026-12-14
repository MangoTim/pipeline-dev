#!/usr/bin/env bash
# install-gitea.sh — prepare the Gitea server of the INDEPENDENT lab.
#
#     192.168.147.110:8083   the source control the pipeline reads
#
# It brings up ONE thing:
#
#   1. the Gitea server        192.168.147.110:8083   (community edition)
#
# and it writes two files that the rest of the pipeline reads:
#
#   /etc/hku-ci/gitea.env       the admin password, mode 0600
#   /etc/hku-ci/gitea-token.txt the CI service account's token, mode 0600
#   /etc/hku-ci/scm.conf        which repository each tier reads, and with
#                               which credential
#
# WHY A GIT SERVER AT ALL. The pipeline has to check the application out
# from somewhere, and it cannot be github.com: on the customer's network
# the build must not depend on an external SaaS being reachable, and the
# source of an intranet must sit inside the intranet's own infrastructure.
# Gitea is a single container and one volume, which is the smallest thing
# that can be that.
#
# It touches NOTHING outside this host. The live demo on .104/.105 is a
# different controller, a different registry and a different repository, and
# nothing here can start, stop or reconfigure any of it.
#
# It is idempotent. Run it again and it changes only what it has to.
#
# Usage:
#
#     sudo bash install-gitea.sh
#
# The ORDER matters. This script must run BEFORE install-ci-host.sh, because
# the controller's SCM credential is the token this script creates:
#
#     sudo bash install-gitea.sh
#     sudo bash seed-repos.sh
#     sudo bash install-ci-host.sh
#
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

CI_HOST="192.168.147.110"
GITEA_PORT=8083

GITEA_CONTAINER="hku-gitea"
GITEA_VOLUME="gitea_data"

# The COMMUNITY edition, pinned. Not Enterprise: Enterprise refuses SQLite
# (it wants MySQL, MariaDB or PostgreSQL provisioned first), ships
# "gitea-ee-*" artifacts and wants a licence for its own features. None of
# that is needed for a handful of repositories.
#
# The pin is not vanity. Gitea 1.17 through 1.27.0 are affected by
# CVE-2026-60004, a PRE-AUTHENTICATION remote code execution: a malicious
# repository can run code on the server while it is being viewed. The fix
# is in 1.27.1. A git server that sits inside a university network and is
# never patched is a liability, so the version is pinned in ONE place and
# printed at the end of the run.
#
# For an AIR-GAPPED site, mirror the image into the local registry first
# and point this at the copy:
#
#     GITEA_IMAGE=192.168.147.110:8082/gitea:1.27.3 bash install-gitea.sh
GITEA_IMAGE="${GITEA_IMAGE:-docker.gitea.com/gitea:1.27.3}"

GITEA_ADMIN_USER="${GITEA_ADMIN_USER:-admin}"
GITEA_ADMIN_MAIL="${GITEA_ADMIN_MAIL:-tim.wong@systex.com.hk}"

# The service account the pipeline clones with. It is a person to Gitea,
# not a key: it has its own token, which can be revoked on its own without
# touching anything else.
GITEA_CI_USER="${GITEA_CI_USER:-hku-ci}"
GITEA_CI_MAIL="${GITEA_CI_MAIL:-hku-ci@intranet.hku}"

# The four repositories, one per thing that is mirrored. The three pipeline
# repositories are the ones the pipeline reads; webapp-t is the application
# itself.
GITEA_OWNER_APP="${GITEA_OWNER_APP:-kgadmin}"
GITEA_REPO_APP="${GITEA_REPO_APP:-webapp-t}"
GITEA_OWNER_PIPE="${GITEA_OWNER_PIPE:-devt}"
GITEA_REPO_DEV="${GITEA_REPO_DEV:-webapp-dev}"
GITEA_REPO_UAT="${GITEA_REPO_UAT:-webapp-uat}"
GITEA_REPO_PROD="${GITEA_REPO_PROD:-webapp-prod}"

# The tag that marks the handover: the exact state that was tested.
GITEA_HANDOVER_TAG="${GITEA_HANDOVER_TAG:-v1.0-handover}"

ENV_DIR="/etc/hku-ci"
ENV_FILE="${ENV_DIR}/gitea.env"
TOKEN_FILE="${ENV_DIR}/gitea-token.txt"
SCM_CONF="${ENV_DIR}/scm.conf"

GITEA_URL="http://127.0.0.1:${GITEA_PORT}"
GITEA_PUBLIC_URL="http://${CI_HOST}:${GITEA_PORT}"

log() { echo "[gitea] $*"; }
die() { echo "[gitea] ERROR: $*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "run this as root"

# ---------------------------------------------------------------------------
# 0. The host prerequisites
#
# Checked BEFORE anything is created, so a missing one is reported here and
# not as a confusing failure later.
#
#   podman        the server is a container
#   firewalld    the port has to be reachable from the site hosts
#   curl         the API is asked for the version, the user and the token
#   openssl      the passwords
#   git          the seed script clones the bundles
#   python3      the token comes back as JSON and is parsed with it
# ---------------------------------------------------------------------------
for tool in podman firewall-cmd curl openssl git python3; do
    command -v "${tool}" >/dev/null 2>&1 || die "${tool} is not installed on this host"
done

if ! systemctl is-active --quiet firewalld; then
    die "firewalld is not running — the port ${GITEA_PORT}/tcp would never be opened"
fi

log "host        : $(hostname) (${CI_HOST})"
log "podman      : $(podman version --format '{{.Client.Version}}')"
log "image       : ${GITEA_IMAGE}"

# ---------------------------------------------------------------------------
# 1. The volume
#
# Gitea's SQLite database, its repositories, its attachments and its
# avatars all live under /data. That directory is a NAMED VOLUME and not a
# directory inside the container: a container that is recreated must not
# take the source with it.
# ---------------------------------------------------------------------------
if podman volume exists "${GITEA_VOLUME}"; then
    log "volume ${GITEA_VOLUME}: already there"
else
    podman volume create "${GITEA_VOLUME}" >/dev/null
    log "volume ${GITEA_VOLUME}: created"
fi

# Gitea runs as uid 1000 inside the container ("git"). Podman creates a
# named volume as root, and a root-owned /data is a directory the server
# cannot write — it comes up and dies with "permission denied" on the
# database. So the volume is handed over to uid 1000 here, once, before
# the container is ever started.
VOL_MOUNT="$(podman volume inspect "${GITEA_VOLUME}" --format '{{.Mountpoint}}')"
chown -R 1000:1000 "${VOL_MOUNT}"
log "volume ${GITEA_VOLUME}: owned by 1000:1000 (${VOL_MOUNT})"

# ---------------------------------------------------------------------------
# 2. The admin password
#
# It is generated HERE, on the host, and never travels through Git,
# through the image or through a build. It is kept in
# /etc/hku-ci/gitea.env, mode 0600, and re-using it is what makes the
# script idempotent: a second run must not lock the administrator out of
# a server they already know.
#
# The password is alphanumeric on purpose. It goes into a curl -u, into an
# environment file and into a JSON body, and a character that any of
# those three would have to quote is a character that will be quoted
# wrongly one day.
# ---------------------------------------------------------------------------
gen_password() {
    local out
    out="$(LC_ALL=C tr -dc 'a-zA-Z0-9' < /dev/urandom | head -c 25 || true)"
    # The last three guarantee a lower case, an upper case and a digit, so
    # Gitea's own password complexity is satisfied without relaxing it.
    printf '%saA1' "${out}"
}

install -d -m 0700 "${ENV_DIR}"

if [ ! -f "${ENV_FILE}" ]; then
    ADMIN_PASSWORD="$(gen_password)"
    cat > "${ENV_FILE}" <<EOF
# The Gitea server of the independent lab. Mode 0600, root only.
#
# GITEA__admin__PASSWORD creates the administrator on the FIRST boot only.
# GITEA__security__INSTALL_LOCK=true is what stops the web installer from
# ever running — without it the server comes up asking to be set up by
# hand, and the first visitor to it is the administrator.
#
# GITEA__service__DISABLE_REGISTRATION=true closes the sign-up form. The
# Jenkins controller disables anonymous account creation for the same
# reason: an open registration form on a machine that holds the source of
# a build is an open door to that build.
GITEA__admin__USER=${GITEA_ADMIN_USER}
GITEA__admin__EMAIL=${GITEA_ADMIN_MAIL}
GITEA__admin__PASSWORD=${ADMIN_PASSWORD}
GITEA__security__INSTALL_LOCK=true
GITEA__service__DISABLE_REGISTRATION=true
GITEA__server__HTTP_PORT=${GITEA_PORT}
GITEA__server__ROOT_URL=${GITEA_PUBLIC_URL}/
GITEA__server__DISABLE_SSH=true
GITEA__server__OFFLINE_MODE=true
GITEA__database__DB_TYPE=sqlite3
GITEA__mailer__ENABLED=false
GITEA__actions__ENABLED=false
USER_UID=1000
USER_GID=1000
EOF
    chmod 0600 "${ENV_FILE}"
    log "wrote ${ENV_FILE}"
else
    log "${ENV_FILE} already exists — keeping the admin password it carries"
fi

# shellcheck disable=SC1090
. "${ENV_FILE}"
ADMIN_PASSWORD="${GITEA__admin__PASSWORD}"

# ---------------------------------------------------------------------------
# 3. The unit
#
# Rootful podman on the host network, exactly like the registry and the
# agent: the server listens on the host's port directly, and there is no
# port mapping to get wrong.
# ---------------------------------------------------------------------------
cat > /etc/systemd/system/hku-gitea.service <<EOF
[Unit]
Description=HKU lab Gitea server (${CI_HOST}:${GITEA_PORT})
After=network-online.target podman.socket
Wants=network-online.target
Requires=podman.socket

[Service]
Type=simple
Restart=always
RestartSec=10
TimeoutStartSec=300

# --network host   the server listens on the host's port directly
# gitea_data       the database and the repositories; a container recreate
#                  must not take the source with it
ExecStartPre=-/usr/bin/podman rm -f ${GITEA_CONTAINER}
ExecStart=/usr/bin/podman run --rm --name ${GITEA_CONTAINER} \\
  --network host \\
  --env-file ${ENV_FILE} \\
  -v ${GITEA_VOLUME}:/data \\
  ${GITEA_IMAGE}
ExecStop=/usr/bin/podman stop -t 30 ${GITEA_CONTAINER}
ExecStopPost=/usr/bin/podman rm -f ${GITEA_CONTAINER}

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
log "wrote the systemd unit"

# ---------------------------------------------------------------------------
# 4. The firewall
#
#   8083  the Gitea server
#
# The site hosts do not need this port. They pull IMAGES from the registry
# on 8082; only the CI host reads the SOURCE, and it reads it from
# itself.
# ---------------------------------------------------------------------------
firewall-cmd --permanent --add-port="${GITEA_PORT}/tcp" >/dev/null
firewall-cmd --reload >/dev/null
log "opened ${GITEA_PORT}/tcp in firewalld"

# ---------------------------------------------------------------------------
# 5. Start it
#
# The first boot pulls the image and initialises the database, so it takes
# a moment. The API is polled until it answers.
# ---------------------------------------------------------------------------
if systemctl is-active --quiet "${GITEA_CONTAINER}.service"; then
    log "the Gitea service is already running"
else
    log "starting the Gitea service — the first boot pulls the image"
    systemctl enable --now hku-gitea.service
fi

log "waiting for the API"
READY=0
for _ in $(seq 1 90); do
    if curl -fsS -o /dev/null "${GITEA_URL}/api/v1/version" 2>/dev/null; then
        READY=1
        break
    fi
    sleep 2
done
[ "${READY}" -eq 1 ] || die "the Gitea API did not come up — check 'journalctl -u hku-gitea'"
log "the API answers: $(curl -fsS "${GITEA_URL}/api/v1/version")"

# ---------------------------------------------------------------------------
# 6. The service account
#
# One user, one token. The pipeline clones with it; the seed script pushes
# with it. It is a normal account with normal permissions, so it can be
# revoked on its own — which is what has to be possible on the day a
# machine is found to have been left somewhere it should not have been.
#
# The token is written to /etc/hku-ci/gitea-token.txt, mode 0600, and it
# never appears in a build log, in the promotion record or in a job
# definition.
# ---------------------------------------------------------------------------
CI_PASSWORD="$(gen_password)"

CREATE_USER_CODE="$(curl -s -o /dev/null -w '%{http_code}' \
    -u "${GITEA_ADMIN_USER}:${ADMIN_PASSWORD}" \
    -X POST -H 'Content-Type: application/json' \
    -d "{\"login_name\":\"${GITEA_CI_USER}\",\"email\":\"${GITEA_CI_MAIL}\",\"password\":\"${CI_PASSWORD}\",\"must_change_password\":false,\"send_notify\":false}" \
    "${GITEA_URL}/api/v1/admin/users/${GITEA_CI_USER}")"

case "${CREATE_USER_CODE}" in
    201) log "created the service account ${GITEA_CI_USER}" ;;
    422) log "the service account ${GITEA_CI_USER} already exists" ;;
    *)   die "could not create ${GITEA_CI_USER} — the API answered ${CREATE_USER_CODE}" ;;
esac

# A token name can only be used once, so an old one is removed first. That
# is what makes a second run replace the token instead of failing on it.
curl -fsS -o /dev/null \
    -u "${GITEA_CI_USER}:${CI_PASSWORD}" \
    -X DELETE \
    "${GITEA_URL}/api/v1/users/${GITEA_CI_USER}/tokens/hku-ci" 2>/dev/null || true

TOKEN_JSON="$(curl -fsS \
    -u "${GITEA_CI_USER}:${CI_PASSWORD}" \
    -X POST -H 'Content-Type: application/json' \
    -d '{"name":"hku-ci","scopes":["write:repository","write:organization"]}' \
    "${GITEA_URL}/api/v1/users/${GITEA_CI_USER}/tokens")"

GITEA_TOKEN="$(printf '%s' "${TOKEN_JSON}" | python3 -c 'import json,sys; print(json.load(sys.stdin)["sha1"])')"

install -m 0600 /dev/null "${TOKEN_FILE}"
printf '%s\n' "${GITEA_TOKEN}" > "${TOKEN_FILE}"
log "wrote ${TOKEN_FILE}"

# ---------------------------------------------------------------------------
# 7. The repository map
#
# scm.conf is what the controller reads. It says which repository each
# tier's job checks out and which credential it checks out with, so the
# URL is written in ONE place instead of in six.
#
# The three URLs are the SAME on the lab and on site — only the host part
# changes. That is the whole point of the file.
# ---------------------------------------------------------------------------
cat > "${SCM_CONF}" <<EOF
# Written by install-gitea.sh. Read by install-ci-host.sh and apply-job.sh.
#
# The three pipeline repositories, one per tier. The URL is the one the
# job's SCM watches AND the one the build checks the branch out from, so
# there is a single answer to "where does this tier's source come from".
GITEA_BASE_URL=${GITEA_PUBLIC_URL}
GITEA_SCM_DEV=${GITEA_PUBLIC_URL}/${GITEA_OWNER_PIPE}/${GITEA_REPO_DEV}.git
GITEA_SCM_UAT=${GITEA_PUBLIC_URL}/${GITEA_OWNER_PIPE}/${GITEA_REPO_UAT}.git
GITEA_SCM_PROD=${GITEA_PUBLIC_URL}/${GITEA_OWNER_PIPE}/${GITEA_REPO_PROD}.git
GITEA_SCM_APP=${GITEA_PUBLIC_URL}/${GITEA_OWNER_APP}/${GITEA_REPO_APP}.git

# The Jenkins credential the clone uses. It is created by
# install-ci-host.sh out of /etc/hku-ci/gitea-token.txt.
GITEA_CREDENTIALS_ID=gitea-scm
GITEA_CI_USER=${GITEA_CI_USER}
GITEA_TOKEN_FILE=${TOKEN_FILE}

# The tag that marks the handover.
GITEA_HANDOVER_TAG=${GITEA_HANDOVER_TAG}
EOF
chmod 0644 "${SCM_CONF}"
log "wrote ${SCM_CONF}"

# ---------------------------------------------------------------------------
# 8. What is left
# ---------------------------------------------------------------------------
cat <<EOF

The Gitea server ${CI_HOST}:${GITEA_PORT} is ready.

  gitea        ${GITEA_PUBLIC_URL}   (${GITEA_ADMIN_USER} / the password in ${ENV_FILE})
  image        ${GITEA_IMAGE}
  volume       ${GITEA_VOLUME}  (${VOL_MOUNT})
  api          ${GITEA_URL}/api/v1/version

  service acct ${GITEA_CI_USER}   token in ${TOKEN_FILE}
  repo map     ${SCM_CONF}

  handover tag ${GITEA_HANDOVER_TAG}

The repositories themselves are seeded by the next script:

    sudo bash seed-repos.sh

and the controller is pointed at this server by the one after that, which
reads ${SCM_CONF}:

    sudo bash install-ci-host.sh

The four repositories:

  ${GITEA_OWNER_APP}/${GITEA_REPO_APP}      the application
  ${GITEA_OWNER_PIPE}/${GITEA_REPO_DEV}      the DEV tier
  ${GITEA_OWNER_PIPE}/${GITEA_REPO_UAT}      the UAT tier
  ${GITEA_OWNER_PIPE}/${GITEA_REPO_PROD}     the PROD tier

EOF
