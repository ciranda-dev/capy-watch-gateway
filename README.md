# capy-watch-gateway

The relay a watch with no UDP reaches Capy through. Capy on an Apple Watch
([capy-watch](https://github.com/ciranda-dev/capy-watch)) runs in Bare, but watchOS gives an app no UDP, so the watch
can't join the HyperDHT by itself. This server joins it for the watch and does these things, and only these:

1. **Relay**: the HyperDHT over plain HTTP (`@ciranda/dht-relay-http` on `@ciranda/dht-relay`), at
   `/v1/relay`. The watch reaches the swarm through it. The relay is always on.
2. **Push**: the watch's push, straight from Apple, with no Firebase and no Google. The watch registers
   its APNs token and its push topics (the hex discovery keys of its push keys) with
   `POST /v1/push/register`. The server receives `forward-push` requests from blind peers
   (`blind-push-gateway`, on its own HyperDHT key) and sends each one through APNs to the watches
   registered for its topic. Push is off unless the config turns it on.
3. **Rings**, with push on and `push.voip`: a phone registers its PushKit token and the topics it may be rung on with
   `POST /v1/push/voip`, and a push for one of them reaches it as a VoIP push, so a call rings with the app
   closed. iOS then has the app show the call through CallKit.


## What it sees and what it can't

- It **can't read** anything. It never holds a room's encryption key, an identity key or a message text. The watch
  keeps its keys and runs Noise end to end through the relay, so the relay forwards ciphertext. A push it forwards is
  sealed with a key only the watch has.
- It **sees** the public keys and topics the watch asks the DHT for, and the watch's address while a request is open.
  With push on, it keeps each watch's APNs token and the push topics it listens to, and with `push.voip` each phone's
  PushKit token and its ring topics, nothing else, and deletes an entry not renewed for 30 days.
- It **keeps** only its HyperDHT seed and, with push on, the token registries, all 0600 in its storage folder. Relay
  sessions live in memory.
- It **logs** no request, no body, no token and no address, and runs no analytics. TLS ends at the reverse proxy in
  front of it.

Custody is the client's choice: the relay's default takes the client's secret key, and capy-watch always connects
without custody, but the gateway can't force that on another client ([`NOTES.md`](NOTES.md)).

## Install

`@ciranda/capy-watch-gateway` on npm, 0.1.2 (`npm view @ciranda/capy-watch-gateway version`), on
`@ciranda/dht-relay` 0.5.2 and `@ciranda/dht-relay-http` 0.2.1. It needs Node.js 24 or later.

```sh
npm install -g @ciranda/capy-watch-gateway
```

To run your company's whole Capy network, watch gateway included, use [capy-kit](#with-capy-kit) instead: one
`install.sh` for a server with systemd, or Docker Compose.

## Try it

A gateway with push off, on your own machine, on the public HyperDHT:

```sh
echo "{ \"storage\": \"$HOME/.capy-watch-gateway\" }" > watch-gateway.json
capy-watch-gateway watch-gateway.json
```

It prints `listening on 127.0.0.1:8443`. In another terminal, open a relay session the way a watch does:

```sh
curl -s -X POST http://127.0.0.1:8443/v1/relay | wc -c
```

The answer is the session's 32 random bytes. A watch then sends frames with `POST` and long-polls with `GET`, with
`Authorization: Bearer <hex>` ([`PROTOCOL.md`](PROTOCOL.md)). Ctrl-C stops the gateway; its key stays in
`~/.capy-watch-gateway`.

## Running it

In production it sits behind an HTTPS reverse proxy (Caddy or nginx). Watches need HTTPS, their requests wait up to 25
seconds and carry up to 4 MB, so the proxy needs a read timeout over 25 seconds and a body limit of 5 MB on
`/v1/relay`.

```sh
git clone https://github.com/ciranda-dev/capy-watch-gateway /opt/capy-watch-gateway
cd /opt/capy-watch-gateway && npm ci --omit=dev --ignore-scripts
node bin.js /etc/capy-watch-gateway/config.json
```

`npm ci` installs every dependency from the npm registry, as the committed lockfile pins them. Installed as a package,
the command is `capy-watch-gateway <config.json>`. It prints the address it listens on and, with push on, the push
gateway key (blind peers are started with it), and nothing about any request, ever.

- [`DEPLOY.md`](DEPLOY.md): a full config, the systemd unit, nginx and Caddy, the APNs key and the blind peer for
  watch pushes.
- [`PROTOCOL.md`](PROTOCOL.md): the HTTP routes and what the watch receives, exactly.
- [`NOTES.md`](NOTES.md): what the dependencies' public APIs do not offer.
- `lib/limits.js`: every limit in one place.

### Config

One JSON file:

| key                 | meaning                                                                                  |
| ------------------- | ---------------------------------------------------------------------------------------- |
| `storage`           | required, an absolute path: the seed, the registry; made 0700                            |
| `listen.host`       | default `127.0.0.1`                                                                      |
| `listen.port`       | default `8443`                                                                           |
| `trustProxy`        | take the client's address from the last `X-Forwarded-For` entry (only behind a proxy)    |
| `dht.port`          | a fixed UDP port for the HyperDHT node                                                   |
| `dht.host`          | the host the HyperDHT node binds                                                         |
| `dht.bootstrap`     | bootstrap nodes (a private test DHT only)                                                |
| `push.enabled`      | turns the registry, the receiver and APNs on                                             |
| `push.apns`         | `keyPath` (the `.p8`), `keyId`, `teamId`, `topic` (the bundle id), `environment`         |
| `push.alert`        | `{ title, body }`: shown only if the Notification Service Extension can't run            |
| `push.voip`         | `{ topic }`: the phone app's VoIP topic (its bundle id and `.voip`), same key; rings     |

`environment` is `production` (the default) or `sandbox`.

From code, `createGateway(config, { onError })` from `index.js` does the same as `bin.js`: `await gateway.listen()`,
`gateway.pushGatewayKey`, `await gateway.close()`.

## With capy-kit

[capy-kit](https://github.com/ciranda-dev/capy-kit) runs a company's own Capy network pieces on its server, and this
gateway is one of them: it depends on this package, never on a copy. `capy-kit run watch-gateway` (`install.sh` with
`-- watch-gateway`, or the Compose profile `watch`) writes the config itself: its own storage folder, port 8443,
`trustProxy`, the company's DHT bootstrap nodes when it has its own DHT, and push off, since a watch push goes through
APNs with the key of the watch app's own Apple developer team. The company serves it over HTTPS with its reverse proxy
and adds the address in Capy, **Admin > Network > Watch gateway**.

## How it is put together

- `index.js`: `createGateway(config)` makes one HyperDHT node for the process, the relay, and with push
  on the registry, APNs and the receiver, then the HTTP server. The node's key pair comes from
  `storage/push-gateway.seed`, so the push gateway key survives a restart.
- `lib/http.js`: plain `node:http` behind the proxy. JSON only (`415` otherwise), size limits per route,
  no CORS header, `OPTIONS` refused, errors that never quote the request, per-address rate limits in
  memory. It hands every request to `/v1/relay` to the relay with `X-Forwarded-For` set to the rate limits'
  key for its client.
- `lib/registry.js`, `lib/push-routes.js`: the APNs tokens and the topics each listens to, in memory and
  in one JSON file, mode 0600, written atomically.
- `lib/push.js`: `blind-push-gateway` takes a pluggable sender, so the server runs it as it is and plugs
  in `PushForwarder`, which looks up the watches registered for the push's topic and sends each through
  APNs. Nothing of a push is kept.
- `lib/apns.js`: HTTP/2 to Apple with an ES256 provider token signed by the team's `.p8`, read once from
  the configured path and never logged.
- `lib/ratelimit.js`, `lib/clock.js`: fixed windows per address (an IPv6 address by its /64), and an
  injected clock so tests never sleep.

## Tests

```sh
npm ci      # Node 24; the committed lockfile fixes what installs
npm test    # every test, offline and in-process (hyperdht's testnet, a local stand-in for APNs)
npm run lint
```

`test/all.js` runs five files with `brittle`:

- `test/ratelimit.js`: how addresses are counted, the windows, eviction.
- `test/apns.js`: against a local HTTP/2 server standing in for APNs (the real one needs the
  maintainer's key and is never called): headers and body, the JWT verified with the test key's public
  half, reuse for 40 minutes and refresh on `ExpiredProviderToken`, which of Apple's answers delete a
  token, the 4 KB cap, a timeout, the key and config checks.
- `test/registry.js`: replace, normalize, the limits, the 30-day expiry, the file (0600, atomic, read
  back, expired and broken entries dropped), the HTTP routes.
- `test/push.js`: on hyperdht's testnet, an RPC client doing what blind-peer does calls `forward-push`;
  the stand-in for APNs gets the push for the registered watch and what it got opens; a topic nobody
  listens to sends nothing; a gone token is deleted; the forwarder's checks and rate cap.
- `test/gateway.js`: the whole gateway from its config: a registration, a relayed node without custody
  reaching a server on the testnet through `/v1/relay`, the key and registry kept across a restart,
  files 0600, a clean stop; relay sessions counted per client as the rate limits count them, and a
  noise reply nobody waits for leaving the gateway running. Windows has no POSIX modes, so there the
  modes aren't checked: the storage folder's ACL is what keeps the seed and the registry to the
  gateway's account.

## License

[AGPL-3.0-only](LICENSE). The Capy and Myna names and logos are Ciranda's ([TRADEMARKS.md](TRADEMARKS.md)): a fork must
use its own. Contributions are accepted under the [CLA](CLA.md).

---

Built by [Ciranda](https://ciranda.dev) · [LinkedIn](https://www.linkedin.com/company/cirandalabs) · [X](https://x.com/cirandalabs) · [Bluesky](https://bsky.app/profile/cirandalabs.bsky.social) · [YouTube](https://www.youtube.com/@cirandalabs) · [GitHub](https://github.com/ciranda-dev)
