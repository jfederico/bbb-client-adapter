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

This milestone proves a client can reach the real meeting through the adapter.

## Enforcement (in the WS gateway)

Contract rules are applied to client operation frames before they reach the server,
without changing the transport. The parser fails open: anything unparseable or
unexpected is forwarded verbatim, so legitimate traffic is never broken.

**Implemented — jfederico/bigbluebutton#6 (request-side):**

- A mutation operation may carry only one top-level field. An operation with two
  mutations is rejected and nothing is forwarded, so neither runs. On a stock server the
  first mutation would run; through the adapter it is refused — verified against the
  contract's `issue-6-mutation-parsing` proposal test (fails stock-direct, passes through
  the adapter), with conformance still 19/19.

**Next — needs request+response rewriting (rest of #6, then the other proposals):**

- convert inline literal arguments to variables so the stock server accepts them, and
  honour `operationName` when a document holds several operations (both exercised by
  tests whose message text is an inline literal)
- map aliased mutation results back under their alias
- pre-join rule by root field (#5), client selection at join (#7), server-owned client
  settings and feature switches (#15/#21/#22, e.g. polls/quizzes/transcription), and
  "not responding" grading (#8)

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
