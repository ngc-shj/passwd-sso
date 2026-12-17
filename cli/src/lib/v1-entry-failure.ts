import { readApiErrorBody } from "./api-error-body.js";

/** The message `env` and `run` print when a v1 entry fetch is refused. */
export async function describeEntryFetchFailure(res: Response, entry: string): Promise<string> {
  const errorBody = await readApiErrorBody(res);
  if (errorBody?.error === "PASSKEY_REQUIRED") {
    return "This tenant requires a passkey to be registered in the browser.";
  }
  return `Failed to fetch entry ${entry}: HTTP ${res.status}`;
}

/**
 * Mirrors SA_GRANT_REASON in src/lib/team/sa-grant-status.ts: pinned to the
 * vector fixture's `reasons` by the CLI suite, and the fixture to the source by
 * src/__tests__/sa-grant-parity.test.ts.
 */
export const GRANT_NOT_LIVE_REASONS: ReadonlySet<string> = new Set([
  "item_key_changed",
  "sa_key_changed",
  "item_key_mismatch",
  "sa_key_mismatch",
  "sa_key_missing",
  "sa_inactive",
  "entry_trashed",
]);

/** The message `env` and `run` print when a service-account grant fetch is refused. */
export async function describeSaGrantFetchFailure(res: Response, entry: string): Promise<string> {
  const body = await readApiErrorBody(res);
  if (res.status === 409 && body?.error === "SA_GRANT_NOT_LIVE") {
    // status/reason ride under `details` (the error envelope allows no extra top-level fields).
    const details = (body.details ?? {}) as { status?: unknown; reason?: unknown };
    const reason = details.reason;
    const detail = typeof reason === "string" && GRANT_NOT_LIVE_REASONS.has(reason) ? ` (${reason})` : "";
    // A paused grant resumes on its own once its cause is undone; a refresh
    // does not help it.
    if (details.status === "paused") {
      const remedy =
        reason === "entry_trashed"
          ? "A team admin must restore the entry from the trash."
          : reason === "sa_inactive"
            ? "A tenant admin must reactivate the service account."
            : "A team admin must undo what paused it.";
      return `The grant for entry ${entry} is paused${detail}. ${remedy}`;
    }
    return (
      `The grant for entry ${entry} is not live${detail}. ` +
      "A team admin must refresh or re-create it in the web UI."
    );
  }
  if (res.status === 404) {
    return `No grant for entry ${entry}: this service account has none, or the entry does not exist.`;
  }
  if (res.status === 401) {
    return "The service-account token was rejected (invalid, expired or revoked). Store a new one with `passwd-sso sa token set`.";
  }
  if (res.status === 403) {
    return "The service-account token is not allowed to read grants (it needs the grants:read scope, and access restrictions apply).";
  }
  return `Failed to fetch grant for entry ${entry}: HTTP ${res.status}`;
}
