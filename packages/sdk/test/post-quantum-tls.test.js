// The Node.js releases the packages support (22.20 and newer, 24.5 and newer)
// bundle OpenSSL 3.5, which offers the hybrid post-quantum key exchange
// X25519MLKEM768 (RFC 10024) by default. A wallet using the SDK, the CLI, and
// a resolver sending webhooks therefore protect their traffic against being
// recorded now and decrypted later by a quantum computer, with no setting.
//
// These tests hold the runtime to that. They fail on a Node.js release that
// cannot negotiate the group, which is why the minimum was raised to 22.20.
import assert from "node:assert/strict";
import test from "node:test";
import tls from "node:tls";
import { selfSignedCertificate } from "./helpers/self-signed-certificate.js";

const HYBRID = "X25519MLKEM768";
const { cert, key } = selfSignedCertificate("localhost");

// Connects a client to a fresh server, each with its own TLS options, and
// reports what was negotiated, or the error.
function handshake(serverOptions = {}, clientOptions = {}) {
  return new Promise((resolve) => {
    const server = tls.createServer({ cert, key, ...serverOptions }, (socket) => socket.end());
    server.on("tlsClientError", () => {});
    server.listen(0, "127.0.0.1", () => {
      const socket = tls.connect(
        { host: "127.0.0.1", port: server.address().port, servername: "localhost", ca: cert, ...clientOptions },
        () => {
          const result = { ok: true, protocol: socket.getProtocol(), group: socket.getEphemeralKeyInfo()?.name };
          socket.end();
          server.close(() => resolve(result));
        }
      );
      socket.on("error", (error) => server.close(() => resolve({ ok: false, error: error.code ?? error.message })));
    });
  });
}

test("this Node.js runtime offers the hybrid post-quantum key exchange as a client", async () => {
  // A server that accepts nothing else: the handshake only completes if the
  // client, left at its defaults, offers the group.
  const result = await handshake({ ecdhCurve: HYBRID }, {});
  assert.equal(result.ok, true, `a default client could not negotiate ${HYBRID}: ${result.error}`);
  assert.equal(result.protocol, "TLSv1.3");
});

test("this Node.js runtime accepts the hybrid post-quantum key exchange as a server", async () => {
  const result = await handshake({}, { ecdhCurve: HYBRID });
  assert.equal(result.ok, true, `a default server could not negotiate ${HYBRID}: ${result.error}`);
});

test("two default peers choose the hybrid group, and a classical-only peer still connects", async () => {
  const both = await handshake();
  assert.equal(both.ok, true);
  // Node reports the group by name from 22.20 on; older forms report nothing
  // for a hybrid group, which the two tests above already cover.
  if (both.group !== undefined) assert.equal(both.group, HYBRID);

  const classical = await handshake({ ecdhCurve: "X25519" }, {});
  assert.equal(classical.ok, true, `a classical-only server was refused: ${classical.error}`);
  if (classical.group !== undefined) assert.equal(classical.group, "X25519");
});
