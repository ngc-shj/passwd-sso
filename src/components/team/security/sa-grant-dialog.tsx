"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Link } from "@/i18n/navigation";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { RecentSessionRequiredDialog } from "@/components/auth/recent-session-required-dialog";
import { PasskeyReauthDialog } from "@/components/auth/passkey-reauth-dialog";
import { useInlineReauth } from "@/hooks/auth/use-inline-reauth";
import { toastApiError } from "@/lib/http/toast-api-error";
import { useTeamVault } from "@/lib/team/team-vault-context";
import {
  canonicalEcPublicJwk,
  saPublicKeyFingerprint,
} from "@/lib/crypto/crypto-sa-grant";
import {
  fetchEntryItemKeyInfo,
  SA_GRANT_CLIENT_FAILURE,
  SaGrantClientError,
  submitSaGrant,
  type SaGrantClientFailure,
} from "@/lib/team/sa-grant-client";
import {
  displayFingerprint,
  fingerprintPasteMatches,
  normalizeFingerprint,
  SA_GRANT_INELIGIBLE,
  saGrantIneligibleReason,
  type SaGrantIneligibleReason,
  type SaGrantRow,
  type TeamServiceAccount,
} from "@/lib/team/sa-grant-ui";

type EntryState = "loading" | "ok" | "legacy" | "rekeyPending" | "error";

const INELIGIBLE_MESSAGE_KEY: Record<SaGrantIneligibleReason, string> = {
  [SA_GRANT_INELIGIBLE.ALREADY_GRANTED]: "saGrantIneligibleAlreadyGranted",
  [SA_GRANT_INELIGIBLE.INACTIVE]: "saGrantIneligibleInactive",
  [SA_GRANT_INELIGIBLE.NO_PUBLIC_KEY]: "saGrantIneligibleNoPublicKey",
};

interface SaGrantDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  teamId: string;
  entryId: string;
  /**
   * Grant mode: every service account bound to the team; the ineligible ones
   * are listed unselectable with their reason. A refresh passes its own.
   */
  serviceAccounts: readonly TeamServiceAccount[];
  /** Service accounts that already hold a grant on this entry (grant mode). */
  grantedServiceAccountIds?: ReadonlySet<string>;
  /** The team's service-account admin page, set only for users who can open it. */
  serviceAccountsHref?: string | null;
  /** Set to refresh this grant instead of creating one. */
  refreshGrant?: SaGrantRow | null;
  onDone: () => void;
}

/**
 * Grant or refresh machine access to a team entry. The admin pastes the full
 * fingerprint printed on the host; the value the browser computes from the key
 * it will wrap to is never displayed, and no wrap is computed until the paste
 * equals it.
 */
export function SaGrantDialog(props: SaGrantDialogProps) {
  // Mounted only while open, so every open starts from clean state.
  if (!props.open) return null;
  return <SaGrantDialogBody {...props} />;
}

function SaGrantDialogBody({
  open,
  onOpenChange,
  teamId,
  entryId,
  serviceAccounts,
  grantedServiceAccountIds = new Set<string>(),
  serviceAccountsHref = null,
  refreshGrant = null,
  onDone,
}: SaGrantDialogProps) {
  const t = useTranslations("Team");
  const tApi = useTranslations("ApiErrors");
  const tCommon = useTranslations("Common");
  const { resolveTeamKey } = useTeamVault();

  const [selectedId, setSelectedId] = useState<string | null>(
    refreshGrant ? refreshGrant.serviceAccountId : null,
  );
  const [pasted, setPasted] = useState("");
  // The fingerprint of `key`; stale once another key is selected.
  const [computed, setComputed] = useState<{ key: string; fingerprint: string } | null>(null);
  const [entryState, setEntryState] = useState<EntryState>("loading");
  const [busy, setBusy] = useState(false);

  const retryRef = useRef<() => Promise<void>>(async () => {});
  const inlineReauth = useInlineReauth(() => retryRef.current());

  const candidates = refreshGrant
    ? serviceAccounts.filter((sa) => sa.id === refreshGrant.serviceAccountId)
    : serviceAccounts.filter((sa) => saGrantIneligibleReason(sa, grantedServiceAccountIds) === null);
  const allGranted =
    serviceAccounts.length > 0 && serviceAccounts.every((sa) => grantedServiceAccountIds.has(sa.id));
  const selected = candidates.find((sa) => sa.id === selectedId) ?? null;

  // Whether the entry can be granted at all (a legacy entry has no ItemKey).
  useEffect(() => {
    let cancelled = false;
    fetchEntryItemKeyInfo(teamId, entryId).then(
      (info) => {
        if (cancelled) return;
        if (info.itemKeyVersion < 1) setEntryState("legacy");
        else if (info.itemKeyId === null) setEntryState("rekeyPending");
        else setEntryState("ok");
      },
      () => {
        if (!cancelled) setEntryState("error");
      },
    );
    return () => {
      cancelled = true;
    };
  }, [teamId, entryId]);

  // The fingerprint of the key that would be wrapped to, computed here and
  // used only for comparison.
  const selectedKey = selected?.ecdhPublicKey ?? null;
  useEffect(() => {
    if (selectedKey === null) return;
    let cancelled = false;
    canonicalEcPublicJwk(selectedKey)
      .then((canonical) => saPublicKeyFingerprint(canonical))
      .then(
        (fingerprint) => {
          if (!cancelled) setComputed({ key: selectedKey, fingerprint });
        },
        () => {
          if (!cancelled) setComputed(null);
        },
      );
    return () => {
      cancelled = true;
    };
  }, [selectedKey]);
  const computedFingerprint =
    computed !== null && computed.key === selectedKey ? computed.fingerprint : null;

  // Every grant and refresh needs the paste: the grant's stored fingerprint is
  // a DB row too, so agreeing with it proves nothing about the host. Whether
  // the key changed only picks the explanatory copy.
  const keyChanged =
    refreshGrant !== null &&
    computedFingerprint !== null &&
    normalizeFingerprint(computedFingerprint) !== normalizeFingerprint(refreshGrant.recipientKeyFingerprint);
  const pasteMatches = fingerprintPasteMatches(pasted, computedFingerprint);
  const canConfirm =
    entryState === "ok" && selected !== null && computedFingerprint !== null && pasteMatches && !busy;

  const failureMessage = (failure: SaGrantClientFailure): string => {
    switch (failure) {
      case SA_GRANT_CLIENT_FAILURE.LEGACY_ENTRY:
        return t("saGrantLegacyEntry");
      case SA_GRANT_CLIENT_FAILURE.REKEY_PENDING:
        return t("saGrantRekeyPending");
      case SA_GRANT_CLIENT_FAILURE.KEY_UNAVAILABLE:
        return t("saGrantKeyUnavailable");
      case SA_GRANT_CLIENT_FAILURE.INVALID_KEY:
        return t("saGrantInvalidKey");
      case SA_GRANT_CLIENT_FAILURE.FINGERPRINT_MISMATCH:
        return t("saGrantPasteMismatch");
      default:
        return t("saGrantEntryFetchFailed");
    }
  };

  const handleConfirm = async () => {
    if (!canConfirm || !selected) return;
    setBusy(true);
    try {
      const result = await submitSaGrant({
        teamId,
        entryId,
        serviceAccount: selected,
        pastedFingerprint: pasted,
        resolveKey: (version) => resolveTeamKey(teamId, version),
        onStepUp: inlineReauth.triggerOnStaleError,
        stepUpArg: undefined,
      });
      if (result.kind === "stepUp") return;
      if (result.kind === "failed") {
        await toastApiError(result.res, tApi);
        return;
      }
      toast.success(refreshGrant || !result.created ? t("saGrantRefreshed") : t("saGrantGranted"));
      onDone();
      onOpenChange(false);
    } catch (e) {
      toast.error(e instanceof SaGrantClientError ? failureMessage(e.failure) : t("saGrantFailed"));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    retryRef.current = handleConfirm;
  });

  const title = refreshGrant ? t("saGrantRefreshTitle") : t("saGrantDialogTitle");

  return (
    <>
      <RecentSessionRequiredDialog
        {...inlineReauth.recentSessionDialogProps}
        cancelLabel={tCommon("cancel")}
      />
      <PasskeyReauthDialog
        {...inlineReauth.reauthDialogProps}
        cancelLabel={tCommon("cancel")}
      />
      <Dialog open={open} onOpenChange={(v) => { if (!busy) onOpenChange(v); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>
              {refreshGrant
                ? t("saGrantRefreshDesc", { name: refreshGrant.serviceAccountName })
                : t("saGrantDialogDesc")}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            {entryState === "loading" && <Loader2 className="h-4 w-4 animate-spin" />}
            {entryState === "legacy" && (
              <p className="text-sm text-destructive" data-testid="sa-grant-legacy">{t("saGrantLegacyEntry")}</p>
            )}
            {entryState === "rekeyPending" && (
              <p className="text-sm text-destructive">{t("saGrantRekeyPending")}</p>
            )}
            {entryState === "error" && (
              <p className="text-sm text-destructive">{t("saGrantEntryFetchFailed")}</p>
            )}

            {entryState === "ok" && !refreshGrant && (
              serviceAccounts.length === 0 ? (
                <div className="space-y-1" data-testid="sa-grant-no-accounts">
                  <p className="text-sm text-muted-foreground">{t("saGrantNoServiceAccounts")}</p>
                  {serviceAccountsHref && (
                    <Link href={serviceAccountsHref} className="text-sm underline underline-offset-4 hover:text-primary">
                      {t("saGrantOpenServiceAccounts")}
                    </Link>
                  )}
                  <p className="text-xs text-muted-foreground">{t("saGrantServiceAccountsTenantManaged")}</p>
                </div>
              ) : allGranted ? (
                <p className="text-sm text-muted-foreground">{t("saGrantAllGranted")}</p>
              ) : (
                <fieldset className="space-y-2">
                  <legend className="text-sm font-medium">{t("saGrantSelectLabel")}</legend>
                  {serviceAccounts.map((sa) => {
                    const ineligible = saGrantIneligibleReason(sa, grantedServiceAccountIds);
                    const reasonId = `sa-grant-ineligible-${sa.id}`;
                    return (
                      <div key={sa.id}>
                        <label
                          className={`flex items-center gap-2 text-sm ${ineligible ? "cursor-not-allowed text-muted-foreground" : ""}`}
                        >
                          <input
                            type="radio"
                            name="sa-grant-service-account"
                            checked={selectedId === sa.id}
                            disabled={ineligible !== null}
                            aria-describedby={ineligible ? reasonId : undefined}
                            onChange={() => {
                              setSelectedId(sa.id);
                              setPasted("");
                            }}
                          />
                          {sa.name}
                        </label>
                        {ineligible && (
                          <p id={reasonId} className="ml-6 text-xs text-muted-foreground">
                            {t(INELIGIBLE_MESSAGE_KEY[ineligible])}
                          </p>
                        )}
                      </div>
                    );
                  })}
                </fieldset>
              )
            )}

            {entryState === "ok" && selected && (
              <div className="space-y-2">
                {refreshGrant && computedFingerprint !== null && (
                  <p className="text-sm text-muted-foreground">
                    {keyChanged
                      ? t("saGrantRefreshKeyChanged", { fingerprint: displayFingerprint(refreshGrant.recipientKeyFingerprint) })
                      : t("saGrantRefreshKeyUnchanged")}
                  </p>
                )}
                <Label htmlFor="sa-grant-fingerprint" className="text-sm">
                  {t("saGrantPasteLabel")}
                </Label>
                <Input
                  id="sa-grant-fingerprint"
                  value={pasted}
                  onChange={(e) => setPasted(e.target.value)}
                  placeholder={t("saGrantPastePlaceholder")}
                  className="font-mono text-xs"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={busy}
                />
                <p className="text-xs text-muted-foreground">{t("saGrantPasteHelp")}</p>
                {pasted.trim() !== "" && !pasteMatches && (
                  <p className="text-xs text-destructive">{t("saGrantPasteMismatch")}</p>
                )}
                {pasteMatches && (
                  <p className="text-xs text-green-600 dark:text-green-400">{t("saGrantPasteMatch")}</p>
                )}
              </div>
            )}
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
              {tCommon("cancel")}
            </Button>
            <Button onClick={handleConfirm} disabled={!canConfirm}>
              {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {refreshGrant ? t("saGrantRefreshConfirm") : t("saGrantConfirm")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
