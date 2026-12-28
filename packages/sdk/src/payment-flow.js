import { fiberNodeError, normalizeFiberPaymentFailure } from "./failures.js";
import { fiberPaymentStatus, waitForFiberPayment } from "./fiber-payment.js";
import { verifyInvoiceForOffer } from "./invoice-verification.js";
import { newIdempotencyKey, ResolverFailover } from "./resolver-failover.js";
import {
  decodeOffer,
  isEncodedOffer,
  offerResolverUrls,
  validateResolutionRequest,
  verifyOffer
} from "@fiber-offers/protocol";

// Runs a payment from a signed offer to a sent Fiber payment, treating the
// resolver as untrusted: the offer's signature is checked, the resolver must be
// one the offer names, and the invoice it returns is read by the payer's own
// node and matched against the offer before any funds move.
//
// An offer may list fallback resolvers (specification 2.8). When the resolver
// in use cannot be reached, times out or fails with a 5xx, the request goes to
// the next one the offer lists, with the same idempotency key. Never on a 4xx.
export class FiberPaymentFlowClient {
  constructor(options = {}) {
    this.resolver = options.resolverClient ?? options.resolver;
    this.paymentClient = options.paymentClient ?? options.payerPaymentClient;
    // For tests and local setups where the resolver is reached at a different
    // address than the one signed into the offer.
    this.allowResolverMismatch = Boolean(options.allowResolverMismatch);
    // For paying through a resolver that predates invoice binding. Such an
    // invoice cannot be told apart from one issued for another order.
    this.allowUnboundInvoices = Boolean(options.allowUnboundInvoices);
    // Pay only hybrid offers, verified with both of their keys
    // (specification 2.9). Hybrid offers are always verified that way.
    this.requirePostQuantum = Boolean(options.requirePostQuantum);

    if (!this.resolver) {
      throw new Error("FiberPaymentFlowClient requires a resolverClient");
    }
  }

  // The signed offer behind an encoded offer, an offer object or an offer ID,
  // verified as a payment would verify it: a hybrid offer with its
  // post-quantum proof, fetched from the offer's resolvers when not passed.
  // Returns { offer, pq_proof }. The recurring scheduler uses it to approve.
  async verifiedOffer(offerOrId) {
    const { offer, pqProof } = await this.#signedOffer(offerOrId);
    if (!offer) {
      const error = new Error("this resolver client cannot fetch the offer to verify it");
      error.code = "OFFER_UNAVAILABLE";
      throw error;
    }
    return { offer, ...(pqProof ? { pq_proof: pqProof } : {}) };
  }

  async preparePayment(offerOrId, request, givenOptions = {}) {
    const candidateOffer = peekSignedOffer(offerOrId);
    if (candidateOffer) {
      const mismatch = this.#checkResolverMismatch(candidateOffer, request, givenOptions);
      if (mismatch) return mismatch;
    }
    const { offerId: offerReference, offer } = await this.#signedOffer(offerOrId);

    if (offer) {
      const blocked = this.#checkBeforeContact(offer, request, givenOptions);
      if (blocked) return blocked;
    }

    const resolvers = this.#resolversFor(offer);
    // Moving to another resolver is only safe when it can recognise the
    // request as one already made, so a key is made when none was given.
    const options =
      resolvers.canFailOver && !givenOptions.idempotencyKey
        ? { ...givenOptions, idempotencyKey: newIdempotencyKey() }
        : givenOptions;
    // An error thrown on the way carries the key, so the caller can repeat
    // the same request later.
    const contact = async (call) => {
      try {
        return await resolvers.run(call);
      } catch (error) {
        if (options.idempotencyKey && error && typeof error === "object") error.idempotency_key ??= options.idempotencyKey;
        throw error;
      }
    };
    const via = () => resolverReport(resolvers, options);

    const initialReadiness = options.skipInitialReadiness
      ? undefined
      : await contact((resolver) => resolver.checkPayment(offerReference, request, invoiceRequestOptions(options)));

    if (initialReadiness && !initialReadiness.ready && options.requireInitialReadiness !== false) {
      return paymentFlowResult({
        ok: false,
        status: "blocked_before_invoice",
        request,
        readiness: initialReadiness,
        failure: failureFromReadiness(initialReadiness),
        ...via()
      });
    }

    const invoice = await requestInvoiceAcross(resolvers, contact, options, (resolver) =>
      resolver.requestInvoice(offerReference, request, invoiceRequestOptions(options))
    );
    const invoiceValue = invoice.invoice?.invoice ?? invoice.invoice;
    if (!invoiceValue) {
      return paymentFlowResult({
        ok: false,
        status: "invoice_unavailable",
        request,
        invoice,
        ...via(),
        failure: {
          code: "INVOICE_UNAVAILABLE",
          summary: "The resolver did not return a Fiber invoice for this payment request.",
          next_actions: ["Inspect the resolver invoice adapter response."]
        }
      });
    }

    const verification = await this.#verifyInvoice(offer, request, invoice, invoiceValue, options);
    if (verification.attempted && !verification.verified) {
      return paymentFlowResult({
        ok: false,
        status: "invoice_rejected",
        request,
        invoice,
        invoice_verification: verification,
        failure: verification.failure,
        next_action: "do_not_pay",
        ...via()
      });
    }

    const invoiceReadiness = await contact((resolver) =>
      resolver.checkPayment(
        offerReference,
        {
          ...request,
          ...resolverRouteOptions(options),
          invoice: invoiceValue
        },
        invoiceRequestOptions(options)
      )
    );
    const routeCheck = await routeCheckForInvoice(invoiceReadiness, invoiceValue, this.paymentClient, options);
    const readiness = mergeRouteCheck(invoiceReadiness, routeCheck);

    return paymentFlowResult({
      ok: Boolean(readiness.ready && readiness.payable),
      status: readiness.ready && readiness.payable ? "ready_to_send" : "blocked_after_invoice",
      request,
      invoice,
      invoice_verification: verification,
      readiness,
      route_check: routeCheck,
      failure: readiness.ready && readiness.payable ? undefined : readiness.failure ?? failureFromReadiness(readiness),
      ...via()
    });
  }

  // Prepares and, with `execute: true`, sends. With `confirm: true` it also
  // waits for the node to report the payment settled, and ends in
  // payment_succeeded or payment_failed instead of payment_sent.
  async payOffer(offerOrId, request, options = {}) {
    const prepared = await this.preparePayment(offerOrId, request, options);
    return this.executePrepared(prepared, options);
  }

  // The sending half of payOffer, for callers that need to act between
  // preparing and sending, such as recording the payment hash first.
  async executePrepared(prepared, options = {}) {
    if (!prepared.ok) return prepared;

    if (!options.execute) {
      return paymentFlowResult({
        ...prepared,
        status: "ready_to_send",
        execute_required: true,
        next_action: "call_pay_offer_with_execute_true"
      });
    }

    if (!this.paymentClient) {
      return paymentFlowResult({
        ...prepared,
        ok: false,
        status: "payment_client_required",
        failure: {
          code: "PAYMENT_CLIENT_REQUIRED",
          summary: "A payer Fiber payment client is required to execute the payment.",
          next_actions: ["Construct FiberPaymentFlowClient with paymentClient before calling payOffer with execute=true."]
        }
      });
    }

    // Funds only move for an invoice that was matched against the signed offer.
    if (!prepared.invoice_verification?.verified && !options.skipInvoiceVerification) {
      return paymentFlowResult({
        ...prepared,
        ok: false,
        status: "invoice_unverified",
        failure: {
          code: "INVOICE_NOT_VERIFIED",
          summary:
            prepared.invoice_verification?.summary ??
            "The invoice could not be checked against the signed offer, so it was not paid.",
          next_actions: [
            "Pass the signed offer (or its encoded form) to payOffer, or use a resolver client that can fetch it.",
            "Use a payment client that supports parse_invoice."
          ]
        },
        next_action: "do_not_pay"
      });
    }

    const invoiceValue = prepared.invoice.invoice?.invoice ?? prepared.invoice.invoice;
    try {
      const payment = await this.paymentClient.sendPayment(invoiceValue, paymentOptions(options));
      const sent = paymentFlowResult({
        ...prepared,
        ok: true,
        status: "payment_sent",
        payment,
        payment_hash: payment?.payment_hash ?? prepared.invoice?.payment_hash ?? prepared.route_check?.payment_hash,
        fee: payment?.fee ?? prepared.route_check?.fee,
        next_action: "poll_payment_status"
      });
      return this.#settle(sent, options);
    } catch (error) {
      const failure = normalizeFiberPaymentFailure(error, {
        stage: "send_payment",
        diagnostics: prepared.readiness?.topology?.diagnostics
      });
      return paymentFlowResult({
        ...prepared,
        ok: false,
        status: "payment_failed",
        failure,
        next_action: "fix_request"
      });
    }
  }

  // Checks whether a sent payment has settled. Resolves to a result whose status
  // is payment_succeeded, payment_failed, payment_pending (not settled by the
  // deadline; check again later) or payment_unknown (the node has no record).
  async confirmPayment(paymentHash, options = {}) {
    if (!paymentHash) {
      return {
        ok: false,
        status: "payment_unknown",
        failure: { code: "PAYMENT_HASH_REQUIRED", summary: "No payment hash was available to look the payment up." }
      };
    }
    const getPayment =
      typeof this.paymentClient?.getPayment === "function"
        ? (hash) => this.paymentClient.getPayment(hash)
        : undefined;
    if (!getPayment) {
      return {
        ok: false,
        status: "payment_unknown",
        payment_hash: paymentHash,
        failure: {
          code: "PAYMENT_CLIENT_CANNOT_CONFIRM",
          summary: "The payment client cannot report payment status (no getPayment)."
        }
      };
    }

    let outcome;
    try {
      outcome = await waitForFiberPayment(getPayment, paymentHash, {
        timeoutMs: options.confirmTimeoutMs,
        pollIntervalMs: options.confirmPollIntervalMs,
        sleep: options.sleep,
        now: options.now
      });
    } catch (error) {
      return {
        ok: false,
        status: "payment_unknown",
        payment_hash: paymentHash,
        failure: normalizeFiberPaymentFailure(error, { stage: "get_payment" }),
        next_action: "retry_payment"
      };
    }
    return settledResult(paymentHash, outcome.payment, outcome.settled ? outcome.status : undefined);
  }

  // A node may already report the outcome in its send_payment reply. Otherwise
  // the payment is only "sent" until confirmed.
  async #settle(sent, options) {
    const immediate = fiberPaymentStatus(sent.payment);
    if (immediate === "Success" || immediate === "Failed") {
      return paymentFlowResult({ ...sent, ...settledResult(sent.payment_hash, sent.payment, immediate) });
    }
    if (!options.confirm) return sent;
    const confirmation = await this.confirmPayment(sent.payment_hash, options);
    return paymentFlowResult({
      ...sent,
      ...confirmation,
      payment: confirmation.payment ?? sent.payment,
      fee: confirmation.payment?.fee ?? sent.fee
    });
  }

  // The signed offer behind whatever the caller passed: an encoded offer, a
  // signed offer object (or a resolver's answer, with its pq_proof), or an
  // offer ID (fetched from the resolver). Whichever way it arrives its
  // signatures are checked here: a hybrid offer's with its post-quantum proof,
  // fetched from the offer's resolvers when the caller did not pass it. An
  // offer's ID is the hash of its contents, so an ID alone still pins down
  // exactly one offer.
  async #signedOffer(offerOrId) {
    if (isEncodedOffer(offerOrId)) {
      return this.#verifiedOffer(decodeOffer(offerOrId));
    }

    const candidate = offerOrId && typeof offerOrId === "object" ? offerOrId.offer ?? offerOrId : undefined;
    if (candidate?.scheme && candidate?.signature) {
      return this.#verifiedOffer(candidate, offerOrId?.pq_proof);
    }

    const offerId = typeof offerOrId === "string" ? offerOrId : offerOrId?.offer_id;
    if (offerId && typeof this.resolver.getOffer === "function") {
      const resolved = await this.resolver.getOffer(offerId);
      const offer = assertVerifiedOffer(resolved?.offer, resolved?.pq_proof, this.requirePostQuantum);
      if (offer.offer_id !== offerId) {
        const error = new Error("resolver returned a different offer than the one requested");
        error.code = "RESOLVED_OFFER_MISMATCH";
        throw error;
      }
      return { offerId, offer, pqProof: resolved?.pq_proof };
    }

    // A resolver client that cannot fetch offers: the flow can prepare a
    // payment but has nothing to verify the invoice against.
    return { offerId: offerOrId, offer: undefined };
  }

  // An offer the caller holds. Its post-quantum proof, when it is a hybrid
  // offer and the caller did not pass one, comes from the offer's resolvers,
  // which serve it with the offer (specification 7.1), tried as invoice
  // requests are. A resolver's getOffer verifies what it returns.
  async #verifiedOffer(offer, pqProof = undefined) {
    let proof = pqProof;
    if (proof === undefined && needsProof(offer)) {
      const resolvers = this.#resolversFor(offer);
      const resolved = await resolvers.run(async (client) => {
        if (typeof client.getOffer !== "function") {
          const error = new Error("a hybrid offer needs its post-quantum proof, and this resolver client cannot fetch it");
          error.code = "PQ_PROOF_REQUIRED";
          throw error;
        }
        return client.getOffer(offer.offer_id);
      });
      proof = resolved?.offer?.offer_id === offer.offer_id ? resolved.pq_proof : undefined;
    }
    const verified = assertVerifiedOffer(offer, proof, this.requirePostQuantum);
    return { offerId: verified.offer_id, offer: verified, pqProof: proof };
  }

  // The resolvers this payment may use, in the order to try them. For an offer
  // in hand and a resolver client that can address other resolvers
  // (forResolver), that is every resolver the offer lists: the configured one
  // first when the offer lists it, then the rest in the offer's order. With no
  // resolver configured, the offer's own order from resolver_url. Otherwise,
  // only the configured resolver.
  #resolversFor(offer) {
    const configuredUrl = trimTrailingSlash(this.resolver.resolverUrl);
    const configured = { url: configuredUrl, client: this.resolver };
    if (!offer || typeof this.resolver.forResolver !== "function") return new ResolverFailover([configured]);

    const urls = offerResolverUrls(offer);
    const listed = (url) => ({ url, client: this.resolver.forResolver(url) });
    if (!configuredUrl) return new ResolverFailover(urls.map(listed));

    const mine = urls.indexOf(configuredUrl);
    if (mine !== -1) return new ResolverFailover([configured, ...urls.filter((_, index) => index !== mine).map(listed)]);
    // Listed only by its host, under another path, which the origin check
    // allows: tried first under its own address, then every listed resolver.
    // Not listed at all, which only allowResolverMismatch allows: alone.
    const sameOrigin = urls.some((url) => originOf(url) === originOf(configuredUrl));
    return new ResolverFailover(sameOrigin ? [configured, ...urls.map(listed)] : [configured]);
  }

  // Checks that need no network: the resolver being used is one the offer
  // signed, and the request fits the offer's signed terms.
  #checkResolverMismatch(offer, request, options) {
    let signed;
    try {
      signed = offerResolverUrls(offer).map(originOf);
    } catch {
      return undefined;
    }
    const contacted = originOf(this.resolver.resolverUrl);
    if (
      contacted &&
      !signed.includes(contacted) &&
      !this.allowResolverMismatch &&
      !options.allowResolverMismatch
    ) {
      return paymentFlowResult({
        ok: false,
        status: "resolver_mismatch",
        request,
        failure: {
          code: "RESOLVER_URL_MISMATCH",
          summary: "This resolver is not one the signed offer names.",
          details: {
            offer_resolver: signed[0],
            ...(signed.length > 1 ? { offer_resolvers: signed } : {}),
            contacted_resolver: contacted
          },
          next_actions: ["Request the invoice from the resolver_url signed into the offer, or one of its fallback_resolvers."]
        },
        next_action: "do_not_pay"
      });
    }
    return undefined;
  }

  #checkBeforeContact(offer, request, options) {
    const mismatch = this.#checkResolverMismatch(offer, request, options);
    if (mismatch) return mismatch;

    try {
      validateResolutionRequest(offer, request);
    } catch (error) {
      return paymentFlowResult({
        ok: false,
        status: "blocked_before_invoice",
        request,
        failure: {
          code: error.code ?? "INVALID_REQUEST",
          summary: error.message,
          next_actions: ["Change the amount or asset to one the offer accepts."]
        },
        next_action: "fix_request"
      });
    }
    return undefined;
  }

  async #verifyInvoice(offer, request, invoice, invoiceValue, options = {}) {
    if (!offer) {
      return {
        attempted: false,
        verified: false,
        code: "OFFER_NOT_AVAILABLE",
        summary: "The signed offer was not available, so the invoice was not checked against it."
      };
    }
    if (typeof this.paymentClient?.parseInvoice !== "function") {
      return {
        attempted: false,
        verified: false,
        code: "PAYMENT_CLIENT_REQUIRED",
        summary: "No payer node client was available to read the invoice, so it was not checked against the offer."
      };
    }

    let parsed;
    try {
      parsed = await this.paymentClient.parseInvoice(invoiceValue);
    } catch (error) {
      // A node that cannot be reached is a different problem from a node that
      // says the invoice is not an invoice.
      const unavailable = error?.retryable === true;
      return {
        attempted: true,
        verified: false,
        failure: {
          code: unavailable ? "INVOICE_VERIFICATION_UNAVAILABLE" : "INVOICE_UNPARSEABLE",
          summary: unavailable
            ? "The payer node could not be reached to read the invoice."
            : "The payer node could not read the invoice the resolver returned.",
          fiber_error: fiberNodeError(error),
          next_actions: unavailable
            ? ["Check the payer node and retry."]
            : ["Do not pay this invoice.", "Request a new invoice."]
        }
      };
    }

    const outcome = verifyInvoiceForOffer({
      offer,
      request,
      parsed,
      expectedPaymentHash: invoice.payment_hash,
      expectedResolutionId: invoice.resolution_id,
      requireBinding: !(this.allowUnboundInvoices || options.allowUnboundInvoices)
    });
    return {
      attempted: true,
      verified: outcome.ok,
      checks: outcome.checks,
      invoice: outcome.invoice,
      ...(outcome.failure ? { failure: outcome.failure } : {})
    };
  }
}

function peekSignedOffer(offerOrId) {
  if (isEncodedOffer(offerOrId)) {
    try {
      return decodeOffer(offerOrId);
    } catch {
      return undefined;
    }
  }
  const candidate = offerOrId && typeof offerOrId === "object" ? offerOrId.offer ?? offerOrId : undefined;
  return candidate?.scheme && candidate?.signature ? candidate : undefined;
}

function settledResult(paymentHash, payment, status) {
  if (status === "Success") {
    return { ok: true, status: "payment_succeeded", payment, payment_hash: paymentHash, next_action: "done" };
  }
  if (status === "Failed") {
    return {
      ok: false,
      status: "payment_failed",
      payment,
      payment_hash: paymentHash,
      failure: {
        code: "PAYMENT_FAILED",
        summary: payment?.failed_error
          ? `The Fiber payment failed: ${payment.failed_error}`
          : "The Fiber payment failed after it was sent.",
        fiber_error: payment?.failed_error ? { message: payment.failed_error } : undefined,
        next_actions: ["Check route liquidity and retry; a failed payment moved no funds."]
      },
      next_action: "retry_payment"
    };
  }
  // Accepted by the node and still in flight.
  return { ok: true, status: "payment_pending", payment, payment_hash: paymentHash, next_action: "poll_payment_status" };
}

// Whether an offer, sound in every other way, is a hybrid offer whose
// post-quantum proof has yet to be obtained.
function needsProof(offer) {
  try {
    return verifyOffer(offer).code === "PQ_PROOF_REQUIRED";
  } catch {
    return false;
  }
}

function assertVerifiedOffer(offer, pqProof = undefined, requirePostQuantum = false) {
  let verification;
  try {
    verification = verifyOffer(offer, { pqProof, requirePostQuantum });
  } catch (error) {
    verification = { ok: false, code: error.code ?? "INVALID_OFFER", message: error.message };
  }
  if (!verification.ok) {
    const error = new Error(verification.message);
    error.code = verification.code;
    throw error;
  }
  return offer;
}

// The invoice request, through the failover. A resolver that timed out may
// still be issuing the invoice. The next resolver, reading the same records,
// then answers 409 INVOICE_REQUEST_IN_PROGRESS for the same key; asked again a
// little later, it returns the invoice the first one issued. So when this
// request moved on from a resolver that was down, that answer is waited out a
// few times instead of being reported.
async function requestInvoiceAcross(resolvers, contact, options, call) {
  const delays = options.inProgressRetryDelaysMs ?? [1000, 2000, 4000];
  const failuresBefore = resolvers.failures.length;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await contact(call);
    } catch (error) {
      const movedOn = resolvers.failures.length > failuresBefore;
      if (error?.code !== "INVOICE_REQUEST_IN_PROGRESS" || !movedOn || attempt >= delays.length) throw error;
      await wait(delays[attempt], options);
    }
  }
}

function wait(ms, options) {
  if (typeof options.sleep === "function") return options.sleep(ms);
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Which resolver the result came from, the idempotency key the requests
// carried, and what each resolver skipped on the way answered.
function resolverReport(resolvers, options) {
  return {
    resolver_url: resolvers.resolverUrl || undefined,
    idempotency_key: options.idempotencyKey,
    resolver_failures: resolvers.failures.length > 0 ? [...resolvers.failures] : undefined
  };
}

function trimTrailingSlash(value) {
  return typeof value === "string" ? value.replace(/\/+$/, "") : "";
}

function originOf(url) {
  if (typeof url !== "string" || url.length === 0) return undefined;
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

async function routeCheckForInvoice(readiness, invoice, paymentClient, options) {
  if (readiness?.route_check && !options.forceLocalDryRun) return readiness.route_check;
  if (!paymentClient) return readiness?.route_check;
  return paymentClient.checkPaymentRoute(invoice, paymentOptions(options));
}

function mergeRouteCheck(readiness, routeCheck) {
  if (!routeCheck || routeCheck === readiness?.route_check) return readiness;

  const ready = Boolean(readiness?.ready && routeCheck.ok);
  const routeCheckEntry = routeCheck.ok
    ? {
        id: "route_dry_run",
        status: "pass",
        message: "Fiber send_payment dry-run accepted this invoice."
      }
    : {
        id: "route_dry_run",
        status: "fail",
        message: routeCheck.failure?.summary ?? "Fiber send_payment dry-run rejected this invoice.",
        code: routeCheck.failure?.code,
        details: {
          fiber_error: routeCheck.failure?.fiber_error,
          route_context: routeCheck.failure?.route_context
        },
        likely_causes: routeCheck.failure?.likely_causes,
        next_actions: routeCheck.failure?.next_actions
      };

  return cleanUndefined({
    ...readiness,
    ready,
    ok: ready,
    payable: ready,
    confidence: ready ? "high" : "low",
    code: ready ? readiness?.code : routeCheck.failure?.code,
    summary: ready
      ? "Fiber dry-run passed; this invoice is payable from the payer node."
      : routeCheck.failure?.summary ?? readiness?.summary,
    checks: replaceCheck(readiness?.checks ?? [], routeCheckEntry),
    blockers: ready ? readiness?.blockers ?? [] : [...(readiness?.blockers ?? []), issueFromRouteFailure(routeCheck.failure)],
    route_check: routeCheck,
    failure: ready ? readiness?.failure : routeCheck.failure ?? readiness?.failure,
    next_action: ready ? "send_payment" : "fix_request"
  });
}

function paymentFlowResult(result) {
  const failure = result.failure;
  return cleanUndefined({
    ok: result.ok,
    status: result.status,
    request: result.request,
    invoice: result.invoice,
    invoice_verification: result.invoice_verification,
    readiness: result.readiness,
    route_check: result.route_check,
    payment: result.payment,
    payment_hash: result.payment_hash,
    fee: result.fee,
    resolver_url: result.resolver_url,
    resolver_failures: result.resolver_failures,
    idempotency_key: result.idempotency_key,
    execute_required: result.execute_required,
    next_action: result.next_action ?? result.readiness?.next_action,
    failure
  });
}

function resolverRouteOptions(options) {
  return cleanUndefined({
    timeout_seconds: options.timeout_seconds ?? options.timeoutSeconds,
    max_fee_amount: options.max_fee_amount ?? options.maxFeeAmount,
    max_fee_rate: options.max_fee_rate ?? options.maxFeeRate,
    max_parts: options.max_parts ?? options.maxParts,
    trampoline_hops: options.trampoline_hops ?? options.trampolineHops,
    hop_hints: options.hop_hints ?? options.hopHints,
    udt_type_script: options.udt_type_script ?? options.udtTypeScript,
    allow_self_payment: options.allow_self_payment ?? options.allowSelfPayment,
    custom_records: options.custom_records ?? options.customRecords
  });
}

function paymentOptions(options) {
  return cleanUndefined({
    timeoutSeconds: options.timeout_seconds ?? options.timeoutSeconds,
    maxFeeAmount: options.max_fee_amount ?? options.maxFeeAmount,
    maxFeeRate: options.max_fee_rate ?? options.maxFeeRate,
    maxParts: options.max_parts ?? options.maxParts,
    trampolineHops: options.trampoline_hops ?? options.trampolineHops,
    hopHints: options.hop_hints ?? options.hopHints,
    udtTypeScript: options.udt_type_script ?? options.udtTypeScript,
    allowSelfPayment: options.allow_self_payment ?? options.allowSelfPayment,
    customRecords: options.custom_records ?? options.customRecords
  });
}

function invoiceRequestOptions(options) {
  return options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : undefined;
}

function failureFromReadiness(readiness) {
  if (!readiness) return undefined;
  return cleanUndefined({
    code: readiness.code ?? readiness.blockers?.[0]?.code,
    summary: readiness.summary ?? readiness.blockers?.[0]?.summary,
    likely_causes: readiness.failure?.likely_causes,
    next_actions: readiness.next_actions ?? readiness.failure?.next_actions,
    fiber_error: readiness.failure?.fiber_error
  });
}

function issueFromRouteFailure(failure) {
  return cleanUndefined({
    code: failure?.code ?? "ROUTE_DRY_RUN_FAILED",
    summary: failure?.summary ?? "Fiber send_payment dry-run rejected this invoice.",
    details: {
      fiber_error: failure?.fiber_error,
      route_context: failure?.route_context
    },
    likely_causes: failure?.likely_causes,
    next_actions: failure?.next_actions
  });
}

function replaceCheck(checks, replacement) {
  const withoutExisting = checks.filter((check) => check.id !== replacement.id);
  return [...withoutExisting, cleanUndefined(replacement)];
}

function cleanUndefined(value) {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined));
}
