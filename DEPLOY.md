# Deploying the gateway

For the maintainer. Nothing here has been run against a real server or Apple: the tests use a local
HTTP/2 server in place of APNs and hyperdht's testnet in place of the DHT. Every step below is yours to
run.

The gateway does two things: the HyperDHT relayed over HTTP for the watches (always on), and push
(`push.enabled`). Without push it needs none of the Apple items below.

## What you create first

1. **An APNs authentication key** (Apple Developer, Certificates, Identifiers & Profiles, Keys, "+", tick
   Apple Push Notifications service). Download the `AuthKey_<KEYID>.p8` once (Apple never shows it
   again). Note its **Key ID** (10 characters) and your **Team ID** (10 characters, Membership details).
   One key serves every app of the team, sandbox and production.
2. **The watch app's bundle id** with the Push Notifications capability: `dev.ciranda.capy.watchkitapp`
   (capy-watch's `app/project.yml`). It is the `apns-topic` of every push.
3. **A host name** for the gateway with a TLS certificate (Caddy gets one itself; with nginx, certbot).
4. **A blind peer for the watch**, to forward watch pushes here (see "Blind peers" below).

Never commit the `.p8` (the repo's `.gitignore` ignores `*.p8`) and never paste it anywhere: the gateway
reads it from a path, keeps it in memory as a key object and only ever uses it to sign its provider
token.

## Files on the server

| path                                         | owner, mode                   | what                                                                |
| -------------------------------------------- | ----------------------------- | ------------------------------------------------------------------- |
| `/opt/capy-watch-gateway/`                   | root, 0755                    | this repository, then `npm ci --omit=dev --ignore-scripts`          |
| `/etc/capy-watch-gateway/config.json`        | root:capy-watch-gateway, 0640 | the config below                                                    |
| `/etc/capy-watch-gateway/AuthKey_<KEYID>.p8` | root:capy-watch-gateway, 0640 | the APNs key                                                        |
| `/var/lib/capy-watch-gateway/`               | capy-watch-gateway, 0700      | storage: made by the gateway (0700)                                 |

`npm ci` installs every dependency from the npm registry, as the committed lockfile pins them.

What the gateway keeps in its storage directory, and nothing else:

- `push-gateway.seed` (0600): the seed of its HyperDHT key pair, made on first start. With push on, it
  is the key blind peers are given: losing it means a new key, and every blind peer must be given the new
  one.
- `registry.json` (0600, push only): each registered watch's APNs token and the push topics it listens
  to, with the time of its last registration. An entry not renewed for 30 days is deleted; a token Apple
  says is gone is deleted at once. No address, no name, nothing else. It is written within a second of a
  change and at a clean stop.
- `voip.json` (0600, with `push.voip` only): the same for each phone's PushKit token and its ring topics.

The relay keeps nothing on disk: its sessions are in memory. Do not back the storage directory up (the
registry is the watches' tokens). To erase everything: stop the service and
`rm -rf /var/lib/capy-watch-gateway`.

## The config

```json
{
  "listen": { "host": "127.0.0.1", "port": 8443 },
  "trustProxy": true,
  "storage": "/var/lib/capy-watch-gateway",
  "dht": { "port": 49737 },
  "push": {
    "enabled": true,
    "apns": {
      "keyPath": "/etc/capy-watch-gateway/AuthKey_ABCDE12345.p8",
      "keyId": "ABCDE12345",
      "teamId": "FGHIJ67890",
      "topic": "dev.ciranda.capy.watchkitapp",
      "environment": "production"
    },
    "alert": { "title": "Capy", "body": "Something new" },
    "voip": { "topic": "dev.ciranda.capy.voip" }
  }
}
```

- `listen`: where the HTTP server listens (defaults `127.0.0.1` and `8443`). Keep it on 127.0.0.1: only
  the proxy talks to it.
- `trustProxy`: take the client's address from the last `X-Forwarded-For` entry (the proxy below writes
  it). The relay counts its 8 sessions per address (an IPv6 one by its /64) and the push routes their
  rate limit by it. Only with a
  proxy in front, else every client could pick its address.
- `storage`: required, an absolute path.
- `dht`: optional `port` (a fixed UDP port to open in the firewall, so the relay and the push receiver
  reach the DHT, and blind peers reach the receiver, without hole punching), `host`, and `bootstrap`
  (only for a private test DHT). The DHT node always runs, so the server needs outbound UDP.
- `push.enabled`: absent or false, there is no registry, no receiver and no `/v1/push/` route (`404`).
- `push.apns`: `keyPath`, `keyId` and `teamId` as in "What you create first"; `topic` is the bundle id.
  `environment` is `production` (the default) for TestFlight and App Store builds, `sandbox` for builds
  run from Xcode (their tokens only work on the sandbox host). One gateway serves one environment.
- `push.alert`: the text shown if the watch's Notification Service Extension can't run; the extension
  replaces it with what it reads.
- `push.voip`: optional, `topic` is the phone app's bundle id and `.voip`. It turns on `/v1/push/voip`, so a
  phone's call rings through PushKit with the app closed. The same `.p8` signs it: a token key works for
  every topic of its team, so the key must be the phone app's team's, with no VoIP certificate.

The push receiver listens on the DHT key in `push-gateway.seed` for blind peers' `forward-push`
requests. The gateway joins no swarm topic and replicates no core.

## systemd

`/etc/systemd/system/capy-watch-gateway.service`:

```ini
[Unit]
Description=capy-watch gateway
After=network-online.target
Wants=network-online.target

[Service]
User=capy-watch-gateway
Group=capy-watch-gateway
WorkingDirectory=/opt/capy-watch-gateway
ExecStart=/usr/bin/node /opt/capy-watch-gateway/bin.js /etc/capy-watch-gateway/config.json
Restart=on-failure
RestartSec=5
StateDirectory=capy-watch-gateway
StateDirectoryMode=0700
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
ReadWritePaths=/var/lib/capy-watch-gateway
ReadOnlyPaths=/etc/capy-watch-gateway
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
RestrictNamespaces=true
LockPersonality=true
SystemCallArchitectures=native
CapabilityBoundingSet=
UMask=0077

[Install]
WantedBy=multi-user.target
```

```sh
useradd --system --home /var/lib/capy-watch-gateway --shell /usr/sbin/nologin capy-watch-gateway
systemctl daemon-reload && systemctl enable --now capy-watch-gateway
journalctl -u capy-watch-gateway   # at start: the address, and with push on "push gateway key: <hex>"
```

The service prints only those lines, on an unexpected error the error's name, and for a push that fails its
reason (`internal error: apns voip BadDeviceToken`: a wrong topic or environment; `timeout`, `connect`). It never prints
a request, a body, a token or an address.

## The reverse proxy

TLS ends here. Turn the access log off: the gateway keeps no log, so neither should the proxy. Let
long-polls run 25 s (35 s of read timeout). Write the client's address into `X-Forwarded-For`,
replacing whatever the client sent. Add no CORS header.

Bodies differ by path. `/v1/push/` takes at most 16 KiB. **`/v1/relay` takes up to 4 MiB** (the relay's
limit for one request), so raise the limit for that path only. The gateway answers `413 too-big` over
its own limits on the push routes; the relay's are its own.

### nginx

```nginx
server {
    listen 443 ssl;
    listen [::]:443 ssl;
    http2 on;
    server_name watch-gateway.example.org;

    ssl_certificate     /etc/letsencrypt/live/watch-gateway.example.org/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/watch-gateway.example.org/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;

    access_log off;
    error_log /var/log/nginx/watch-gateway.error.log crit;

    add_header Strict-Transport-Security "max-age=31536000" always;

    location /v1/push/ {
        client_max_body_size 32k;
        proxy_pass http://127.0.0.1:8443;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_read_timeout 35s;
        proxy_send_timeout 35s;
    }

    # the DHT relayed over HTTP: long-polls of 25 s, bodies up to 4 MiB
    location = /v1/relay {
        client_max_body_size 5m;
        proxy_pass http://127.0.0.1:8443;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_read_timeout 35s;
        proxy_send_timeout 35s;
    }

    location / {
        return 404;
    }
}
```

### Caddy

Caddy writes no access log unless a `log` directive asks for one.

```caddy
watch-gateway.example.org {
    header Strict-Transport-Security "max-age=31536000"

    handle /v1/push/* {
        request_body {
            max_size 32KB
        }
        reverse_proxy 127.0.0.1:8443 {
            header_up X-Forwarded-For {remote_host}
            transport http {
                read_timeout 35s
            }
        }
    }
    handle /v1/relay {
        request_body {
            max_size 5MB
        }
        reverse_proxy 127.0.0.1:8443 {
            header_up X-Forwarded-For {remote_host}
            transport http {
                read_timeout 35s
            }
        }
    }
    handle {
        respond 404
    }
}
```

## Blind peers

Only push needs one. A blind peer forwards pushes to the gateways in its `--push-gateway-key` list, but
each push to **one** of them (blind-peer's `gatewayPool` picks one gateway per request and fails over),
not to all. The phones' blind peer (`capy.pushPeers`) forwards to the Firebase gateway; adding this
gateway's key there would send some phone pushes here and some watch pushes there. And capy-worker sends
a watch's push only through a blind peer named for watches that also keeps the rooms (its
`WATCH-PUSH.md` section 6, `Mirror#setWatchPushKeys`: the watch keys are taken only if they are also in
the room list).

So: one more blind peer, **the watch blind peer**.

1. Start the gateway once and note its push gateway key (the journal's `push gateway key: <hex>`).
2. Run the watch blind peer on an always-on machine (it can be the same VPS as the team's, in a process
   and storage of its own), with the CLI the team's blind peer runs:

   ```sh
   npm i blind-peer-cli@1.15.1
   npx blind-peer --storage /var/lib/blind-peer-watch --max-storage 60000 \
     --push-gateway-key <the gateway's push gateway key>
   ```

   It logs `"msg":"Listening"` with its `publicKey` (z32): the watch blind peer's key. Keep its storage
   directory: the key comes from it. Don't give it any other `--push-gateway-key`.

3. In Capy, add that key to `capy.blindPeers` (so every member's device registers its rooms there), and
   name it as the blind peer for watch pushes (the list main sends capy-worker as `watch` in the
   `blind-peers` message). Never add it to `capy.pushPeers`.

Any caller on the DHT can send `forward-push` (NOTES.md): what it can do is make the watches registered
for a topic it knows get a push the watch can't open without the push key, at most 200 a second to Apple
in all.

## Updating

Stop the service, replace `/opt/capy-watch-gateway`, `npm ci --omit=dev --ignore-scripts`, start it.
Open relay sessions end (the watch opens a new one); the registry and the seed stay.
