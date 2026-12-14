#!/usr/bin/env bash
# install-ci-host.sh — prepare the CI host of the INDEPENDENT lab.
#
#     192.168.147.110   the pipeline, the image registry and the DEV site
#
# It brings up THREE things and nothing else:
#
#   1. the image registry        192.168.147.110:8082   (plain HTTP, v2 API)
#   2. the Jenkins controller    192.168.147.110:8081
#   3. the Trivy cache           a named volume, shared by the scan containers
#
# and it provisions the controller: the security realm, the admin account,
# the API token and the three pipeline jobs.
#
# It touches NOTHING outside this host. The live demo on .104/.105 is a
# different controller, a different registry and a different repository, and
# nothing here can start, stop or reconfigure any of it.
#
# It is idempotent. Run it again and it changes only what it has to.
#
# Usage:
#
#     sudo bash install-ci-host.sh
#
# It expects THIS directory (ci) to be on the host, because it
# builds the agent image from Containerfile.jenkins and applies the job
# definitions from jobs/.
#
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

CI_HOST="192.168.147.110"
JENKINS_PORT=8081
REGISTRY_PORT=8082

JENKINS_CONTAINER="hku-jenkins"
REGISTRY_CONTAINER="hku-registry"
JENKINS_IMAGE="hku-jenkins-with-podman:latest"

ENV_DIR="/etc/hku-ci"
ENV_FILE="${ENV_DIR}/jenkins.env"
KEY_DIR="${ENV_DIR}/ssh"
KEY_NAME="id_intranet_lab_rsa"

JENKINS_URL="http://127.0.0.1:${JENKINS_PORT}"
REGISTRY_URL="http://127.0.0.1:${REGISTRY_PORT}"

# The URL a HUMAN uses to reach the controller. It is also the Jenkins
# LOCATION URL, and it has to be the LAN address and not 127.0.0.1 — see
# section 12.
JENKINS_PUBLIC_URL="http://${CI_HOST}:${JENKINS_PORT}/"

# The controller's own mail settings. The Extended Email Publisher defaults
# to localhost:25, and there is no local relay, so every `emailext` step
# fails until these are set. Override them for another site:
#
#     SMTP_SERVER=mail.example.com SMTP_PORT=587 bash install-ci-host.sh
SMTP_SERVER="${SMTP_SERVER:-systex.com.hk}"
SMTP_PORT="${SMTP_PORT:-25}"

# The address the controller sends its mail FROM. The mail server rejects a
# bare name with "501 Bad sender address syntax", so it has to be a full
# address. It is also the "System Admin E-mail address" in the controller.
JENKINS_ADMIN_MAIL="${JENKINS_ADMIN_MAIL:-tim.wong@systex.com.hk}"

# ---------------------------------------------------------------------------
# THE SOURCE CONTROL OF THE JOB
#
# In the lab the job polls GitHub and the repository is public, so the URL
# stays the one in the job definition and no credential is needed.
#
# On site the source is the Gitea server install-gitea.sh put on this host,
# and the repositories THERE are private, so the job needs both a different
# URL and a credential. Both come from /etc/hku-ci/scm.conf, which
# install-gitea.sh writes, and both can be named from the command line for
# another site:
#
#     SCM_URL=http://git.example.hku:8083/devt/webapp-dev.git \
#     SCM_CREDENTIALS_ID=my-cred bash install-ci-host.sh
#
# With neither of them set, the job keeps the repository it has always
# polled and the change is invisible.
# ---------------------------------------------------------------------------
SCM_CONF="${ENV_DIR}/scm.conf"
SCM_TOKEN_FILE="${SCM_TOKEN_FILE:-${ENV_DIR}/gitea-token.txt}"
SCM_URL="${SCM_URL:-}"
SCM_CREDENTIALS_ID="${SCM_CREDENTIALS_ID:-}"

# The account the controller clones with. It is the service account the
# Gitea server created, and the token in SCM_TOKEN_FILE is its password.
SCM_CREDENTIAL_USER="${SCM_CREDENTIAL_USER:-hku-ci}"

# A private folder for the files this script writes on the way through.
SCM_TMP_DIR="$(mktemp -d /tmp/hku-scm-XXXXXX)"
chmod 0700 "${SCM_TMP_DIR}"
trap 'rm -rf "${SCM_TMP_DIR}"' EXIT

log() { echo "[ci-host] $*"; }
die() { echo "[ci-host] ERROR: $*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "run this as root"

# ---------------------------------------------------------------------------
# 0. The host prerequisites
#
# Checked BEFORE anything is created, so a missing one is reported here and
# not as a confusing failure later.
#
#   podman        the registry, the agent and the Trivy scans are containers
#   firewalld    the controller and the registry have to be reachable
#   curl         the registry's v2 API is asked for the manifest digests
#   openssl      the admin password and the SSH key
#   ssh-keygen   the lab's SSH key
#   python3      the JSON in the token and the job answers is parsed with it
# ---------------------------------------------------------------------------
for tool in podman firewall-cmd curl openssl ssh-keygen python3; do
    command -v "${tool}" >/dev/null 2>&1 || die "${tool} is not installed on this host"
done

log "host        : $(hostname) (${CI_HOST})"
log "podman      : $(podman version --format '{{.Client.Version}}')"
log "firewalld   : $(systemctl is-active firewalld)"

# ---------------------------------------------------------------------------
# 0a. The source control
#
# scm.conf is written by install-gitea.sh and it says which repository this
# tier reads and with which credential. It is OPTIONAL: without it the job
# keeps the GitHub repository it has always polled, and nothing else in this
# script changes.
# ---------------------------------------------------------------------------
if [ -f "${SCM_CONF}" ]; then
    # shellcheck disable=SC1090
    . "${SCM_CONF}"
    SCM_URL="${SCM_URL:-${GITEA_SCM_DEV:-}}"
    SCM_CREDENTIALS_ID="${SCM_CREDENTIALS_ID:-${GITEA_CREDENTIALS_ID:-}}"
    SCM_CREDENTIAL_USER="${GITEA_CI_USER:-${SCM_CREDENTIAL_USER}}"
    log "source control: ${SCM_URL}  (credential ${SCM_CREDENTIALS_ID:-none})"
else
    log "no ${SCM_CONF} — the job keeps the repository in its definition"
fi

# ---------------------------------------------------------------------------
# 1. Short image names
#
# The pipeline pulls short names — `oven/bun:1.4-alpine` for the
# application, `jenkins/jenkins` for the agent — and RHEL 9 ships
#
#     short-name-mode = "enforcing"
#
# which refuses to resolve a short name at all when there is no TTY to
# prompt in, so every build dies with
#
#     Error: creating build container: short-name resolution enforced but
#     cannot prompt without a TTY
#
# The .104 CI host runs this very pipeline and is configured with
# "permissive", so this host is configured the same way. The names are
# resolved against the unqualified-search-registries list, which already
# contains docker.io.
# ---------------------------------------------------------------------------
REGISTRIES_CONF="/etc/containers/registries.conf"
if [ ! -f "${REGISTRIES_CONF}" ]; then
    die "${REGISTRIES_CONF} is missing — install podman first (the package ships it)"
fi

# The file is TOML, so a DUPLICATE key is a parse error and podman then
# refuses to start at all. Every active occurrence of the two keys is
# therefore removed first, and the two keys are then written back at the
# TOP of the file — before any [table] header, so they stay top-level keys
# and do not land inside a table.
#
# The SEARCH LIST is the half that used to be missing. Ubuntu 26.04 ships
# no unqualified-search-registries at all, so `oven/bun:1.4` has nothing
# to resolve against and the first pull — and the first build — dies with
#
#     Error: short-name "oven/bun:1.4" did not resolve to an alias
#
sed -i -E '/^[[:space:]]*(short-name-mode|unqualified-search-registries)[[:space:]]*=/d' "${REGISTRIES_CONF}"
{
    printf 'unqualified-search-registries = ["docker.io"]\n'
    printf 'short-name-mode = "permissive"\n'
    cat "${REGISTRIES_CONF}"
} > "${REGISTRIES_CONF}.new" && mv "${REGISTRIES_CONF}.new" "${REGISTRIES_CONF}"

log "short-name-mode: $(grep -E '^[[:space:]]*short-name-mode[[:space:]]*=' "${REGISTRIES_CONF}")"
log "unqualified-search-registries: $(grep -E '^[[:space:]]*unqualified-search-registries[[:space:]]*=' "${REGISTRIES_CONF}")"

# ---------------------------------------------------------------------------
# 2. The podman socket
#
# The Jenkins agent does not run a runtime of its own — it drives the
# HOST's rootful podman over this socket, which is bind-mounted into the
# agent container as /var/run/docker.sock. Without the socket the very
# first `podman build` of a pipeline fails.
#
# This is also why the agent runs as root: the socket is srw-rw---- root
# root, and nothing else can open it.
# ---------------------------------------------------------------------------
systemctl enable --now podman.socket
log "podman.socket: $(systemctl is-active podman.socket)"

# ---------------------------------------------------------------------------
# 3. The volumes
#
#   registry_data   the images that were pushed. It has to be a volume and
#                   not a directory in the container's own filesystem, or a
#                   container recreate would take the whole registry with it.
#   jenkins_data    JENKINS_HOME: the jobs, the build history and the
#                   promotion records. The PROD job reads the record the
#                   UAT job wrote, so they must share this volume.
#   trivy-cache     the Trivy vulnerability database (~100 MB) and the
#                   rules bundle. Downloading it once per build would add
#                   minutes to every scan.
# ---------------------------------------------------------------------------
for vol in registry_data jenkins_data trivy-cache; do
    if podman volume exists "${vol}"; then
        log "volume ${vol}: already there"
    else
        podman volume create "${vol}" >/dev/null
        log "volume ${vol}: created"
    fi
done

# ---------------------------------------------------------------------------
# 4. The admin password and the SSH key
#
# The admin password is generated HERE, on the host, and never travels
# through Git, through the image or through a build. It is kept in
# /etc/hku-ci/jenkins.env, mode 0600.
#
# The SSH key is THIS lab's own key — not the .103/.104/.105 lab's. The two
# labs share nothing, and a key that can reach one lab must not be able to
# reach the other.
#
# The public half is what goes into sites/<env>/pipeline_ssh.pub, and the
# private half is what the agent uses to drive Ansible.
# ---------------------------------------------------------------------------
install -d -m 0700 "${ENV_DIR}"
install -d -m 0700 "${KEY_DIR}"

if [ ! -f "${ENV_FILE}" ]; then
    ADMIN_PASSWORD="$(openssl rand -base64 24 | tr -d '/+=' | cut -c1-28)"
    cat > "${ENV_FILE}" <<EOF
# The Jenkins controller of the independent lab. Mode 0600, root only.
#
# JENKINS_ADMIN_PASSWORD is read by init.groovy.d/hku-bootstrap.groovy, which
# runs ONCE — on the first boot of a fresh JENKINS_HOME — and creates the
# admin account with it. It is never written into the image.
JENKINS_ADMIN_USER=admin
JENKINS_ADMIN_PASSWORD=${ADMIN_PASSWORD}
JENKINS_OPTS=--httpPort=${JENKINS_PORT} --httpListenAddress=0.0.0.0
EOF
    chmod 0600 "${ENV_FILE}"
    log "wrote ${ENV_FILE}"
else
    log "${ENV_FILE} already exists — keeping the admin password it carries"
fi

if [ ! -f "${KEY_DIR}/${KEY_NAME}" ]; then
    ssh-keygen -t rsa -b 4096 -N "" \
        -C "hku-lab-ci@${CI_HOST}" \
        -f "${KEY_DIR}/${KEY_NAME}" >/dev/null
    chmod 0600 "${KEY_DIR}/${KEY_NAME}"
    log "generated the lab's SSH key ${KEY_DIR}/${KEY_NAME}"
else
    log "the lab's SSH key already exists — keeping it"
fi

# ---------------------------------------------------------------------------
# 5. The agent image
#
# It is the official jenkins/jenkins image plus podman, python3, ansible,
# git and curl, plus the plugin set, plus the bootstrap script. The build
# takes a while the first time (the base image and ~95 plugins are pulled).
# ---------------------------------------------------------------------------
if podman image exists "${JENKINS_IMAGE}"; then
    log "image ${JENKINS_IMAGE}: already built"
    log "  (delete it with 'podman rmi ${JENKINS_IMAGE}' to rebuild it)"
else
    log "building ${JENKINS_IMAGE} — this takes a few minutes"
    podman build \
        --format docker \
        --network host \
        --tag "${JENKINS_IMAGE}" \
        --file "${HERE}/Containerfile.jenkins" \
        "${HERE}"
    log "built ${JENKINS_IMAGE}"
fi

# ---------------------------------------------------------------------------
# 6. The units
#
# Both containers are rootful podman on the host network.
#
# The registry listens on the host's port directly (REGISTRY_HTTP_ADDR=:8082)
# and stores its images in the registry_data volume.
#
# The agent shares the host network too, so the scan containers can reach
# the registry and the Trivy database registry without any port mapping.
# It also needs the podman socket, and it runs as root so that it can open
# it.
# ---------------------------------------------------------------------------
cat > /etc/systemd/system/hku-registry.service <<EOF
[Unit]
Description=HKU lab image registry (${CI_HOST}:${REGISTRY_PORT})
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
Restart=always
RestartSec=5
TimeoutStartSec=60

# --network host   the registry listens on the host's port directly
# registry_data   the pushed images survive a container recreate
ExecStartPre=-/usr/bin/podman rm -f ${REGISTRY_CONTAINER}
ExecStart=/usr/bin/podman run --rm --name ${REGISTRY_CONTAINER} --network host \\
  -v registry_data:/var/lib/registry \\
  -e REGISTRY_HTTP_ADDR=:${REGISTRY_PORT} \\
  docker.io/library/registry:2
ExecStop=/usr/bin/podman stop -t 15 ${REGISTRY_CONTAINER}
ExecStopPost=/usr/bin/podman rm -f ${REGISTRY_CONTAINER}

[Install]
WantedBy=multi-user.target
EOF

cat > /etc/systemd/system/hku-jenkins.service <<EOF
[Unit]
Description=HKU lab Jenkins controller (${CI_HOST}:${JENKINS_PORT})
After=network-online.target podman.socket
Wants=network-online.target
Requires=podman.socket

[Service]
Type=simple
Restart=always
RestartSec=10
TimeoutStartSec=300

# --security-opt    label=disable turns off SELinux labelling for the
#                   agent container. The agent runs as root and drives the
#                   HOST's rootful podman through /run/podman/podman.sock,
#                   whose label is var_run_t. A container process is
#                   container_t, and container_t may not connect to a
#                   var_run_t socket: the agent would then see
#                   'dial unix /var/run/docker.sock: connect: permission
#                   denied' and every build would die in its first stage.
#                   This is the exact recipe the working controller on
#                   .104 uses -- 'podman inspect jenkins' there reports
#                   HostConfig.SecurityOpt = ["label=disable"]. Relabelling
#                   the socket instead does NOT work: the denial is on the
#                   connecting process, not on the socket's own label.
# --network host   the agent shares the host's network, so the scan
#                  containers reach the registry and the Trivy database
#                  registry without any port mapping
# --user root      the host's podman socket is srw-rw---- root root, and
#                  nothing else can open it
# jenkins_data     JENKINS_HOME: the jobs, the build history and the
#                  promotion records the DEV and UAT jobs share
# podman.sock      the agent drives the HOST's podman through it
ExecStartPre=-/usr/bin/podman rm -f ${JENKINS_CONTAINER}
ExecStart=/usr/bin/podman run --rm --name ${JENKINS_CONTAINER} \\
  --network host \\
  --user root \\
  --security-opt label=disable \\
  --env-file ${ENV_FILE} \\
  -v jenkins_data:/var/jenkins_home \\
  -v /run/podman/podman.sock:/var/run/docker.sock \\
  ${JENKINS_IMAGE}
ExecStop=/usr/bin/podman stop -t 30 ${JENKINS_CONTAINER}
ExecStopPost=/usr/bin/podman rm -f ${JENKINS_CONTAINER}

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
log "wrote the systemd units"

# ---------------------------------------------------------------------------
# 7. The firewall
#
#   8081  the Jenkins controller
#   8082  the image registry — UAT and PROD pull the image over the network
# ---------------------------------------------------------------------------
if systemctl is-active --quiet firewalld; then
    for port in "${JENKINS_PORT}" "${REGISTRY_PORT}"; do
        firewall-cmd --permanent --add-port="${port}/tcp" >/dev/null
        log "opened ${port}/tcp in firewalld"
    done
    firewall-cmd --reload >/dev/null
fi

# ---------------------------------------------------------------------------
# 8. Start them
# ---------------------------------------------------------------------------
systemctl enable hku-registry.service >/dev/null
systemctl enable hku-jenkins.service >/dev/null
systemctl restart hku-registry.service
systemctl restart hku-jenkins.service

log "waiting for the registry"
for i in $(seq 1 30); do
    if curl -fsS "${REGISTRY_URL}/v2/" >/dev/null 2>&1; then break; fi
    sleep 2
done
curl -fsS "${REGISTRY_URL}/v2/" >/dev/null || { podman logs "${REGISTRY_CONTAINER}" || true; die "the registry did not come up"; }
log "the registry answers on ${CI_HOST}:${REGISTRY_PORT}"

log "waiting for the Jenkins controller (this takes a minute on the first boot)"
for i in $(seq 1 90); do
    if curl -fsS -o /dev/null "${JENKINS_URL}/login" 2>/dev/null; then break; fi
    sleep 2
done
if ! curl -fsS -o /dev/null "${JENKINS_URL}/login"; then
    podman logs --tail 80 "${JENKINS_CONTAINER}" || true
    die "the Jenkins controller did not come up"
fi
log "the controller answers on ${CI_HOST}:${JENKINS_PORT}"

# ---------------------------------------------------------------------------
# The controller is NOT ready when /login answers.
#
# /login is served as soon as the web app is up, but the controller is still
# finishing its start-up tasks: the security realm is being installed, the
# admin account is being written, the ACL is being rebuilt. An API call in
# that window comes back 403 — the request is refused before it is ever
# authenticated — and a script that gives up there leaves the controller
# half-provisioned with no token and no jobs.
#
# The crumb issuer is the honest readiness probe: it is an authenticated
# API endpoint, so a 200 on it means the realm is installed AND the admin
# account can log in. That is exactly the state the token step below needs.
# ---------------------------------------------------------------------------
log "waiting for the controller to serve authenticated API calls"
ADMIN_USER="$(sed -n 's/^JENKINS_ADMIN_USER=//p' "${ENV_FILE}")"
ADMIN_PASSWORD="$(sed -n 's/^JENKINS_ADMIN_PASSWORD=//p' "${ENV_FILE}")"

READY=0
for i in $(seq 1 60); do
    if curl -fsS -o /dev/null \
        -u "${ADMIN_USER}:${ADMIN_PASSWORD}" \
        "${JENKINS_URL}/crumbIssuer/api/json" 2>/dev/null; then
        READY=1
        break
    fi
    sleep 2
done
if [ "${READY}" -ne 1 ]; then
    podman logs --tail 80 "${JENKINS_CONTAINER}" || true
    die "the controller answers /login but not the crumb issuer — it is not fully provisioned"
fi
log "the controller serves authenticated API calls"

# The bootstrap script writes this marker when it has created the security
# realm and the admin account. Without it the controller is still running
# the setup wizard and everything below would fail.
if ! podman exec "${JENKINS_CONTAINER}" test -f /var/jenkins_home/.hku-bootstrap.done; then
    podman logs --tail 80 "${JENKINS_CONTAINER}" || true
    die "the bootstrap did not run — the controller is not provisioned"
fi
log "the bootstrap ran: $(podman exec "${JENKINS_CONTAINER}" cat /var/jenkins_home/.hku-bootstrap.done | tr '\n' ' ')"

# ---------------------------------------------------------------------------
# 9. The SSH key into the agent
#
# The key lives in the jenkins_data volume, so it survives a container
# recreate. It is written through the container's own filesystem, so the
# path is the one the container sees — which is the same one the pipeline
# names in ANSIBLE_KEY.
# ---------------------------------------------------------------------------
podman exec -i "${JENKINS_CONTAINER}" sh -c \
    "mkdir -p /var/jenkins_home/.ssh && cat > /var/jenkins_home/.ssh/${KEY_NAME} && chmod 600 /var/jenkins_home/.ssh/${KEY_NAME}" \
    < "${KEY_DIR}/${KEY_NAME}"
log "copied the SSH key into the agent's volume"

# ---------------------------------------------------------------------------
# 10. The API token
#
# The token is created over the REST API, with the admin password, because
# that endpoint is stable across Jenkins versions in a way the Groovy API
# for it is not. It is written to /var/jenkins_home/admin-token.txt, mode
# 0600, and it is what the job definitions below are applied with.
#
# An existing token file is kept, so re-running this script does not
# invalidate a token that something else is already using.
# ---------------------------------------------------------------------------
TOKEN_FILE="${ENV_DIR}/admin-token.txt"

# ---------------------------------------------------------------------------
# THE COOKIE JAR — why it is not optional
#
# A Jenkins crumb is not a bearer token. It is computed from the SESSION ID
# of the request that asked for it:
#
#     md5(sessionId + ";" + salt + ";" + remoteAddr)
#
# So the crumb and the POST that carries it have to come from the SAME
# session. curl does not keep cookies by itself, so without a cookie jar the
# crumb request and the POST land in two different sessions, the POST's crumb
# does not match, and the answer is
#
#     WARNING  CrumbFilter#doFilter: Found invalid crumb ...
#     WARNING  CrumbFilter#doFilter: No valid crumb was included in
#              request for /user/admin/.../generateNewToken by admin.
#              Returning 403.
#
# which is a 403 on a POST that looks perfectly formed. The fix is to let
# curl remember the JSESSIONID: -c writes the jar, -b reads it back, and
# both the crumb request and the POST carry the same session.
#
# The API token cannot be used instead — the token is what this step is
# CREATING, so there is nothing to authenticate with yet.
# ---------------------------------------------------------------------------
COOKIE_JAR="$(mktemp /tmp/hku-ci-cookies.XXXXXX)"
trap 'rm -f "${COOKIE_JAR}"; rm -rf "${SCM_TMP_DIR}"' EXIT

if [ ! -f "${TOKEN_FILE}" ]; then
    ADMIN_USER="$(sed -n 's/^JENKINS_ADMIN_USER=//p' "${ENV_FILE}")"
    ADMIN_PASSWORD="$(sed -n 's/^JENKINS_ADMIN_PASSWORD=//p' "${ENV_FILE}")"

    CRUMB="$(curl -fsS -c "${COOKIE_JAR}" -b "${COOKIE_JAR}" \
        -u "${ADMIN_USER}:${ADMIN_PASSWORD}" \
        "${JENKINS_URL}/crumbIssuer/api/json" \
        | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["crumbRequestField"]+":"+d["crumb"])')"

    TOKEN="$(curl -fsS -c "${COOKIE_JAR}" -b "${COOKIE_JAR}" \
        -u "${ADMIN_USER}:${ADMIN_PASSWORD}" \
        -H "${CRUMB}" \
        -X POST \
        "${JENKINS_URL}/user/${ADMIN_USER}/descriptorByName/jenkins.security.ApiTokenProperty/generateNewToken" \
        --data-urlencode "newTokenName=hku-lab" \
        --data-urlencode "newTokenDescription=the independent lab's CI" \
        | python3 -c 'import json,sys; print(json.load(sys.stdin)["data"]["tokenValue"])')"

    if [ -z "${TOKEN}" ]; then
        die "the API token could not be created"
    fi

    printf '%s' "${TOKEN}" > "${TOKEN_FILE}"
    chmod 0600 "${TOKEN_FILE}"
    # A copy inside the volume, so the token survives with the volume and
    # can be read by anything that has access to the controller.
    podman exec -i "${JENKINS_CONTAINER}" sh -c \
        "cat > /var/jenkins_home/admin-token.txt && chmod 600 /var/jenkins_home/admin-token.txt" \
        < "${TOKEN_FILE}"
    log "created the API token"
else
    log "the API token already exists — keeping it"
    TOKEN="$(cat "${TOKEN_FILE}")"
fi

# ---------------------------------------------------------------------------
# 11. The DEV job
#
#   pipeline-dev   starts on a push to the `main` branch. It deploys DEV
#                  only — the inner loop, for code that is not ready to be
#                  tested.
#
# There are three jobs on this controller, one per ENVIRONMENT, and each one
# lives in its OWN repository:
#
#   pipeline-dev   pipeline-dev.git   this script applies it. The branch it
#                  watches is the branch it is configured with, and the
#                  BRANCH parameter overrides that for a single run.
#   pipeline-uat   pipeline-uat.git   NO trigger. A human starts it when the
#                  code is ready to be tested; it deploys UAT and records
#                  the promotion.
#   pipeline-prod  pipeline-prod.git  NO trigger. A human starts it, after
#                  the UAT test has passed.
#
# THIS script applies ONE job: pipeline-dev. The other two are applied by
# their own repositories — pipeline-uat/ci/apply-job.sh and
# pipeline-prod/ci/apply-job.sh — because each repository owns the job that
# builds its own tier.
#
# The job is applied from jobs/pipeline-dev.xml, so the controller comes up
# with it already there. An existing job is UPDATED rather than refused.
#
# The XML that is POSTed is a COPY, rewritten by rewrite_job_xml below, so
# that the job polls the Gitea repository on site and keeps the GitHub one
# in the lab.
#
# The API token authenticates, but it does NOT exempt the request from CSRF
# protection — so a crumb is needed here too, and therefore the same session,
# and therefore the same cookie jar.
# ---------------------------------------------------------------------------
JOB_XML="${HERE}/jobs/pipeline-dev.xml"
JOB_XML_READY="${SCM_TMP_DIR}/pipeline-dev.xml"

# ---------------------------------------------------------------------------
# The rewrite of the job definition
#
# The file in the repository names the repository the LAB polls. On site it
# has to name the Gitea repository, and it has to carry the credential,
# because the Gitea repositories are private and the GitHub ones are
# public. So the XML is rewritten into a COPY and the COPY is what the
# controller gets. The file in the repository is never touched.
#
# Three things are set in the copy:
#
#   * the <url> of the job's SCM, when SCM_URL says what it should be
#   * the <credentialsId> of that SCM, when there is a credential
#   * SCM_REPO_URL and SCM_CREDENTIALS_ID as the job's OWN environment, so
#     that the Jenkinsfile reads the same answer the job polls. The URL is
#     then written in ONE place — the job definition — and the build
#     follows it.
#
# The file has to stay PURE ASCII. POSTing a config.xml goes through a
# reader that takes its encoding from the REQUEST, not from the
# declaration in the file: the servlet spec's default is ISO-8859-1, and a
# UTF-8 em dash in a comment then arrives as U+0080 and the parser rejects
# it.
# ---------------------------------------------------------------------------
rewrite_job_xml() {
    python3 - "$1" "$2" "${3:-}" "${4:-}" <<'PYEOF'
import re
import sys

src, dst, url, creds = sys.argv[1:5]

def xesc(value):
    return value.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")

text = open(src, encoding="utf-8").read()

block = re.search(
    r"(<hudson\.plugins\.git\.UserRemoteConfig>)(.*?)(</hudson\.plugins\.git\.UserRemoteConfig>)",
    text, re.S)
if block is None:
    sys.exit("no UserRemoteConfig in the job definition")

body = block.group(2)
found = re.search(r"<url>([^<]*)</url>", body)
if found is None:
    sys.exit("no <url> in the job definition")

# With no URL from the caller, the job keeps the one it has.
if not url:
    url = found.group(1)

body = re.sub(r"<url>.*?</url>", "<url>%s</url>" % xesc(url), body, count=1, flags=re.S)
body = re.sub(r"\s*<credentialsId>.*?</credentialsId>", "", body, flags=re.S)
if creds:
    body = re.sub(r"(</url>)",
                  lambda m: m.group(1) + "\n          <credentialsId>%s</credentialsId>" % xesc(creds),
                  body, count=1)

text = text[:block.start()] + block.group(1) + body + block.group(3) + text[block.end():]

# The environment the Jenkinsfile reads.
text = re.sub(
    r"\s*<hudson\.model\.EnvironmentVariablesProperty>.*?</hudson\.model\.EnvironmentVariablesProperty>",
    "", text, flags=re.S)
env = ("\n    <hudson.model.EnvironmentVariablesProperty>\n      <envVars>\n"
       "        <SCM_REPO_URL>%s</SCM_REPO_URL>\n" % xesc(url))
if creds:
    env += "        <SCM_CREDENTIALS_ID>%s</SCM_CREDENTIALS_ID>\n" % xesc(creds)
env += "      </envVars>\n    </hudson.model.EnvironmentVariablesProperty>"
text, n = re.subn(r"([ \t]*)</properties>",
                  lambda m: env + "\n" + m.group(1) + "</properties>", text, count=1)
if n != 1:
    sys.exit("no </properties> in the job definition")

open(dst, "w", encoding="ascii", newline="\n").write(text)
PYEOF
}

rewrite_job_xml "${JOB_XML}" "${JOB_XML_READY}" "${SCM_URL}" "${SCM_CREDENTIALS_ID}"
log "the job definition: $(grep -o '<url>[^<]*</url>' "${JOB_XML_READY}" | head -1)"
JOB_CRUMB="$(curl -fsS -c "${COOKIE_JAR}" -b "${COOKIE_JAR}" \
    -u "admin:${TOKEN}" \
    "${JENKINS_URL}/crumbIssuer/api/json" \
    | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["crumbRequestField"]+":"+d["crumb"])')"

apply_job() {
    local name="$1" xml="$2"
    # The charset on the Content-Type is not decoration. POSTing config.xml
    # goes through a reader that takes its encoding from the REQUEST, not
    # from the <?xml ... encoding='UTF-8'?> declaration in the file: the
    # servlet spec's default is ISO-8859-1. A file with a UTF-8 em dash in
    # a comment then arrives as U+0080 and the parser rejects it with
    # "An invalid XML character (Unicode: 0x80) was found in the comment".
    # The job files are kept pure ASCII as well, so a hand-edited copy
    # cannot reintroduce the problem.
    if curl -fsS -o /dev/null -c "${COOKIE_JAR}" -b "${COOKIE_JAR}" \
        -u "admin:${TOKEN}" "${JENKINS_URL}/job/${name}/api/json" 2>/dev/null; then
        curl -fsS -c "${COOKIE_JAR}" -b "${COOKIE_JAR}" \
            -u "admin:${TOKEN}" \
            -H "${JOB_CRUMB}" \
            -X POST "${JENKINS_URL}/job/${name}/config.xml" \
            -H "Content-Type: application/xml; charset=UTF-8" \
            --data-binary "@${xml}" >/dev/null
        log "job ${name}: updated"
    else
        curl -fsS -c "${COOKIE_JAR}" -b "${COOKIE_JAR}" \
            -u "admin:${TOKEN}" \
            -H "${JOB_CRUMB}" \
            -X POST "${JENKINS_URL}/createItem?name=${name}" \
            -H "Content-Type: application/xml; charset=UTF-8" \
            --data-binary "@${xml}" >/dev/null
        log "job ${name}: created"
    fi
}

apply_job pipeline-dev "${JOB_XML_READY}"

# ---------------------------------------------------------------------------
# 12. The controller's own settings
#
# Two settings have to be right before the pipeline can reach the end of a
# build, and neither of them is set by a fresh controller:
#
#   * THE JENKINS LOCATION URL. Without it Jenkins falls back to the URL of
#     whatever request started the build — and a pollSCM timer has no
#     request at all. The build's environment snapshot is taken at build
#     start, so BUILD_URL is simply MISSING from it, and every `sh` step
#     runs under `set -eux`:
#
#         script.sh.copy: 20: BUILD_URL: parameter not set
#
#     It also breaks every link in the notification emails, because they
#     are built from ${env.BUILD_URL}.
#
#   * THE MAIL RELAY. The Extended Email Publisher defaults to
#     localhost:25, and there is no local relay on this host, so every
#     `emailext` step fails with "SMTP connection error" — and those steps
#     are what tell anyone that the build passed.
#
# Both are set through the script console, so a controller that was set up
# by hand and a controller that was installed by this script end up the
# same. The script console is used rather than writing the XML into
# JENKINS_HOME, because the controller has that XML open and would
# overwrite it on the next save.
# ---------------------------------------------------------------------------
ADMIN_USER="$(sed -n 's/^JENKINS_ADMIN_USER=//p' "${ENV_FILE}")"
ADMIN_PASSWORD="$(sed -n 's/^JENKINS_ADMIN_PASSWORD=//p' "${ENV_FILE}")"

CONFIG_CRUMB="$(curl -fsS -c "${COOKIE_JAR}" -b "${COOKIE_JAR}" \
    -u "${ADMIN_USER}:${ADMIN_PASSWORD}" \
    "${JENKINS_URL}/crumbIssuer/api/json" \
    | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["crumbRequestField"]+":"+d["crumb"])')"

CONTROLLER_SETTINGS="$(mktemp /tmp/hku-controller-settings.XXXXXX.groovy)"
trap 'rm -f "${COOKIE_JAR}" "${CONTROLLER_SETTINGS}"; rm -rf "${SCM_TMP_DIR}"' EXIT

cat > "${CONTROLLER_SETTINGS}" <<'GROOVY'
import jenkins.model.Jenkins
import jenkins.model.JenkinsLocationConfiguration

def url         = args[0]
def adminMail   = args[1]
def smtpServer  = args[2]
def smtpPort    = args[3]

// ---- the location URL, and the address the controller sends mail from ----
def loc = JenkinsLocationConfiguration.get()
loc.setUrl(url)
if (adminMail) {
    loc.setAdminAddress(adminMail)
}
loc.save()
println("[hku-ci] jenkins location url = ${loc.getUrl()}")
println("[hku-ci] admin address        = ${loc.getAdminAddress()}")

// ---- the SMTP relay ----
//
// The descriptor is what holds the SMTP settings. It is written to
// JENKINS_HOME on the first save, which is what creates
// hudson.plugins.emailext.ExtendedEmailPublisher.xml — the file that is
// MISSING on a controller where the mail settings were never touched, and
// whose absence is why `emailext` falls back to localhost:25.
try {
    def mailer = Jenkins.get().getDescriptorByType(
        hudson.plugins.emailext.ExtendedEmailPublisher.DescriptorImpl.class)
    mailer.setSmtpServer(smtpServer)
    mailer.setSmtpPort(smtpPort)
    mailer.setUseSsl(false)
    mailer.setRequireTls(false)
    mailer.setUsername('')
    mailer.setPassword('')
    mailer.save()
    println("[hku-ci] smtp                 = ${smtpServer}:${smtpPort} (no auth, no TLS)")
} catch (Throwable t) {
    // The plugin is in plugins.txt, but a controller that was provisioned
    // without it must not stop the installer here.
    println("[hku-ci] WARNING: the Extended Email Publisher is not available: ${t}")
}
GROOVY

curl -fsS -c "${COOKIE_JAR}" -b "${COOKIE_JAR}" \
    -u "${ADMIN_USER}:${ADMIN_PASSWORD}" \
    -H "${CONFIG_CRUMB}" \
    -X POST "${JENKINS_URL}/scriptText" \
    --data-urlencode "script@${CONTROLLER_SETTINGS}" \
    --data-urlencode "args=${JENKINS_PUBLIC_URL}" \
    --data-urlencode "args=${JENKINS_ADMIN_MAIL}" \
    --data-urlencode "args=${SMTP_SERVER}" \
    --data-urlencode "args=${SMTP_PORT}" \
    | sed 's/^/  /'

log "the controller's location URL and mail relay are set"

# ---------------------------------------------------------------------------
# 13. The SCM credential
#
# The Gitea repositories are private, so the controller cannot clone them
# anonymously. It needs a credential, and it is the SAME credential for all
# three jobs: the hku-ci service account, with the token that
# install-gitea.sh wrote as its password.
#
# It is a GLOBAL credential because the three jobs read from the same server
# with the same account, and it is created through the script console, out
# of the token file, so that the token never appears in a job definition or
# in a build log.
#
# There is no credential in the lab: there is no Gitea server, and the
# GitHub repositories are public.
# ---------------------------------------------------------------------------
if [ -n "${SCM_CREDENTIALS_ID}" ]; then
    [ -f "${SCM_TOKEN_FILE}" ] || die "${SCM_TOKEN_FILE} is missing — run install-gitea.sh first"

    TOKEN_ARG="${SCM_TMP_DIR}/token"
    printf '%s' "$(cat "${SCM_TOKEN_FILE}")" > "${TOKEN_ARG}"
    chmod 0600 "${TOKEN_ARG}"

    cat > "${SCM_TMP_DIR}/credential.groovy" <<'GROOVY'
import com.cloudbees.plugins.credentials.CredentialsScope
import com.cloudbees.plugins.credentials.SystemCredentialsProvider
import com.cloudbees.plugins.credentials.domains.Domain
import org.jenkinsci.plugins.plaincredentials.impl.UsernamePasswordCredentialsImpl

def credId   = args[0]
def username = args[1]
def secret   = args[2]

def store  = SystemCredentialsProvider.getInstance().getStore()
def global = Domain.global()

// An existing credential of the same id is removed first. The token is
// regenerated when the Gitea server is reinstalled, and a credential that
// cannot be replaced is a credential that cannot be updated.
store.getCredentials(global).findAll { it.id == credId }.each {
    store.removeCredentials(global, it)
}

store.addCredentials(global, new UsernamePasswordCredentialsImpl(
    CredentialsScope.GLOBAL, credId, "the Gitea service account", username, secret))

println("[hku-ci] credential ${credId}: ${store.getCredentials(global).findAll { it.id == credId }.size()} entry for ${username}")
GROOVY

    curl -fsS -c "${COOKIE_JAR}" -b "${COOKIE_JAR}" \
        -u "${ADMIN_USER}:${ADMIN_PASSWORD}" \
        -H "${CONFIG_CRUMB}" \
        -X POST "${JENKINS_URL}/scriptText" \
        --data-urlencode "script@${SCM_TMP_DIR}/credential.groovy" \
        --data-urlencode "args=${SCM_CREDENTIALS_ID}" \
        --data-urlencode "args=${SCM_CREDENTIAL_USER}" \
        --data-urlencode "args@${TOKEN_ARG}" \
        | sed 's/^/  /'

    rm -f "${TOKEN_ARG}"
    log "the credential ${SCM_CREDENTIALS_ID} is on the controller"
else
    log "no SCM credential — the job clones anonymously"
fi

# ---------------------------------------------------------------------------
# 14. What is left
# ---------------------------------------------------------------------------
cat <<EOF

The CI host ${CI_HOST} is ready.

  jenkins      ${JENKINS_PUBLIC_URL}   (admin / the password in ${ENV_FILE})
  registry     ${REGISTRY_URL}
  podman.sock  enabled — the agent drives the host's podman through it
  volumes      registry_data, jenkins_data, trivy-cache

  location     ${JENKINS_PUBLIC_URL} — without it a pollSCM build has no BUILD_URL
  mail         ${SMTP_SERVER}:${SMTP_PORT}, from ${JENKINS_ADMIN_MAIL}

  source       ${SCM_URL:-the repository in the job definition}
  credential   ${SCM_CREDENTIALS_ID:-none — the job clones anonymously}

  job pipeline-dev   a push to \`main\` starts it (pollSCM, every 5 min) — DEV only

The other two jobs are applied by their own repositories, each of which owns
the job that builds its own tier:

  job pipeline-uat   no trigger — a human starts it, then it deploys UAT and records the promotion
  job pipeline-prod  no trigger — a human starts it after the UAT test

    bash pipeline-uat/ci/apply-job.sh
    bash pipeline-prod/ci/apply-job.sh

The pipeline's SSH key for Ansible:
  private  ${KEY_DIR}/${KEY_NAME}
  public   ${KEY_DIR}/${KEY_NAME}.pub

Copy the PUBLIC half into sites/<environment>/pipeline_ssh.pub on each site
host and re-run that site's install.sh, so the site accepts this key and
NOT the old lab's:

    cat ${KEY_DIR}/${KEY_NAME}.pub

EOF
