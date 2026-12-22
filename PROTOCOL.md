# capy-watch-gateway protocol

What the watch app sends to the gateway and gets back, and what a blind peer sends it. Everything here
is checked by the tests in `test/`; every number is in `lib/limits.js`.

## Common rules

- HTTPS only (TLS ends at the reverse proxy, `DEPLOY.md`). Paths start with `/v1/`.
- Request bodies are JSON objects with `Content-Type: application/json`; anything else is
  `415 json-only`. An empty body counts as `{}`. Keys are lowercase hex (64 characters).
- Responses are JSON with `Cache-Control: no-store`. There is no CORS: no `Access-Control-*` header is
  ever sent and `OPTIONS` is `405`.
- An error is `{ "error": "<code>" }` with the HTTP status below. The gateway never echoes what was sent
  to it.
- An APNs token goes only in a body, never in a URL.
- Rate limits are per client address (an IPv6 address by its /64), in fixed windows, kept in memory
  only. Over a limit: `429 rate-limited`.
- A request to a `/v1/push/` route must arrive whole within **15 s** of its headers, else
  `408 request-timeout` and the connection is closed. A body over its limit is `413 too-big` and the
  connection is closed.

| status | codes                                                      |
| -----: | ---------------------------------------------------------- |
|    400 | `bad-json`, `bad-request`, `bad-token`, `bad-topics`       |
|    404 | `not-found`                                                |
|    405 | `method-not-allowed`                                       |
|    408 | `request-timeout`                                          |
|    413 | `too-big`                                                  |
|    415 | `json-only`                                                |
|    429 | `rate-limited`                                             |
|    500 | `internal` (the error's name only goes to the process's own stderr) |
|    503 | `registry-full`                                            |

## Relay

`/v1/relay` is the HyperDHT relayed over HTTP: `@ciranda/dht-relay-http`'s server handing each session
to `@ciranda/dht-relay`. Every request goes to that one path, and the gateway passes it on with only
`X-Forwarded-For` set to its client's rate limit key, so the rules above (JSON bodies, the 15 s limit, the error table, the rate limits) do not apply to it.
Its protocol is the package's README ("Protocol"); in short:

- A session is 32 random bytes, sent as `Authorization: Bearer <hex>`, never in the URL.
- `POST` without a session opens one and answers its 32 bytes. `POST` with a session sends frames.
  `GET` returns the frames waiting, or holds the request for up to 25 s. `DELETE` closes the session.
- A request body is at most 4 MiB, a session that falls 8 MiB behind is closed, one idle for 60 s is
  closed, and an address (an IPv6 one by its /64) has at most 8 sessions open. Any status but `200` ends the stream.
- The watch must use `@ciranda/dht-relay` with `custodial: false`, so its secret key never leaves
  it. It can connect to peers, not accept connections. The relay sees the public keys and topics the
  watch asks for and the watch's address; it never sees plaintext.

## Push

The watch gets an APNs push for each new message in the rooms it listens to, straight from Apple. The
path: the sender's capy-worker asks a blind peer for a push (`blindPeering.sendNotification`, sealed with
the watch's push key), the blind peer makes blind-push's encrypted proof and calls `forward-push` on
this gateway's HyperDHT key, and the gateway sends it to every watch registered for the push's topic.

### Topics

A topic is the lowercase hex of `discoveryKey(pushKey)` (64 characters), where `pushKey` is capy-worker's
`push.js` `pushKey(roomEncryptionKey, identity, kind)` for the watch's own identity: one person's in one
room for one kind. The watch computes its topics itself from its rooms (capy-watch's `lib/push.js`
`topics()`). The gateway never sees a push key.

### Endpoints

`POST /v1/push/register`: body `{ "token": "<APNs device token, hex>", "topics": ["<64 hex>", ...] }`,
at most 16 KiB.

```json
200 { "topics": 12, "expiresAt": 1765000000000 }
```

Replaces every topic the token listened to (send them all each time). An empty list keeps nothing and
answers `{ "topics": 0, "expiresAt": null }`, the same as a delete. A token is 32 to 100 bytes, case is
ignored; at most 128 topics (duplicates count once). A registration not renewed within 30 days is
deleted: the watch registers again at every launch, whenever its token changes and whenever its rooms
change. A topic keeps its 8 most recent watches (the oldest makes room). Errors:
`400 bad-token`, `400 bad-topics`, `503 registry-full` (10,000 tokens or 200,000 token and topic pairs).

`DELETE /v1/push/register`: body `{ "token": "<hex>" }`, at most 4 KiB.

```json
200 { "deleted": true }
```

`deleted` is `false` when the token was not registered or is not a valid token. Called when the watch is
unlinked or turns pushes off. A token Apple answers as gone (`410`: `Unregistered`, `ExpiredToken`) is
deleted by the gateway.

`POST /v1/push/voip` and `DELETE /v1/push/voip`: the same bodies, answers, limits and errors, for a
phone's PushKit (VoIP) token and the topics it may be rung on (capy-worker's 'ring' topics). They are kept
apart from the watches' tokens, in `voip.json`. Without `push.voip` in the config both answer `404`, which
a phone reads as a gateway with no VoIP.

All four routes share one limit: 30 calls an hour per address. Any other method on these paths is `405`.

### `forward-push` (from a blind peer)

Not HTTP: `blind-push-gateway` listens on the gateway's HyperDHT key (`push gateway key`, printed once
at start; its seed is `push-gateway.seed` in the storage directory) and answers `forward-push` from blind
peers started with `--push-gateway-key <that key>`. The message must carry a 64-hex topic, a base64
payload and a thread id of at most 64 characters; anything else is dropped. A topic nobody registered
for sends nothing; one with both kinds sends each its own push, the VoIP ones first. At most 200 pushes a second go to Apple, all topics together; the rest are dropped.
Nothing is queued or retried, and nothing of a push is kept or logged.

### What the watch receives

An APNs alert push (`apns-push-type: alert`, `apns-priority: 10`, `apns-topic` = the watch app's bundle
id, `apns-expiration` = now + 24 h, `apns-collapse-id` = lowercase hex of BLAKE2b-128 of the `payload`
string's UTF-8 bytes, so the same push forwarded twice collapses and two messages never do):

```json
{
  "aps": {
    "alert": { "title": "Capy", "body": "Something new" },
    "mutable-content": 1,
    "category": "room_message",
    "thread-id": "<base64 of the push's discovery key>",
    "sound": "default"
  },
  "payload": "<base64 of blind-push's PushPayload>"
}
```

The Notification Service Extension opens `payload` with the push key and replaces the alert with what it
read (capy-watch's `lib/push.js` `open()`). The alert above, from `push.alert` in the config, is
only what shows if the extension can't run. The whole JSON is at most 4,096 bytes (Apple's limit;
blind-push keeps its sealed part under 1,466 bytes). A request Apple doesn't answer within 10 s is given
up.

### What a phone registered for VoIP receives

A PushKit push (`apns-push-type: voip`, `apns-priority: 10`, `apns-topic` = `push.voip.topic`, the phone
app's bundle id and `.voip`, `apns-expiration` = now + 30 s since a ring is late after that, the same
`apns-collapse-id`), signed with the same key:

```json
{ "aps": {}, "topic": "<the push's 64-hex topic>", "payload": "<base64 of blind-push's PushPayload>" }
```

A topic rings at most once per 10 s (capy-worker's own gap), so the same call forwarded by two blind peers
rings once; a watch on that topic still gets each alert. iOS shows nothing for it: the app must report every one to CallKit at once (Apple stops delivering VoIP
pushes to an app that doesn't), naming the call from `topic`. So only call starts may ever reach a topic a
phone registers here.
