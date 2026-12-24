# Installation and operations

Use [systemd on bare metal or a VM](#bare-metal-or-vm-with-systemd) to
update the web app without stopping recordings. Use [Docker](#docker) for
one image with all dependencies bundled. Run only one installation per
database and recordings directory.

## Before recording

RecTronic has no login. Anyone with access can control recordings, use
saved cookies and delete files. Restrict the listener to trusted clients.
Systemd defaults bind all interfaces on port 8787; the Docker example binds
host loopback only. Set up LAN routing, a reverse proxy or Tailscale on the
host as needed.

Both installations use the same internal paths.

| Path | Contents |
| --- | --- |
| `/var/lib/rec-live-tronic` | SQLite database, WAL files and uploaded cookies |
| `/srv/rec-live-tronic/recordings` | Captures, MP4s, cut previews and per-recording logs |
| `/run/rec-live-tronic/api.sock` | Private control socket, overridden in the Docker example |

Budget space for the TS capture, a full MP4 and any cuts. The UI's free
space projection counts active captures only; remuxes, previews and Trash
take extra space. Keep the same paths when restoring data because SQLite
stores absolute paths.

### Verify either installation

```sh
base=http://127.0.0.1:8787
curl -fsS "$base/health"
curl -fsS "$base/recordings?status=recording"
```

Open the web app at the same address and schedule a short test on a live
YouTube stream. Confirm `.ts` grows, stop early and test playback and
seeking after conversion. `/health` checks SQLite, directory access and the
Streamlink executable, not whether a stream sends bytes or FFmpeg can
convert it.

If a recording stalls, check `<id>.log` beside the TS for Streamlink
errors. Reconnects append to the file and can leave a gap or duplicate
footage. See the [API](api.md) for schedule and status routes and the
[media guide](media-pipeline.md) for conversion failures and recovery.

### Before an update

Check for active or upcoming recordings, ongoing conversions and cut
previews. Back up the database, cookies, recordings and configuration together,
and keep the previous packages or image. Migrations run forward only. The
app rejects a database with an applied migration missing from its build, so
rolling back across a schema change needs a compatible backup. Copy newer
media elsewhere before restoring an older backup.

For a consistent SQLite snapshot, run the
[SQLite CLI backup command](https://www.sqlite.org/cli.html) as a user with
database access. Set `state` to the host state directory. This backs up the
database only.

```sh
state=/var/lib/rec-live-tronic
umask 077
sqlite3 "$state/rec-live-tronic.sqlite" ".backup 'rec-live-$(date +%Y%m%d-%H%M%S).sqlite'"
```

## Bare metal or VM with systemd

The release targets Debian 13 on x86-64. Only the build machine needs
Docker and Buildx. The target runs Node.js 24, Streamlink, FFmpeg and
FFprobe directly.

### 1. Build and transfer the release

Run from the repository root with your SSH destination.

```sh
scripts/build-release.sh
target=operator@recorder
ssh "$target" 'mkdir -p rec-live-release'
scp release/rec-live-tronic-{deps,web,reconciler}.tar.gz "$target:rec-live-release/"
```

The [release build](../Dockerfile.build) runs tests and builds three
archives. `deps` has runtime dependencies and native SQLite. `web` has the
installer, migrations, API and Vue client. `reconciler` has the service and
timer.

### 2. Prepare the target

Run the remaining commands on the target with `sudo`. These steps assume
a fresh systemd host with `/opt` and `/usr/local/bin` free. If Node or Streamlink is
already installed, check its path and version before linking.

```sh
sudo apt-get update
sudo apt-get install -y ca-certificates curl dbus-user-session ffmpeg python3-venv sqlite3 xz-utils
cd ~/rec-live-release
```

Service units require Node 24 at `/usr/local/bin/node`. Download and verify
the Linux x64 tarball from the
[Node 24 distribution](https://nodejs.org/dist/latest-v24.x/).

```sh
(
  set -eu
  url=https://nodejs.org/dist/latest-v24.x
  curl -fsSLO "$url/SHASUMS256.txt"
  archive=$(awk '/ node-v24\.[0-9]+\.[0-9]+-linux-x64\.tar\.xz$/ {print $2}' SHASUMS256.txt)
  test -n "$archive"
  curl -fsSLO "$url/$archive"
  grep -F " $archive" SHASUMS256.txt | sha256sum -c -
  sudo tar -xJf "$archive" -C /opt
  sudo ln -s "/opt/${archive%.tar.xz}/bin/node" /usr/local/bin/node
)
```

Install Streamlink in a Python virtual environment matching the
[Docker image](../Dockerfile) version. Debian's
[FFmpeg package](https://packages.debian.org/trixie/ffmpeg) provides
`ffmpeg` and `ffprobe`.

```sh
sudo python3 -m venv /opt/streamlink
sudo /opt/streamlink/bin/pip install 'streamlink==8.6.3'
sudo ln -s /opt/streamlink/bin/streamlink /usr/local/bin/streamlink
/usr/local/bin/node --version
/usr/local/bin/streamlink --version
/usr/bin/ffmpeg -version
/usr/bin/ffprobe -version
```

### 3. Install and check the services

Run beside all three archives. The first install starts the listener right
away, so check host network access first.

```sh
tar -xzf rec-live-tronic-web.tar.gz --strip-components=1 web/install-root.sh
sudo ./install-root.sh
systemctl status rec-live-tronic-api.service rec-live-tronic-reconciler.timer
systemctl list-timers rec-live-tronic-reconciler.timer
```

The installer creates the `rec-live-tronic` user and directories, enables
the user manager at boot, migrates SQLite and verifies the listeners and
reconciler. Optional `--media-user USER` adds an existing account to
`rec-media`, which can write to the state and recordings directories. Add
trusted operators only.

The API runs continuously. A timer triggers the one-shot reconciler every
10 seconds. Each capture runs in its own systemd user unit named
`rec-<id suffix>.service`. Inspect logs and active captures on the host:

```sh
sudo journalctl -u rec-live-tronic-api.service -u rec-live-tronic-reconciler.service -n 100
uid=$(id -u rec-live-tronic)
sudo -u rec-live-tronic env XDG_RUNTIME_DIR="/run/user/$uid" \
  DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" \
  systemctl --user list-units 'rec-*.service'
```

### Configuration and redeployment

Edit `/etc/rec-live-tronic/rec-live-tronic.env` with `KEY=value` lines
matching [the environment template](../.env.example). Restart the API after
changes; the reconciler reloads the file on its next timer run. The systemd
timer controls cadence here. Changing storage paths also requires updating
unit filesystem permissions and database paths.

To update, rebuild, copy the archives and extract the new installer as
above, then select the changed packages.

| Command | Effect |
| --- | --- |
| `sudo ./install-root.sh --web` | Replace the UI and API, run migrations and restart the API. Active Streamlink units keep running. |
| `sudo ./install-root.sh --reconciler` | Replace the reconciler and reload the units. The next tick runs the new code. |
| `sudo ./install-root.sh --deps --web --reconciler` | Replace all three packages, including updated dependencies. |

The installer keeps the existing environment file and replaces packages in
place. To roll back a compatible release, reinstall its saved archives with
the same flags, then check health and the timer.

## Docker

Run on Linux from the repository root. The image bundles the API, web
client, reconciler, Streamlink, FFmpeg and FFprobe. The host needs only
Docker and writable storage.

```sh
docker build -t rec-live-tronic:local .
mkdir -p .local/state .local/recordings
docker run -d --name rec-live-tronic --init --restart unless-stopped \
  --stop-timeout 60 --user "$(id -u):$(id -g)" \
  -p 127.0.0.1:8787:8787 \
  -e REC_LIVE_PRIVATE_SOCKET=/tmp/rec-live-tronic/api.sock \
  -v "$PWD/.local/state:/var/lib/rec-live-tronic" \
  -v "$PWD/.local/recordings:/srv/rec-live-tronic/recordings" \
  rec-live-tronic:local
```

The [container options](https://docs.docker.com/reference/cli/docker/container/run/)
run as your user, put the private socket in a writable directory and allow
60 seconds for shutdown. Reuse the same host directories on every launch.
For backups above, set `state="$PWD/.local/state"`. Streamlink logs live
under `.local/recordings`, and app logs are in
`docker logs --tail 100 rec-live-tronic`.

Pass overrides from [the environment template](../.env.example) with `-e`
before the image name. `REC_LIVE_RECONCILE_INTERVAL_SECONDS` sets the wait
between passes. Both installations accept
`REC_LIVE_STALL_RETRY_WINDOW_SECONDS` for early exits.

### Update the image

Replacing this container stops active captures because the API and recorder
share one process manager. After restart, the reconciler relaunches
interrupted recordings still inside their windows. Update between
recordings to avoid a reconnect.
[Issue #1](https://github.com/irae/rec-live-tronic/issues/1) tracks
separate web and recorder deployments.

From the same directory, tag the running image for rollback and build the
new image while the container runs. Wait for the build to finish and an
idle window before stopping it.

```sh
docker image tag rec-live-tronic:local rec-live-tronic:previous
docker build -t rec-live-tronic:local .
```

```sh
docker stop rec-live-tronic
docker rm rec-live-tronic
```

Repeat the `docker run` command above with the same mounts and overrides,
then [verify the installation](#verify-either-installation). To roll back,
recreate the container with `rec-live-tronic:previous` and compatible state.
