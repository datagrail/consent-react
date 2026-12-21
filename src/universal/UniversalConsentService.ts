import type { ConsentConfig } from '../types';
import { ConsentError } from '../types';
import type { NetworkService } from '../network/NetworkService';
import { generateNonceHex } from '../storage/uuid';
import { computeUserHash } from './userHash';
import { sha256Hex } from './sha256';
import { nowSeconds } from './decisionTs';
import type {
  SignatureProvider,
  UniversalConsentPreferences,
  UniversalConsentRecord,
} from './types';

const PLATFORM = 'react-native';

/**
 * Upper bound on how long the SDK waits for the customer's `getSignature` provider before it gives
 * up on a Universal Consent write. The provider calls the customer's own backend, which the SDK
 * does not control, so an unresponsive or hung backend must not stall the write indefinitely.
 * Mirrors {@link NetworkService}'s default request timeout and the cross-SDK signer ceiling.
 */
const SIGNATURE_TIMEOUT_MS = 30_000;

/**
 * Race a promise against a finite timer. On timeout, rejects with a `TIMEOUT` {@link ConsentError}
 * rather than hanging, and always clears the timer so a settled promise cannot leak it. Kept in the
 * spirit of {@link NetworkService}'s `AbortController`/`setTimeout` timeout, applied to a
 * caller-supplied promise the SDK cannot abort.
 */
function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_resolve, reject) => {
    timeoutId = setTimeout(() => reject(new ConsentError('TIMEOUT', message)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timeoutId));
}

/**
 * Raw wire shape of a `GET /universal_consent` response, parsed into the camelCase
 * {@link UniversalConsentRecord}.
 *
 * Only the TOP-LEVEL keys are snake_case, mirroring the config endpoint's convention. The nested
 * `consent_preferences` object is camelCase inside (`isCustomised`, `cookieOptions`) because it
 * is stored and returned verbatim as the web SDK wrote it. Not a typo — do not "fix" either half
 * without changing the backend and the other SDKs.
 */
interface RawUniversalConsentRecord {
  status?: string;
  consent_preferences?: {
    isCustomised?: boolean;
    cookieOptions?: Record<string, boolean>;
  } | null;
  consent_mode?: string | null;
  ccpa_optout?: boolean;
  platform?: string | null;
  policy_name?: string | null;
  config_version?: string | null;
  updated_at?: string | null;
  gpc?: boolean;
  tcf_string?: string | null;
  gpp_string?: string | null;
}

/**
 * Reads and writes the Universal Consent store.
 *
 * Returns RAW, UNRECONCILED records — the server never computes an effective consent state.
 * Callers must apply signal reconciliation before acting on what comes back (see
 * `reconcileSignals`).
 */
/** Options for {@link UniversalConsentService}. */
export interface UniversalConsentServiceOptions {
  /**
   * Called synchronously with the exact `decision_ts` of every write, once it is certain to be sent
   * and before its first await (TRUST-3225). The one place the record's coming `updated_at` is
   * known, so a caller that must order later choices after it hooks here rather than re-deriving
   * the syncOptout gate and the request-time fallback at each call site. `identifier` is the raw
   * identifier the write is for, so a caller can tell whose record the time belongs to.
   */
  onBeforeWrite?: (decisionTs: number, identifier: string) => void;
  /**
   * Called synchronously with the same `decision_ts` and the write's user hash, once the hash is
   * computed and before the write is signed or sent (TRUST-3449). The hash is the record's key, so a
   * caller that must tell whose record the time belongs to matches on it rather than on the raw
   * identifier, which can differ in case or whitespace for the same record.
   */
  onWriteHashed?: (decisionTs: number, userHash: string) => void;
}

/** What a sent write resolved to. */
export interface UniversalConsentWriteResult {
  /** The record-level fields the edge kept a newer stored value for (`stale_fields` on a 200). */
  staleFields: string[];
  /** The `decision_ts` the write carried: the caller's, or the request time standing in for it. */
  decisionTs: number;
}

export class UniversalConsentService {
  constructor(
    private readonly network: NetworkService,
    private readonly options: UniversalConsentServiceOptions = {},
  ) {}

  /**
   * Universal Consent base URL. This endpoint is a CloudFront behavior, NOT a Rails route, so
   * it has NO `/api/v1/` prefix.
   */
  private static baseUrl(config: ConsentConfig): string {
    return `https://${config.privacyDomain}/universal_consent`;
  }

  private static requireProjectId(config: ConsentConfig): string {
    const projectId = config.consentProjectId;
    if (!projectId) {
      throw new ConsentError(
        'VALIDATION_ERROR',
        'consentProjectId is required for universal consent',
      );
    }
    return projectId;
  }

  /**
   * The Universal Consent user hash for `identifier` under this config — the same value `get` and
   * `save` put on the wire. Lets callers key device-local state (the identity binding) by hash
   * without ever persisting the raw identifier.
   *
   * @throws ConsentError `VALIDATION_ERROR` for a missing `consentProjectId` or an identifier that
   *   is empty after normalization; `NATIVE_ERROR` when the hashing bridge fails.
   */
  async userHash(config: ConsentConfig, identifier: string): Promise<string> {
    const projectId = UniversalConsentService.requireProjectId(config);
    return computeUserHash(config.dgCustomerId, projectId, identifier);
  }

  /**
   * Read a user's Universal Consent record for cross-device rehydration.
   *
   * `GET /universal_consent?customer_id=..&user_hash=..` with an `X-DG-Api-Key` header. Reads
   * are unsigned — only writes carry an HMAC.
   *
   * @returns the parsed record, or `null` when the server responds `{ "status": "not_found" }`.
   *   `null` means "no signal" — it is NOT an opt-out.
   * @throws ConsentError on network or parse failure.
   */
  async get(
    config: ConsentConfig,
    identifier: string,
    apiKey: string,
  ): Promise<UniversalConsentRecord | null> {
    const projectId = UniversalConsentService.requireProjectId(config);
    const userHash = await computeUserHash(config.dgCustomerId, projectId, identifier);

    const params = new URLSearchParams({
      customer_id: config.dgCustomerId,
      user_hash: userHash,
      // Same platform writes declare, so the edge classifies this read as the React Native
      // surface instead of guessing ios/android from the User-Agent (TRUST-3251).
      platform: PLATFORM,
    });
    const url = `${UniversalConsentService.baseUrl(config)}?${params.toString()}`;

    const response = await this.network.request({
      url,
      method: 'GET',
      headers: { 'X-DG-Api-Key': apiKey },
    });

    // NetworkService resolves on any status — it only rejects on transport failure — so a
    // non-2xx has to be checked here or a 500's error body would be parsed as a record.
    if (response.status < 200 || response.status >= 300) {
      throw new ConsentError(
        'NETWORK_ERROR',
        `Universal consent read failed with status ${response.status}`,
      );
    }

    let raw: RawUniversalConsentRecord;
    try {
      raw = JSON.parse(response.data) as RawUniversalConsentRecord;
    } catch {
      throw new ConsentError('PARSE_ERROR', 'Failed to parse universal consent response');
    }

    // A miss is `{"status":"not_found"}` with HTTP 200, not a 404. The global kill switch
    // produces the same response, so anything that is not an explicit "found" is a miss.
    if (raw.status !== 'found') {
      return null;
    }

    return {
      status: raw.status,
      consentPreferences: raw.consent_preferences
        ? {
            isCustomised: raw.consent_preferences.isCustomised ?? false,
            cookieOptions: raw.consent_preferences.cookieOptions ?? {},
          }
        : null,
      consentMode: raw.consent_mode ?? null,
      ccpaOptout: raw.ccpa_optout ?? false,
      platform: raw.platform ?? null,
      policyName: raw.policy_name ?? null,
      configVersion: raw.config_version ?? null,
      updatedAt: raw.updated_at ?? null,
      gpc: raw.gpc ?? false,
      tcfString: raw.tcf_string ?? null,
      gppString: raw.gpp_string ?? null,
    };
  }

  /**
   * Write a user's Universal Consent preferences for cross-device retrieval.
   *
   * `POST /universal_consent`. The SDK mints the `timestamp` (unix seconds) and a fresh per-write
   * `nonce` (32 lowercase hex), assembles the canonical
   * `"{customerId}:{userHash}:{timestamp}:{nonce}:{provDigest}"` string-to-sign, and hands it to
   * the customer's `getSignature` provider (which calls the
   * customer's own backend). The SDK does NOT compute the HMAC — the shared secret never touches
   * the device. It attaches `X-DG-Signature` / `X-DG-Key-Id` from the callback and the SDK-owned
   * `X-DG-Timestamp` / `X-DG-Nonce`, alongside `X-DG-Api-Key`.
   *
   * With no `getSignature` provided, the SDK falls back to a limited, API-key-only write: just
   * `X-DG-Api-Key`, no signature/timestamp/nonce headers.
   *
   * @param ccpaOptout the user's RAW local CCPA "Do Not Sell or Share" flag (set by
   *   `setCcpaOptout` or adopted from a record). Sent only when the `universalConsent.syncOptout`
   *   gate is on; with it off the body has no `ccpa_optout` key. Never derived from marketing consent or the
   *   device's ad-tracking signal — that signal is narrower than a do-not-sell choice.
   * @param decisionTs when the user made the choice being written, in unix seconds (TRUST-3225). Sent
   *   as the body's `decision_ts` with `is_explicit: true`, and signed into provDigest. When unknown
   *   (`null`/omitted: a choice stored before the SDK recorded decision times) the request timestamp
   *   stands in, which is exactly what the edge defaults a provenance-free write to.
   * @returns the record-level fields the edge kept a newer stored value for (`stale_fields` on a
   *   200), e.g. `['ccpa_optout']` when the record already holds a newer CCPA decision, and the
   *   `decision_ts` the write carried.
   *
   * `ccpaOptout: null`, or the syncOptout gate off, omits the field, leaving the record's register
   * untouched: the write carries no CCPA decision.
   */
  async save(
    config: ConsentConfig,
    identifier: string,
    preferences: UniversalConsentPreferences,
    apiKey: string,
    ccpaOptout: boolean | null,
    getSignature?: SignatureProvider,
    decisionTs?: number | null,
  ): Promise<UniversalConsentWriteResult> {
    // syncOptout is a feature gate, NOT the opt-out value itself (TRUST-2591). With it off the field
    // is left out entirely (TRUST-3381, as web and the native SDKs): a `false` would record "not
    // opted out" and could override a real opt-out made on another device. With it on, `null` omits
    // it too. `undefined` drops out of the JSON.
    const syncsCcpaOptout = config.universalConsent?.syncOptout === true;
    const ccpaField = !syncsCcpaOptout || ccpaOptout === null ? undefined : ccpaOptout;
    return this.post(config, identifier, apiKey, getSignature, decisionTs, (userHash, ts) => ({
      customer_id: config.dgCustomerId,
      user_hash: userHash,
      consent_preferences: {
        isCustomised: preferences.isCustomised,
        cookieOptions: preferences.cookieOptions,
      },
      consent_mode: config.consentMode,
      ccpa_optout: ccpaField,
      platform: PLATFORM,
      policy_name: config.consentPolicy.name,
      config_version: config.version,
      is_explicit: true,
      decision_ts: ts,
    }));
  }

  /**
   * Write the user's CCPA "Do Not Sell or Share" choice on its own (TRUST-3308): the body carries
   * `ccpa_optout` and provenance only, with an empty `cookieOptions` map and no `isCustomised` or
   * record metadata, so the edge advances the `ccpa_optout` register alone (same shape as
   * consent-banner#756). Dated at `decisionTs`, when the choice was made.
   *
   * With the `universalConsent.syncOptout` gate off this sends nothing and resolves `null`: the SDK
   * never puts the CCPA choice on the record then, and a dated "not opted out" could override a real
   * opt-out recorded on another device.
   *
   * @returns `null` when nothing was sent, else the record-level fields the edge kept a newer stored
   *   value for (`['ccpa_optout']` when the record already holds a newer CCPA decision).
   */
  async saveCcpaOptout(
    config: ConsentConfig,
    identifier: string,
    apiKey: string,
    write: { ccpaOptout: boolean; decisionTs: number; getSignature?: SignatureProvider },
  ): Promise<UniversalConsentWriteResult | null> {
    if (config.universalConsent?.syncOptout !== true) {
      return null;
    }
    return this.post(
      config,
      identifier,
      apiKey,
      write.getSignature,
      write.decisionTs,
      (userHash, ts) => ({
        customer_id: config.dgCustomerId,
        user_hash: userHash,
        consent_preferences: { cookieOptions: {} },
        ccpa_optout: write.ccpaOptout,
        is_explicit: true,
        decision_ts: ts,
      }),
    );
  }

  /** Sign (when a provider is given) and POST one write; `buildBody` gets the hash and decision time. */
  private async post(
    config: ConsentConfig,
    identifier: string,
    apiKey: string,
    getSignature: SignatureProvider | undefined,
    decisionTs: number | null | undefined,
    buildBody: (userHash: string, effectiveDecisionTs: number) => Record<string, unknown>,
  ): Promise<UniversalConsentWriteResult> {
    const projectId = UniversalConsentService.requireProjectId(config);

    // The SDK owns the timestamp (and nonce, below) and builds the string-to-sign; the customer's
    // backend only HMACs it, so the SDK-sent headers are the exact bytes that were signed.
    const timestamp = nowSeconds();
    // The write carries the TRUE time of the choice (TRUST-3225). Sending the request time instead
    // would let a stale device's re-sync out-rank a newer revocation made on another device, since
    // the edge's per-category merge is decision-time last-writer-wins.
    const effectiveDecisionTs = decisionTs ?? timestamp;
    // Before the first await, so a choice made while this write is in flight is already ordered
    // after the updated_at it gives the record.
    this.options.onBeforeWrite?.(effectiveDecisionTs, identifier);

    const userHash = await computeUserHash(config.dgCustomerId, projectId, identifier);
    this.options.onWriteHashed?.(effectiveDecisionTs, userHash);

    const headers: Record<string, string> = { 'X-DG-Api-Key': apiKey };

    if (getSignature) {
      const nonce = generateNonceHex();

      // Bind the write's provenance (is_explicit, decision_ts, actor_id) into the signed string so
      // an intermediary cannot rewrite it on an otherwise-valid request. The body carries
      // `is_explicit: true` and `decision_ts` and omits `actor_id`, so the triple the edge resolves
      // — and this digest — is is_explicit "true", decision_ts, actor_id "". `\n` (U+000A) delimits
      // the fields; actor_id is terminal so an embedded delimiter cannot forge the digest. Must stay
      // byte-identical to the edge/other SDKs — the signing-vectors corpus is the enforcement. With
      // an unknown decision time this is byte-identical to the old resolved-default digest.
      const provInput = `true\n${effectiveDecisionTs}\n`;
      const provDigest = await sha256Hex(provInput);
      const stringToSign = `${config.dgCustomerId}:${userHash}:${timestamp}:${nonce}:${provDigest}`;

      // Ask the customer's backend to sign. The secret never leaves their backend. Bound the wait
      // on this customer-controlled callback: it hits the customer's own backend, so a hung or
      // unresponsive signer must reject the write within SIGNATURE_TIMEOUT_MS rather than hanging.
      const sig = await withTimeout(
        getSignature({
          stringToSign,
          customerId: config.dgCustomerId,
          userHash,
          timestamp,
          nonce,
        }),
        SIGNATURE_TIMEOUT_MS,
        `getSignature did not resolve within ${SIGNATURE_TIMEOUT_MS}ms`,
      );

      headers['X-DG-Signature'] = sig.signature;
      headers['X-DG-Timestamp'] = String(timestamp);
      headers['X-DG-Nonce'] = nonce;
      headers['X-DG-Key-Id'] = sig.keyId;
    }

    const body = JSON.stringify(buildBody(userHash, effectiveDecisionTs));

    const response = await this.network.request({
      url: UniversalConsentService.baseUrl(config),
      method: 'POST',
      body,
      headers,
    });

    if (response.status < 200 || response.status >= 300) {
      throw new ConsentError(
        'NETWORK_ERROR',
        `Universal consent write failed with status ${response.status}`,
      );
    }
    return { staleFields: parseStaleFields(response.data), decisionTs: effectiveDecisionTs };
  }
}

/** `stale_fields` from a 200 write response body, or [] when absent or unparseable. */
function parseStaleFields(data: string): string[] {
  try {
    const parsed = JSON.parse(data) as { stale_fields?: unknown } | null;
    const fields = parsed?.stale_fields;
    return Array.isArray(fields) ? fields.filter((f): f is string => typeof f === 'string') : [];
  } catch {
    return [];
  }
}
