# pipeline-dev — the DEV tier of the HKU ENGG Intranet

This repository builds **one** environment: **DEV**, on `192.168.147.110`.

It is the **inner loop**. A push starts it, it runs the whole CI band, and it
deploys DEV — and stops there. It never reaches UAT, it never writes a
promotion record, and it can never change what production is promoted from.

```
  push to pipeline-dev.git
            │
            ▼
  ┌───────────────────────┐
  │      pipeline-dev     │   scan → build → push → scan → deploy DEV
  │   (192.168.147.110)   │   .110:8096  /  engg_intranet_dev
  └───────────┬───────────┘
              │  appends one line to dev-source.env:
              │  branch, source fingerprint, build number
              ▼
      pipeline-uat.git  →  the human starts that one
```

---

## The three repositories

The lab is split into **three repositories, one per environment**, so that
each one builds independently and a job can only ever touch the tier it owns:

| Repository | Job | Owns |
|---|---|---|
| `pipeline-dev` | `pipeline-dev` | the CI host (Jenkins, registry, Trivy), the DEV site |
| `pipeline-uat` | `pipeline-uat` | the UAT site, and the promotion record |
| `pipeline-prod` | `pipeline-prod` | the PROD site |

A job cannot reach a site it does not own: the Ansible inventory in each
repository has **one** host group, and there is no host entry for anything
else.

### The branch IS the version

The **same branch name** is used in all three repositories, and it walks from
DEV to UAT to PROD as the release is promoted:

```
  v1.2   in pipeline-dev   →  tested in DEV
  v1.2   in pipeline-uat   →  tested in UAT
  v1.2   in pipeline-prod  →  released to PROD
```

A branch is created when a new version is released, and the same name is
carried across the three repositories by hand. The `BRANCH` parameter on each
job names the branch to use; left empty, the job uses the branch its own SCM
is configured with.

---

## What this repository owns

| Path | What it is |
|---|---|
| `Jenkinsfile` | the DEV job |
| `app/` | this repository's copy of the application, at the version this branch carries |
| `ansible/` | the Ansible roles, and the DEV inventory — one host group only |
| `ci/` | the CI host: agent image, plugins, bootstrap, `install-ci-host.sh`, the job XML |
| `scripts/` | the scan and report tooling, and `app_hash.sh` |
| `sites/dev/` | the DEV site bundle |
| `docs/` | where the runbooks are |

### The stages

```
Checkout → Resolve Version → Code Scan → Build Image → Push to Registry
         → Image Scan → Deploy & Verify → Deploy DEV → Record the tested source
```

Three hard gates stop the build: a secret in the source, a HIGH or CRITICAL
finding in the image, and a site that does not come up healthy.

### The source fingerprint

`scripts/app_hash.sh` hashes the application source in the checkout and
prints one SHA-256. The DEV job appends `branch, hash, build number` to
`dev-source.env` after a green build.

That file is the trust link to UAT: the UAT job looks up the branch it was
asked to build and refuses to build a source that DEV never built.

---

## Setting the CI host up

```bash
sudo bash ci/install-ci-host.sh
```

It brings up the registry (`.110:8082`), the controller (`.110:8081`) and the
Trivy cache, sets the security realm, creates the admin account and the API
token, and applies **this** repository's job. It is idempotent.

The other two jobs are applied by their own repositories:

```bash
bash pipeline-uat/ci/apply-job.sh
bash pipeline-prod/ci/apply-job.sh
```

---

## The job

* SCM: `https://github.com/MangoTim/pipeline-dev.git`, branch `*/main`
* Credentials: **none** — the repository is public on GitHub
* Trigger: `pollSCM`, every five minutes
* Parameter: `BRANCH`, default empty (= the branch the job is configured with)

The trigger and the parameter live in `ci/jobs/pipeline-dev.xml`, **not** in
the Jenkinsfile: a Declarative `triggers` or `parameters` block applies to
whatever job runs the file, and is re-applied on every run.

### Starting it by hand

```bash
curl -u admin:<token> -X POST \
  'http://192.168.147.110:8081/job/pipeline-dev/buildWithParameters?BRANCH=v1.2'
```

---

## The addresses

| What | Where |
|---|---|
| Jenkins | `http://192.168.147.110:8081` |
| image registry | `http://192.168.147.110:8082` |
| DEV site | `http://192.168.147.110:8096` |
| DEV database | on the DEV host itself, `engg_intranet_dev` |
| the promotion records | `/var/jenkins_home/promotions/intranet/` |

---

The runbooks are in `MangoTim/hku-calendar`, branch `demo`, `pipeline/docs/`.
See [`docs/README.md`](docs/README.md).
