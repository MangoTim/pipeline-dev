// Jenkinsfile — the HKU ENGG Intranet DEV job
//
// Code scan -> build -> push to the registry -> image scan -> deploy & verify
// -> deploy DEV -> record the source that was tested
//
// ============================================================================
// What this repository is
//
//   pipeline-dev is the DEV half of the pipeline. It owns:
//
//     the APPLICATION   app/ - the React source, the Containerfile, VERSION.
//                       It is the master copy: the UAT and PROD repositories
//                       carry the same tree, and a version branch is copied
//                       from here to there as the version is promoted.
//     the CI            ci/ - the Jenkins agent image, the plugin list, the
//                       controller bootstrap and this job's own definition.
//     the DEV site      sites/dev/ - the host preparation for 192.168.147.110:
//                       its own user, its own directory, its own environment
//                       file, its own PostgreSQL container.
//     the DEPLOYMENT    ansible/ - the inventory for the DEV host and the role
//                       that puts the image on it.
//
//   The application and the pipeline never mix. The image is built from the
//   tree in app/ as it is checked out - one commit, one artefact - and
//   nothing is cloned at build time, so the artefact is exactly what the
//   repository holds.
//
// ============================================================================
// The three jobs, three repositories, one version
//
//   REPOSITORY        JOB              STARTS ON              DEPLOYS
//   pipeline-dev      pipeline-dev     a push (pollSCM)       DEV (.110:8095)
//   pipeline-uat      pipeline-uat     a human                UAT (.111:8095)
//   pipeline-prod     pipeline-prod    a human, after a test   PROD (.112:8095)
//
//   Each repository holds ONE environment's part and builds it on its own.
//   The DEV job builds the DEV image and puts it on the DEV site; the UAT job
//   builds the UAT image and puts it on the UAT site; the PROD job promotes
//   the bytes the UAT job recorded, and never builds anything.
//
//   The version is carried by the BRANCH. The same branch name appears in
//   all three repositories and walks with the release:
//
//       v1.2 in pipeline-dev     -> tested on DEV
//       v1.2 in pipeline-uat     -> the same tree, tested on UAT
//       v1.2 in pipeline-prod    -> the same tree, promoted to PROD
//
//   Every job takes a BRANCH parameter. Empty means "the branch this job's
//   own SCM is configured with", which is the branch the trigger watches.
//   The DEV job also writes down WHAT it tested - the branch and a
//   fingerprint of the application source - and the UAT job checks it
//   against its own tree before it builds anything.
//
//   The three repositories carry the SAME application tree, so a version
//   branch is a copy of a branch from one repository to the next. That copy
//   is a human action and it can go wrong, which is why the UAT job checks
//   the fingerprint against the DEV record and refuses to build a tree that
//   DEV never saw.
//
// ============================================================================
// The image registry
//
//   The registry is on the CI host: 192.168.147.110:8082, plain HTTP.
//
//   Each job has a repository of its own in it, so two jobs can never mint
//   the same tag for different bytes:
//
//     pipeline-dev   192.168.147.110:8082/hku-intranet-dev:v1.1.08122601
//     pipeline-uat   192.168.147.110:8082/hku-intranet:v1.1.08122601
//
//   Build numbers are per job, so `pipeline-dev #1` and `pipeline-uat #1` are
//   both "1" - without a separate repository the two would publish the SAME
//   tag for DIFFERENT bytes, and the second push would silently overwrite
//   the first. The PROD job only ever READS the registry: its tag and its
//   digest come from the promotion record.
//
// ============================================================================
// One-time setup required BEFORE the first build
//
//   1. NOTHING TO INSTALL FOR THE SCANNER.
//
//        The CI band is 100% open source. Trivy is Apache-2.0
//        (github.com/aquasecurity/trivy) and the vulnerability database it
//        reads is open too. There is no commercial console, no licence, no
//        account and no credential to create.
//
//   2. Registry running
//        podman run -d --name registry --network host \
//          -v registry_data:/var/lib/registry \
//          -e REGISTRY_HTTP_ADDR=:8082 docker.io/library/registry:2
//
//   3. The root-user rule
//        The Containerfile ends with `USER bun`, and the 'Image Scan' stage
//        enforces it twice: Trivy's misconfiguration scanner checks the
//        Containerfile for DS002 (AVD-DS-0002, "Image user should not be
//        'root'"), and the image that was actually BUILT is inspected, so a
//        base image that runs as root is caught even if the Containerfile
//        says otherwise.
//
//   4. The CI host
//        ci/install-ci-host.sh brings up the registry, the controller and
//        this job, in one idempotent script:
//
//            sudo bash ci/install-ci-host.sh
//
//   5. The DEV site
//        sites/dev/install.sh, run ONCE on 192.168.147.110 as root. It
//        creates the site's own non-root user, the directories, the SSH key,
//        the firewall rule, the site's own environment file and the site's
//        own PostgreSQL container with its own database and its own role.
//
//        The environment file is at /home/dev/hku-intranet/env.list, mode
//        0600, owned by the deploy user. It holds the database password, the
//        Entra client secret and the SSO cookie secret, so it never travels
//        through Jenkins.
//
//        SSO_COOKIE_SECRET is NOT optional: the server refuses to start in
//        production mode without it.
//
//        On the host: python3 (the inventory pins /usr/bin/python3 - Ubuntu
//        26.04 has no python3.9 package), the pipeline's SSH key in the
//        site's ~/.ssh/authorized_keys, `loginctl enable-linger <user>` so
//        the systemd user manager survives a reboot, and the port open:
//            firewall-cmd --permanent --add-port=8095/tcp
//            firewall-cmd --reload && podman network reload
//
//        The DEV site's own PostgreSQL container:
//            engg_dev  ->  engg_intranet_dev  only
//        The database is on the SAME host as the application, reached over
//        127.0.0.1 on the host network, and pg_hba.conf allows the role only
//        from 127.0.0.1/32.
//
//        Full walkthrough: sites/dev/README.md
//
//   6. The agent must be the custom jenkins-with-podman image:
//        --net=host + /run/podman/podman.sock mounted as /var/run/docker.sock
//        Host networking is what lets the scanner containers reach the
//        registry and the Trivy DB registry.
//
//        The agent drives the HOST's podman over that socket: the pipeline
//        sets CONTAINER_HOST=unix:///var/run/docker.sock, so podman in the
//        agent is a client of the host's rootful podman rather than a
//        nested runtime. (A nested runtime cannot work here - the agent's
//        rootfs is overlayfs and its cgroup tree is read-only.)
//        Host prerequisite:  systemctl enable --now podman.socket
//
//   7. Script approval (FIRST BUILD ONLY)
//        Trivy runs as a `podman run` shell step - no sandboxed Groovy APIs
//        are used, so no signatures need approving.
//
// ============================================================================
// Why the DEV job never touches UAT
//
//   It has no UAT stage, no PROD stage, and no way to reach either. The job
//   that owns UAT is `pipeline-uat`, in another repository, with another
//   Jenkinsfile, and the promotion record that production is promoted from
//   is written by THAT job and by no other.
//
//   Before the three repositories existed, one file served two jobs and they
//   differed in a single parameter. The parameter was read from the JOB
//   definition, and a job that carried no such parameter fell back to
//   "deploy UAT" - so the DEV job deployed UAT and OVERWROTE the promotion
//   record with bytes nobody had tested. The build went green.
//
//   Now there is nothing to fall back to: this file has no UAT stage at all.
//
// ============================================================================
// ---------------------------------------------------------------------------
// Why a separate code-scan stage?
//
//   The runtime image is multi-stage: it ships dist/ (the Vite bundle) and
//   server/node_modules, but NOT the frontend node_modules. So the frontend
//   dependency tree (react, vite, xlsx@0.18.5, react-router-dom, typescript)
//   is completely invisible to an image scan — and xlsx is bundled into
//   dist/assets/xlsx-*.js as a minified chunk with no package metadata, so
//   no scanner can map it back to a package version either.
//
//   The code scan therefore runs against the *builder* stage, which still has
//   the full source tree, both bun.lock files and both node_modules trees.
//   `podman build --target builder` produces exactly that image.
//
// ---------------------------------------------------------------------------
// Why the code scan runs BEFORE the build
//
//   The design picture (docs/diagrams/pipeline/Pipeline-Design-UAT-PROD.png)
//   shows the CI band as
//
//     Code Scan -> Build Image -> Push to Registry -> Image Scan
//
//   which is also the order of the Red Hat reference pipeline, and this
//   pipeline does the same. The scans are split by what they need:
//
//     'Code Scan (secrets + dependencies)'   BEFORE the build, on the source
//        trivy fs --scanners secret .            the working tree, no image
//        bun audit --json                        the lockfiles, in a
//                                                 throwaway oven/bun:1.4-alpine
//                                                 container with the source
//                                                 mounted — no build needed
//        scripts/audit_scope.py                  sorts the findings into what
//                                                 SHIPS and what is only a
//                                                 build tool (see below)
//
//     'Image Scan'                            AFTER the push, on the images
//        trivy config (misconfiguration)          the Containerfile — DS002,
//                                                 the image must not run as root
//        podman image inspect                    the USER of the image that was
//                                                 actually BUILT — the
//                                                 authoritative root check
//        trivy vuln,secret --pkg-types library   ${SCAN_IMAGE} — the builder
//                                                  stage, which still holds the
//                                                  full frontend dependency tree
//        scripts/trivy_scope.py                  sorts those findings into what
//                                                 SHIPS and what is only a
//                                                 build tool (see below)
//        trivy vuln --pkg-types os               ${FULL_IMAGE} — the runtime
//                                                  base we actually ship
//
//   Why it is worth it: a hardcoded secret is caught BEFORE it is baked into
//   a layer and pushed to the registry, and the cheap source scan fails the
//   build in minutes instead of after the build and the push.
//
//   Coverage is NOT lost. The pre-build secret scan walks the source tree;
//   the image-level secret scan still runs on ${SCAN_IMAGE}, so a secret in a
//   base-image layer is still found. The library scan stays where it was,
//   because the frontend dependency tree (react, vite, xlsx, react-router-dom)
//   is invisible to a source scan — the runtime image does not carry the
//   frontend node_modules at all. See "Why a separate code-scan stage?".
//
//   Note: the Trivy database (~100 MB) is downloaded on the first run and is
//   then cached in a volume of its own — `trivy-cache-<JOB_NAME>`, so the two
//   jobs never share it.
//
//   Why per job and not one shared volume: Trivy takes a lock on its cache,
//   and a second scan that finds the lock taken waits for it and then gives
//   up: "cache may be in use by another process: timeout". That is not a
//   code fault — it is the DEV job and the UAT job scanning at the same
//   time, which the design allows on purpose. One cache per job means they
//   can scan side by side; the cost is a second ~100 MB download.
// ---------------------------------------------------------------------------
// Image version tags
//
//   The image is tagged with a version, not a build counter:
//
//       v<major>.<minor>.<DDMMYY><NN>       e.g. v1.1.28102601
//
//   major.minor  comes from the VERSION file in app/.
//                 Bump it to 1.2 for a big change, leave it at 1.1 for small
//                 ones.
//   DDMMYY       the build date, pinned to Hong Kong time (the agent
//                 container runs UTC, the host runs America/New_York).
//   NN           this job's build number, zero padded to two digits. It is
//                 monotonic, so a tag is never reused and always maps back to
//                 exactly one build of this job.
//
//   THE TAG IS PUBLISHED INTO A REPOSITORY OF THIS JOB'S OWN:
//
//       192.168.147.110:8082/hku-intranet-dev:v1.1.28102601
//
//   Build numbers are per job, so `pipeline-dev #1` and `pipeline-uat #1` are
//   both "1". If both jobs published into the same repository they would
//   mint the SAME tag for DIFFERENT bytes - the images carry build.number
//   and build.url labels, so they are not the same image - and the second
//   push would silently overwrite the first. The DEV job therefore has its
//   own repository in the registry, and so has the UAT job.
//
//   This job NEVER touches the `hku-intranet` repository. That one belongs
//   to the UAT job, and it is the one the promotion record names and the
//   PROD job pulls.
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// What the open-source scan covers — and the one thing it does not
//
//   Every gate in the CI band is Trivy, and Trivy is Apache-2.0. Nothing in
//   this pipeline needs a commercial scanner, a licence or an account.
//
//   The scan is NOT a statement that the image is free of CVEs. It is a
//   statement about four specific things, and the reports say which:
//
//     no secret in the source tree          trivy fs --scanners secret
//     no secret in the image                trivy image --scanners secret
//     no advisory in a dependency that      scripts/trivy_scope.py
//       SHIPS to the customer                  (HIGH and CRITICAL)
//     no CRITICAL CVE in the OS packages    trivy image --pkg-types os
//     the image does not run as root        trivy config (DS002) + podman
//                                            image inspect
//
//   Every CVE that showed up was inherited from the base image, not from this
//   code. The Debian runtime base (oven/bun:1.3-slim) carried 100
//   HIGH/CRITICAL, 3 of them CRITICAL, all in perl-base. The runtime stage
//   now uses oven/bun:1.4-alpine, which carries 0 HIGH and 0 CRITICAL.
//   The exact count MOVES with the vulnerability database — the
//   database is refreshed on every run — so no number is written down here.
//   The report of the day is the authority: trivy-os-report.txt, and the
//   same findings in the one-page vulnerability-report.html. The
//   application dependency trees are clean: 0 HIGH/CRITICAL.
//
//   THE REPORT: all of this is in ONE page. The 'Image Scan' stage ends with
//   scripts/build_report.py, which renders vulnerability-report.html out of
//   the scan output that is already on disk — the image's OS packages, the
//   image's libraries, the image's secrets, the source tree's secrets and the
//   dependency advisories, in one document, with the severity, the installed
//   and fixed versions, the links and the scope of every finding.
//
//   It is the open-source replacement for the console dashboard, and it is
//   better in one respect: the console showed the IMAGE only. This page
//   shows the image AND the code, because the code scan is part of the same
//   CI band and its findings belong in the same document.
//
//   THE GAP, stated plainly: this pipeline does NOT scan for MALWARE.
//   A commercial scanner's assurance policy covered malware and root_user;
//   the open-source replacement covers root_user (above) and, for malware,
//   nothing. The Trivy malware plugin that would have closed this gap has
//   been withdrawn upstream — its repository is gone and it is no longer in
//   the Trivy plugin index. If malware scanning is required, it needs a
//   separate open-source scanner (e.g. ClamAV) with its own signature
//   database to maintain, and that is a decision, not a default.
//
// ---------------------------------------------------------------------------
// Known accepted risks (deliberate, so the pipeline stays green):
//
//   * The gate stops a build on a CRITICAL CVE and only REPORTS a HIGH one.
//     That is a deliberate policy, not a technical limit: a HIGH in a base
//     image is usually fixed by an upstream alpine release that oven/bun has
//     not picked up yet, and blocking on that would stop the pipeline on
//     something it does not control. The runtime base is oven/bun:1.4-alpine,
//     which today carries no HIGH and no CRITICAL at all — the base was
//     bumped off the frozen 1.3-alpine (last published 2026-05-13, 7 HIGH in
//     its openssl and busybox) for exactly that reason.
//
//   * xlsx was swapped from the abandoned npm release (0.18.5 — the last
//     version ever published to the npm registry, deprecated, and carrying
//     two HIGH advisories) to the maintained SheetJS CDN build 0.20.3
//     (https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz). Only
//     XLSX.read() and XLSX.utils.sheet_to_json() are used by this app and
//     both are API-stable across 0.18 → 0.20, so no source change was
//     needed. The `bun audit` ignore list was deleted: the audit is now
//     clean with NO exceptions.
//
//   * picomatch 4.0.7 has a HIGH ReDoS advisory
//     (GHSA-fc5q-39xc-vjpf) and it is the LATEST release — there is no fixed
//     version to install. It is reached only through `vite`, a build tool:
//         vite > picomatch
//     It never reaches the customer. Neither `bun audit` nor Trivy can tell
//     the two apart on their own: `bun audit` reads the lockfile and the
//     lockfile holds both trees, and Trivy's finding list has no idea either
//     (bun hoists, so picomatch sits at app/node_modules/picomatch/… and the
//     path hides the vite parent). So the pipeline splits the findings
//     itself, with the same rule in both places:
//         scripts/audit_scope.py   for the `bun audit` report (code scan)
//         scripts/trivy_scope.py   for the Trivy image report (image scan)
//     An advisory on a package in the PRODUCTION closure blocks the build; an
//     advisory on a build tool is printed with the path that reaches it and
//     does not. This is the same rule npm applies with `npm audit --omit=dev`.
//
//   * What the two workspaces ship is NOT the same, and the scope scripts
//     know it:
//         frontend  only the compiled `dist/` bundle is delivered — the
//                   frontend node_modules are not in the runtime image at
//                   all, so the frontend ships its production closure and
//                   nothing else.
//         server    the runtime image copies `server/` straight out of the
//                   builder, so `server/node_modules` — devDependencies
//                   included — DOES reach the customer. The server therefore
//                   ships its whole installed tree, and the scope scripts
//                   are told so (--ship-dev / --server-ship-dev).
//     The match is by name AND version, because the two workspaces can
//     carry the same package at different versions: typescript 6.0.3 is the
//     frontend build tool, typescript 5.7.2 is the copy that ships.
//
//   * Trivy's report is a HARD GATE, but the decision about what counts is
//     made by scripts/trivy_scope.py, not by --exit-code: a HIGH/CRITICAL
//     advisory on a package that SHIPS, or any secret at all, fails the
//     build. An advisory on a build tool is reported and does not. A report
//     that cannot be read fails the build too — "not verified" must never
//     look like "clean".
//     Trivy's rules currently match NOTHING in this tree, so two real
//     hardcoded fallbacks still survive the scanner (but not code review):
//       server/src/db.ts          → process.env.DB_PASSWORD || 'redhat'
//       server/src/cookieSecret.ts → the published dev fallback, which the
//                                    server REFUSES to start with when
//                                    NODE_ENV=production
//     They are low-entropy literals, not high-entropy keys, so no scanner
//     rule matches them — the scanner is not the control here.
//     The deployed hosts do NOT use the fallbacks: both environment files
//     carry a real DB_PASSWORD and a real SSO_COOKIE_SECRET (see setup item
//     8a). The source fallbacks only bite a developer running the app
//     without an environment file.
//     TODO: delete both fallbacks from the source.
//
//   * bun audit exits 1 both for real findings AND when the npm advisory
//     registry is unreachable. A registry outage therefore fails the build.

pipeline {
    agent any

    environment {
        // Where the registry lives and what it is called. The registry is on
        // the CI host, and it is plain HTTP.
        REGISTRY      = '192.168.147.110:8082'
        REGISTRY_URL  = 'http://192.168.147.110:8082'

        // THIS JOB'S OWN repository in the registry. The UAT job publishes
        // into `hku-intranet` and the PROD job promotes that one; the DEV
        // job publishes here, so a DEV build can never overwrite the image
        // that production is promoted from.
        IMAGE_NAME    = 'hku-intranet-dev'

        // The ONE scanner in this pipeline, and it is open source.
        //
        // Trivy is Apache-2.0 (github.com/aquasecurity/trivy). The
        // `aquasec` in the image name is the Docker Hub PUBLISHER namespace
        // for that same open-source project - its canonical home is
        // ghcr.io/aquasecurity/trivy - and `aquasec/trivy-db:2` is the open
        // vulnerability database. Neither needs a licence, an account or a
        // commercial console, and the CI band has no credential for either.
        TRIVY_IMAGE   = 'docker.io/aquasec/trivy:0.76.1'

        // ------------------------------------------------------------------
        // The container runtime the pipeline drives.
        //
        // The Jenkins agent runs INSIDE a container (jenkins-with-podman) and
        // the host's podman socket is bind-mounted into it at
        // /var/run/docker.sock. CONTAINER_HOST points podman at that socket,
        // so the podman CLIENT in the agent talks to the HOST's rootful
        // podman instead of trying to run a nested runtime of its own.
        //
        // A nested runtime cannot work in this agent, and the failures are
        // confusing rather than obvious:
        //
        //   * the agent's own rootfs is overlayfs, so a nested overlay
        //     graphdriver refuses to start:
        //       "'overlay' is not supported over overlayfs, a mount_program
        //        is required"
        //   * the agent has no writable cgroup tree, so the nested runtime
        //     cannot create its own:
        //       "crun: creating cgroup directory
        //        /sys/fs/cgroup/cpu,cpuacct/libpod_parent/...: read-only file
        //        system"
        //
        // Driving the host's podman is also the RIGHT semantics, not just a
        // workaround: the image is built, pushed, scanned and booted on the
        // CI host, and the scan containers reach that same image store
        // through the same socket. Everything the pipeline builds lives in
        // ONE store, on ONE host.
        //
        // Two consequences for bind mounts, because the HOST resolves them:
        //
        //   * A path that only exists inside the agent (e.g. ${WORKSPACE})
        //     does not exist on the host. The workspace is mounted into the
        //     agent from the jenkins_data volume, so the scans mount the
        //     app directory by its path inside that volume.
        //   * The podman socket on the host is /run/podman/podman.sock -
        //     /var/run/docker.sock is the name it is given INSIDE the
        //     agent, and the host has no such file.
        //
        // Host prerequisite: `systemctl enable --now podman.socket` (the
        // socket must be there when the build runs).
        // ------------------------------------------------------------------
        CONTAINER_HOST = 'unix:///var/run/docker.sock'
        PODMAN_SOCK    = '/run/podman/podman.sock'

        // Where the jenkins_data volume lives ON THE HOST. The workspace is
        // inside that volume, so this is the host-side path of the same
        // directory the scans have to read.
        JENKINS_VOLUME_PATH = '/var/lib/containers/storage/volumes/jenkins_data/_data'

        // The verify container's port on the CI host, and the port of the
        // throwaway PostgreSQL it is booted against.
        //
        // The application initialises its schema at boot and refuses to start
        // when the database is unreachable, so the CI cannot verify the image
        // against a closed port - it needs a real database. That one is a
        // container of its own, on a port of its own, with a database of its
        // own: no UAT or PROD data is touched, and it is removed afterwards.
        //
        // These are THIS JOB's ports. The UAT job has its own pair, because
        // the two jobs can run the CI band at the same time and a port can
        // only be taken once.
        //     pipeline-dev   8096 / 55433
        //     pipeline-uat   8094 / 55432
        VERIFY_PORT   = '8096'
        VERIFY_DB_PORT = '55433'

        // The DEV site - ONE HOST, one container, one database:
        //   DEV   192.168.147.110  (the intranet container)         user dev
        //   DB    127.0.0.1        (the PostgreSQL container ON THE SAME
        //                           host - one server, one database, one
        //                           role each)
        //
        // The UAT site is .111 (user uat, database engg_intranet_uat) and
        // the PROD site is .112 (user rhai, database engg_intranet); those
        // belong to the other two jobs, in the other two repositories. This
        // job never deploys to either.
        //
        // Each site gets its own port and - the part that matters - its OWN
        // DATABASE and its OWN database role, so a UAT session never touches
        // production data even though all three databases are PostgreSQL.
        DEV_HOST      = '192.168.147.110'
        DEV_PORT      = '8095'
        DEV_DB        = 'engg_intranet_dev'

        // THIS repository - the one this Jenkinsfile lives in. The Checkout
        // stage clones it, and the deploy stages read the Ansible roles out
        // of it.
        //
        // Its address is NOT written here. The JOB DEFINITION carries it -
        // ci/apply-job.sh rewrites it when the job is applied - and the
        // Checkout stage reads SCM_REPO_URL out of the job's own
        // environment. So there is ONE place where the address is written,
        // and the job that polls and the build that clones cannot disagree
        // about it.
        //
        // In the lab that address is GitHub, where the repository is public
        // and no credential is needed. On site it is the Gitea server, where
        // the repository is private and the credential is
        // SCM_CREDENTIALS_ID.
        //
        // The application lives in app/ of THIS repository, so there is no
        // second clone at build time: the artefact is exactly the commit
        // that was checked out.

        // The branch this job's own SCM is configured with, and therefore
        // the branch the pollSCM trigger watches. The BRANCH parameter
        // overrides it for a single run - that is how a version branch is
        // built without touching the job's configuration.
        BASE_BRANCH       = 'main'

        // The controller's SSH key for Ansible. The path is relative to the
        // CONTROLLER's home, so the same inventory works from the Jenkins
        // container and from a developer machine. The Jenkins container's HOME
        // is /home/server, not JENKINS_HOME, so the "~" in ansible.cfg would
        // not resolve - the deploy stages export ANSIBLE_PRIVATE_KEY_FILE.
        ANSIBLE_KEY   = '/var/jenkins_home/.ssh/id_intranet_lab_rsa'

        // Where the records live. JENKINS_HOME is in the jenkins_data
        // volume, so a record survives a container recreate - the same
        // lifetime as the jobs and the credentials.
        //
        // This job writes dev-source.env here: what it built, on which
        // branch, with which fingerprint of the application source. The UAT
        // job reads it and refuses to build a tree that DEV never tested.
        PROMOTION_DIR = '/var/jenkins_home/promotions/intranet'
    }

    options {
        buildDiscarder(logRotator(numToKeepStr: '10'))
        // 60 minutes of MACHINE work — the scans, the build, the push and the
        // UAT deployment. This job no longer waits for a human: the approval
        // gate lives in the pipeline-prod job, so the human test happens
        // BETWEEN two jobs rather than inside one suspended build.
        timeout(time: 60, unit: 'MINUTES')
        disableConcurrentBuilds()
    }

    // ---- NO `triggers` BLOCK HERE - ON PURPOSE ---------------------------
    //
    // This file serves ONE job, and the trigger lives in the JOB definition
    // (ci/jobs/pipeline-dev.xml), not here.
    //
    // A Declarative `triggers` block is applied to whatever job runs this
    // file. It used to serve two jobs, and it put a pollSCM trigger on the
    // UAT job as well - so both jobs built on every push, twice over. It
    // serves one job now, and the trigger still lives in the job XML: the
    // job configuration belongs with the job, and a reader of this file
    // should not have to know which of the two places it is in.
    //
    // The BRANCH parameter is declared in the JOB definition for the same
    // reason. A Declarative `parameters` block is re-applied on EVERY run,
    // so it would reset the job's defaults behind your back.

    stages {

        stage('Checkout') {
            // THIS repository. Everything the pipeline needs is in it: the
            // application in app/, the Ansible roles in ansible/, the CI band
            // helpers in scripts/.
            //
            // The credential is the one the job definition names, and in
            // the lab there is none: the repository is PUBLIC on GitHub.
            // On site it is the Gitea server and the credential is the
            // hku-ci service account.
            //
            // The branch is the BRANCH parameter when one is given, and the
            // job's own SCM branch otherwise. It is the version: the same
            // branch name is used in all three repositories, and it walks
            // from DEV to UAT to PROD as the release is promoted.
            steps {
                script {
                    def branch = (params.BRANCH ?: '').trim()
                    if (branch == '') {
                        branch = env.BASE_BRANCH
                    }
                    env.TARGET_BRANCH = branch

                    // The address of THIS repository. It comes from the job
                    // definition, so the job that polls and the build that
                    // clones always agree. The two fallbacks are for a job
                    // that was applied by an older installer, which did not
                    // write them.
                    env.PIPELINE_REPO_URL = env.SCM_REPO_URL ?: env.GIT_URL ?: 'https://github.com/MangoTim/pipeline-dev.git'

                    echo "Branch : ${branch}"
                    echo "SCM    : ${env.PIPELINE_REPO_URL}"
                    echo "Cred   : ${env.SCM_CREDENTIALS_ID ?: '(none)'}"
                }
                script {
                    // The credential is added only when there is one. The
                    // plain `git branch:..., url:...` form cannot express
                    // that, because the argument has to be there or not
                    // there at all.
                    def checkoutArgs = [branch: env.TARGET_BRANCH, url: env.PIPELINE_REPO_URL]
                    if (env.SCM_CREDENTIALS_ID) {
                        checkoutArgs.credentialsId = env.SCM_CREDENTIALS_ID
                    }
                    git checkoutArgs
                }
                script {
                    // What was actually checked out. These three values are
                    // what the promotion record names, and what tells a
                    // later job WHICH bytes were tested.
                    env.APP_REPO   = sh(script: 'git config --get remote.origin.url', returnStdout: true).trim()
                    env.APP_COMMIT = sh(script: 'git rev-parse HEAD', returnStdout: true).trim()
                    env.APP_BRANCH = env.TARGET_BRANCH

                    // A fingerprint of the application source. The three
                    // repositories each carry their own copy of it, and this
                    // is how two copies are compared.
                    env.APP_HASH   = sh(script: 'sh scripts/app_hash.sh', returnStdout: true).trim()

                    echo "App repo   : ${env.APP_REPO}"
                    echo "App commit : ${env.APP_COMMIT}"
                    echo "App hash   : ${env.APP_HASH}"
                }
            }
        }


        stage('Resolve Version') {
            // The image tag is a version, not a build counter:
            //
            //     v<major>.<minor>.<DDMMYY><NN>
            //
            //   major.minor  the release line, from the VERSION file in app/.
            //                 Bump it to 1.2 when there is a big change, and
            //                 back to 1.1 for small ones.
            //   DDMMYY       the build date, pinned to Hong Kong time so the
            //                 tag does not depend on where the agent runs (the
            //                 agent container is UTC, the host is New York).
            //   NN           this job's build number, zero padded to two
            //                 digits. It is monotonic, so a tag is never reused
            //                 and always maps back to exactly one build of
            //                 this job.
            //
            // Examples: v1.1.28102601, v1.1.28102602, then v1.2.28102603
            // after the version line is bumped.
            steps {
                script {
                    def base = sh(script: "tr -d ' \n' < app/VERSION", returnStdout: true).trim()
                    def day  = sh(script: "TZ=Asia/Hong_Kong date +%d%m%y", returnStdout: true).trim()
                    def seq  = sh(script: "printf '%02d' ${BUILD_NUMBER}", returnStdout: true).trim()

                    env.IMAGE_VERSION = "v${base}.${day}${seq}"
                    env.FULL_IMAGE    = "${env.REGISTRY}/${env.IMAGE_NAME}:${env.IMAGE_VERSION}"
                    env.SCAN_IMAGE    = "${env.IMAGE_NAME}-scan:${env.IMAGE_VERSION}"

                    echo "Job           : ${env.JOB_NAME} #${BUILD_NUMBER}"
                    echo "Image version : ${env.IMAGE_VERSION}"
                    echo "Full image ref: ${env.FULL_IMAGE}"
                    echo "Verify ports  : ${env.VERIFY_PORT} (app) / ${env.VERIFY_DB_PORT} (db)"
                }
            }
        }

        stage('Code Scan (secrets + dependencies)') {
            // BEFORE the build, on the SOURCE TREE. Nothing is built yet, so
            // this stage needs no image: it reads the working tree and the
            // lockfiles. A hardcoded secret is caught here, before it is
            // baked into a layer and pushed to the registry.
            steps {
                sh '''
                    set -u

                    # ------------------------------------------------------------------
                    # 1. Trivy — hardcoded secrets in the SOURCE TREE.
                    #    `trivy fs` walks a directory. It needs no image and no
                    #    container runtime socket, only the Trivy database
                    #    (cached in the trivy-cache-<JOB_NAME> volume after the
                    #    first run — one per job, so two jobs can scan at the
                    #    same time without fighting over the cache lock).
                    #    HARD GATE: --exit-code 1 turns any detected secret into
                    #    a build failure.
                    # ------------------------------------------------------------------
                    SECRET_RC=0
                    podman run --rm --name hku-trivy-fs-${JOB_NAME}-${BUILD_NUMBER} \
                        --network host --security-opt label=disable \
                        -v trivy-cache-${JOB_NAME}:/root/.cache/trivy \
                        -e TRIVY_DB_REPOSITORY=docker.io/aquasec/trivy-db:2 \
                        -v ${JENKINS_VOLUME_PATH}/workspace/${JOB_NAME}/app:/src:ro \
                        ${TRIVY_IMAGE} \
                        fs --scanners secret \
                            --exit-code 1 \
                            --format table \
                            --skip-dirs "node_modules,dist,.git,backups" \
                            /src > trivy-secret-report.txt 2>&1 || SECRET_RC=$?

                    cat trivy-secret-report.txt
                    echo "trivy (source secrets) exit code: ${SECRET_RC}"

                    # ------------------------------------------------------------------
                    # The same scan as JSON, for the one-page vulnerability report
                    # that the 'Image Scan' stage builds at the end.
                    #
                    # Trivy's own HTML template renders vulnerabilities and
                    # misconfigurations, but NOT secrets — so the report is
                    # rendered by scripts/build_report.py, and it needs the
                    # findings in a machine-readable form.
                    #
                    # This run is a SECOND gate as well: the count below is
                    # checked, so the report and the gate can never disagree.
                    # The table scan above blocks on any secret; this one
                    # blocks on any secret the JSON run saw. Both must be
                    # clean for the build to pass.
                    # ------------------------------------------------------------------
                    podman run --rm --name hku-trivy-fs-json-${JOB_NAME}-${BUILD_NUMBER} \
                        --network host --security-opt label=disable \
                        -v trivy-cache-${JOB_NAME}:/root/.cache/trivy \
                        -e TRIVY_DB_REPOSITORY=docker.io/aquasec/trivy-db:2 \
                        -v ${JENKINS_VOLUME_PATH}/workspace/${JOB_NAME}/app:/src:ro \
                        ${TRIVY_IMAGE} \
                        fs --scanners secret \
                            --format json \
                            --skip-dirs "node_modules,dist,.git,backups" \
                            /src > trivy-secret-report.json 2> trivy-secret-json.err || true

                    SECRET_JSON_COUNT=$(python3 -c "import json;d=json.load(open('trivy-secret-report.json'));print(sum(len(r.get('Secrets') or []) for r in (d.get('Results') or [])))" 2>/dev/null || echo "-1")

                    if [ "${SECRET_JSON_COUNT}" = "-1" ]; then
                        echo "BLOCKED: the source secret scan output could not be read —"
                        echo "        see trivy-secret-json.err"
                        exit 1
                    fi

                    if [ "${SECRET_JSON_COUNT}" -ne 0 ]; then
                        echo "BLOCKED: Trivy detected ${SECRET_JSON_COUNT} secret(s) in the source tree — see trivy-secret-report.json"
                        exit 1
                    fi

                    echo "trivy (source secrets, JSON) count: ${SECRET_JSON_COUNT}"

                    # ------------------------------------------------------------------
                    # 2. bun audit — dependency advisories straight from the lockfiles.
                    #    `bun audit` reads ONLY the lockfile, so it needs neither
                    #    a build nor node_modules: the source tree is mounted
                    #    into a throwaway bun container and the audit runs
                    #    there. One JSON file per workspace, because the two
                    #    workspaces have their own lockfile and their own
                    #    dependency tree.
                    #
                    #    The mount is READ-WRITE on purpose: bun opens
                    #    package.json for writing while it resolves the
                    #    project, so a read-only mount fails with
                    #    "Unexpected: could not open /app/package.json" —
                    #    a scan failure, not a finding. Nothing is written:
                    #    the directory is identical before and after.
                    # ------------------------------------------------------------------
                    podman run --rm --name hku-audit-fs-${JOB_NAME}-${BUILD_NUMBER} \
                        --network host --security-opt label=disable \
                        -v ${JENKINS_VOLUME_PATH}/workspace/${JOB_NAME}/app:/app \
                        --entrypoint sh -w /app oven/bun:1.4-alpine \
                        -c 'bun audit --json' > bun-audit-root.json 2> bun-audit-root.log || true

                    podman run --rm --name hku-audit-fs-srv-${JOB_NAME}-${BUILD_NUMBER} \
                        --network host --security-opt label=disable \
                        -v ${JENKINS_VOLUME_PATH}/workspace/${JOB_NAME}/app:/app \
                        --entrypoint sh -w /app/server oven/bun:1.4-alpine \
                        -c 'bun audit --json' > bun-audit-server.json 2> bun-audit-server.log || true

                    echo "### bun audit — frontend (app/bun.lock)"
                    cat bun-audit-root.json
                    echo ""
                    echo "### bun audit — server (app/server/bun.lock)"
                    cat bun-audit-server.json
                    echo ""

                    # ------------------------------------------------------------------
                    # Gate: a secret anywhere in the source tree.
                    # ------------------------------------------------------------------
                    if [ "${SECRET_RC}" -ne 0 ]; then
                        echo "BLOCKED: Trivy detected a secret in the source tree (or the scan itself failed) — see trivy-secret-report.txt"
                        exit 1
                    fi

                    # ------------------------------------------------------------------
                    # Gate: HIGH/CRITICAL advisories — but only for the
                    # dependencies that actually SHIP.
                    #
                    # `bun audit` has no way to tell a build tool from a
                    # delivered package: it reads the lockfile, and the
                    # lockfile holds both trees. So the report is split by
                    # scripts/audit_scope.py, which walks the lockfile and
                    # works out the production closure:
                    #
                    #   * a package in that closure SHIPS. An advisory on it
                    #     is a real finding and blocks the build.
                    #   * any other package is a build tool. The advisory is
                    #     printed with the path that reaches it, but it does
                    #     not block — picomatch, for example, is reached only
                    #     through vite and has no fixed release at all.
                    #
                    # The two workspaces do not ship the same thing:
                    #
                    #   frontend  only the compiled `dist/` bundle is
                    #             delivered, so the frontend node_modules
                    #             never reach the customer.
                    #   server    the runtime image copies `server/` out of
                    #             the builder, so `server/node_modules` —
                    #             devDependencies included — DOES. The server
                    #             is audited with --ship-dev for that reason.
                    #
                    # An audit that could not be read is NOT a pass: the gate
                    # refuses, because "not verified" must not look like
                    # "clean".
                    # ------------------------------------------------------------------
                    scope_gate() {
                        # $1 label, $2 lockfile, $3 audit json, $4 report file,
                        # $5 extra flags (may be empty — hence ${5:-}, the
                        # shell runs with `set -u`)
                        #
                        # The exit status is captured with `|| rc=$?` and NOT
                        # with a plain `rc=$?` on the next line. Jenkins runs
                        # every `sh` step under `set -e`, so a plain
                        # `rc=$?` is never reached: the shell aborts the
                        # moment the script exits non-zero, the report is
                        # never printed and the console shows a bare
                        # "script returned exit code 1" with no reason.
                        # Every other gate in this file already uses the
                        # `|| VAR=$?` form.
                        rc=0
                        python3 scripts/audit_scope.py "$2" "$3" \
                            --level high --label "$1" ${5:-} > "$4" 2>&1 || rc=$?
                        cat "$4"
                        if [ "$rc" -eq 2 ]; then
                            echo "BLOCKED: the dependency audit for $1 could not be verified — see $4"
                            exit 1
                        fi
                        if [ "$rc" -ne 0 ]; then
                            echo "BLOCKED: $1 has a HIGH/CRITICAL advisory in a dependency that SHIPS — see $4"
                            exit 1
                        fi
                    }

                    scope_gate "the frontend" app/bun.lock \
                               bun-audit-root.json audit-scope-root.txt
                    scope_gate "the server" app/server/bun.lock \
                               bun-audit-server.json audit-scope-server.txt \
                               --ship-dev

                    echo "Code scan OK: no secrets in the source tree, no HIGH/CRITICAL advisory in any dependency that ships."
                '''
            }
            post {
                always {
                    archiveArtifacts artifacts: 'bun-audit-root.json,bun-audit-server.json,audit-scope-root.txt,audit-scope-server.txt,trivy-secret-report.txt,trivy-secret-report.json,trivy-secret-json.err',
                                     allowEmptyArchive: true
                }
            }
        }

        stage('Build Image') {
            steps {
                sh '''
                    set -eux

                    # --network host: the RUN steps need the npm registry. The
                    # host's rootful podman bridge is firewalled — container
                    # egress is dropped in the FORWARD chain — so a default
                    # (bridge) build hangs on `bun install`. Host networking
                    # routes build egress through OUTPUT instead, which is not
                    # firewalled. No Dockerfile step binds a port, so sharing
                    # the host netns is safe here.

                    # --format docker: podman's default is OCI, which silently
                    # DROPS the HEALTHCHECK instruction ("HEALTHCHECK is not
                    # supported for OCI image format"). Docker format keeps it
                    # and is what every other tool in the chain expects.

                    # Scan target FIRST: it IS the builder stage, so the layers
                    # land in the build cache and the runtime build below
                    # reuses them instead of rebuilding.
                    podman build \
                        --file app/Containerfile \
                        --format docker \
                        --network host \
                        --target builder \
                        --tag ${SCAN_IMAGE} \
                        --label build.number=${BUILD_NUMBER} \
                        --label build.url=${BUILD_URL} \
                        app

                    podman build \
                        --file app/Containerfile \
                        --format docker \
                        --network host \
                        --tag ${FULL_IMAGE} \
                        --label build.number=${BUILD_NUMBER} \
                        --label build.url=${BUILD_URL} \
                        app
                '''
            }
        }

        stage('Push to Registry') {
            steps {
                sh '''
                    set -eux

                    # The image as it was BUILT, before the push. The image ID
                    # is the digest of the image config, and that config
                    # carries the diff_id of every layer — so an equal image ID
                    # means an equal filesystem, whatever the manifest says.
                    #
                    # podman prints the image ID as the bare hex, without the
                    # "sha256:" prefix the registry uses. The prefix is put
                    # back on here so that all three digests below can be
                    # compared as they are written in the registry.
                    BUILT_ID=$(podman image inspect ${FULL_IMAGE} --format '{{.Id}}')
                    BUILT_CONFIG="sha256:${BUILT_ID#sha256:}"

                    podman push ${FULL_IMAGE} --tls-verify=false

                    # Pull the pushed copy back, so the local store holds the
                    # bytes the UAT and PROD sites will pull. Everything the
                    # scans below look at is then literally the registry's
                    # copy, not the build's intermediate representation.
                    podman pull --tls-verify=false ${FULL_IMAGE}

                    # Prove that what the client pulls from the registry is
                    # the same image that was built here and then scanned by
                    # Trivy in the stage below. Without this the scan
                    # evidence and the delivered artefact could in principle
                    # be different images.
                    #
                    # Two different digests are involved and they must not be
                    # confused with one another:
                    #
                    #   * the MANIFEST digest — the hash of the manifest
                    #     document, which is what the registry serves in its
                    #     Docker-Content-Digest header. It identifies the tag
                    #     for humans and for the approval gate.
                    #   * the CONFIG digest — the hash of the image config,
                    #     which is what podman prints as the image ID. The
                    #     config carries the diff_id of every layer, so an
                    #     equal config digest means an equal filesystem.
                    #
                    # The manifest digest cannot be compared with the local
                    # `.Digest`: podman keeps the OCI manifest of a locally
                    # built image while the registry stores the DOCKER v2s2
                    # manifest it was pushed as. Same image, different
                    # manifest bytes, different digest. The config digest
                    # has no such ambiguity, so that is what the check uses.
                    MANIFEST_URL="http://${REGISTRY}/v2/${IMAGE_NAME}/manifests/${IMAGE_VERSION}"
                    ACCEPT='Accept: application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.index.v1+json'

                    REG_DIGEST=$(curl -s -D - -o /dev/null -H "${ACCEPT}" "${MANIFEST_URL}" \
                        | tr -d '\r' | awk '/Docker-Content-Digest/ {print $2}')

                    # The config digest inside the manifest the registry
                    # serves — the image ID of the image in the registry.
                    REG_CONFIG=$(curl -s -H "${ACCEPT}" "${MANIFEST_URL}" \
                        | python3 -c "import json,sys; m=json.load(sys.stdin); print(m.get('config',{}).get('digest','MISSING'))")

                    PULLED_ID=$(podman image inspect ${FULL_IMAGE} --format '{{.Id}}')
                    PULLED_CONFIG="sha256:${PULLED_ID#sha256:}"

                    echo "registry manifest digest : ${REG_DIGEST}"
                    echo "registry config digest   : ${REG_CONFIG}"
                    echo "built config digest      : ${BUILT_CONFIG}"
                    echo "pulled config digest     : ${PULLED_CONFIG}"

                    if [ -z "${REG_DIGEST}" ]; then
                        echo "BLOCKED: the registry did not return a digest for ${FULL_IMAGE}."
                        exit 1
                    fi

                    if [ "${REG_CONFIG}" != "${BUILT_CONFIG}" ]; then
                        echo "BLOCKED: the image in the registry is not the image that was built."
                        echo "        registry config digest = ${REG_CONFIG}"
                        echo "        built config digest    = ${BUILT_CONFIG}"
                        exit 1
                    fi

                    if [ "${BUILT_CONFIG}" != "${PULLED_CONFIG}" ]; then
                        echo "BLOCKED: the copy pulled back from the registry is not the image that was built."
                        echo "        built  config digest = ${BUILT_CONFIG}"
                        echo "        pulled config digest = ${PULLED_CONFIG}"
                        exit 1
                    fi

                    echo "Digest check OK: the registry holds the image that was built, and the copy pulled back is that same image."

                    # Keep the digest for the approval gate: the message the
                    # human reads has to name the exact bytes PROD would get.
                    echo "${REG_DIGEST}" > image-digest.txt
                '''
                script {
                    env.IMAGE_DIGEST = readFile('image-digest.txt').trim()
                    echo "Image digest : ${env.IMAGE_DIGEST}"
                }
            }
        }

        stage('Image Scan') {
            // Every scan that needs an IMAGE happens here, after the push.
            // All of it is Trivy, which is Apache-2.0 — no commercial
            // scanner, no licence, no account, no credential:
            //
            //   * config    — the Containerfile: DS002 (AVD-DS-0002), the
            //                 image must not run as root
            //   * root      — the USER of the image that was actually BUILT
            //   * lib       — ${SCAN_IMAGE}, the builder stage, which still
            //                 holds the full frontend dependency tree
            //   * os        — ${FULL_IMAGE}, the runtime base we ship
            //
            // The source-tree scans live in 'Code Scan (secrets + dependencies)'
            // before the build.
            steps {
                // ------------------------------------------------------------------
                // The image's own configuration: it must not run as root.
                //
                // This replaces the root_user control that a commercial
                // scanner's assurance policy used to provide, and it does it
                // twice on purpose:
                //
                //   1. trivy config — the FILE. DS002 (AVD-DS-0002), "Image
                //      user should not be 'root'", HIGH severity. Trivy
                //      recognises a file named `Dockerfile` AND `Containerfile`,
                //      so this repository's file is picked up as it is.
                //   2. podman image inspect — the ARTEFACT. This is the one
                //      that decides: a Containerfile that says `USER bun` but
                //      was built on a base that runs as root must still be
                //      caught, and only the built image can tell us that.
                //
                // Both run BEFORE the CVE scans, so an image that would be
                // rejected is rejected in seconds rather than minutes.
                // ------------------------------------------------------------------
                sh '''
                    set -u

                    # ------------------------------------------------------------------
                    # 1. The Containerfile.
                    #
                    # `trivy config` needs no image and no runtime socket — it
                    # reads the file. The source tree is mounted from the
                    # jenkins_data volume, because the HOST resolves every
                    # bind mount and the workspace only exists inside that
                    # volume.
                    #
                    # `trivy config` has NO --scanners flag (that is an
                    # image/fs flag); the misconfiguration scan is what the
                    # `config` subcommand does. It downloads the checks
                    # bundle — the rule set, not the CVE database — on the
                    # first run and caches it in the Trivy cache volume.
                    #
                    # Only the Containerfile is scanned, not the whole tree:
                    # it is the file that defines the image that ships, and a
                    # compose file or a Kubernetes manifest in the repository
                    # has nothing to do with what is actually deployed.
                    # ------------------------------------------------------------------
                    CONFIG_RC=0
                    podman run --rm --name hku-trivy-config-${JOB_NAME}-${BUILD_NUMBER} \
                        --network host --security-opt label=disable \
                        -v trivy-cache-${JOB_NAME}:/root/.cache/trivy \
                        -v ${JENKINS_VOLUME_PATH}/workspace/${JOB_NAME}/app:/src:ro \
                        ${TRIVY_IMAGE} \
                        config \
                            --severity HIGH,CRITICAL \
                            --exit-code 1 \
                            --format table \
                            /src/Containerfile > trivy-config-report.txt 2>&1 || CONFIG_RC=$?

                    cat trivy-config-report.txt
                    echo "trivy (Containerfile config) exit code: ${CONFIG_RC}"

                    # ------------------------------------------------------------------
                    # 2. The image that was actually built and pushed.
                    #
                    # The local store holds the registry's copy of ${FULL_IMAGE}
                    # (the 'Push to Registry' stage pulls it back), so this
                    # inspects the exact bytes the UAT and PROD sites pull.
                    # ------------------------------------------------------------------
                    INSPECT_RC=0
                    IMAGE_USER=$(podman image inspect ${FULL_IMAGE} --format '{{.Config.User}}' 2>/dev/null) || INSPECT_RC=$?

                    if [ "${INSPECT_RC}" -ne 0 ]; then
                        echo "BLOCKED: could not read ${FULL_IMAGE} from the local image store."
                        echo "        The image the registry serves is the one that has to be"
                        echo "        checked — a missing image is not a pass."
                        exit 1
                    fi

                    echo "image user: '${IMAGE_USER}'"

                    if [ -z "${IMAGE_USER}" ] || [ "${IMAGE_USER}" = "root" ] || [ "${IMAGE_USER}" = "0" ]; then
                        echo "BLOCKED: the runtime image runs as root ('${IMAGE_USER}')."
                        echo "        The Containerfile must end with a non-root USER, because this"
                        echo "        container is what reaches the customer."
                        exit 1
                    fi

                    if [ "${CONFIG_RC}" -ne 0 ]; then
                        echo "BLOCKED: Trivy found a HIGH/CRITICAL misconfiguration in the"
                        echo "        Containerfile (or the config scan itself failed) — the"
                        echo "        root-user rule is DS002 — see trivy-config-report.txt"
                        exit 1
                    fi

                    echo "Config check OK: the image does not run as root, and the Containerfile has no HIGH/CRITICAL misconfiguration."
                '''

                // ------------------------------------------------------------------
                // Trivy, on the IMAGES.
                //
                //   library  on ${SCAN_IMAGE} — the builder stage, which still
                //           holds the full frontend dependency tree (react,
                //           vite, xlsx, react-router-dom). The runtime image
                //           does not carry the frontend node_modules at all,
                //           so this scan cannot move to the source tree.
                //   os       on ${FULL_IMAGE}  — the runtime base we ship.
                //
                // HARD GATE, but the decision is made by scripts/trivy_scope.py
                // and not by --exit-code. The library report is JSON, because
                // the raw finding list cannot say whether a package SHIPS:
                // bun hoists, so picomatch sits at app/node_modules/picomatch
                // even though only vite reaches it. The scope script reads
                // the lockfiles and applies the same rule as the code scan:
                // an advisory on a package that SHIPS, or any secret at all,
                // blocks the build; an advisory on a build tool is reported
                // and does not. See the header for the details.
                // ------------------------------------------------------------------
                sh '''
                    set -u

                    # The docker socket is REQUIRED: Trivy resolves the target
                    # image through a container runtime API, and without the
                    # socket it can only reach a remote registry.
                    #
                    # ${PODMAN_SOCK} is the socket on the HOST, because podman
                    # runs on the host (see CONTAINER_HOST in the environment
                    # block) and the host resolves every bind mount. Inside
                    # the container it is still called /var/run/docker.sock —
                    # that is the name Trivy looks for.
                    #
                    # No --severity filter here: the scope script applies the
                    # threshold to the vulnerabilities, and a secret is a
                    # finding at ANY severity, so none may be filtered away
                    # before the script sees it.
                    TRIVY_RC=0
                    podman run --rm --name hku-trivy-${JOB_NAME}-${BUILD_NUMBER} \
                        --network host --security-opt label=disable \
                        -v ${PODMAN_SOCK}:/var/run/docker.sock \
                        -v trivy-cache-${JOB_NAME}:/root/.cache/trivy \
                        -e TRIVY_DB_REPOSITORY=docker.io/aquasec/trivy-db:2 \
                        ${TRIVY_IMAGE} \
                        image --scanners vuln,secret \
                            --pkg-types library \
                            --format json \
                            ${SCAN_IMAGE} > trivy-report.json 2> trivy-scan.err || TRIVY_RC=$?

                    if [ "${TRIVY_RC}" -ne 0 ]; then
                        echo "--- trivy stderr ---"
                        cat trivy-scan.err || true
                        echo "BLOCKED: the Trivy scan itself failed — see trivy-scan.err"
                        exit 1
                    fi

                    # ------------------------------------------------------------------
                    # The scope gate.
                    #
                    #   exit 0  nothing that ships is vulnerable, no secret
                    #   exit 1  a SHIPPED package has an advisory, or a secret
                    #   exit 2  the report could not be read — NOT a pass
                    #
                    # --server-ship-dev: the runtime image copies `server/`
                    # out of the builder, so the server's node_modules —
                    # devDependencies included — really do reach the
                    # customer. The frontend is the opposite: only the
                    # compiled bundle ships.
                    # ------------------------------------------------------------------
                    TRIVY_SCOPE_RC=0
                    python3 scripts/trivy_scope.py trivy-report.json \
                        app/bun.lock app/server/bun.lock \
                        --level high --server-ship-dev \
                        > trivy-report.txt 2>&1 || TRIVY_SCOPE_RC=$?

                    cat trivy-report.txt
                    echo "trivy scope exit code: ${TRIVY_SCOPE_RC}"

                    # This text report is the GATE's evidence: it shows what is
                    # at or above the threshold. The full list, at every
                    # severity, is in the one-page report below — say so, so
                    # the two artefacts do not look like they disagree.
                    echo "" >> trivy-report.txt
                    echo "The full list, at every severity, is in vulnerability-report.html" >> trivy-report.txt

                    # ------------------------------------------------------------------
                    # OS packages of the image we actually ship.
                    # HARD GATE on CRITICAL. The runtime base is
                    # oven/bun:1.4-alpine, which currently carries neither
                    # CRITICAL nor HIGH. Gating on HIGH too would block
                    # the build on a base-image update we do not control, so
                    # HIGH is reported and CRITICAL is the line that stops a
                    # build. The count moves with the vulnerability database,
                    # which is refreshed on every run — so the report of the
                    # day is the authority, not a number written down here.
                    # ------------------------------------------------------------------
                    TRIVY_OS_RC=0
                    podman run --rm --name hku-trivy-os-${JOB_NAME}-${BUILD_NUMBER} \
                        --network host --security-opt label=disable \
                        -v ${PODMAN_SOCK}:/var/run/docker.sock \
                        -v trivy-cache-${JOB_NAME}:/root/.cache/trivy \
                        -e TRIVY_DB_REPOSITORY=docker.io/aquasec/trivy-db:2 \
                        ${TRIVY_IMAGE} \
                        image --scanners vuln \
                            --pkg-types os \
                            --severity CRITICAL \
                            --exit-code 1 \
                            --format table \
                            ${FULL_IMAGE} > trivy-os-report.txt 2>&1 || TRIVY_OS_RC=$?

                    cat trivy-os-report.txt
                    echo "trivy (OS packages) exit code: ${TRIVY_OS_RC}"

                    # Same pointer as above: this text report is the gate's
                    # evidence and shows the CRITICAL and the HIGH findings.
                    # The one-page report lists every severity.
                    echo "" >> trivy-os-report.txt
                    echo "The full list, at every severity, is in vulnerability-report.html" >> trivy-os-report.txt

                    # The HIGH findings are not gated, but they are assessed, so
                    # they belong in the artifact that goes to the client.
                    podman run --rm --name hku-trivy-os-high-${JOB_NAME}-${BUILD_NUMBER} \
                        --network host --security-opt label=disable \
                        -v ${PODMAN_SOCK}:/var/run/docker.sock \
                        -v trivy-cache-${JOB_NAME}:/root/.cache/trivy \
                        -e TRIVY_DB_REPOSITORY=docker.io/aquasec/trivy-db:2 \
                        ${TRIVY_IMAGE} \
                        image --scanners vuln \
                            --pkg-types os \
                            --severity HIGH \
                            --format table \
                            ${FULL_IMAGE} >> trivy-os-report.txt 2>&1 || true

                    # ------------------------------------------------------------------
                    # The OS packages as JSON, for the vulnerability report.
                    # The same scan the gate above ran, in a machine-readable
                    # form, so the report can list the findings with their
                    # severity, their fixed version and their links.
                    #
                    # NO severity filter here, on purpose: the report shows
                    # EVERY level — LOW and MEDIUM included — and points at
                    # the HIGH and CRITICAL ones instead of hiding the rest.
                    # The gates above are unchanged; they still stop the
                    # build on CRITICAL alone.
                    #
                    # The CRITICAL count below is checked as well, so the
                    # report and the gate cannot disagree: a CRITICAL in the
                    # JSON is a CRITICAL in the image, whatever the table run
                    # said.
                    # ------------------------------------------------------------------
                    podman run --rm --name hku-trivy-os-json-${JOB_NAME}-${BUILD_NUMBER} \
                        --network host --security-opt label=disable \
                        -v ${PODMAN_SOCK}:/var/run/docker.sock \
                        -v trivy-cache-${JOB_NAME}:/root/.cache/trivy \
                        -e TRIVY_DB_REPOSITORY=docker.io/aquasec/trivy-db:2 \
                        ${TRIVY_IMAGE} \
                        image --scanners vuln \
                            --pkg-types os \
                            --format json \
                            ${FULL_IMAGE} > trivy-os-report.json 2> trivy-os-json.err || true

                    OS_JSON_CRITICAL=$(python3 -c "import json;d=json.load(open('trivy-os-report.json'));print(sum(1 for r in (d.get('Results') or []) for v in (r.get('Vulnerabilities') or []) if v.get('Severity')=='CRITICAL'))" 2>/dev/null || echo "-1")

                    if [ "${OS_JSON_CRITICAL}" = "-1" ]; then
                        echo "BLOCKED: the OS scan output could not be read — see trivy-os-json.err"
                        exit 1
                    fi

                    if [ "${OS_JSON_CRITICAL}" -ne 0 ]; then
                        echo "BLOCKED: Trivy reported a CRITICAL OS vulnerability in the runtime image — see trivy-os-report.json"
                        exit 1
                    fi

                    echo "trivy (OS packages, JSON) CRITICAL count: ${OS_JSON_CRITICAL}"

                    # ------------------------------------------------------------------
                    # The vulnerability report — ONE page with everything the
                    # CI band found, the image and the code together.
                    #
                    # This is the open-source replacement for the console
                    # dashboard. Trivy's own HTML template renders ONE Trivy
                    # report at a time, and it does not render secrets at all,
                    # so scripts/build_report.py renders all five sections
                    # itself: the image's OS packages, the image's libraries,
                    # the image's secrets, the source tree's secrets and the
                    # dependency advisories — from the scan output that is
                    # already on disk. No console, no account, no server to
                    # keep alive; the report is downloaded from the build page
                    # like any other artefact.
                    #
                    # It is generated BEFORE the gates below, so a BLOCKED
                    # build still leaves a report behind to diagnose.
                    #
                    # A report that cannot be written is a failure: an
                    # unreadable report must never look like a clean scan.
                    # ------------------------------------------------------------------
                    REPORT_RC=0
                    python3 scripts/build_report.py \
                        --os-json trivy-os-report.json \
                        --image-json trivy-report.json \
                        --secret-json trivy-secret-report.json \
                        --audit bun-audit-root.json bun-audit-server.json \
                        --lock app/bun.lock app/server/bun.lock \
                        --image ${FULL_IMAGE} \
                        --tag ${IMAGE_VERSION} \
                        --digest ${IMAGE_DIGEST} \
                        --build "#${BUILD_NUMBER}" \
                        --out vulnerability-report.html || REPORT_RC=$?

                    if [ "${REPORT_RC}" -ne 0 ]; then
                        echo "BLOCKED: the vulnerability report could not be written — see the message above"
                        exit 1
                    fi

                    if [ ! -s vulnerability-report.html ]; then
                        echo "BLOCKED: vulnerability-report.html is empty."
                        exit 1
                    fi

                    echo "vulnerability report: vulnerability-report.html ($(wc -c < vulnerability-report.html) bytes)"

                    if [ "${TRIVY_SCOPE_RC}" -eq 2 ]; then
                        echo "BLOCKED: the Trivy findings could not be scoped — the scan is not verified, so it is not a pass — see trivy-report.txt"
                        exit 1
                    fi

                    if [ "${TRIVY_SCOPE_RC}" -ne 0 ]; then
                        echo "BLOCKED: Trivy found an advisory in a dependency that SHIPS, or a secret, in the image — see trivy-report.txt"
                        exit 1
                    fi

                    if [ "${TRIVY_OS_RC}" -ne 0 ]; then
                        echo "BLOCKED: Trivy reported a CRITICAL OS vulnerability in the runtime image — see trivy-os-report.txt"
                        exit 1
                    fi

                    echo "Image scan OK: no HIGH/CRITICAL advisory in anything that ships, no detected secrets, no CRITICAL OS CVEs."
                '''
            }
            post {
                always {
                    archiveArtifacts artifacts: 'trivy-config-report.txt,trivy-report.txt,trivy-report.json,trivy-scan.err,trivy-os-report.txt,trivy-os-report.json,trivy-os-json.err,vulnerability-report.html',
                                     allowEmptyArchive: true
                }
            }
        }

        stage('Deploy & Verify') {
            // CI/CD proof: boot the scanned image on a spare port, hit the
            // health endpoint, the database connection endpoint and the SPA
            // root, and fail the build if any of them is missing. Cleans both
            // containers up afterwards.
            //
            // The application initialises its schema at boot — `await initDb()`
            // is not guarded — so it REFUSES TO START when the database is
            // unreachable. The CI therefore cannot point it at a closed port
            // to prove a "degraded" start: it needs a real database. The
            // throwaway one is a PostgreSQL container on the CI host, on a
            // port of its own, with a database of its own. No UAT or PROD data
            // is touched, and it is removed again at the end of the stage.
            //
            // The image no longer carries a default DB_HOST / DB_USER, and in
            // production mode it refuses to boot without SSO_COOKIE_SECRET —
            // so the verify container gets throwaway values for both.
            steps {
                sh '''
                    set -eux

                    # ----- the throwaway database ---------------------------------------
                    # --replace: a container left behind by a FAILED build would
                    # still own port 55432, and the next build would then fail
                    # with "address already in use". --replace removes the
                    # leftover first, so the stage is repeatable.
                    podman run -d --replace --name hku-verify-db-${JOB_NAME}-${BUILD_NUMBER} \
                        --network host \
                        -e POSTGRES_USER=verify \
                        -e POSTGRES_PASSWORD=verify \
                        -e POSTGRES_DB=engg_intranet_verify \
                        docker.io/library/postgres:14-alpine \
                        postgres -p ${VERIFY_DB_PORT}

                    # pg_isready is called by its absolute path: the postgres
                    # image keeps the server binaries in /usr/local/bin, which
                    # is on the image's PATH but is NOT what `podman exec`
                    # resolves a bare command name against.
                    for i in $(seq 1 30); do
                        if podman exec hku-verify-db-${JOB_NAME}-${BUILD_NUMBER} \
                             /usr/local/bin/pg_isready -h 127.0.0.1 -p ${VERIFY_DB_PORT} \
                             -U verify -d engg_intranet_verify > /dev/null 2>&1; then
                            break
                        fi
                        sleep 2
                    done
                    podman exec hku-verify-db-${JOB_NAME}-${BUILD_NUMBER} \
                        /usr/local/bin/pg_isready -h 127.0.0.1 -p ${VERIFY_DB_PORT} \
                        -U verify -d engg_intranet_verify \
                        || { echo "BLOCKED: the throwaway database did not start"; \
                             podman logs hku-verify-db-${JOB_NAME}-${BUILD_NUMBER} || true; \
                             exit 1; }

                    # ----- the application under test ------------------------------------
                    podman run -d --replace --name hku-intranet-verify-${JOB_NAME}-${BUILD_NUMBER} \
                        --network host \
                        -e HOST=127.0.0.1 \
                        -e PORT=${VERIFY_PORT} \
                        -e SSO_COOKIE_SECRET=ci-throwaway-secret-not-used-anywhere \
                        -e DB_HOST=127.0.0.1 \
                        -e DB_PORT=${VERIFY_DB_PORT} \
                        -e DB_USER=verify \
                        -e DB_PASSWORD=verify \
                        -e DB_NAME=engg_intranet_verify \
                        ${FULL_IMAGE}

                    # Wait for the API to finish initDb() and start listening.
                    for i in $(seq 1 30); do
                        if curl -fsS "http://127.0.0.1:${VERIFY_PORT}/health" > /dev/null 2>&1; then
                            break
                        fi
                        sleep 2
                    done

                    curl -fsS "http://127.0.0.1:${VERIFY_PORT}/health" | grep -q '"status":"ok"' \
                        || { echo "BLOCKED: /health did not return status ok"; \
                             podman logs hku-intranet-verify-${JOB_NAME}-${BUILD_NUMBER} || true; \
                             exit 1; }

                    curl -fsS "http://127.0.0.1:${VERIFY_PORT}/" | grep -q '<div id="root">' \
                        || { echo "BLOCKED: SPA index missing root div"; \
                             podman logs hku-intranet-verify-${JOB_NAME}-${BUILD_NUMBER} || true; \
                             exit 1; }

                    # The application's own readiness answer: which database it
                    # is on, and whether that database answers. This is the
                    # same endpoint the deployment gate uses on the real
                    # sites, so the CI proves the one thing the sites check.
                    #
                    # /health/ready, not /api/db/connection: the latter is an
                    # ADMIN page now and answers 401 to an anonymous probe.
                    # /health/ready is anonymous and answers 503 (not 401)
                    # when the database is unreachable, so the failure can be
                    # read instead of guessed — hence curl without -f.
                    READY=$(curl -sS "http://127.0.0.1:${VERIFY_PORT}/health/ready")
                    echo "${READY}"
                    echo "${READY}" | grep -q '"db":"ok"' \
                        || { echo "BLOCKED: the application did not reach its database"; \
                             podman logs hku-intranet-verify-${JOB_NAME}-${BUILD_NUMBER} || true; \
                             exit 1; }
                    echo "${READY}" | grep -q '"database":"engg_intranet_verify"' \
                        || { echo "BLOCKED: the application is on the wrong database"; \
                             podman logs hku-intranet-verify-${JOB_NAME}-${BUILD_NUMBER} || true; \
                             exit 1; }

                    echo "Webpage verified: /health ok + SPA root div + database reachable on 127.0.0.1:${VERIFY_PORT}"
                '''
            }
            post {
                always {
                    sh '''
                        # --ignore matters: `podman rm -f` aborts the whole
                        # operation — silently, with rc 0 — when ONE of the
                        # names does not exist. Without --ignore the leftover
                        # container keeps port 55432 and the next build fails.
                        podman rm -f --ignore hku-intranet-verify-${JOB_NAME}-${BUILD_NUMBER} \
                                           hku-verify-db-${JOB_NAME}-${BUILD_NUMBER} || true
                    '''
                }
            }
        }

        stage('Deploy DEV (Database & Application)') {
            // The three chips of the design picture, in one stage:
            //
            //   Pull Image   the role pulls the scanned tag from the registry
            //   Deploy       the role installs and restarts the systemd unit
            //   Deploy Database & Application
            //                the application creates its OWN database on the
            //                PostgreSQL server, and the readiness check proves
            //                which database it is actually connected to
            //
            // DEV is 192.168.147.110 - the same host the CI runs on, and the
            // host that carries the DEV database. That database is the
            // disposable one: it is the ONLY database a build can reach, so
            // a compromised build cannot touch UAT or production data.
            steps {
                sh '''
                    set -eux

                    # ------------------------------------------------------------------
                    # The DEV host is deployed by THIS job only, so nothing else
                    # can be deploying it at the same time. The lock is kept
                    # anyway: it costs nothing, and it makes a second deployer
                    # - a future job, or a second instance of this one - wait
                    # rather than fail.
                    #
                    # The lock is a file under JENKINS_HOME: the jobs run in
                    # the same controller container, on the same volume, so a
                    # file lock is a real lock here. There is no `lock` step on
                    # this controller - the workflow-support plugin installed
                    # here carries no LockStep - so flock(1) does the job.
                    # flock is released when this shell exits, including when
                    # it exits because a step failed.
                    # ------------------------------------------------------------------
                    mkdir -p /var/jenkins_home/locks
                    exec 9>/var/jenkins_home/locks/intranet-dev-deploy.lock
                    if ! flock -w 1200 9; then
                        echo "BLOCKED: another build has been deploying DEV for 20 minutes."
                        exit 1
                    fi
                    echo "DEV deploy lock: held"

                    # The Jenkins container's HOME is /home/server, not
                    # JENKINS_HOME, so the "~/.ssh/id_rhai108_rsa" in
                    # ansible.cfg would not resolve. The key is named here.
                    export ANSIBLE_PRIVATE_KEY_FILE=${ANSIBLE_KEY}

                    cd ${WORKSPACE}/ansible
                    ansible-playbook -i inventory.ini deploy.yml \
                        -e intranet_target=intranet_dev \
                        -e intranet_image=${FULL_IMAGE}

                    # Checked from HERE, not from the site: that proves the
                    # network path and the firewall, not only that the
                    # container is alive on its own host.
                    curl -fsS "http://${DEV_HOST}:${DEV_PORT}/health"
                    echo ""
                    # The application reports which database it is connected to
                    # and whether that database answers. That is what proves
                    # DEV is a separate data set and not a second view of UAT.
                    #
                    # /health/ready is the anonymous readiness endpoint;
                    # /api/db/connection is an ADMIN page now and answers 401
                    # to an anonymous probe. curl without -f so a degraded
                    # answer (503) can still be read.
                    READY=$(curl -sS "http://${DEV_HOST}:${DEV_PORT}/health/ready")
                    echo "${READY}"
                    # The pattern is built by concatenation, not with backslash
                    # escapes: Groovy eats the backslash in a triple-quoted
                    # block, and dash then strips the quotes, so grep would be
                    # handed database:engg_intranet_dev, which never matches
                    # the quoted key in the JSON.
                    echo "${READY}" | grep -q '"database":"'"${DEV_DB}"'"' \
                        || { echo "BLOCKED: DEV is serving the wrong database, expected ${DEV_DB}"; exit 1; }
                    echo "${READY}" | grep -q '"db":"ok"' \
                        || { echo "BLOCKED: DEV cannot reach its database ${DEV_DB}"; exit 1; }

                    echo "DEV deployed: http://${DEV_HOST}:${DEV_PORT}/  (database ${DEV_DB})"
                '''
            }
        }
        stage('Record the tested source') {
            // The last stage of this job. It writes down WHAT was built and
            // deployed to DEV, so the UAT job can tell whether the tree it
            // is about to build is the tree DEV already tested.
            //
            // The record is a file under JENKINS_HOME, in the jenkins_data
            // volume, so it survives a container recreate. Both jobs run in
            // the same container, which is what makes a file a working
            // carrier between them.
            //
            // It is written AFTER the DEV health and database checks pass, so
            // a record can only ever describe a source that actually reached
            // DEV.
            //
            // The file is APPENDED to, never rewritten: it is a history, so
            // that a branch which was built several times can still be
            // recognised even after it has moved on.
            steps {
                script {
                    def createdAt = sh(
                        script: "TZ=Asia/Hong_Kong date --iso-8601=seconds",
                        returnStdout: true).trim()
                }
                sh '''
                    set -eux
                    mkdir -p ${PROMOTION_DIR}
                    # The newline escape in the format string is DOUBLED on
                    # purpose. A Groovy triple-quoted string processes escape
                    # sequences, so a single one would become a REAL newline
                    # here and the format string would be split across two
                    # lines. The shell has to see the two characters that
                    # make the escape, not the newline it stands for.
                    printf '%s %s %s\\n' "${TARGET_BRANCH}" "${APP_HASH}" "${BUILD_NUMBER}" >> ${PROMOTION_DIR}/dev-source.env
                    echo "--- what DEV has built ---"
                    cat ${PROMOTION_DIR}/dev-source.env
                '''
            }
        }


    }

    post {
        always {
            sh '''
                # FULL_IMAGE / SCAN_IMAGE are empty when the 'Resolve Version'
                # stage never ran, so guard every use of them.
                if [ -z "${FULL_IMAGE}" ] || [ -z "${SCAN_IMAGE}" ]; then
                    echo "Image references unresolved — skipping image cleanup"
                    exit 0
                fi

                # Remove the sidecar containers this build started. They all
                # run with --rm, but a FAILED run can leave one behind (a
                # Trivy scan-target container is the usual one), and
                # a container holding an image makes `podman rmi` refuse:
                #     image used by <id>: image is in use by a container
                #
                # --ignore is REQUIRED here: `podman rm -f` gives up on the
                # WHOLE operation — silently, with rc 0 — when one of the
                # names does not exist. Most of these names do not exist in
                # any given build, so without --ignore this block removes
                # nothing at all.
                podman rm -f --ignore hku-audit-${JOB_NAME}-${BUILD_NUMBER} \
                             hku-audit-fs-${JOB_NAME}-${BUILD_NUMBER} \
                             hku-audit-fs-srv-${JOB_NAME}-${BUILD_NUMBER} \
                             hku-trivy-config-${JOB_NAME}-${BUILD_NUMBER} \
                             hku-trivy-${JOB_NAME}-${BUILD_NUMBER} \
                             hku-trivy-fs-${JOB_NAME}-${BUILD_NUMBER} \
                             hku-trivy-fs-json-${JOB_NAME}-${BUILD_NUMBER} \
                             hku-trivy-os-${JOB_NAME}-${BUILD_NUMBER} \
                             hku-trivy-os-high-${JOB_NAME}-${BUILD_NUMBER} \
                             hku-trivy-os-json-${JOB_NAME}-${BUILD_NUMBER} \
                             hku-intranet-verify-${JOB_NAME}-${BUILD_NUMBER} \
                             hku-verify-db-${JOB_NAME}-${BUILD_NUMBER} 2>/dev/null || true

                # Force-clear any other container still holding the scan-only
                # image. ${SCAN_IMAGE} is never used by the production
                # container, so removing its holders is always safe.
                for c in $(podman ps -aq --filter ancestor=${SCAN_IMAGE} 2>/dev/null); do
                    podman rm -f --ignore "$c" || true
                done

                # Deliberately NOT --force: if the production container is
                # running from ${FULL_IMAGE}, rmi correctly refuses and the
                # image stays. That is the safe outcome.
                podman rmi ${FULL_IMAGE} || true
                podman rmi ${SCAN_IMAGE} || true
            '''
        }
        success {
            // A `post` block only accepts STEPS, so the Groovy below lives
            // inside a `script` block.
            script {
                emailext (
                    subject: "✅ DEV build #${BUILD_NUMBER} PASSED - ${env.FULL_IMAGE} is live on DEV",
                    body: """<h2>HKU ENGG Intranet - CI/CD - DEV build #${BUILD_NUMBER} PASSED</h2>
                        <p>Image: <code>${env.FULL_IMAGE}</code></p>
                        <p>Branch: <code>${env.APP_BRANCH}</code> @ <code>${env.APP_COMMIT}</code></p>
                        <p>Source fingerprint: <code>${env.APP_HASH}</code></p>
                        <p><b>DEV</b>: <a href=\"http://${DEV_HOST}:${DEV_PORT}/\">http://${DEV_HOST}:${DEV_PORT}/</a> (database <code>${DEV_DB}</code>)</p>
                        <p>Nothing was deployed to UAT and nothing was deployed to production. The
                           promotion record was not touched - only the UAT job writes it.</p>
                        <p>Console: <a href=\"${env.BUILD_URL}console\">build console</a><br>
                           Build: <a href=\"${env.BUILD_URL}\">#${BUILD_NUMBER}</a></p>
                    """,
                    mimeType: 'text/html',
                    to: 'tim.wong@systex.com.hk'
                )
            }
        }
        failure {
            script {
                emailext (
                    subject: "❌ DEV build #${BUILD_NUMBER} FAILED",
                    body: """<h2>HKU ENGG Intranet - CI/CD - DEV build #${BUILD_NUMBER} FAILED</h2>
                        <p>Image: <code>${env.FULL_IMAGE ?: 'unresolved'}</code></p>
                        <p>Check the console for the failing stage.</p>
                        <p>Console: <a href=\"${env.BUILD_URL}console\">build console</a><br>
                           Build: <a href=\"${env.BUILD_URL}\">#${BUILD_NUMBER}</a></p>
                    """,
                    mimeType: 'text/html',
                    attachLog: true,
                    to: 'tim.wong@systex.com.hk'
                )
            }
        }
    }
}
