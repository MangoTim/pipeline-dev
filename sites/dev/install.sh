#!/usr/bin/env bash
# install.sh — prepare ONE intranet site host.
#
# Run it as root ON THE TARGET VM:
#
#     sudo bash install.sh
#
# It is idempotent. Run it again on a host that is already prepared and it
# changes only what it has to.
#
# What it does:
#
#   1. the site's own non-root user — the site never runs as root
#   2. `loginctl enable-linger` — so the systemd USER manager survives a reboot
#   3. the directories the site needs
#   4. the pipeline's SSH public key — so Ansible can drive the site
#   5. the firewall rule for the site's port
#   6. the site's own PostgreSQL credentials — the source of truth
#   7. the environment file — the only place the secrets live
#   8. the site's OWN PostgreSQL container, with its own database and role
#   9. the systemd unit that keeps that database running
#
# What it deliberately does NOT do: it does not install the application.
# The application is deployed by the pipeline (Ansible), and the image it
# deploys is the one the pipeline built, scanned and pushed.
#
# The values it uses come from site.conf, next to this script.

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONF="${HERE}/site.conf"

if [ ! -f "${CONF}" ]; then
    echo "ERROR: ${CONF} is missing — this folder is not a site bundle." >&2
    exit 1
fi
# shellcheck disable=SC1090
. "${CONF}"

log() { echo "[install:${SITE_ROLE}] $*"; }
die() { echo "[install:${SITE_ROLE}] ERROR: $*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "run this as root"

# The inventory group name for this site: intranet_dev / intranet_uat /
# intranet_prod. SITE_ROLE is upper case (it is a label), the group name is
# not.
SITE_TARGET="intranet_$(echo "${SITE_ROLE}" | tr '[:upper:]' '[:lower:]')"

# ---------------------------------------------------------------------------
# 0. The values. Everything else can be overridden from the environment.
# ---------------------------------------------------------------------------
SITE_HOST="${SITE_HOST:-$(hostname -I | awk '{print $1}')}"
PG_IMAGE="${PG_IMAGE:-docker.io/library/postgres:14-alpine}"

# The cookie secret. The application REFUSES to start in production mode
# without one. Set SSO_COOKIE_SECRET in the environment to choose it
# yourself.
SSO_COOKIE_SECRET="${SSO_COOKIE_SECRET:-}"

# ---------------------------------------------------------------------------
# 1. The site's own user
# ---------------------------------------------------------------------------
if ! id -u "${SITE_USER}" >/dev/null 2>&1; then
    log "creating the site user ${SITE_USER}"
    useradd --create-home --shell /bin/bash "${SITE_USER}"
else
    log "the site user ${SITE_USER} already exists"
fi

loginctl enable-linger "${SITE_USER}"

# The subordinate id ranges. Rootless podman maps the container's uid 1000
# into a range owned by this user, and without a range it refuses to start
# with "cannot set up uid mapping".
#
# RHEL's useradd allocates the range automatically. Ubuntu's does NOT — it
# creates a same-named group and nothing else — so on Ubuntu this block is
# what makes rootless podman possible at all.
if [ ! -f /etc/subuid ] || ! grep -q "^${SITE_USER}:" /etc/subuid; then
    log "adding the subordinate id range for ${SITE_USER}"
    usermod --add-subuids 100000-165535 --add-subgids 100000-165535 "${SITE_USER}"
fi
if ! grep -q "^${SITE_USER}:" /etc/subuid || ! grep -q "^${SITE_USER}:" /etc/subgid; then
    die "the subordinate id range for ${SITE_USER} is still missing in /etc/subuid or /etc/subgid"
fi

# ---------------------------------------------------------------------------
# 2. The directories
# ---------------------------------------------------------------------------
# The home directory is 0755, not 0700. The site's own PostgreSQL container
# binds ${SITE_HOME}/pg-init.d into itself, and the application container
# binds ${SITE_HOME}/backups; both are opened by the CONTAINER's own user,
# not as root on the host. A 0700 home directory cannot be traversed by the
# mapped uid, and the containers die with "Permission denied".
#
# 0755 on the DIRECTORY is safe: the secrets inside it (env.list, db.env) are
# 0600 and owned by the site user, and no container ever mounts them.
install -d -m 0755 -o "${SITE_USER}" -g "${SITE_USER}" "/home/${SITE_USER}"
install -d -m 0755 -o "${SITE_USER}" -g "${SITE_USER}" "${SITE_HOME}"
install -d -m 0700 -o "${SITE_USER}" -g "${SITE_USER}" "/home/${SITE_USER}/.ssh"

# The backups directory is 0777 on purpose: the container runs as uid 1000
# (`bun`), and under rootless podman that uid is mapped into a subuid range,
# so the host directory has to be writable by the mapped user, which the
# deploy user is not.
#
# It must ALSO be owned by the site user. The systemd unit mounts it with
# `:z`, and podman relabels the source with lsetxattr(security.selinux) —
# an unprivileged process may only do that on a file it owns. A
# root-owned directory fails with
#
#     Error: lsetxattr(label=system_u:object_r:container_file_t:s0) \
#          /home/<user>/hku-intranet/backups: operation not permitted
#
# and the site never starts. The directory is created as root here, so the
# ownership has to be set explicitly.
install -d -m 0777 -o "${SITE_USER}" -g "${SITE_USER}" "${SITE_HOME}/backups"
chown "${SITE_USER}:${SITE_USER}" "${SITE_HOME}/backups"

# ---------------------------------------------------------------------------
# 3. The pipeline's SSH key
# ---------------------------------------------------------------------------
if [ -f "${HERE}/pipeline_ssh.pub" ]; then
    install -m 0644 -o "${SITE_USER}" -g "${SITE_USER}"         "${HERE}/pipeline_ssh.pub" "/home/${SITE_USER}/.ssh/authorized_keys"
    chmod 0600 "/home/${SITE_USER}/.ssh/authorized_keys"
    chown "${SITE_USER}:${SITE_USER}" "/home/${SITE_USER}/.ssh/authorized_keys"
    log "installed the pipeline's public key for ${SITE_USER}"
else
    log "WARNING: ${HERE}/pipeline_ssh.pub is missing — Ansible cannot deploy to this host"
fi

# ---------------------------------------------------------------------------
# 4. The firewall
# ---------------------------------------------------------------------------
if ! systemctl is-active --quiet firewalld; then
    # A HARD error, not a log line. When firewalld is missing, the port is
    # never opened — and on Ubuntu that is the normal state, because
    # Ubuntu ships ufw and not firewalld. The site then comes up LISTENING
    # on the host but cannot be reached from the LAN, which presents as a
    # failed build post-check ("curl: (7) Could not connect") and is
    # indistinguishable from a broken image.
    die "firewalld is not running — the port ${SITE_PORT}/tcp was NOT opened. On Ubuntu: 'apt-get install -y firewalld && systemctl enable --now firewalld' (and 'systemctl disable --now ufw')."
fi
firewall-cmd --permanent --add-port="${SITE_PORT}/tcp" >/dev/null
firewall-cmd --reload >/dev/null
log "opened ${SITE_PORT}/tcp in firewalld"
# 5432/tcp is NOT opened: the database binds the loopback address
# only (listen_addresses=127.0.0.1), so nothing on the LAN can
# reach it even with a password.

# ufw and firewalld cannot coexist: ufw's default deny-incoming policy
# actively REJECTS the port firewalld just opened, and the site is
# unreachable again. Refuse to continue rather than leave a site that
# listens but answers nothing.
if systemctl is-active --quiet ufw; then
    die "ufw is active — it refuses the port firewalld opened. Run 'systemctl disable --now ufw' first."
fi

# ---------------------------------------------------------------------------
# 5. The site's own PostgreSQL credentials — THE SOURCE OF TRUTH
#
# db.env holds the superuser's password and the application's role's
# password. It is created ONCE and every later run reads both values back
# out of it, so the credentials can never drift away from the cluster they
# initialised.
#
# They used to drift: the script generated a fresh random password on every
# run while the cluster kept the old one, and the second run failed with
#
#     psql: FATAL:  password authentication failed for user "dbadmin"
#
# The environment file (step 6) takes the application's password from here,
# so the two files cannot disagree either.
# ---------------------------------------------------------------------------
PGENV="${SITE_HOME}/db.env"

if [ -f "${PGENV}" ]; then
    log "${PGENV} already exists — reading the credentials back out of it"
    PG_PASSWORD="$(sed -n 's/^POSTGRES_PASSWORD=//p' "${PGENV}")"
    DB_PASSWORD="$(sed -n 's/^APP_DB_PASSWORD=//p' "${PGENV}")"
    [ -n "${PG_PASSWORD}" ] || die "${PGENV} has no POSTGRES_PASSWORD line"
    [ -n "${DB_PASSWORD}" ]  || die "${PGENV} has no APP_DB_PASSWORD line"
else
    # The superuser of the site's own PostgreSQL. It never leaves this host.
    PG_PASSWORD="${PG_PASSWORD:-$(openssl rand -base64 24 | tr -d '/+=' | cut -c1-32)}"
    # The password for the application's database role.
    DB_PASSWORD="${DB_PASSWORD:-$(openssl rand -base64 24 | tr -d '/+=' | cut -c1-32)}"

    cat > "${PGENV}" <<EOF
# The site's own PostgreSQL bootstrap. Mode 0600, never leaves this host.
POSTGRES_USER=dbadmin
POSTGRES_PASSWORD=${PG_PASSWORD}
POSTGRES_DB=postgres
APP_DB_ROLE=${SITE_DB_ROLE}
APP_DB_PASSWORD=${DB_PASSWORD}
APP_DB_NAME=${SITE_DB_NAME}
EOF
    chmod 0600 "${PGENV}"
    chown "${SITE_USER}:${SITE_USER}" "${PGENV}"
    log "wrote ${PGENV}"
fi

# ---------------------------------------------------------------------------
# 6. The environment file — the only place the secrets live
# ---------------------------------------------------------------------------
ENVFILE="${SITE_HOME}/env.list"
if [ -f "${ENVFILE}" ]; then
    log "${ENVFILE} already exists — keeping it (delete it first to regenerate)"
    # The application's password has to be the one the database was created
    # with, so check it rather than assume it.
    FILE_DB_PASSWORD="$(sed -n 's/^DB_PASSWORD=//p' "${ENVFILE}")"
    if [ "${FILE_DB_PASSWORD}" != "${DB_PASSWORD}" ]; then
        die "${ENVFILE} carries a different DB_PASSWORD than ${PGENV}.
       The application would not be able to log in. Fix one of the two and
       re-run; do not simply delete ${ENVFILE} — the Entra values in it are
       hand-edited and would be lost."
    fi
else
    [ -n "${SSO_COOKIE_SECRET}" ] || SSO_COOKIE_SECRET="$(openssl rand -base64 48)"
    sed -e "s|@PORT@|${SITE_PORT}|" \
        -e "s|@DB_NAME@|${SITE_DB_NAME}|" \
        -e "s|@DB_ROLE@|${SITE_DB_ROLE}|" \
        -e "s|@DB_PASSWORD@|${DB_PASSWORD}|" \
        -e "s|@SSO_COOKIE_SECRET@|${SSO_COOKIE_SECRET}|" \
        -e "s|@AZURE_TENANT_ID@|${AZURE_TENTANT_ID:-}|" \
        -e "s|@AZURE_CLIENT_ID@|${AZURE_CLIENT_ID:-}|" \
        -e "s|@AZURE_CLIENT_SECRET@|${AZURE_CLIENT_SECRET:-}|" \
        -e "s|@SSO_REDIRECT_URI@|${SSO_REDIRECT_URI:-}|" \
        -e "s|@COOKIE_SECURE@|${COOKIE_SECURE:-false}|" \
        "${HERE}/env.list.template" > "${ENVFILE}"
    chmod 0600 "${ENVFILE}"
    chown "${SITE_USER}:${SITE_USER}" "${ENVFILE}"
    log "wrote ${ENVFILE}"
fi

# ---------------------------------------------------------------------------
# 7. The site's own PostgreSQL
#
# A CONTAINER, not a native install: the hosts are not subscribed to a
# RHEL repository, so `dnf install postgresql-server` cannot work. The same
# image the pipeline already uses for its throwaway verify database is used
# here.
#
# The container listens on 127.0.0.1 ONLY. The application container runs on
# the host network too, so DB_HOST=127.0.0.1 reaches it — and nothing on
# the LAN can.
# ---------------------------------------------------------------------------
install -d -m 0755 -o "${SITE_USER}" -g "${SITE_USER}" "${SITE_HOME}/pg-init.d"

install -m 0755 -o "${SITE_USER}" -g "${SITE_USER}" \
    "${HERE}/pg-init.d/10-init.sh" "${SITE_HOME}/pg-init.d/10-init.sh"

# ---------------------------------------------------------------------------
# SELinux. These hosts enforce SELinux, and a container process runs as
# `container_t`, which may NOT read `user_home_t` — the label anything under
# /home/<user> carries by default. The PostgreSQL container therefore could
# not read its own init directory:
#
#     ls: can't open '/docker-entrypoint-initdb.d/': Permission denied
#
# The bind mount's SOURCE path is traversed by podman on the host, as root;
# the container only sees the mounted directory itself, under the label the
# mount carries. So the mounted directory has to be labelled
# `container_file_t` — which is what the live PROD host does for its backups
# directory.
#
# The `:z` option on the mount below asks podman to relabel the source at
# mount time; the explicit rule below makes the label survive a restorecon
# and makes the intent visible in `semanage fcontext -l`.
# ---------------------------------------------------------------------------
label_for_container() {
    local path="$1"
    if ! command -v semanage >/dev/null 2>&1; then
        log "WARNING: semanage is not installed — cannot label ${path} for the container"
        return 0
    fi
    semanage fcontext -a -t container_file_t "${path}(/.*)?" 2>/dev/null \
        || semanage fcontext -m -t container_file_t "${path}(/.*)?" \
        || log "WARNING: could not label ${path}"
    restorecon -R "${path}" || true
}

label_for_container "${SITE_HOME}/pg-init.d"
label_for_container "${SITE_HOME}/backups"

UNIT="/etc/systemd/system/${SITE_PG_CONTAINER}.service"
cat > "${UNIT}" <<EOF
[Unit]
Description=HKU ENGG Intranet PostgreSQL (${SITE_ROLE} site ${SITE_HOST})
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
Restart=always
RestartSec=5
TimeoutStartSec=120

# --network host   the database is reached over 127.0.0.1
# listen_addresses the server binds the LOOPBACK address only, so nothing on
#                  the LAN can reach the database even with a password
# :ro,z            the init scripts are read-only, and :z asks podman to
#                  relabel the source for the container (SELinux)
ExecStartPre=-/usr/bin/podman rm -f ${SITE_PG_CONTAINER}
ExecStart=/usr/bin/podman run --rm --name ${SITE_PG_CONTAINER} --network host \
  --env-file ${PGENV} \
  -v ${SITE_PG_VOLUME}:/var/lib/postgresql/data \
  -v ${SITE_HOME}/pg-init.d:/docker-entrypoint-initdb.d:ro,z \
  ${PG_IMAGE} \
  postgres -c listen_addresses=127.0.0.1 -c port=5432
ExecStop=/usr/bin/podman stop -t 15 ${SITE_PG_CONTAINER}
ExecStopPost=/usr/bin/podman rm -f ${SITE_PG_CONTAINER}

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable "${SITE_PG_CONTAINER}.service" >/dev/null
systemctl restart "${SITE_PG_CONTAINER}.service"

log "waiting for PostgreSQL to answer"
for i in $(seq 1 60); do
    if podman exec "${SITE_PG_CONTAINER}" \
         /usr/local/bin/pg_isready -h 127.0.0.1 -p 5432 -U dbadmin -d postgres \
         >/dev/null 2>&1; then
        break
    fi
    sleep 2
done

if ! podman exec "${SITE_PG_CONTAINER}" \
     /usr/local/bin/pg_isready -h 127.0.0.1 -p 5432 -U dbadmin -d postgres >/dev/null 2>&1; then
    podman logs --tail 50 "${SITE_PG_CONTAINER}" || true
    die "PostgreSQL did not start"
fi

# The role and the database are created by the init script on FIRST start.
# On a volume that already holds a cluster the init scripts do not run
# again, so create anything that is missing now.
#
# The password has to be passed explicitly: pg_hba.conf demands
# scram-sha-256 for local connections, and `podman exec` does not inherit
# POSTGRES_PASSWORD as PGPASSWORD.
#
# This is NOT allowed to fail quietly. A role that was never created shows
# up much later as a container that will not start, and "the role might be
# missing" is not a state this script should leave behind.
podman exec -e PGPASSWORD="${PG_PASSWORD}" "${SITE_PG_CONTAINER}" \
    /usr/local/bin/psql -v ON_ERROR_STOP=1 \
    --username dbadmin --dbname postgres \
    -v app_role="${SITE_DB_ROLE}" -v app_pw="${DB_PASSWORD}" -v app_db="${SITE_DB_NAME}" <<'EOSQL'
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', :'app_role', :'app_pw')
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'app_role') \gexec
SELECT format('CREATE DATABASE %I OWNER %I', :'app_db', :'app_role')
  WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'app_db') \gexec
EOSQL

# Prove that the application's own role can log in with the password that
# is in the environment file. This is the exact login the application makes.
podman exec -e PGPASSWORD="${DB_PASSWORD}" "${SITE_PG_CONTAINER}" \
    /usr/local/bin/psql --username "${SITE_DB_ROLE}" --dbname "${SITE_DB_NAME}" \
    -c 'SELECT current_database(), current_user;' \
    || die "the role ${SITE_DB_ROLE} cannot log in to ${SITE_DB_NAME}"

# ---------------------------------------------------------------------------
# 8. What is left for the pipeline
# ---------------------------------------------------------------------------
cat <<EOF

The ${SITE_ROLE} site host is prepared.

  host        ${SITE_HOST}
  user        ${SITE_USER}
  port        ${SITE_PORT}
  database    ${SITE_DB_NAME} (role ${SITE_DB_ROLE}) on 127.0.0.1
  env file    ${ENVFILE}  (mode 0600, owned by ${SITE_USER})
  db env      ${PGENV}  (mode 0600)
  postgres    ${SITE_PG_CONTAINER}.service  (rootful podman, loopback only)

The application is NOT installed yet — the pipeline installs it, from the
image it built and scanned. The next step is to run the pipeline's deploy
stage for this site:

    ansible-playbook -i inventory.ini deploy.yml \
        -e intranet_target=${SITE_TARGET} \
        -e intranet_image=<registry>/hku-intranet:<tag>

Check the database before that:

    podman exec ${SITE_PG_CONTAINER} /usr/local/bin/psql \
        --username ${SITE_DB_ROLE} --dbname ${SITE_DB_NAME} -c '\l'
EOF
