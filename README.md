# Tower Relay

A small container that runs on your Unraid server, watches it and sends push notifications to the [Tower](https://k-tech.rs/tower/) app. Tower is on [Google Play](https://play.google.com/store/apps/details?id=dev.ktech.tower) and coming soon to the App Store. If you allow it, it also upgrades your Compose Manager stacks. It has no npm dependencies, keeps its state in one JSON file and sends notifications only through the Expo push service.

## What it sends

| Category | When |
| --- | --- |
| Alerts | A new Unraid notification with importance ALERT (disk failures, array errors) |
| Warnings | A new WARNING notification (temperatures, SMART, parity errors) |
| Info | A new NORMAL notification (parity check finished, updates available). Off by default |
| Container stopped | A container goes from running to exited |
| Server unreachable | The Unraid API fails 3 checks in a row, and again when it recovers |

Each device picks its categories in Tower under Settings > Push notifications. Alerts that already exist when the relay starts are not sent.

## Configuration

| Variable | Required | Default | |
| --- | --- | --- | --- |
| `UNRAID_URL` | yes | | Same address you use in Tower, e.g. `http://192.168.1.20`. With SSL enabled use the `https://` address, and add the port if the web UI uses a custom one, e.g. `http://192.168.1.20:3080`. Without `http://` or `https://` the relay uses `http://` |
| `UNRAID_API_KEY` | yes | | An API key with the Viewer role is enough |
| `RELAY_SECRET` | yes | | Any long random string. Tower asks for it as the pairing secret |
| `UNRAID_CERT_FINGERPRINT` | no | | SHA-256 fingerprint of a self-signed certificate. If it is needed, `docker logs tower-relay` prints the value. Compare it with the one your browser shows |
| `STACK_UPGRADES` | no | `false` | Set to `true` to allow stack upgrades from the app, see below |
| `COMPOSE_PROJECTS_DIR` | no | `/boot/config/plugins/compose.manager/projects` | Change it only if you changed the projects folder in Compose Manager |
| `POLL_SECONDS` | no | `30` | How often the server is checked |
| `PORT` | no | `8787` | |
| `DATA_DIR` | no | `/data` | Where `state.json` is kept |

Generate a secret with `openssl rand -hex 24`.

## Install on Unraid

You need Unraid 7.2 or newer.

1. In the Unraid web UI go to Settings > Management Access > API Keys and create a key with the **Viewer** role.
2. Open the Unraid terminal and generate a secret:

   ```sh
   openssl rand -hex 24
   ```

3. Open the **Apps** tab, search for **tower-relay** and click Install. Fill in:

   | Field | Value |
   | --- | --- |
   | Unraid address | The address you open Unraid with, e.g. `http://192.168.1.20`. Add the port if you use a custom one |
   | Unraid API key | The key from step 1 |
   | Pairing secret | The secret from step 2 |

   Leave the rest as it is and click Apply.

4. In Tower open Settings > Tower Relay, enter `http://192.168.1.20:8787` with your server's address and the same secret, connect, and turn notifications on.

To update it, use the update button on the Docker page.

### With docker run

Not in Apps yet, or you prefer the terminal? Do this instead of step 3:

```sh
docker run -d --name tower-relay --restart unless-stopped \
  -p 8787:8787 \
  -v /mnt/user/appdata/tower-relay:/data \
  -e UNRAID_URL=http://192.168.1.20 \
  -e UNRAID_API_KEY=your-viewer-key \
  -e RELAY_SECRET=your-secret \
  ghcr.io/bkopanja/tower-relay:latest
```

To update it, run these and then the same `docker run` command again. Your paired devices are kept in the data folder.

```sh
docker pull ghcr.io/bkopanja/tower-relay:latest
docker rm -f tower-relay
```

### Build it yourself

```sh
docker build -t tower-relay https://github.com/bkopanja/tower-relay.git
```

## Stack upgrades (optional)

Tower can upgrade stacks made with the Compose Manager plugin: it pulls the images and runs `up -d --build` with the same compose, override and env files as the plugin, then removes images that are no longer used. A stopped stack is upgraded too and stays stopped. If a download fails, nothing is recreated.

The relay also compares the images of your stacks with their registry every 6 hours and after each upgrade. Unraid does not refresh its own update status for compose containers, so Tower uses the relay's answer for stacks.

This needs the Docker socket. **Anyone who controls a container with the Docker socket controls the whole server.** The relay only accepts the ID of an existing Compose Manager stack, but turn this on only if you are fine with that, use a long secret and keep port 8787 on your LAN or VPN.

If you installed from Apps, edit the container on the Docker page and use **Add another Path, Port, Variable, Label or Device** three times:

| Type | Container side | Value |
| --- | --- | --- |
| Variable | Key `STACK_UPGRADES` | `true` |
| Path | `/var/run/docker.sock` | `/var/run/docker.sock` |
| Path, read only | `/boot/config/plugins/compose.manager` | `/boot/config/plugins/compose.manager` |

With `docker run`, add these lines before the image name:

```sh
  -e STACK_UPGRADES=true \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v /boot/config/plugins/compose.manager:/boot/config/plugins/compose.manager:ro \
```

If a stack keeps its compose or env file somewhere else, or builds its own image, map that folder too, under the same path on both sides, for example `-v /mnt/user/appdata/mystack:/mnt/user/appdata/mystack:ro`. Tower tells you which folder is missing.

Private registries: also map `/root/.docker/config.json:/root/.docker/config.json:ro`.

Do not run the relay itself in a Compose Manager stack if you want to upgrade that stack from Tower. The relay refuses, because it would stop itself halfway.

## Check it

```sh
docker logs tower-relay
curl http://192.168.1.20:8787/health
curl -H "Authorization: Bearer your-secret" http://192.168.1.20:8787/status
```

## HTTP API (used by the app)

All routes except `/health` need `Authorization: Bearer <RELAY_SECRET>`.

- `GET /health` - liveness
- `GET /status` - server name, last check, API reachability, device count
- `PUT /devices` - `{ token, name, platform, prefs, serverId }` registers or updates a device. `serverId` is the app's own ID for this server and is returned in each push
- `DELETE /devices` - `{ token }`
- `GET /stacks` - Compose Manager stacks and the last upgrade of each. `updates` lists the containers with a newer image
- `POST /stacks/upgrade` - `{ id }` starts an upgrade and returns at once. One runs at a time
- `POST /test` - `{ token }` sends a test notification

The relay is meant for your LAN or VPN. Do not expose port 8787 to the internet.

## Help

Questions: [k-tech.rs/#contact](https://k-tech.rs/#contact). Remove keys, secrets and public addresses from logs before you share them.

## License

MIT. Unraid® is a registered trademark of Lime Technology, Inc. Tower Relay is not affiliated with, endorsed by, or sponsored by Lime Technology.
