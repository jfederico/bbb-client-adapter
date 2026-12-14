# bbb-client-adapter

Phase 1 gateway for the [BigBlueButton client contract](../bbb-client-contract).
It implements the contract **in front of an unmodified BigBlueButton server**, so a
separate client can speak the contract without any change to BBB core. It is the
enforcement point that the Phase 2 `loco` changes otherwise bake into the server.

See `~/xdev/ROADMAP.md` (Phase 1) and the contract's `transport/` for the protocol.

## Status — Milestone 1: thin end-to-end proxy

A transparent reverse proxy to the stock server:

- **HTTP** — the join / session-token flow (`/bigbluebutton/api/...`), the heartbeat
  (`/bigbluebutton/rtt-check`) and everything else pass through unchanged.
- **WebSocket** — `/graphql` is terminated as `graphql-transport-ws` and relayed to the
  upstream `/graphql`, both directions. Frames are forwarded verbatim; bodies are never
  read or logged (so session tokens in `connection_init` stay out of the logs).

To make a contract client reach the gateway rather than the server directly, the adapter
rewrites the GraphQL URLs the API advertises (`graphqlWebsocketUrl`, `graphqlApiUrl`) to its
own origin, and forwards the client's bbb-web session cookie on the WS upgrade.

**Validated:** the contract conformance suite passes **19/19 through the adapter** (HTTP join
flow, session cookies, `graphql-transport-ws`, pre-join rule and mutations all transit the
gateway — confirmed by its WS connection log).

This milestone proves a client can reach the real meeting through the adapter. The
contract enforcement layers are added next, inside the WS gateway, without changing the
transport:

- pre-join rule (allow operations by root field, not by html5 operation name)
- mutation parsing + rejection of out-of-contract / multi-mutation documents
- client selection at join (`allowedClientUrls`)
- server-owned client settings and feature switches (e.g. polls/quizzes/transcription)
- "not responding" grading from settings

## Run

```sh
npm install
npm run build
UPSTREAM_ORIGIN=https://10.127.24.105 node dist/server.js
# dev: npm run dev
```

Config (env, see `.env.example`):

| Var | Default | Meaning |
| --- | --- | --- |
| `UPSTREAM_ORIGIN` | `https://127.0.0.1` | origin of the unmodified BBB server |
| `UPSTREAM_INSECURE_TLS` | `true` | accept the dev server's self-signed cert |
| `ADAPTER_PORT` | `3100` | port the adapter listens on (plain HTTP/WS) |
| `LOG_FRAMES` | `false` | log WS frame sizes/direction (never bodies) |

## Check

```sh
curl -s http://localhost:3100/_adapter/health
curl -s http://localhost:3100/bigbluebutton/api        # BBB API XML, returnCode SUCCESS
npm run smoke:ws                                        # graphql-transport-ws handshake relay
```

Run the full contract through the adapter (secret stays in `~/.bbb-conformance.env`):

```sh
cd ../bbb-client-contract/conformance
BBB_URL=http://localhost:3100/bigbluebutton/ npm test
```
