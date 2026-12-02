// End-to-end checks of the public SDK payment flow against a real resolver
// process (mock invoice mode). These catch disagreements between what the SDK
// sends and what the resolver accepts, which unit tests on either side miss.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer, InMemoryOfferStore } from "../src/server.js";
import { MockInvoiceAdapter } from "../src/invoice-adapter.js";
import {
  FIBER_CURRENCIES,
  FiberOffersClient,
  FiberPaymentFlowClient,
  formatInvoiceDescription
} from "../../../packages/sdk/src/index.js";
import {
  ckbScriptHash,
  createSignedOffer,
  encodeOffer,
  generateOfferKeyPair,
  serializeCkbScript,
  signRecurrenceRequest,
  subscriptionId
} from "../../../packages/protocol/src/index.js";

const asset = { asset_type: "ckb", symbol: "CKB" };
const tokenScript = { code_hash: "0x" + "aa".repeat(32), hash_type: "type", args: "0x" + "01".repeat(32) };
const token = { asset_type: "udt", symbol: "USDI", type_script_hash: ckbScriptHash(tokenScript) };

test("SDK payOffer completes a payment on a single-use offer", async () => {
  await withResolver(async ({ client, ledger }) => {
    const created = await client.demoCreateOffer({ single_use: true, amount: "1000" });
    const payer = fakePayerNode({ ledger });
    const flow = new FiberPaymentFlowClient({ resolverClient: client, paymentClient: payer });

    const paid = await flow.payOffer(created.offer_id, { amount: "1000", asset }, { execute: true });
    // Until the resolver learns of the payment, the offer is held, not used up.
    const beforeSettlement = await flow.payOffer(created.offer_id, { amount: "1000", asset }, { execute: true });
    await client.updateResolutionStatus(created.offer_id, paid.invoice.resolution_id, { status: "invoice_paid" });
    const secondAttempt = await flow.payOffer(created.offer_id, { amount: "1000", asset }, { execute: true });

    assert.equal(paid.status, "payment_sent");
    assert.equal(paid.ok, true);
    assert.equal(payer.sent.length, 1);
    assert.equal(payer.sent[0], paid.invoice.invoice);
    assert.equal(beforeSettlement.failure.code, "OFFER_INVOICE_OUTSTANDING");
    assert.equal(secondAttempt.status, "blocked_before_invoice");
    assert.equal(secondAttempt.failure.code, "OFFER_ALREADY_USED");
    assert.equal(payer.sent.length, 1);
  });
});

test("SDK payOffer retries a single-use payment after a transport failure", async () => {
  await withResolver(async ({ client, ledger }) => {
    const created = await client.demoCreateOffer({ single_use: true, amount: "1000" });
    const payer = fakePayerNode({ ledger, failFirstSend: true });
    const flow = new FiberPaymentFlowClient({ resolverClient: client, paymentClient: payer });
    const options = { execute: true, idempotencyKey: "order-42" };

    const failed = await flow.payOffer(created.offer_id, { amount: "1000", asset }, options);
    const retried = await flow.payOffer(created.offer_id, { amount: "1000", asset }, options);
    const resolutions = await client.getResolutions(created.offer_id);

    assert.equal(failed.status, "payment_failed");
    assert.equal(retried.status, "payment_sent");
    assert.equal(retried.invoice.idempotent_replay, true);
    assert.equal(retried.invoice.invoice, failed.invoice.invoice);
    assert.deepEqual(payer.sent, [failed.invoice.invoice]);
    assert.equal(resolutions.resolutions.length, 1);
  });
});

test("SDK payOffer retries a recurring cycle after a transport failure", async () => {
  await withResolver(async ({ client, ledger }) => {
    const created = await client.demoCreateOffer({
      amount: "1000",
      recurrence: { interval: "daily", amount: "1000", cap_cycles: 3 }
    });
    const payer = fakePayerNode({ ledger, failFirstSend: true });
    const flow = new FiberPaymentFlowClient({ resolverClient: client, paymentClient: payer });
    const subscriber = generateOfferKeyPair();
    const subscription = subscriptionId(subscriber.publicKeyPem);
    const cycle = (number) =>
      signRecurrenceRequest(created.offer, { amount: "1000", asset, recurrence_cycle: number }, subscriber.privateKeyPem);
    const options = { execute: true, idempotencyKey: `${subscription}:1` };

    const failed = await flow.payOffer(created.offer_id, cycle(1), options);
    const retried = await flow.payOffer(created.offer_id, cycle(1), options);
    // The resolver learns the cycle was paid, which is what opens the next one.
    await client.updateResolutionStatus(created.offer_id, retried.invoice.resolution_id, { status: "invoice_paid" });
    const nextCycle = await flow.payOffer(created.offer_id, cycle(2), {
      execute: true,
      idempotencyKey: `${subscription}:2`
    });
    const status = await client.getRecurrenceStatus(created.offer_id, subscription);

    assert.equal(failed.status, "payment_failed");
    assert.equal(retried.status, "payment_sent");
    assert.equal(retried.invoice.recurrence.cycle, 1);
    assert.equal(nextCycle.status, "payment_sent");
    assert.equal(nextCycle.invoice.recurrence.cycle, 2);
    assert.deepEqual([status.cycles_paid, status.outstanding.cycle], [1, 2]);
    assert.equal(payer.sent.length, 2);
  });
});

test("SDK confirms a payment with the payer node before reporting it paid", async () => {
  await withResolver(async ({ client, ledger }) => {
    const created = await client.demoCreateOffer({ amount_min: "1000", amount_max: "5000" });
    const payer = fakePayerNode({ ledger });
    const flow = new FiberPaymentFlowClient({ resolverClient: client, paymentClient: payer });
    const pay = (statuses, options = {}) => {
      payer.statuses = statuses;
      return flow.payOffer(
        created.offer,
        { amount: "1000", asset },
        { execute: true, confirm: true, confirmPollIntervalMs: 1, sleep: async () => {}, ...options }
      );
    };

    const succeeded = await pay(["Inflight", "Success"]);
    const failed = await pay(["Inflight", "Failed"]);
    // Never settles within the deadline: reported as pending, not as paid.
    const pending = await pay(["Inflight"], { confirmTimeoutMs: 0 });
    // Without confirm the result still says only that the payment was sent.
    payer.statuses = ["Success"];
    const unconfirmed = await flow.payOffer(created.offer, { amount: "1000", asset }, { execute: true });
    const later = await flow.confirmPayment(unconfirmed.payment_hash);

    assert.deepEqual([succeeded.ok, succeeded.status, succeeded.next_action], [true, "payment_succeeded", "done"]);
    assert.deepEqual([failed.ok, failed.status, failed.failure.code], [false, "payment_failed", "PAYMENT_FAILED"]);
    assert.match(failed.failure.summary, /no route/);
    assert.deepEqual([pending.ok, pending.status, pending.next_action], [true, "payment_pending", "poll_payment_status"]);
    assert.equal(unconfirmed.status, "payment_sent");
    assert.equal(later.status, "payment_succeeded");
    assert.equal(payer.sent.length, 4);
  });
});

test("SDK verifies the invoice against the signed offer before paying", async () => {
  await withResolver(async ({ client, ledger }) => {
    const created = await client.demoCreateOffer({ amount: "1000", assets: [asset, token] });
    const payer = fakePayerNode({ ledger });
    const flow = new FiberPaymentFlowClient({ resolverClient: client, paymentClient: payer });

    // By offer ID, by encoded offer and by signed offer object.
    const byId = await flow.payOffer(created.offer_id, { amount: "1000", asset }, { execute: true });
    const byEncoded = await flow.payOffer(created.encoded_offer, { amount: "1000", asset: token }, { execute: true });
    const byObject = await flow.payOffer(created.offer, { amount: "1000" }, { execute: true });

    assert.deepEqual([byId.status, byEncoded.status, byObject.status], ["payment_sent", "payment_sent", "payment_sent"]);
    assert.equal(byId.invoice_verification.verified, true);
    assert.equal(byId.invoice_verification.invoice.payee_public_key, created.offer.node_id);
    assert.equal(byEncoded.invoice_verification.invoice.type_script_hash, token.type_script_hash);
    assert.deepEqual(
      byId.invoice_verification.checks.map((check) => [check.id, check.status]),
      [["payee", "pass"], ["amount", "pass"], ["currency", "pass"], ["asset", "pass"], ["expiry", "pass"], ["binding", "pass"]]
    );
    // The node-signed description names this offer and the resolution it was minted for.
    assert.equal(byId.invoice_verification.invoice.offer_id, created.offer_id);
    assert.equal(byId.invoice_verification.invoice.resolution_id, byId.invoice.resolution_id);
    assert.equal(payer.sent.length, 3);
  });
});

test("SDK refuses to pay an invoice a resolver substituted", async () => {
  const attacks = [
    {
      name: "a different payee",
      code: "INVOICE_PAYEE_MISMATCH",
      tamper: (invoice) => setAttr(invoice, "payee_public_key", "03" + "e".repeat(64))
    },
    { name: "no stated payee", code: "INVOICE_PAYEE_MISSING", tamper: (invoice) => dropAttr(invoice, "payee_public_key") },
    { name: "a larger amount", code: "INVOICE_AMOUNT_MISMATCH", tamper: (invoice) => ({ ...invoice, amount: "0x2710" }) },
    { name: "another network", code: "INVOICE_CURRENCY_MISMATCH", tamper: (invoice) => ({ ...invoice, currency: "Fibb" }) },
    {
      name: "a token instead of CKB",
      code: "INVOICE_ASSET_MISMATCH",
      tamper: (invoice) => setAttr(invoice, "udt_script", hex(serializeCkbScript(tokenScript)))
    },
    {
      name: "an expired invoice",
      code: "INVOICE_EXPIRED",
      tamper: (invoice) => ({ ...invoice, data: { ...invoice.data, timestamp: "0x1" } })
    },
    {
      // A genuine invoice from the same node, same amount, for someone else's order.
      name: "an invoice issued for a different offer",
      code: "INVOICE_OFFER_MISMATCH",
      tamper: (invoice) => setAttr(invoice, "description", `Other order (fiberoffer:0x${"7".repeat(64)}:res_other)`)
    },
    {
      name: "an invoice from another resolution of the same offer",
      code: "INVOICE_RESOLUTION_MISMATCH",
      tamper: (invoice) =>
        setAttr(
          invoice,
          "description",
          invoice.data.attrs.find((attribute) => "description" in attribute).description.replace(/res_[a-z0-9-]+/, "res_earlier")
        )
    },
    {
      name: "an invoice that names no offer",
      code: "INVOICE_BINDING_MISSING",
      tamper: (invoice) => setAttr(invoice, "description", "Coffee checkout")
    },
    {
      name: "a payment hash that is not the invoice's",
      code: "INVOICE_PAYMENT_HASH_MISMATCH",
      tamper: (invoice) => ({ ...invoice, data: { ...invoice.data, payment_hash: "0x" + "6".repeat(64) } })
    }
  ];

  for (const attack of attacks) {
    await withResolver(
      async ({ client, ledger }) => {
        const created = await client.demoCreateOffer({ amount: "1000" });
        const payer = fakePayerNode({ ledger });
        const flow = new FiberPaymentFlowClient({ resolverClient: client, paymentClient: payer });

        const result = await flow.payOffer(created.encoded_offer, { amount: "1000", asset }, { execute: true });

        assert.equal(result.status, "invoice_rejected", attack.name);
        assert.equal(result.ok, false, attack.name);
        assert.equal(result.failure.code, attack.code, attack.name);
        assert.equal(result.next_action, "do_not_pay", attack.name);
        assert.deepEqual(payer.sent, [], attack.name);
      },
      { tamper: attack.tamper }
    );
  }
});

test("SDK refuses the wrong token, an unreadable invoice, and an unverifiable one", async () => {
  const otherScript = { ...tokenScript, args: "0x" + "02".repeat(32) };
  await withResolver(
    async ({ client, ledger }) => {
      const created = await client.demoCreateOffer({ amount: "1000", assets: [asset, token] });
      const payer = fakePayerNode({ ledger });
      const flow = new FiberPaymentFlowClient({ resolverClient: client, paymentClient: payer });

      const wrongToken = await flow.payOffer(created.offer, { amount: "1000", asset: token }, { execute: true });

      // A payer node that says the string is not an invoice at all.
      payer.parseInvoice = async () => {
        throw Object.assign(new Error("invalid invoice"), { kind: "rpc", retryable: false });
      };
      const unreadable = await flow.payOffer(created.offer, { amount: "1000", asset }, { execute: true });

      // A payer node that cannot read invoices leaves nothing to verify with.
      delete payer.parseInvoice;
      const unverifiable = await flow.payOffer(created.offer, { amount: "1000", asset }, { execute: true });
      const overridden = await flow.payOffer(
        created.offer,
        { amount: "1000", asset },
        { execute: true, skipInvoiceVerification: true }
      );

      assert.deepEqual([wrongToken.status, wrongToken.failure.code], ["invoice_rejected", "INVOICE_ASSET_MISMATCH"]);
      assert.deepEqual([unreadable.status, unreadable.failure.code], ["invoice_rejected", "INVOICE_UNPARSEABLE"]);
      assert.deepEqual([unverifiable.status, unverifiable.failure.code], ["invoice_unverified", "INVOICE_NOT_VERIFIED"]);
      assert.equal(overridden.status, "payment_sent");
      assert.equal(payer.sent.length, 1);
    },
    {
      // Token invoices are really for a different token; CKB ones are honest.
      tamper: (invoice, { isToken }) =>
        isToken ? setAttr(invoice, "udt_script", hex(serializeCkbScript(otherScript))) : invoice
    }
  );
});

test("SDK refuses a resolver the offer did not sign and requests the offer cannot accept", async () => {
  await withResolver(async ({ client, baseUrl, ledger }) => {
    const payer = fakePayerNode({ ledger });
    const flow = new FiberPaymentFlowClient({ resolverClient: client, paymentClient: payer });
    const keys = generateOfferKeyPair();
    const elsewhere = createSignedOffer(
      {
        node_id: "02" + "5".repeat(64),
        public_key: keys.publicKeyPem,
        resolver_url: "https://offers.merchant.example",
        amount_min: "1000",
        amount_max: "1000",
        assets: [asset]
      },
      keys.privateKeyPem
    );
    await client.registerOffer(elsewhere);

    const mismatch = await flow.payOffer(encodeOffer(elsewhere), { amount: "1000", asset }, { execute: true });
    const overridden = await new FiberPaymentFlowClient({
      resolverClient: client,
      paymentClient: payer,
      allowResolverMismatch: true
    }).payOffer(encodeOffer(elsewhere), { amount: "1000", asset }, { execute: true });

    const local = await client.demoCreateOffer({ amount: "1000" });
    const tooMuch = await flow.payOffer(local.offer, { amount: "5000", asset }, { execute: true });
    const tampered = { ...local.offer, amount_max: "999999" };

    assert.deepEqual([mismatch.status, mismatch.failure.code], ["resolver_mismatch", "RESOLVER_URL_MISMATCH"]);
    assert.deepEqual(mismatch.failure.details, {
      offer_resolver: "https://offers.merchant.example",
      contacted_resolver: baseUrl
    });
    assert.equal(overridden.status, "payment_sent");
    assert.deepEqual([tooMuch.status, tooMuch.failure.code], ["blocked_before_invoice", "AMOUNT_MUST_MATCH_FIXED_AMOUNT"]);
    await assert.rejects(
      () => flow.payOffer(tampered, { amount: "5000", asset }, { execute: true }),
      (error) => error.code === "OFFER_ID_MISMATCH"
    );
    assert.equal(payer.sent.length, 1);
  });
});

// --- Fallback resolvers -----------------------------------------------------
//
// Two resolvers share one store and one node, as an offer's resolvers must
// (specification 2.8). The offer names a first resolver that is down in some
// way, and the second as its fallback.

test("SDK pays through a fallback resolver when the first cannot be reached, times out or fails with a 5xx", async () => {
  for (const [outage, expectedCode] of [
    ["unreachable", "RESOLVER_UNREACHABLE"],
    ["timeout", "RESOLVER_TIMEOUT"],
    ["503", "RECIPIENT_UNAVAILABLE"]
  ]) {
    await withFallbackPair({ outage }, async ({ primaryUrl, fallbackUrl, ledger, offer, requests, fetchImpl, client }) => {
      const payer = fakePayerNode({ ledger });
      const resolver = new FiberOffersClient({ resolverUrl: primaryUrl, fetchImpl, timeoutMs: 300 });
      const flow = new FiberPaymentFlowClient({ resolverClient: resolver, paymentClient: payer });

      const paid = await flow.payOffer(encodeOffer(offer), { amount: "1000", asset }, { execute: true });

      assert.equal(paid.status, "payment_sent", outage);
      assert.equal(paid.resolver_url, fallbackUrl, outage);
      assert.deepEqual(
        paid.resolver_failures.map((failure) => [failure.resolver_url, failure.code]),
        [[primaryUrl, expectedCode]],
        outage
      );
      // The key the flow made for the requests, so a repeat is recognised.
      assert.match(paid.idempotency_key, /^pay-[0-9a-f]{32}$/, outage);
      assert.deepEqual(payer.sent, [paid.invoice.invoice], outage);
      // Once the fallback answered, the rest of the payment stayed with it.
      assert.equal(requests.filter((url) => url.startsWith(primaryUrl)).length, 1, outage);
      assert.deepEqual(
        requests.filter((url) => url.startsWith(fallbackUrl)).map((url) => url.slice(fallbackUrl.length)),
        [`/offers/${offer.offer_id}/check`, `/offers/${offer.offer_id}/invoice`, `/offers/${offer.offer_id}/check`],
        outage
      );
      const resolutions = await client.getResolutions(offer.offer_id);
      assert.equal(resolutions.resolutions.length, 1, outage);
    });
  }
});

test("SDK repeats an invoice request at the fallback with the same key, and gets the same invoice", async () => {
  // The first resolver issues the invoice and the answer is lost on the way back.
  await withFallbackPair({ loseInvoiceAnswer: true }, async ({ primaryUrl, fallbackUrl, ledger, offer, fetchImpl, client }) => {
    const payer = fakePayerNode({ ledger });
    const resolver = new FiberOffersClient({ resolverUrl: primaryUrl, fetchImpl });
    const flow = new FiberPaymentFlowClient({ resolverClient: resolver, paymentClient: payer });

    const paid = await flow.payOffer(offer, { amount: "1000", asset }, { execute: true, idempotencyKey: "order-77" });
    const resolutions = await client.getResolutions(offer.offer_id);

    assert.equal(paid.status, "payment_sent");
    assert.equal(paid.idempotency_key, "order-77");
    assert.equal(paid.invoice.idempotent_replay, true);
    assert.equal(paid.resolver_url, fallbackUrl);
    assert.deepEqual(paid.resolver_failures, [{ resolver_url: primaryUrl, code: "RESOLVER_UNREACHABLE" }]);
    assert.equal(resolutions.resolutions.length, 1);
    assert.equal(resolutions.resolutions[0].id, paid.invoice.resolution_id);
    assert.deepEqual(payer.sent, [resolutions.resolutions[0].invoice.invoice]);
  });
});

test("SDK does not move to a fallback resolver on a 4xx, and reports every resolver when all are down", async () => {
  await withFallbackPair({ outage: "429" }, async ({ primaryUrl, fallbackUrl, ledger, offer, requests, fetchImpl }) => {
    const flow = new FiberPaymentFlowClient({
      resolverClient: new FiberOffersClient({ resolverUrl: primaryUrl, fetchImpl }),
      paymentClient: fakePayerNode({ ledger })
    });
    await assert.rejects(
      () => flow.payOffer(offer, { amount: "1000", asset }, { execute: true }),
      (error) => error.status === 429 && error.code === "RATE_LIMITED" && error.resolver_failures === undefined
    );
    assert.equal(requests.some((url) => url.startsWith(fallbackUrl)), false);
  });

  await withFallbackPair({ outage: "unreachable", fallbackDown: true }, async ({ primaryUrl, fallbackUrl, ledger, offer, fetchImpl }) => {
    const flow = new FiberPaymentFlowClient({
      resolverClient: new FiberOffersClient({ resolverUrl: primaryUrl, fetchImpl }),
      paymentClient: fakePayerNode({ ledger })
    });
    await assert.rejects(
      () => flow.payOffer(offer, { amount: "1000", asset }, { execute: true }),
      (error) => {
        assert.equal(error.code, "RESOLVER_UNREACHABLE");
        assert.deepEqual(error.resolver_failures, [
          { resolver_url: primaryUrl, code: "RESOLVER_UNREACHABLE" },
          { resolver_url: fallbackUrl, code: "RESOLVER_UNREACHABLE" }
        ]);
        return true;
      }
    );
  });
});

test("SDK accepts any resolver the offer lists, starts with the one it was given, and keeps the API key at home", async () => {
  await withFallbackPair({ outage: "unreachable" }, async ({ primaryUrl, fallbackUrl, ledger, offer, requests, fetchImpl }) => {
    // Configured for the fallback: no mismatch, and the first resolver is never tried.
    const payer = fakePayerNode({ ledger });
    const atFallback = new FiberPaymentFlowClient({
      resolverClient: new FiberOffersClient({ resolverUrl: fallbackUrl, fetchImpl, apiKey: "fallback-operator-key" }),
      paymentClient: payer
    });
    const paid = await atFallback.payOffer(offer, { amount: "1000", asset }, { execute: true });
    assert.equal(paid.status, "payment_sent");
    assert.equal(paid.resolver_url, fallbackUrl);
    assert.equal(paid.resolver_failures, undefined);
    assert.equal(requests.some((url) => url.startsWith(primaryUrl)), false);

    // Configured for neither: refused before anything is sent.
    const elsewhere = new FiberPaymentFlowClient({
      resolverClient: new FiberOffersClient({ resolverUrl: "https://offers.elsewhere.example", fetchImpl }),
      paymentClient: payer
    });
    const mismatch = await elsewhere.payOffer(offer, { amount: "1000", asset }, { execute: true });
    assert.deepEqual([mismatch.status, mismatch.failure.code], ["resolver_mismatch", "RESOLVER_URL_MISMATCH"]);
    assert.deepEqual(mismatch.failure.details.offer_resolvers, [primaryUrl, fallbackUrl]);

    // A client made for another resolver does not carry the key along.
    const operator = new FiberOffersClient({ resolverUrl: fallbackUrl, apiKey: "fallback-operator-key" });
    assert.equal(operator.forResolver(primaryUrl).apiKey, undefined);
    assert.equal(operator.forResolver(`${fallbackUrl}/`).apiKey, "fallback-operator-key");
  });
});

test("SDK waits for an invoice a timed-out resolver is still issuing, and gets it from the fallback", async () => {
  // The first resolver takes longer to mint than the payer waits. The fallback
  // reads the same records and first finds that request still in progress.
  await withFallbackPair({ slowFirstMintMs: 600 }, async ({ primaryUrl, fallbackUrl, ledger, offer, fetchImpl, client }) => {
    const payer = fakePayerNode({ ledger });
    const resolver = new FiberOffersClient({ resolverUrl: primaryUrl, fetchImpl, timeoutMs: 200 });
    const flow = new FiberPaymentFlowClient({ resolverClient: resolver, paymentClient: payer });

    const paid = await flow.payOffer(offer, { amount: "1000", asset }, { execute: true, inProgressRetryDelaysMs: [300, 300, 300, 300] });
    const resolutions = await client.getResolutions(offer.offer_id);

    assert.equal(paid.status, "payment_sent", JSON.stringify(paid.failure));
    assert.equal(paid.resolver_url, fallbackUrl);
    assert.deepEqual(paid.resolver_failures, [{ resolver_url: primaryUrl, code: "RESOLVER_TIMEOUT" }]);
    assert.equal(paid.invoice.idempotent_replay, true);
    assert.equal(resolutions.resolutions.length, 1);
    assert.deepEqual(payer.sent, [resolutions.resolutions[0].invoice.invoice]);
  });

  // Not waited out for long enough: the error says what happened and carries
  // the key the flow made, so the same payment can be picked up later.
  await withFallbackPair({ slowFirstMintMs: 600 }, async ({ primaryUrl, ledger, offer, fetchImpl }) => {
    const flow = new FiberPaymentFlowClient({
      resolverClient: new FiberOffersClient({ resolverUrl: primaryUrl, fetchImpl, timeoutMs: 200 }),
      paymentClient: fakePayerNode({ ledger })
    });
    const failure = await flow
      .payOffer(offer, { amount: "1000", asset }, { execute: true, inProgressRetryDelaysMs: [] })
      .catch((error) => error);
    assert.equal(failure.code, "INVOICE_REQUEST_IN_PROGRESS");
    assert.equal(failure.status, 409);
    assert.match(failure.idempotency_key, /^pay-[0-9a-f]{32}$/);
    assert.deepEqual(failure.resolver_failures, [{ resolver_url: primaryUrl, code: "RESOLVER_TIMEOUT" }]);

    await new Promise((resolve) => setTimeout(resolve, 700));
    const resumed = await flow.payOffer(offer, { amount: "1000", asset }, { execute: true, idempotencyKey: failure.idempotency_key });
    assert.equal(resumed.status, "payment_sent");
    assert.equal(resumed.invoice.idempotent_replay, true);
  });
});

test("SDK tries a resolver it was given by host only under its own address, then every listed one", async () => {
  await withFallbackPair({ outage: "unreachable", primaryPath: "/fiber" }, async ({ primaryUrl, fallbackUrl, ledger, offer, requests, fetchImpl }) => {
    // The offer names <host>/fiber; the wallet was given <host> alone.
    const hostOnly = new URL(primaryUrl).origin;
    const flow = new FiberPaymentFlowClient({
      resolverClient: new FiberOffersClient({ resolverUrl: hostOnly, fetchImpl }),
      paymentClient: fakePayerNode({ ledger })
    });
    const paid = await flow.payOffer(offer, { amount: "1000", asset }, { execute: true });
    assert.equal(paid.status, "payment_sent");
    assert.deepEqual(
      paid.resolver_failures.map((failure) => failure.resolver_url),
      [hostOnly, primaryUrl]
    );
    assert.equal(paid.resolver_url, fallbackUrl);
    assert.ok(requests.some((url) => url.startsWith(`${primaryUrl}/offers/`)), "the signed address was tried too");
  });
});

// Starts the fallback resolver, and in front of it a first resolver that is
// down as `outage` says: "unreachable" (nothing listens), "timeout" (accepts
// and never answers), "503" or "429" (answers every request so), or, with
// `loseInvoiceAnswer`, a real resolver on the same store whose answer to an
// invoice request is lost after the invoice was issued. `requests` lists every
// URL the SDK fetched, in order.
async function withFallbackPair(options, callback) {
  const ledger = new Map();
  const store = new InMemoryOfferStore();
  const resolverServer = () =>
    createServer({
      store,
      invoiceAdapter: new LedgerInvoiceAdapter(ledger),
      topologyClient: false,
      workers: false,
      logger: { error() {}, info() {}, warn() {} }
    });
  const servers = [];
  const listen = async (server) => {
    servers.push(server);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${server.address().port}`;
  };
  const closedPort = async () => {
    const server = (await import("node:http")).createServer();
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${server.address().port}`;
    await new Promise((resolve) => server.close(resolve));
    return url;
  };

  const fallbackUrl = options.fallbackDown ? await closedPort() : await listen(resolverServer());
  let primaryUrl;
  if (options.loseInvoiceAnswer) {
    primaryUrl = await listen(resolverServer());
  } else if (options.slowFirstMintMs) {
    // Shares the store; its node is slow, so the payer gives up first.
    const slow = new LedgerInvoiceAdapter(ledger);
    const mint = slow.createInvoice.bind(slow);
    slow.createInvoice = async (input) => {
      await new Promise((resolve) => setTimeout(resolve, options.slowFirstMintMs));
      return mint(input);
    };
    primaryUrl = await listen(
      createServer({ store, invoiceAdapter: slow, topologyClient: false, workers: false, logger: { error() {}, info() {}, warn() {} } })
    );
  } else if (options.outage === "unreachable") {
    primaryUrl = `${await closedPort()}${options.primaryPath ?? ""}`;
  } else {
    const http = await import("node:http");
    primaryUrl = await listen(
      http.createServer((request, response) => {
        if (options.outage === "timeout") return;
        const [status, code] = options.outage === "429" ? [429, "RATE_LIMITED"] : [503, "RECIPIENT_UNAVAILABLE"];
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { code, message: "unavailable", details: { retryable: true } } }));
      })
    );
  }

  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push(String(url));
    const response = await fetch(url, init);
    if (options.loseInvoiceAnswer && String(url).startsWith(primaryUrl) && String(url).endsWith("/invoice")) {
      await response.text();
      throw new TypeError("fetch failed: socket hang up");
    }
    return response;
  };

  const keys = generateOfferKeyPair();
  const offer = createSignedOffer(
    {
      node_id: "02" + "7".repeat(64),
      public_key: keys.publicKeyPem,
      resolver_url: primaryUrl,
      extensions: { fallback_resolvers: [fallbackUrl] },
      amount_min: "1000",
      amount_max: "1000",
      single_use: true,
      assets: [asset]
    },
    keys.privateKeyPem
  );
  // Registered once: both resolvers read the same store.
  const client = new FiberOffersClient({ resolverUrl: options.fallbackDown ? primaryUrl : fallbackUrl });
  if (!options.fallbackDown) await client.registerOffer(offer);

  try {
    await callback({ primaryUrl, fallbackUrl, ledger, offer, requests, fetchImpl, client });
  } finally {
    for (const server of servers) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  }
}

// Stands in for the payer's Fiber node: accepts dry-runs and records payments.
// It reads an invoice from the ledger of what was really minted, as a real node
// reads the invoice string itself: never from what the resolver claims.
function fakePayerNode(options = {}) {
  let failNextSend = Boolean(options.failFirstSend);
  const node = {
    sent: [],
    async parseInvoice(invoice) {
      const parsed = options.ledger?.get(invoice);
      if (!parsed) throw Object.assign(new Error("invalid invoice"), { kind: "rpc", retryable: false });
      return { invoice: parsed };
    },
    async checkPaymentRoute(invoice) {
      return { ok: true, payable: true, payment_hash: `0xroute-${invoice.length}` };
    },
    async sendPayment(invoice) {
      if (failNextSend) {
        failNextSend = false;
        throw new Error("socket hang up");
      }
      node.sent.push(invoice);
      return { payment_hash: `0xsent-${node.sent.length}`, status: "Created" };
    },
    // Reports each status in `statuses` in turn, then keeps repeating the last.
    statuses: ["Success"],
    async getPayment(paymentHash) {
      const status = node.statuses.length > 1 ? node.statuses.shift() : node.statuses[0];
      return {
        payment_hash: paymentHash,
        status,
        fee: "0x0",
        ...(status === "Failed" ? { failed_error: "no route to the recipient" } : {})
      };
    }
  };
  return node;
}

// Mints mock invoices and records, per invoice string, what a Fiber node would
// read back from it. `tamper` plays a hostile resolver: it changes what the
// invoice really contains while the resolver's response stays as it was.
class LedgerInvoiceAdapter extends MockInvoiceAdapter {
  constructor(ledger, tamper) {
    super();
    this.ledger = ledger;
    this.tamper = tamper ?? ((invoice) => invoice);
  }

  async createInvoice(input) {
    const issued = await super.createInvoice(input);
    const isToken = input.asset.asset_type !== "ckb";
    const honest = {
      currency: FIBER_CURRENCIES[input.offer.network],
      amount: `0x${BigInt(input.amount).toString(16)}`,
      signature: "0x00",
      data: {
        timestamp: `0x${Date.now().toString(16)}`,
        payment_hash: issued.payment_hash,
        attrs: [
          { description: formatInvoiceDescription(input.offer, input.resolutionId) },
          { expiry_time: { secs: issued.expiry_seconds, nanos: 0 } },
          { payee_public_key: input.offer.node_id },
          ...(isToken ? [{ udt_script: hex(serializeCkbScript(tokenScript)) }] : [])
        ]
      }
    };
    this.ledger.set(issued.invoice, this.tamper(honest, { isToken }));
    return issued;
  }
}

function setAttr(invoice, name, value) {
  const attrs = invoice.data.attrs.filter((attribute) => !(name in attribute));
  return { ...invoice, data: { ...invoice.data, attrs: [...attrs, { [name]: value }] } };
}

function dropAttr(invoice, name) {
  return { ...invoice, data: { ...invoice.data, attrs: invoice.data.attrs.filter((attribute) => !(name in attribute)) } };
}

function hex(bytes) {
  return `0x${Buffer.from(bytes).toString("hex")}`;
}

async function withResolver(callback, options = {}) {
  const ledger = new Map();
  const server = createServer({
    store: new InMemoryOfferStore(),
    invoiceAdapter: options.invoiceAdapter ?? new LedgerInvoiceAdapter(ledger, options.tamper),
    // Offers here come from the demo offer route, which exists only in demo mode.
    demoMode: true,
    topologyClient: false,
    workers: false,
    logger: { error() {}, info() {} }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { address, port } = server.address();
  const baseUrl = `http://${address}:${port}`;
  try {
    await callback({ baseUrl, server, ledger, client: new FiberOffersClient({ resolverUrl: baseUrl }) });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}
