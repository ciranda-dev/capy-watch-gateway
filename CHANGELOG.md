# Changelog

## Unreleased

- Rings for phones: with `push.voip` (`{ "topic": "<the phone app's bundle id>.voip" }`), a phone registers its PushKit
  token and its ring topics at `POST /v1/push/voip` (and deletes it with `DELETE`), kept apart in `voip.json`, and a
  push for one of those topics reaches it as an APNs VoIP push (`apns-push-type: voip`, priority 10, 30 s to live,
  body `{ "aps": {}, "topic", "payload" }`) signed with the same key, so a call rings with the app closed. A watch and
  a phone on the same topic each get their own push, side by side. A topic rings at most once per 10 s, so a call
  forwarded twice rings once; a ring that reached nobody leaves the next copy free to ring. Without `push.voip` the routes answer 404, and a topic that doesn't end in `.voip` is
  refused at start.
- A push that fails (not a gone token) is printed by its reason, Apple's or the connection's, so a wrong topic or
  environment shows in the log. At a stop, each registry is written even when the other can't be. A registry file that is no JSON is refused by its name, without quoting it.

## 0.1.2

- @ciranda/dht-relay 0.5.2 and @ciranda/dht-relay-http 0.2.1: a noise reply for a handshake that no longer waits for
  one no longer ends the process (any client of the relay could send one).
- The relay counts its 8 sessions per address with the rate limits' key, so an IPv6 client gets 8 per /64, not 8 per
  address. With `trustProxy`, a client's address is the last `X-Forwarded-For` entry however long the header is,
  where a header over 512 characters used to count as the proxy's own address, and an entry with a port
  (`1.2.3.4:port`, `[v6]:port`) counts as its address.
- `createGateway()` no longer returns `relay`: the relay must only see requests whose `X-Forwarded-For` the gateway
  wrote.

## 0.1.1

- Rate limit windows, the push forwarder's per-second cap included, measure time with a monotonic clock, so a change
  of the system time does not move them. An injected `clock` now also has `monotonic()`.

## 0.1.0

- Its own package, `@ciranda/capy-watch-gateway`, out of capy-watch's `gateway/` folder with the same code:
  `capy-watch-gateway <config.json>` and `createGateway(config)`.
- The relay: the HyperDHT over plain HTTP at `/v1/relay` (`@ciranda/dht-relay-http` on `@ciranda/dht-relay`), for
  clients without custody, with size limits per route and rate limits per address.
- Push, off unless `push.enabled`: watches register their APNs token and push topics at `/v1/push/register`, and
  blind peers' `forward-push` requests (`blind-push-gateway`) go straight to APNs with an ES256 provider token, with
  no Firebase.
- Keeps only its HyperDHT seed and, with push on, the token registry (0600, 30 days without renewal). Logs no request,
  body, token or address.
