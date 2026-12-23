# Threadlines on a server

Run Threadlines on a machine that is always on: a VPS, a home server, or a
spare computer. Your coding agents keep working when your laptop is closed,
and your phone or any browser connects to them from anywhere.

## Quick start

```bash
docker run -d --name threadlines --restart unless-stopped \
  -p 3773:3773 \
  -v threadlines-home:/home/threadlines \
  -v /path/to/your/repos:/workspace \
  ghcr.io/threadlines/threadlines:latest
```

Then:

```bash
docker logs threadlines
```

The log prints a one-time link. Open it in a browser to unlock the web app.
From there, Settings -> Devices mints QR codes for pairing your phone.

That is the whole install.

## What the pieces mean

- `--restart unless-stopped` makes Docker bring Threadlines back after a
  crash or a server reboot. Nothing to babysit.
- `threadlines-home` is a named volume holding everything that must survive:
  your threads, settings, device pairings, and the Claude/Codex sign-ins.
  Containers are disposable; this volume is not.
- `/workspace` is where your repositories live. Mount the folder that holds
  them and add projects from `/workspace/...` inside the app.
- Port `3773` serves both the web app and the phone connection.

If clients will reach the server at a known address, tell startup links about
it with `-e THREADLINES_ADVERTISED_HOST=your-server.example.com` so the URL
in `docker logs` is directly clickable.

## Signing in to the agents

The Claude Code and Codex CLIs ship inside the image. Sign in once from the
web app (Settings -> Providers); the credentials land in the home volume and
survive container updates. No browser is needed on the server: Claude's
sign-in shows an address to open on any device and takes back the code the
page gives you. You can also pass a token from `claude setup-token` as
`-e CLAUDE_CODE_OAUTH_TOKEN=...`; Threadlines itself never saves one.

## Updating

```bash
docker pull ghcr.io/threadlines/threadlines:latest
docker rm -f threadlines
# re-run the same docker run command
```

Your data lives in the volume, so this is safe. Pin a version tag
(for example `ghcr.io/threadlines/threadlines:0.8.0`) if you prefer
updates on your own schedule.

## Shrinking the database

Threadlines keeps your threads in one database file on the home volume. It may
hold screenshots and other pictures from old chats, which newer versions keep in
files. Databases first made by version 0.14.0 or newer give freed space back by
themselves. Older ones keep it until you compact them once.

In the app, open Fleet, choose your server, and press **Review** under Storage.
If the page lists the Threadlines database, press **Shrink**. You can keep
working while it moves the pictures to files. For an older database, the page
then shows one command. Run it on the Docker host, not in Threadlines. It stops
the container, gives the space back and starts the container again.

You can also do that last part by hand, for example after deleting many threads:

```bash
docker stop threadlines
docker run --rm --volumes-from threadlines \
  "$(docker inspect --format '{{.Image}}' threadlines)" compact-db
docker start threadlines
```

- The second command does the work in a temporary container that uses the same
  volume. `docker exec` can't do it, because the container stops with its
  server.
- `docker inspect` picks the image your container already runs, so the version
  stays the same.
- You can't reach Threadlines and agents can't work while the container is
  stopped. A 15 GB database takes a few minutes.
- If the command fails or you interrupt it, your threads and pictures are safe.
  Start the container again and try later.

This shows about how much space you would get back and how much free space
compacting needs. It changes nothing, so you can run it while Threadlines is
running:

```bash
docker exec threadlines threadlines compact-db --check
```

## Reaching it from outside your network

The safest defaults, in order of effort:

- **Tailscale or a VPN**: install it on the server and your devices, then use
  the server's private address. Nothing is exposed to the internet.
- **A reverse proxy with HTTPS** (Caddy, nginx, Traefik) in front of port
  3773, if you want a public address. Threadlines requires pairing before any
  data is served, but public endpoints deserve TLS.

Avoid exposing port 3773 to the open internet without one of the above.

## docker-compose

```yaml
services:
  threadlines:
    image: ghcr.io/threadlines/threadlines:latest
    container_name: threadlines
    restart: unless-stopped
    ports:
      - "3773:3773"
    volumes:
      - threadlines-home:/home/threadlines
      - /path/to/your/repos:/workspace

volumes:
  threadlines-home:
```
