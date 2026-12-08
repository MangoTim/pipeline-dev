#!/usr/bin/env bash
# 10-init.sh — run ONCE, when the database cluster is first created.
#
# It creates the application's database role and the application's database,
# and then tightens pg_hba.conf: the image's default allows ANY host to
# connect with a password, which is not what a per-site database wants.
#
# The passwords come from the container's environment (db.env on the host).

set -euo pipefail

psql -v ON_ERROR_STOP=1 --username "${POSTGRES_USER}" --dbname postgres \
    -v app_role="${APP_DB_ROLE}" -v app_pw="${APP_DB_PASSWORD}" \
    -v app_db="${APP_DB_NAME}" <<'EOSQL'
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', :'app_role', :'app_pw') \gexec
SELECT format('CREATE DATABASE %I OWNER %I', :'app_db', :'app_role') \gexec
EOSQL

# pg_hba.conf is first-match-wins, so the rules have to REPLACE the ones the
# image wrote, not be appended to them:
#
#   local  the Unix socket   scram, so a local OS user needs the password
#   host   127.0.0.1/32     scram — the application, over the host network
#   host   everything else   reject — nothing on the LAN gets in
#
# The server also binds 127.0.0.1 only (listen_addresses), so the reject
# rule is the second lock, not the first.
PGDATA="${PGDATA:-/var/lib/postgresql/data}"
cat > "${PGDATA}/pg_hba.conf" <<'EOF'
# TYPE  DATABASE        USER            ADDRESS                 METHOD
local   all             all                                     scram-sha-256
host    all             all             127.0.0.1/32            scram-sha-256
host    all             all             ::1/128                 scram-sha-256
host    all             all             all                     reject
EOF
