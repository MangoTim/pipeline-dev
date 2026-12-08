# Where the runbooks live

The lab's runbooks are **not** in this repository. They are one set for the
whole lab, and they live with the application:

    MangoTim/hku-calendar, branch demo  ->  pipeline/docs/

| Document | What it is |
|---|---|
| `FROM-ZERO.md` | the guide: how the lab is built from nothing, host by host |
| `SETUP-CHEATSHEET.md` | the BUILD sheet - one page per step, Step 0 to Step 21 |
| `COMMAND-SHEET.md` | the OPERATING sheet - what to type to build, promote, roll back |

The `.docx` next to each `.md` is generated from it by `build_docx.py`. Edit
the Markdown, re-run the script - never edit the `.docx` directly.

## Why they are not here

The three repositories - `pipeline-dev`, `pipeline-uat`, `pipeline-prod` -
each build one environment. The runbooks describe all three at once, so
keeping a copy in each of them would mean three copies to keep in sync and
three chances to drift. One copy, with the rest of the application.

## What is in this repository instead

This repository carries the things that are **only** true of the DEV tier:

| Path | What it is |
|---|---|
| `Jenkinsfile` | the DEV job: build, scan, push, deploy DEV, record the tested source |
| `app/` | this repository's copy of the application |
| `ansible/` | the Ansible roles and the DEV inventory |
| `ci/` | the CI host: the agent image, the plugins, `install-ci-host.sh`, the job XML |
| `scripts/` | the scan and report tooling, and `app_hash.sh` |
| `sites/dev/` | the DEV site bundle: env template, install script, site config |
