# `ansible/` — deploying the intranet to DEV, UAT and PROD

The pipeline builds the image, pushes it to the registry, scans it, and then
**stops**. This directory is what actually puts it on a site.

```
build → push → scan ──▶ deploy DEV ──▶ deploy UAT ──▶ record ──▶ [ approval ] ──▶ deploy PROD
                          .110:8095      .111:8095                   .112:8095
                          db engg_intranet_dev  db engg_intranet_uat  db engg_intranet
```

The deploy is split across **two Jenkins jobs**. The UAT job builds, scans and
deploys DEV and UAT, then writes down what it deployed. The PROD job reads that
record back, and the approval happens inside it — so the gate is a job
boundary, and the human test is not squeezed into a suspended build.

All three sites run the **same tag** — the one the pipeline pushed and scanned.
The approval decides *whether* those exact bytes reach production, never *which*
bytes that is.

> This directory describes the **independent** lab (`.110` / `.111` / `.112`).
> It shares nothing with the `.103` / `.104` / `.105` lab where the live site is
> being tested from outside: not a host, not a database, not a Jenkins job, not
> a registry, not an SSH key.

## The lab layout

Three hosts, **three databases**.

| Host | What it is for the intranet | Deploy user |
|---|---|---|
| `192.168.147.110` | **DEV + CI** — Jenkins (`:8081`), the image registry (`:8082`), Trivy, **and** the DEV container with its own DEV database. A build can only ever reach the DEV database | `dev` |
| `192.168.147.111` | **UAT** — the UAT container and the UAT database. The image is pulled from the registry on `.110` over the network | `uat` |
| `192.168.147.112` | **PROD** — the PROD container and the PROD database. No CI on the box | `prod` |

CI sits with DEV rather than with UAT or PROD on purpose. The pipeline builds
and pushes images, which is untrusted work — it runs the app's install scripts
and third-party packages. The database is the asset that has to stay away from
untrusted work; the application host is a much smaller prize, and the PROD
container there runs as a non-root user out of a systemd unit that the
pipeline never touches. CI on the PROD box would mean a compromised build owns
the production host.

### One database per host, not one server with three databases

This is the biggest difference from the old lab, where a single PostgreSQL on
`.103` held both databases and the environments were kept apart by grants.

| | DEV | UAT | PROD |
|---|---|---|---|
| app host | `192.168.147.110` | `192.168.147.111` | `192.168.147.112` |
| database host | **the same host** | **the same host** | **the same host** |
| database | `engg_intranet_dev` | `engg_intranet_uat` | `engg_intranet` |
| role | `engg_dev` | `engg_uat` | `engg_prod` |
| reached at | `127.0.0.1:5432` | `127.0.0.1:5432` | `127.0.0.1:5432` |

The database of one environment is therefore a **different server, a different
process and a different set of credentials** — not merely a different name on a
shared instance. Each site's PostgreSQL container binds the loopback address
only (`listen_addresses=127.0.0.1`), so nothing on the LAN can reach it even
with a password.

**Why the database can follow the application onto its own host:** the backup is
a plain-JSON logical dump, not `pg_dump`'s custom archive format, so the
runtime image carries no PostgreSQL client at all. The application talks to
`127.0.0.1` over the host network and never needs to reach another machine to
find its data.

## The house rules

Same as the RHEL MCP pipeline (`products/mcp-dr-pipeline/ansible/`):

- **No `become`, no sudo password, no root.** Each site is driven as its own
  non-root user with rootless podman.
- **systemd *user* units.** The application is supervised and starts on boot,
  but `systemctl --user` needs no privilege.
- **The secrets stay on the host.** The environment file (database password,
  Entra client secret, SSO cookie secret) is never sent through Jenkins.
  The pipeline only chooses the image; the site already knows its port and
  its database.

## One-time host setup — each site host

Every site host is prepared by **one script**, which lives next to the site it
prepares and is idempotent:

```
sites/dev/install.sh    →  192.168.147.110
sites/uat/install.sh    →  192.168.147.111
sites/prod/install.sh   →  192.168.147.112
```

Run it **once** on the target VM, as root:

```bash
sudo bash install.sh
```

It does the whole list in one go:

1. **The site's own deploy user** — `dev` / `uat` / `prod`, a plain user, not
   in `wheel`, plus `loginctl enable-linger` so the systemd *user* manager
   survives a reboot.
2. **The directories** — `/home/<user>/hku-intranet` (mode 0755), the backups
   directory (mode 0777, because the container runs as uid 1000 under rootless
   podman and the host directory has to be writable by the *mapped* user) and
   `.ssh` (mode 0700).
3. **The pipeline's SSH public key** into
   `/home/<user>/.ssh/authorized_keys` (mode 0600). This is **this lab's own
   key** (`id_intranet_lab_rsa`), not the old lab's — a key that can reach one
   lab must not be able to reach the other.
4. **The firewall** — the site's port (`8095` / `8095` / `8095`). `5432/tcp` is
   *not* opened: the database binds the loopback address only.
5. **The site's own database credentials** — `/home/<user>/hku-intranet/db.env`,
   mode 0600, created **once** and read back on every later run. The script
   used to mint a fresh random password on every run while the cluster kept
   the old one, so the second run failed with
   `password authentication failed for user "dbadmin"`.
6. **The environment file** — `/home/<user>/hku-intranet/env.list`, mode 0600,
   the only place the secrets live. It carries the site's own `DB_ROLE` and
   `DB_PASSWORD`; the Entra values in it are hand-edited and are **kept** on
   re-runs.
7. **The site's own PostgreSQL container** — a systemd unit
   (`hku-postgres-dev.service` / `-uat.service` / `-prod.service`) running
   `postgres:14-alpine` on the host network, loopback only, with its own
   volume, its own database and its own role.
8. **The SELinux labels** — these hosts enforce SELinux, and a container
   process runs as `container_t`, which may **not** read `user_home_t`. The
   bind-mounted directories are therefore labelled `container_file_t`
   (`semanage fcontext -a -t container_file_t "<dir>(/.*)?"` + `restorecon`),
   and the mount carries `:z`. Without this the PostgreSQL container cannot
   read its own init directory:
   `ls: can't open '/docker-entrypoint-initdb.d/': Permission denied`.

The script finishes by proving the site's own role can log in with the password
that is in the environment file — the exact login the application makes.

### The Python interpreter

The inventory pins `ansible_python_interpreter=/usr/bin/python3` — the system
interpreter, whatever version the host's OS ships — so the controller never
guesses differently on each host. Ubuntu 26.04 has NO `python3.9` package at
all (3.14 is `/usr/bin/python3`), so a `/usr/bin/python3.9` pin fails on every
Ubuntu host with *"the requested Python interpreter is not usable"*. On RHEL
the same pin would need the `python39` package installed.

## Running it by hand

From a machine that can reach the hosts and has the key:

```bash
cd ansible

# DEV
ansible-playbook -i inventory.ini deploy.yml \
    -e intranet_target=intranet_dev \
    -e intranet_image=192.168.147.110:8082/hku-intranet:v1.1.28102612

# UAT
ansible-playbook -i inventory.ini deploy.yml \
    -e intranet_target=intranet_uat \
    -e intranet_image=192.168.147.110:8082/hku-intranet:v1.1.28102612

# PROD
ansible-playbook -i inventory.ini deploy.yml \
    -e intranet_target=intranet_prod \
    -e intranet_image=192.168.147.110:8082/hku-intranet:v1.1.28102612
```

Add `--check --diff` first to see what would change.

`ansible.cfg` names the key:

```ini
private_key_file = /var/jenkins_home/.ssh/id_intranet_lab_rsa
```

The path is **absolute** because the agent container's `HOME` is `/root`, not
`JENKINS_HOME` — a `~` here would resolve to `/root/.ssh` and find nothing.
The deploy stages export `ANSIBLE_PRIVATE_KEY_FILE` anyway, so this value is
only the fallback. Running Ansible by hand from a developer machine overrides
it:

```bash
ansible-playbook -i inventory.ini deploy.yml \
    -e intranet_target=intranet_uat \
    -e ansible_ssh_private_key_file=~/.ssh/<your key>
```

## The inventory

DEV, UAT and PROD are three **different hosts**, each with its own deploy user,
its own database and its own role.

| | DEV | UAT | PROD |
|---|---|---|---|
| host | `192.168.147.110` | `192.168.147.111` | `192.168.147.112` |
| user | `dev` | `uat` | `prod` |
| container | `hku-intranet-dev` | `hku-intranet-uat` | `hku-intranet` |
| unit | `hku-intranet-dev.service` | `hku-intranet-uat.service` | `hku-intranet.service` |
| port | 8095 | 8095 | 8095 |
| env file | `hku-intranet-dev.env` | `hku-intranet-uat.env` | `env.list` |
| env source | `env.list` | `env.list` | `env.list` |
| database | `engg_intranet_dev` | `engg_intranet_uat` | `engg_intranet` |
| db role | `engg_dev` | `engg_uat` | `engg_prod` |

The environment file carries `PORT` and `DB_NAME`, so the containers differ by
**file**, not by `-e` overrides on the command line.

Each environment owns its env file outright. The UAT file on `.111` is **not**
a copy of the PROD one: it carries UAT's own database role and password, so
the UAT container cannot open the PROD database even though both databases are
PostgreSQL. The role only checks `PORT` and `DB_NAME`.

To move a site to another host, change its `ansible_host` and give it a deploy
user — nothing else changes. The database goes with it.

## What the role does

1. Checks the environment file is there. If it is not, the deployment **stops**
   with a message naming the path — the application would refuse to start
   without `SSO_COOKIE_SECRET`, and a silent failure is worse than a loud one.
2. Derives the site's env file from the source one (DEV and UAT), rewriting
   `PORT` and `DB_NAME`. The secrets are copied, not retyped, and never
   printed.
3. Pulls the image from the registry — the same tag the pipeline pushed.
4. Installs the systemd user unit and **restarts** it. (Not `enable --now`:
   that is a no-op on an already-active unit, so the container would keep
   running the previous image.)
5. Waits for the port, then checks `/health` (liveness) and
   `/health/ready` (readiness — it names the database and reports
   whether it answers).
6. Asserts the running container is the promoted image, and that the site is
   talking to the database it is supposed to talk to.
7. Removes the superseded images. `rmi` refuses to remove an image a running
   container still holds — that is the safe outcome, not an error.

## Checking a site

```bash
curl -s http://192.168.147.110:8095/health/ready         # DEV  -> {"status":"ok","db":"ok","database":"engg_intranet_dev"}
curl -s http://192.168.147.111:8095/health/ready         # UAT  -> {"status":"ok","db":"ok","database":"engg_intranet_uat"}
curl -s http://192.168.147.112:8095/health/ready         # PROD -> {"status":"ok","db":"ok","database":"engg_intranet"}

ssh dev@192.168.147.110 'systemctl --user status hku-intranet-dev.service; podman images'
ssh uat@192.168.147.111 'systemctl --user status hku-intranet-uat.service; podman images'
ssh prod@192.168.147.112 'systemctl --user status hku-intranet.service; podman images'
```

The database name in `/health/ready` is the quickest proof that DEV, UAT and
PROD are different environments and not the same data wearing three hats.

`/health/ready` is **anonymous**: it answers 200 with the database name when
the database answers, and 503 with the same name plus the error when it does
not. The other database endpoint, `/api/db/connection`, is an **admin** page
— it names the same database but answers `401` to an anonymous probe, so it
belongs to the browser, not to a script.
