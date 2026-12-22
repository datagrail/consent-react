/**
 * Decision times for the Universal Consent stale-re-sync guard (TRUST-3225, the React Native port of
 * consent-banner TRUST-3154). A decision time is WHEN the user made a consent choice, in unix seconds
 * (the resolution `decision_ts` has on the wire). The edge's per-category merge is decision-time
 * last-writer-wins, so a write must carry the time of the choice, never the time of the request.
 */

/** Unix seconds now. */
export const nowSeconds = (): number => Math.floor(Date.now() / 1000);

/**
 * The edge's own future clamp on a stored decision time (edge now + 300 s). It is also the edge's
 * signature window: a write signed more than 300 s from edge time is rejected, so a device can only
 * write while its clock is within 300 s of the edge's.
 */
export const DECISION_TS_FUTURE_TOLERANCE_SECONDS = 300;

/**
 * How far ahead of this device's clock a record's or a STORED decision time may be and still be
 * read. A record's time is at most edge now + 300 (the clamp), and a device that can still write is
 * at most 300 s behind the edge, so a real record time is at most 600 s ahead of this clock
 * (TRUST-3461). An adopted record's time can sit there, and the monotonic stamp of a choice made
 * right after it must stay readable, or the fresh choice would read as unknown and lose to the
 * record it follows. Twice the clamp covers both and still rejects a stamp from a since-corrected
 * clock.
 */
export const DECISION_TS_STORED_TOLERANCE_SECONDS = 2 * DECISION_TS_FUTURE_TOLERANCE_SECONDS;

/**
 * A record's `updated_at` (ISO-8601, the latest `decision_ts` across all of the record's per-category
 * registers) as unix seconds, or `null` when it is absent, unparseable, negative, or more than
 * DECISION_TS_STORED_TOLERANCE_SECONDS ahead of this clock. An unknown time is the revocation-safe
 * value: it never out-ranks anything.
 */
export function recordDecisionTs(updatedAt: string | null | undefined): number | null {
  if (typeof updatedAt !== 'string') {
    return null;
  }
  const ms = Date.parse(updatedAt);
  if (!Number.isFinite(ms) || ms < 0) {
    return null;
  }
  const seconds = Math.floor(ms / 1000);
  return seconds <= nowSeconds() + DECISION_TS_STORED_TOLERANCE_SECONDS ? seconds : null;
}
