# The DEV site

One folder, one virtual machine. Copy this folder to the DEV VM, run
`sudo bash install.sh` on it, and the host is ready for the pipeline to
deploy the application into it.

    HOST      192.168.147.110
    USER      dev
    PORT      8096
    DATABASE  engg_intranet_dev   (role engg_dev) on 127.0.0.1 — this host's own PostgreSQL
    ENV FILE  /home/dev/hku-intranet/env.list   (mode 0600)

## What is in this folder

    site.conf            what this environment is. install.sh reads it.
    install.sh           the one-shot host installer. Run it as root.
    env.list.template    the environment file template. The secrets go here.
    pg-init.d/           the database's first-boot script.
    pipeline_ssh.pub     the pipeline's public key, so Ansible can drive
                         this host.

## Install

    sudo bash install.sh

It creates the site user, enables linger, creates the directories, installs
the SSH key, opens the port, writes the environment file, and starts this
host's own PostgreSQL container with its own database and its own role.

It is idempotent — run it again and it changes only what it has to.

## After the install

The application is NOT installed by this script. The pipeline installs it, from
the image it built, scanned and pushed. The deploy step for this site is:

    ansible-playbook -i inventory.ini deploy.yml \
        -e intranet_target=intranet_dev \
        -e intranet_image=<registry>/hku-intranet:<tag>

Check the database:

    podman exec hku-postgres-dev /usr/local/bin/psql \
        --username engg_dev --dbname engg_intranet_dev -c '\l'

## The secrets

    /home/dev/hku-intranet/env.list   the application's environment file — the database
                      password, the Entra client secret, the cookie secret
    /home/dev/hku-intranet/db.env    the database's own bootstrap — the superuser password

Both are mode 0600 and both stay on this host. Neither is ever copied from
another site, and neither ever travels through Jenkins.

The password for the application database role is generated on the first run
and written to BOTH files, so the two always agree. To choose it yourself:

    sudo DB_PASSWORD='...' SSO_COOKIE_SECRET='...' bash install.sh
