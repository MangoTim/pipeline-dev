# HKU ENGG Intranet

The React port of the HKU ENGG Faculty Intranet: a booking and leave
application with an audit trail, a daily digest, a scheduler and an admin
area, on React + Vite + TypeScript in front and Bun + Express + PostgreSQL
behind.

This branch is `demo`. It is the **independent lab** — three brand-new
hosts, three databases, and nothing in common with the `.103`/`.104`/`.105`
lab where the live site is being tested from outside. Nothing in this branch
can reach that lab, and nothing in that lab can reach this one.

## What is in this repository

    the application   the repository root — src/, server/, public/, the
                      Containerfile, the SOW. ONE copy, shared by all three
                      environments: the code is the same everywhere, only the
                      configuration differs.

    pipeline/         the CI/CD chain — the UAT job (Jenkinsfile), the PROD
                      job (Jenkinsfile.prod), the Ansible roles, the scan
                      scripts and the design picture.

    sites/            one self-contained folder per environment — the
                      installer you run on a VM, the environment-file
                      template and that site's values.

## The three hosts

| Host | What runs there | Deploy user | Port |
|---|---|---|---|
| `192.168.147.110` | **DEV + CI** — Jenkins `:8081`, the image registry `:8082`, Trivy, the DEV container, and the DEV database | `dev` | 8096 |
| `192.168.147.111` | **UAT** — the UAT container and the UAT database | `uat` | 8097 |
| `192.168.147.112` | **PROD** — the PROD container and the PROD database | `rhai` | 8093 |

**One PostgreSQL per host**, not one server with three databases. Each site
runs its own database container on its own host, with its own role and its own
password, and the application reaches it over `127.0.0.1` on the host
network. The database of one environment is therefore a different server, a
different process and a different set of credentials — not merely a
different name on a shared instance.

That is possible because the backup is a plain-JSON logical dump rather than
`pg_dump`'s custom archive format, so the runtime image carries no PostgreSQL
client at all — the application never needs to reach another machine to
find its data.

**CI sits with DEV, not with UAT or PROD.** The pipeline builds and pushes
images, which is untrusted work: it runs the app's install scripts and
third-party packages. The database is the asset that has to stay away from
untrusted work. With one database per host, a build can only ever reach the
DEV database — the one whose contents are meant to be disposable.

| | DEV | UAT | PROD |
|---|---|---|---|
| Database | `engg_intranet_dev` | `engg_intranet_uat` | `engg_intranet` |
| DB role | `engg_dev` | `engg_uat` | `engg_prod` |
| Container | `hku-intranet-dev` | `hku-intranet-uat` | `hku-intranet` |
| systemd unit | `hku-intranet-dev.service` | `hku-intranet-uat.service` | `hku-intranet.service` |
| Environment file | `hku-intranet-dev.env` | `hku-intranet-uat.env` | `env.list` |

## Running it on a laptop

No container, no image, no scan — the dev server talks to PostgreSQL
directly.

```bash
# Install (one time)
bun install
cd server && bun install && cd ..

# Start the API (port 8092)
cd server && bun run src/index.ts

# Start the Vite dev server (port 8091 — proxies /api to 8092)
bun run dev
```

Open <http://localhost:8091/login>. Hard-refresh after the API stops and
starts, so `/admin` reflects the new ONLINE/OFFLINE state.

The API reads `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER` and `DB_PASSWORD`
from the environment. Without them it uses the development fallbacks in
`server/src/db.ts` — which point at the old shared data tier. Give it a
database of its own.

## The pipeline

Two jobs, one repository, one registry.

```
JOB pipeline-uat  (pipeline/Jenkinsfile)
   Checkout → Fetch App Source → Resolve Version → Code Scan →
   Build Image → Push to Registry → Image Scan → Deploy & Verify →
   Deploy DEV → Deploy UAT → Record Promotion

JOB pipeline-prod  (pipeline/Jenkinsfile.prod)
   Checkout → Load Promotion Record → Verify Promotion →
   Manual Approval → Deploy PROD
```

The UAT job never touches production and the PROD job has no trigger — a
human starts it, after the UAT test has passed. The two are joined by a
promotion record file under `JENKINS_HOME` that carries the tested bytes
across the job boundary, so the approval decides *whether those exact bytes*
ship, never *which* bytes ship.

Both jobs read from this repository on GitHub, on the `demo` branch:

    SCM:         Git | https://github.com/MangoTim/hku-calendar.git
    Branch:      */demo
    Script Path: pipeline/Jenkinsfile      (job pipeline-uat)
    Script Path: pipeline/Jenkinsfile.prod (job pipeline-prod)

The repository is public, so there is no credential to attach.

The scanner is **Trivy**, Apache-2.0 and open source, run as an ephemeral
container against the public vulnerability database. There is no commercial
console, no licence and no account. Five hard gates: secrets in the source
tree, HIGH/CRITICAL dependency advisories, Containerfile misconfiguration
(including the root-user rule, DS002), the `USER` of the image that was
actually built, and HIGH/CRITICAL OS CVEs in the runtime base.

The full walkthrough, including the one-time setup on each host, is in
[`pipeline/README.md`](pipeline/README.md) and
[`pipeline/RUNBOOK.md`](pipeline/RUNBOOK.md).

## The site bundles

`sites/dev`, `sites/uat` and `sites/prod` are one folder per environment.
Each is self-contained: copy it to the matching VM and run the installer.

```bash
# on the target VM, as root
sudo bash install.sh
```

The installer creates the site's own non-root user, enables linger, creates
the directories, installs the pipeline's SSH key, opens the port, writes the
environment file — the only place the secrets live — and starts that
host's own PostgreSQL container with its own database and its own role. It is
idempotent.

It does **not** install the application: the pipeline does that, from the
image it built, scanned and pushed.

See [`sites/README.md`](sites/README.md).

## Deploying on the customer's own servers

The shape of an on-prem install:

    1. copy this repository to the customer's server
    2. copy sites/<environment>/ to the matching VM
    3. on the VM:  sudo bash install.sh
    4. run the pipeline, or move the image across and start the unit

Step 3 needs nothing from this repository but the folder itself — every
secret is generated on the host or supplied by the operator, and none of them
travels through Jenkins.

## The design picture

`pipeline/docs/diagrams/` holds the design picture and the scripts that draw
it. `pipeline/docs/diagrams/pipeline/diagram-design.html` opens it in a
browser.
