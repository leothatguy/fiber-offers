-- A hybrid offer's post-quantum proof (docs/spec-v1.md, sections 2.9 and 4.5):
-- its ML-DSA-65 public key and signature. It is not part of the offer or its ID,
-- so it is kept beside it, and served with it. NULL for a classical offer.
ALTER TABLE fiber_offers ADD COLUMN IF NOT EXISTS pq_proof jsonb;
