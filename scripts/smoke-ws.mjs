// Minimal WS smoke test for the thin proxy.
//
// Connects through the adapter and drives the graphql-transport-ws handshake
// against the real server with no auth headers. The server must NOT send
// connection_ack and must close with 4403 (unauthorized) — proof the relay
// carries the handshake to the real server and the close code back.
//
// Usage: node scripts/smoke-ws.mjs [ws://localhost:3100/graphql]
import WebSocket from 'ws';

const url = process.argv[2] ?? 'ws://localhost:3100/graphql';
const ws = new WebSocket(url, ['graphql-transport-ws']);
const seen = [];

function done(ok, msg) {
  console.log(ok ? 'PASS' : 'FAIL', msg);
  process.exit(ok ? 0 : 1);
}

ws.on('open', () => ws.send(JSON.stringify({ type: 'connection_init', payload: {} })));
ws.on('message', (d) => {
  const m = JSON.parse(d.toString());
  seen.push(m.type);
  console.log('recv', m.type, JSON.stringify(m.payload ?? {}));
});
ws.on('close', (code, reason) => {
  console.log('close', code, reason.toString());
  done(code === 4403 && !seen.includes('connection_ack'), `code=${code} types=[${seen.join(',')}]`);
});
ws.on('error', (e) => console.log('error', e.message));
setTimeout(() => done(false, 'timeout (no close within 8s)'), 8000);
