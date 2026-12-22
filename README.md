# bbb-client-adapter

Phase 1 gateway for the [BigBlueButton client contract](../bbb-client-contract).
It implements the contract **in front of an unmodified BigBlueButton server**, so a
separate client can speak the contract without any change to BBB core. It is the
enforcement point that the Phase 2 `loco` changes otherwise bake into the server.


## Installation

### Requirements

- **A BigBlueButton 4.0 server, already installed and working** (stock release, for example
  from `bbb-install.sh`), on Ubuntu 24.04 (noble). The package adds to BigBlueButton's own nginx
  site and relies on what it defines (`$real_scheme`, the `client_settings_cache` zone,
  `/bigbluebutton/connection/checkGraphqlAuthorization` and
  `/etc/bigbluebutton/nginx/include_default.nginx`), so install BigBlueButton first.
- **Package dependencies:** `nodejs (>= 22)` and `nginx`. BigBlueButton 4.0 already installs
  Node.js from NodeSource (24.x) and nginx, so apt adds nothing on a BigBlueButton server. On a
  plain Ubuntu 24.04 install, `nodejs` from Ubuntu is 18.x and the install fails; add NodeSource
  first.
- **Recommended:** `bbb-client-meet`, the client the adapter serves (a `Suggests`, so apt does
  not install it unless you name it).
- **Ports:** nothing new to open. The adapter listens on 3100 and the internal nginx server on
  127.0.0.1:3101; clients reach both through 443. Keep 3100 closed in the firewall (the
  `bbb-install.sh` firewall already does).

For a server built from the fork's loco branch, the adapter is optional: the server implements
the contract itself, and Meet works with `bbb-client-meet` alone.

### From the apt repository

Add the package repository and install:

```bash
# Add the signing key and repository
sudo install -d -m 0755 /etc/apt/keyrings
curl -fsSL https://jfederico.github.io/bbb-apt/key.asc \
  | sudo tee /etc/apt/keyrings/bbb-apt.asc > /dev/null

echo "deb [signed-by=/etc/apt/keyrings/bbb-apt.asc] https://jfederico.github.io/bbb-apt noble-40-clients main" \
  | sudo tee /etc/apt/sources.list.d/bbb-apt.list

# Install the adapter and Meet
sudo apt-get update
sudo apt-get install bbb-client-adapter bbb-client-meet

# Configure bbb-web and nginx for them (restarts BigBlueButton: run it with no meetings going)
sudo bash /usr/share/bbb-client-adapter/scripts/setup.sh
```

Then check it:

```bash
systemctl is-active bbb-client-adapter                                     # active
curl -s -o /dev/null -w '%{http_code}\n' https://<hostname>/meet/          # 200
```

A join link with `&client=meet` added (checksum computed over the parameters including it) now
opens Meet; the same link without it opens html5.

The package installs:

| Path | What |
| --- | --- |
| `/usr/share/bbb-client-adapter/` | Application (dist/ and node_modules/) |
| `/etc/bigbluebutton/bbb-client-adapter.env` | Configuration (conffile) |
| `/lib/systemd/system/bbb-client-adapter.service` | systemd unit (runs as `bigbluebutton-adapter`) |
| `/etc/bigbluebutton/nginx/adapter.nginx` | Routes `/bigbluebutton/api/join` and `/create` on the BBB site to the adapter (conffile) |
| `/etc/nginx/conf.d/bbb-adapter-internal.conf` | Local-only nginx server on `127.0.0.1:3101` that the adapter uses to reach BBB's backends (conffile) |
| `/usr/share/doc/bbb-client-adapter/profiles/` | Stock and loco profile examples |

After installation:

- The adapter runs as a systemd service on port **3100** (HTTP).
- Everything stays on the BBB host name and port **443**; no extra port is opened. The BBB
  nginx site sends `/bigbluebutton/api/join`, `/bigbluebutton/api/create` and `/graphql` to the
  adapter; everything else goes to BBB as before.
- The postinst replaces `/etc/bigbluebutton/nginx/include_default.nginx` so `/graphql` goes to
  the adapter instead of `graphql.nginx` (the original is kept as
  `include_default.nginx.bak-pre-adapter` and restored on removal).
- The adapter reaches BBB through `127.0.0.1:3101`, which goes straight to bbb-web, the GraphQL
  middleware and Hasura, so requests never loop back through the adapter.
- Meet is at `https://<hostname>/meet/` (from the `bbb-client-meet` package).

### Server configuration

The adapter requires these settings in `/etc/bigbluebutton/bbb-web.properties`:

```properties
# Allow the adapter and Meet to override client settings on create
allowOverrideClientSettingsOnCreateCall=true

# Register the clients the server allows
allowedClientUrls=html5=https://<hostname>/html5client/join,conformance=https://<hostname>/html5client/?client=conformance,meet=https://<hostname>/meet/
```

Then restart:

```bash
sudo bbb-conf --restart
```

`setup.sh` (installed as `/usr/share/bbb-client-adapter/scripts/setup.sh`) does all of this:
it reads the host name from the BigBlueButton nginx site, writes both properties, writes the
nginx files, points the adapter at 127.0.0.1:3101 and restarts the adapter, nginx and
BigBlueButton. Pass `--loco` on a server built from the fork's loco branch.

### Removal

`sudo apt-get remove bbb-client-adapter` stops the service, removes its nginx files and restores
`include_default.nginx` from the backup, so `/graphql` goes straight to BigBlueButton again.
Remove `client=` entries other than html5 from `allowedClientUrls` yourself, then
`sudo bbb-conf --restart`.

### Adapter configuration

Edit `/etc/bigbluebutton/bbb-client-adapter.env` to configure the adapter. The defaults
work for a stock BigBlueButton server with Meet installed:

```bash
# BBB's backends, through the local-only nginx server (avoids a loop through the adapter)
UPSTREAM_ORIGIN=http://127.0.0.1:3101

# Clients the adapter serves (name=path)
ADAPTER_CLIENTS=conformance=/html5client/?client=conformance,meet=/meet/

# Serve Meet from the bbb-client-meet package's web root
ADAPTER_STATIC=/meet/=/var/www/bbb-client-meet/meet

# Port the adapter listens on (the BBB nginx site proxies to this)
ADAPTER_PORT=3100
```

For a server with the fork's loco changes, copy the loco profile:

```bash
sudo cp /usr/share/doc/bbb-client-adapter/profiles/loco.env \
  /etc/bigbluebutton/bbb-client-adapter.env
sudo systemctl restart bbb-client-adapter
```

### Service management

```bash
sudo systemctl status bbb-client-adapter   # check status
sudo systemctl restart bbb-client-adapter  # restart after config changes
journalctl -u bbb-client-adapter -f        # follow logs
```

### Building from source

```bash
npm install
npm run build        # typecheck + tsc → dist/
bash build/deb.sh    # → artifacts/bbb-client-adapter_<version>_all.deb (dev version)
```

### Versions and releases

`package.json` holds the last released version. Every push to `main` (other than README-only
changes) builds and publishes a dev version of the next patch,
`<x.y.z+1>~dev<commit date, UTC>.<short sha>`, for example `0.1.1~dev202612211030.c642098`.
It sorts above the last release and below the next one, so `apt-get upgrade` takes each new
build, and `dpkg -l bbb-client-adapter` shows which commit is installed.

To release: set the new version in `package.json`, push that commit to `main`, then push the tag
`v<version>` on it. CI builds that tag with `bash build/deb.sh --release` (the exact version) and
publishes it; it fails if the tag and `package.json` differ. Push the tag after `main`, so the
release is what the apt repository keeps (it keeps one version per package).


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
without changing the transport. The parser fails open: anything unparseable, or a literal
it cannot type safely (enum/object/null), is forwarded verbatim, so legitimate traffic is
never broken.

**Implemented — jfederico/bigbluebutton#6, mutations read with a GraphQL parser:**

- single mutation per operation — two mutations in one operation are rejected and nothing
  is forwarded, so neither runs
- `operationName` chooses which operation of a multi-operation document runs (only that
  one is forwarded, never the first by position)
- inline literal arguments are converted to variables (with inferred scalar types), so the
  stock server accepts them
- an aliased mutation is forwarded under its field name and its result mapped back under
  the alias on the way out

All four `issue-6-mutation-parsing` proposal tests pass through the adapter and fail
against the stock server directly (0/4 stock → 4/4 adapter); conformance stays 19/19
through the adapter.

**Implemented — jfederico/bigbluebutton#5, the pre-join gate keys on root field, not name:**

- before joining, a query/subscription selecting only `user_current`, `plugin` or `__typename`
  is answered under any operation name — the adapter renames an operation the stock middleware
  would hold (its name is not on the stock allowlist) to one it lets through
- a pre-join operation selecting any other field is held with no reply and released once the
  user has actually joined — even under a name the stock allowlist would otherwise answer early.
  To release at the right moment the adapter watches the user's own `user_current.joined` on a
  subscription of its own, whose frames never reach the client

All three `issue-5-prejoin-root-fields` proposal tests pass through the adapter and fail against
the stock server directly; conformance stays 19/19 through the adapter.

**Implemented — jfederico/bigbluebutton#7, a join names its client:**

- `join?...&client=<name>` sends the user to the URL the adapter allows for that name
  (`ADAPTER_CLIENTS`, the shape of bbb-web's `allowedClientUrls`), with the same
  `sessionToken` parameter the default client gets — in the `<url>` of a redirect=false join
  and the `Location` of a redirect=true one
- no `client`, or `client=html5`, keeps the default client (`ADAPTER_DEFAULT_CLIENT`)
- any other name is refused with `invalidClient` before the join reaches the server, so no
  user is joined for a client it cannot use
- every join URL is on the adapter's own origin, so the client page loads through the gateway

All five `issue-7` proposal tests pass through the adapter; against the stock server directly
the two that check joins without `client` pass and the three new behaviours fail (2/5 → 5/5).
Conformance stays 19/19.

**Implemented — jfederico/bigbluebutton#13, create chooses the meeting's client:**

- `create` takes the same `client=<name>` as `join`, from the same allowed list; any other
  name is refused with `invalidClient` and no meeting is created
- a join that names no client goes to the client its meeting was created with; a join's own
  `client` (including `html5`) still wins
- the adapter remembers each meeting's client only once the server confirms the create (a
  duplicate create keeps the first choice) and forgets it once an `end` succeeds, so a call
  with a bad checksum can neither set nor clear it. The table is in memory: an adapter restart
  sends joins for existing meetings back to the default client

All four `issue-13` proposal tests pass through the adapter (2/4 stock-direct → 4/4).
Conformance stays 19/19.

**Implemented — jfederico/bigbluebutton#8, the server owns the heartbeat values:**

- on a stock server, akka-apps grades a heartbeat's RTT from the meeting's client settings
  (`public.stats.rtt.*`) and Postgres marks a user "not responding" after
  `public.stats.interval + public.stats.rtt.critical` — html5's settings.yml unless the create
  overrides them
- the adapter puts the server's values (`ADAPTER_CONNECTION_STATUS`) in every create's
  `clientSettingsOverride` module, in the POST body (bbb-web's checksum covers only the query
  string, so no secret is needed; a GET create is sent as POST). The unmodified server then
  grades with them, and html5 reads them from the meeting's settings
- a caller's own override wins key by key; a caller's `clientSettingsOverrideJsonUrl` takes
  precedence in bbb-web, so the adapter adds nothing then
- the same mechanism carries any other server-owned setting (`ADAPTER_CLIENT_SETTINGS`), the
  base for #15/#21

**Requires** `allowOverrideClientSettingsOnCreateCall=true` in
`/etc/bigbluebutton/bbb-web.properties` (the shipped default is `false`; with it off, bbb-web
logs that it ignored the module). This is server configuration, not a code change.

All three `issue-8` proposal tests pass through the adapter (0/3 stock-direct → 3/3);
conformance stays 19/19, direct and through the adapter.

**Implemented — jfederico/bigbluebutton#15 and #21, server-owned limits and behaviours:**

The stock server already enforces these from the meeting's client settings: akka-apps reads the
chat message length (`public.chat.max_message_length`), the custom-poll option count
(`public.poll.maxCustom`), whether a presenter change is announced in chat
(`public.chat.announcePresenterChangeInChat`) and the timer (`public.timer.enabled`); Postgres
computes "ending soon" from `public.app.remainingTimeThresholdInMinutes`. So no new code: the
values go in `ADAPTER_CLIENT_SETTINGS` and reach the server through the same create-time
`clientSettingsOverride` as #8.

`issue-15` 0/2 → 2/2 and `issue-21` 0/3 → 3/3 through the adapter, with
`profiles/conformance.env`.

**Implemented — jfederico/bigbluebutton#20, the breakout call-moderator cooldown:** a user's
`breakoutRoomCallModerator` within `ADAPTER_CALL_MODERATOR_COOLDOWN_SEC` (30 s, as html5) of their
last admitted call is answered `true` and not forwarded, as the proposed server ignores it. The
cooldown is per user across all their connections; a refused call does not restart it.

**Implemented — jfederico/bigbluebutton#17, #18 and #19, feature switches and the unmute answer:**

- the meeting's `disabledFeatures` hold for every path to a feature: with `polls` disabled no
  `pollCreate` starts a poll (custom polls included), with `quizzes` disabled no quiz starts, and
  with `liveTranscription` disabled `userSetSpeechLocale` changes nothing. The proposed server
  accepts such a mutation and ignores it, so the adapter answers it itself (`true`, as the
  action would) and never forwards it
- `userUnmuteRequestAnswer` answers only the caller's own unmute request; naming another user is
  refused with an error
- the adapter reads the meeting's disabled features from the server's own `meetingStaticData`
  (the call html5 makes), with the session token from `connection_init` and the session cookie,
  so server defaults count too and an adapter restart loses nothing; it learns the user's id
  from its join watch. If either cannot be learned the mutation is forwarded unchanged. Client
  frames are handled in order, so a mutation that waits for the features keeps its place

`issue-17` 1/3 → 3/3, `issue-18` 1/2 → 2/2, `issue-19` 1/2 → 2/2 through the adapter (on stock
only the control tests pass).

**Status:** with `profiles/conformance.env`, **all 31 proposal tests pass through the adapter**
in front of an unmodified server (one bbb-web setting, see #8), and conformance stays 19/19 —
the same result Phase 2's server changes reach on their own.

## In front of a server with the changes

A server that has the proposed changes (the fork's `loco` branches) enforces them itself. List
them in `ADAPTER_SERVER_CHANGES` (`all` for every one) and the adapter stops doing each a second
time:

| Change | What the adapter leaves to the server |
| --- | --- |
| #5 | pre-join access: no operation is held or renamed (and no join watch, with #19) |
| #6 | mutations go as the client wrote them: no single-mutation rule, no alias or literal rewrite |
| #7, #13 | which clients are allowed: a `client` the adapter does not serve goes to the server, which answers with its own client URL or `invalidClient`. A client the adapter does serve (`ADAPTER_CLIENTS`) still goes to the adapter's copy, so that name must be in the server's `allowedClientUrls` too |
| #8 | the connection-status values (`ADAPTER_CONNECTION_STATUS` is not sent) |
| #15 + #21 | limits and behaviours (`ADAPTER_CLIENT_SETTINGS` is not sent) |
| #17, #18 | disabled features (the meeting's features are not read) |
| #19 | the unmute answer |
| #20 | the breakout call-moderator cooldown |

What stays the adapter's on such a server: serving client builds (`ADAPTER_STATIC`), sending each
client to its page on the adapter's origin, and rewriting the advertised GraphQL URLs.
`profiles/loco.env` is the conformance profile for such a server.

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
| `ADAPTER_DEFAULT_CLIENT` | `/html5client/` | where a join without `client` goes (path on the adapter origin, or absolute URL) |
| `ADAPTER_CLIENTS` | `conformance=/html5client/?client=conformance` | clients a join may name: `name=url`, separated by `,` or `;` |
| `REWRITE_ADVERTISED_URLS` | `true` | point the API's advertised GraphQL URLs at the adapter |
| `ADAPTER_CONNECTION_STATUS` | unset | server-owned heartbeat: `interval,warning,danger,critical` in ms (e.g. `4000,300,600,900`) |
| `ADAPTER_STATIC` | unset | client builds the adapter serves itself: `/prefix/=directory`, separated by `,` (e.g. `/meet/=/home/ubuntu/xdev/bbb-client-meet/dist`). A path with no file gets the prefix's `index.html`. |
| `ADAPTER_CLIENT_SETTINGS` | unset | other server-owned client settings, as a JSON object merged into every create |
| `ADAPTER_CALL_MODERATOR_COOLDOWN_SEC` | `30` | seconds a user waits between breakout "call moderator" calls (#20), as html5; `0` disables it |
| `ADAPTER_SERVER_CHANGES` | unset | proposals the server implements itself, by issue number (`5,6,7`) or `all`: the adapter leaves those to the server (see below) |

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
# proposals: start the adapter with the values they expect (see below)
BBB_URL=http://localhost:3100/bigbluebutton/ npm run test:proposals
```

The proposal tests expect server-owned values that differ from html5's on purpose
(#7/#13 clients, #8 heartbeat, #15 limits, #21 behaviours). `profiles/conformance.env` holds them;
it is a shell file, so source it:

```sh
set -a; . profiles/conformance.env; set +a
UPSTREAM_ORIGIN=https://10.127.24.105 node dist/server.js
```

## License

bbb-client-adapter is free software under the GNU Lesser General Public License, version 3
(LGPL-3.0-only), the license BigBlueButton itself uses. See [LICENSE](LICENSE).
