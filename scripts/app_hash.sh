#!/bin/sh
# app_hash.sh — a fingerprint of the APPLICATION source in this repository.
#
# The three pipeline repositories (pipeline-dev, pipeline-uat, pipeline-prod)
# each carry their own copy of the application, because each of them builds
# its own image. A version is promoted by copying a branch from one
# repository to the next, and that copy is made by a human — so the question
# "is the UAT branch carrying the bytes that were tested in DEV?" needs an
# answer that is mechanical rather than a matter of opinion.
#
# This script is that answer. It hashes the files that DETERMINE THE IMAGE —
# the Containerfile, the lockfiles, the sources and the static assets — and
# nothing else. node_modules, dist/ and the backup directory are not in the
# image, so a change in them is not a change in the artefact and must not
# make two copies look different.
#
# The fingerprint describes the SOURCE, not the checkout, so it is the same
# number on every machine:
#
#   * Line endings are normalised. A checkout on Windows carries CRLF where
#     the controller carries LF, and the two are the same source. Without
#     this, the same tree has two fingerprints and a human comparing two
#     copies on a Windows machine sees a difference that is not there.
#   * Each file's digest is written in ONE fixed format. sha256sum marks a
#     binary-mode read with '*' on some platforms and with two spaces on
#     others, and that marker would change the fingerprint.
#
# The output is one line: the hash.
#
#     sh scripts/app_hash.sh
#
set -eu

cd "$(dirname "$0")/.."

{
    find app/src app/server/src app/public \
        -type d \( -name node_modules -o -name dist -o -name .git \) -prune -o \
        -type f -print

    for f in \
        app/Containerfile \
        app/VERSION \
        app/package.json \
        app/bun.lock \
        app/index.html \
        app/tsconfig.json \
        app/vite.config.ts \
        app/server/package.json \
        app/server/bun.lock \
        app/server/tsconfig.json
    do
        [ -f "$f" ] && printf '%s\n' "$f"
    done
} | LC_ALL=C sort -u | while IFS= read -r f; do
    [ -f "$f" ] || continue
    if LC_ALL=C grep -qI . "$f" 2>/dev/null; then
        # A text file: drop the CR of a CRLF line ending.
        digest=$(sed 's/\r$//' "$f" | sha256sum | cut -d' ' -f1)
    else
        # A binary file, or an empty one: hash the bytes as they are.
        digest=$(sha256sum "$f" | cut -d' ' -f1)
    fi
    printf '%s  %s\n' "$digest" "$f"
done | sha256sum | cut -d' ' -f1
