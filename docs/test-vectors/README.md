# Conformance Test Vectors

`v1.json` holds fixed inputs and the exact outputs an implementation of the
Fiber Offers v1 format must produce for them, together with inputs it must
refuse. The format itself is specified in [`../spec-v1.md`](../spec-v1.md).

An implementation conforms when it reproduces every output in the file and
refuses every invalid case. Matching the reference implementation's error
codes is recommended, not required.

## Checking an implementation

Two implementations in this repository are checked against the file:

```bash
node --test packages/protocol/test/vectors.test.js   # @fiber-offers/protocol
python3 docs/test-vectors/verify.py                  # independent, in Python
```

`verify.py` needs the `cryptography` package, version 48 or newer for the
ML-DSA-65 of hybrid offers (`pip install "cryptography>=48"`). With an older
one it says so and stops.

A fixed list of cases can only pin down the cases someone thought of. So the
two implementations are also compared directly
(`packages/protocol/test/independent-verifier.test.js`): each valid offer in
the file is changed in one place, some 19,000 ways in all, and both must give
the same verdict on every result. `verify.py --offers` reads one offer per
line and answers `accept` or `refuse` for each, judging its form only;
`--signed-offers` verifies in full. Another implementation can be compared the
same way.

`verify.py` was written from the specification and shares no code with the
JavaScript package. It exists to show that the specification is complete
enough to implement elsewhere, and it is a compact second reference to read
when porting: canonical JSON, Bech32m, signature checks, the canonical-form
rules and the CKB type script hash are each a short function.

## What the file contains

| Section | Cases | What is fixed |
| --- | --- | --- |
| `keys` | 3 | Ed25519 test keys, each derived from a published seed label (`seed = SHA-256(label)`), as PEM and as the raw 32-byte public key. The subscriber key carries its subscription ID |
| `pq_keys` | 3 | The ML-DSA-65 halves of the same three keys, from their own seed labels (FIPS 204 key generation from the 32-byte seed): the public key in base64url, its `pq_key` commitment, and the private key as PKCS #8 PEM (RFC 9881, seed form). The subscriber key carries its hybrid subscription ID |
| `canonical_json` | 8 | `input_json` and its canonical text: key order (including number-like keys and non-ASCII keys), escaping, a member named `__proto__` |
| `type_script_hashes` | 3 | A CKB script and the `type_script_hash` an offer carries for it |
| `valid_offers` | 15 | For each offer: the ID preimage, the ID, the signing payload, the signature, the canonical JSON, and the encoded form in lowercase and uppercase. The hybrid offer also carries its `pq_proof` and the context string it is signed under |
| `normalization` | 1 | Loosely written input and the offer ID it must normalize to |
| `invalid_offers` | 48 | Offers that must be refused, most of them validly signed: non-canonical spellings, a P-256 key, a key of small order, malformed `pq_key` commitments, unknown fields, contradictory terms, content nested too deep, malformed fallback resolver lists, a malformed signature object, an unsigned `__proto__` member |
| `invalid_encoded_offers` | 11 | Strings that must be refused: damaged, mixed case, another prefix, a body that is not the canonical JSON |
| `resolution_requests` | 11 | A request against an offer at a given time, and what it resolves to or why it is refused |
| `pq_proofs` | 10 | Post-quantum proofs for the hybrid offer, and whether they hold: deterministic, one made by OpenSSL, none, another key's, another offer's, one without the context string, and malformed ones. One more, with its own `offer`, is committed to an ML-DSA-65 key whose t1 is zero and carries a proof made without any secret, which FIPS 204 verification alone accepts |
| `revocations` | 12 | Revocation proofs at a given time, and whether they hold. Five are for the hybrid offer: signed by both keys, by the Ed25519 key alone, with the post-quantum signature removed, by another ML-DSA-65 key, over other terms |
| `recurrence_requests` | 13 | Signed cycle requests for a recurring offer, and whether they hold. Five are a hybrid subscription's |

Every vector has a `name`; many have a `note` saying what it is for. Unless a
vector gives its own `now`, the current time is the file's top-level `now`
(unix seconds).

`invalid_offers` entries carry the offer as a JSON object in `offer`, except
where the case depends on the JSON text itself (a member named `__proto__`),
which is given as a string in `offer_json`.

## The test keys

The keys in the file are public. They are derived from the labels printed
beside them and exist only so that signatures can be reproduced. Never use
them for a real offer.

## Changing the file

The file is the reference and is frozen: a change to a case in it is a change
to the format. Cases can be added where the specification was found to leave
something open, or for a part of it added since that readers may ignore;
`vectors_version` counts those revisions. Revision 2 added the
four cases at the nesting-depth limit and changed no earlier case.
Revision 3 added the fallback resolvers of specification 2.8 (one valid offer,
seven invalid ones and the `fallback_resolvers` limit) and changed no earlier
case. Revision 4 added an offer whose key is a point of small order, carrying
the one signature that verifies under it for every message (specification
4.2), and changed no earlier case. Revision 5 added hybrid post-quantum keys
(specification 2.9, 4.5, 11.1 and 12): `pq_keys`, a hybrid offer, `pq_proofs`,
six malformed `pq_key` commitments, five hybrid revocations and five hybrid
cycle requests, and an offer committed to an ML-DSA-65 key whose t1 is zero
(specification 4.5). Its ML-DSA-65 signatures use FIPS 204's deterministic variant,
so the file can be reproduced; producers sign hedged. It changed no earlier
case. `scripts/generate-test-vectors.js` documents how it was produced and
reproduces it byte for byte. It keeps the two vectors that cannot be
regenerated identically from the committed file: the P-256 signature and the
post-quantum proof made by OpenSSL, both randomized.
