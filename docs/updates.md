# Updates

**Bundled sign-in** uses [server maintenance](bundled-operations.md) to
update IAM and sign-in together. Admin › Settings shows the installed
version. Skip the standalone updater setup and repair steps below.

Each release publishes the production image `ghcr.io/meldgrove/iam` under its
version, its series and `latest` (see [releases](releases.md)). After CI passes, development
images get a version such as `0.3.1-main.3`.
Release candidates use `-rc.N`.

The `updater` service in `compose.yaml` checks for new versions once an hour, shows them
to superadmins in the app, and installs them through a request in its volume `updater`
that the server carries out: the server pulls the image, runs the migrations, and
replaces web and worker. It is
[Meldgrove Updater](https://github.com/meldgrove/updater), the same for every Meldgrove
app. Until it is [switched on](#switch-it-on), it only checks.

## Automatic updates

The [guided installation](deployment.md#guided-installation) already configures the updater.
Use its check and repair commands to diagnose an existing Linux installation.

A superadmin selects one mode for the installation in **Updates**.

- **Stable** (default) installs final releases in the current series
  after the configured delay (`UPDATE_COOLDOWN`, normally three days).
- **Unstable** installs the newest eligible release candidate or final
  release. Candidates may include experimental features.
- **main** follows the latest verified build of the current main commit
  for development. It may contain untested changes.
- **Manual only** keeps checking. Each installation needs a click in the app.

Unstable and main skip the delay and install at the next successful check,
normally within an hour. All automatic modes respect `UPDATE_WINDOW` and
`TZ`. Updates that need operator action wait for review. A one-time install
does not change the mode. Changing modes never installs an older version.

Compose defaults to [Meldgrove Updater 0.3.1](https://github.com/meldgrove/updater/releases/tag/v0.3.1).
On an existing Linux installation, check the backup and pin the running
image before leaving a moving tag. Update the Compose files and any
`UPDATER_VERSION` override. Unstable and main require a host that pins
the verified image digest. If the host lacks that support, refresh the
[host setup](https://github.com/meldgrove/updater#debian-and-similar-systems)
on active installations. A saved Preview setting becomes Stable. Disable
external hooks that track development tags.

A release that operators must act on starts a new series (0.1 → 0.2; from 1.0.0,
1 → 2). Stable shows it as needing upgrade steps and never installs it on its own:
take the steps from its release notes, then install it from the update button
("Install anyway…"; [deployment.md](deployment.md#upgrades)).

On [Coolify](coolify.md#automatic-updates), choose Stable or Manual only.
The deploy hook follows the image tag in `IAM_VERSION`. Moving to a new
series requires changing that tag.

## The update button

Only superadmins see an update icon in the top bar. A click checks for updates.
An available update shows a dot; the button then shows its changes, when it installs
automatically, and **Install now**. While it installs, the button shows the progress;
Meldgrove IAM restarts, and the page reloads once the installation has finished (once
every service is healthy). When an installation fails, the server
goes back to the version before, and the button says why. Admin › Settings › Updates
shows the installed version, the update mode, and when updates install automatically.

The app reaches the updater at `UPDATER_URL` ([configuration.md](configuration.md));
`compose.yaml` sets it. With `UPDATER_TOKEN` set, the app sends it with each request,
and the updater refuses requests without it ([below](#protect-the-update-service)).
Read-only mode (`READ_ONLY=1`) does not hold back updates of
the app itself; it only leaves connected apps unchanged.

## When an update installs

Stable waits three days by default. This gives time to replace a faulty
release before it reaches the deployment. `UPDATE_COOLDOWN` changes the time: `0`
installs within the hour, `7d` waits a week. Security fixes wait as well; install them
at once with the update button.

The server replaces web and worker while it deploys. `UPDATE_WINDOW`, such
as `02:00-05:00` in the time zone `TZ` (default UTC), keeps automatic installs out of
working hours; the update button installs at any time. A version whose installation
failed does not install again automatically; a newer one does.

| Variable (`compose.yaml`) | Meaning |
| --- | --- |
| `UPDATE_COOLDOWN` | How long a stable release is out before it installs: `3d` (default), `12h`, `30m`, seconds. |
| `UPDATE_WINDOW`, `TZ` | Automatic installs only between two times of day. |
| `UPDATE_REGISTRY_USERNAME`, `UPDATE_REGISTRY_PASSWORD` | Only for an image in a private registry. |

## Switch it on

Set up [backups](#backups) first. Then, as root in `/srv/iam`
([deployment.md](deployment.md#setup)):

```sh
docker compose up -d --pull always
docker compose run --rm -T --pull always updater host-setup > updater-setup.sh
sh updater-setup.sh
```

The first command starts the image that `IAM_VERSION` points to, which the updater
takes as installed. The second writes the setup script from the updater's image; read
it before you run it. The script installs a systemd unit that waits for the updater's
requests. For each installation it writes the exact version into `IAM_VERSION` in
`.env` (`0.1` becomes `0.1.3`, for example), pulls the image, and runs
`docker compose up --wait`, migrations first. When the app does not become healthy, it
restores `.env` and starts the version before.
`journalctl -u meldgrove-updater-iam` shows each installation.

It installs images, not files: when a release changes `compose.yaml`, its upgrade
steps say to run `git pull` in `/srv/iam`. 0.3 also starts with the Django
`compose.yaml`, so the updater can install it before that
([Upgrade from the Django version](deployment.md#upgrade-from-the-django-version)).

**Servers set up before the update button** (updater 0.1) keep following the tag in
`IAM_VERSION`, and the app says that the host setup needs a refresh. As root
in `/srv/iam`, run `git pull`, set `IAM_VERSION` in `.env` to the release that brings
the update button (or a newer one), then:

```sh
docker compose up -d --pull always
docker compose run --rm -T --pull always updater host-setup > updater-setup.sh && sh updater-setup.sh
```

`git pull` brings the newest release's `compose.yaml` from `stable`.
`docker compose up -d --pull always` starts that release of the app and
the configured updater. The last command replaces the host setup.

## Protect the update service

The updater’s API installs versions and sets the update mode. Without a token, it
takes these requests from anything on the app's Docker network. With `UPDATER_TOKEN`
in `.env`, `compose.yaml` gives the same value to the app and to the updater
(`API_TOKEN`): the app sends it with each request, and the updater refuses requests
without it. New servers set it in [Setup](deployment.md#setup), step 3.

For servers set up before `UPDATER_TOKEN` existed, it is recommended, not required:
without it, everything works as before. Until it is done, Admin › Settings › Updates
warns that the update service takes requests without a token (with updater 0.2.4 or
later, which reports it). Do it once IAM runs the release whose notes name this step,
or a newer one: an older version sends no token, so its update button would get no
answer from the updater. As root in `/srv/iam`:

```sh
git pull
# in .env: UPDATER_TOKEN=<the output of: openssl rand -hex 32>
docker compose pull updater
docker compose up -d
```

`git pull` brings the `compose.yaml` that passes the token to the app and to the
updater. `docker compose pull updater` makes sure the updater is one that checks it
(0.2.1 or later). `docker compose up -d` restarts the services whose settings changed.
On Coolify, see [Protect the update service](coolify.md#protect-the-update-service).

## Backups

An automatic update runs without anyone present, so nobody takes a backup right
before it. Before switching updates on:

- Schedule encrypted, off-host backups of the PostgreSQL database, at least
  nightly. With `compose.postgres.yaml`, run `pg_dump` from the `postgres`
  container on a timer, for example:
  `docker compose exec -T postgres pg_dump -U iam -Fc iam > iam.dump`.
- Keep `ENCRYPTION_KEY` with the backups' keys: without it, the connection
  secrets in a restored database cannot be read.
- Test a restore.

Releases can include migrations, so going back to an older release can need the
backup from before the update.

## Switch it off

For in-app installs without automation, choose **Manual only**. To disable
installation from the app altogether, remove the host watcher.

As root in `/srv/iam`, run `sh updater-setup.sh remove`.

The updater keeps checking, and the update button keeps showing new versions, with
"Automatic updates are off on this server".
