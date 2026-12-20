"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { RecentSessionRequiredDialog } from "@/components/auth/recent-session-required-dialog";
import { PasskeyReauthDialog } from "@/components/auth/passkey-reauth-dialog";
import { useInlineReauth } from "@/hooks/auth/use-inline-reauth";
import { apiPath } from "@/lib/constants";
import { fetchApi } from "@/lib/url-helpers";
import { formatDateTime } from "@/lib/format/format-datetime";
import { handleStepUpError } from "@/lib/http/handle-step-up-error";
import { toastApiError } from "@/lib/http/toast-api-error";
import { PrivateKeySuppliedError } from "@/lib/crypto/crypto-sa-grant";
import { canonicalizePastedJwk, displayFingerprint } from "@/lib/team/sa-grant-ui";
import { TENANT_SA_UI_SCOPE, type ServiceAccountUiScope } from "@/components/settings/developer/service-account-scope";

interface RegisteredKey {
  fingerprint: string | null;
  registeredAt: string | null;
}

type Retry = { type: "register" } | { type: "clear" };

interface ServiceAccountPublicKeyPanelProps {
  serviceAccountId: string;
  scope?: ServiceAccountUiScope;
  /** False: show the registered key only (team scope while team management is off). */
  canChange?: boolean;
}

/** Public-key registration for one service account (tenant admin, or a team admin for a team-bound one). */
export function ServiceAccountPublicKeyPanel({
  serviceAccountId,
  scope = TENANT_SA_UI_SCOPE,
  canChange = true,
}: ServiceAccountPublicKeyPanelProps) {
  const t = useTranslations("MachineIdentity");
  const tCommon = useTranslations("Common");
  const tApi = useTranslations("ApiErrors");
  const locale = useLocale();

  const [current, setCurrent] = useState<RegisteredKey | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [pasted, setPasted] = useState("");
  // The outcome of canonicalising `input`; stale once the paste moves on.
  const [parsed, setParsed] = useState<{
    input: string;
    fingerprint: string | null;
    error: "private" | "invalid" | null;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [clearOpen, setClearOpen] = useState(false);

  const retryRef = useRef<(retry: Retry) => Promise<void>>(async () => {});
  const inlineReauth = useInlineReauth<Retry>((retry) => retryRef.current(retry));

  const teamId = scope.kind === "team" ? scope.teamId : null;
  const load = useCallback(
    () =>
      fetchApi(
        teamId === null
          ? apiPath.tenantServiceAccountById(serviceAccountId)
          : apiPath.teamServiceAccountById(teamId, serviceAccountId),
      )
        .then(async (res) => {
          if (!res.ok) {
            setLoadFailed(true);
            return;
          }
          const data = (await res.json()) as {
            ecdhPublicKeyFingerprint?: string | null;
            ecdhPublicKeyRegisteredAt?: string | null;
          };
          setCurrent({
            fingerprint: data.ecdhPublicKeyFingerprint ?? null,
            registeredAt: data.ecdhPublicKeyRegisteredAt ?? null,
          });
          setLoadFailed(false);
        })
        .catch(() => setLoadFailed(true)),
    [serviceAccountId, teamId],
  );

  useEffect(() => {
    load();
  }, [load]);

  // The fingerprint is computed here from what was pasted, so the admin sees
  // it before registering and can compare it with the host's.
  useEffect(() => {
    if (pasted.trim() === "") return;
    let cancelled = false;
    canonicalizePastedJwk(pasted).then(
      ({ fingerprint }) => {
        if (!cancelled) setParsed({ input: pasted, fingerprint, error: null });
      },
      (err: unknown) => {
        if (cancelled) return;
        setParsed({
          input: pasted,
          fingerprint: null,
          error: err instanceof PrivateKeySuppliedError ? "private" : "invalid",
        });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [pasted]);
  const parsedNow = parsed !== null && parsed.input === pasted && pasted.trim() !== "" ? parsed : null;
  const pastedFingerprint = parsedNow?.fingerprint ?? null;
  const pasteError =
    parsedNow?.error === "private"
      ? t("saKeyPrivateSupplied")
      : parsedNow?.error === "invalid"
        ? t("saKeyInvalid")
        : null;

  const handleRegister = async () => {
    if (pastedFingerprint === null) return;
    setBusy(true);
    try {
      const { canonical } = await canonicalizePastedJwk(pasted);
      const init = {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ publicKeyJwk: canonical }),
      };
      let res: Response;
      if (teamId === null) {
        // @stepup id:service-account-public-key-put
        res = await fetchApi(apiPath.tenantServiceAccountPublicKey(serviceAccountId), init);
      } else {
        // @stepup id:team-sa-public-key-put
        res = await fetchApi(apiPath.teamServiceAccountPublicKey(teamId, serviceAccountId), init);
      }
      if (!res.ok) {
        if (await handleStepUpError(res, inlineReauth.triggerOnStaleError, { type: "register" })) return;
        await toastApiError(res, tApi);
        return;
      }
      toast.success(t("saKeyRegistered"));
      setPasted("");
      await load();
    } catch {
      toast.error(t("saKeyRegisterFailed"));
    } finally {
      setBusy(false);
    }
  };

  const handleClear = async () => {
    setBusy(true);
    try {
      let res: Response;
      if (teamId === null) {
        // @stepup id:service-account-public-key-delete
        res = await fetchApi(apiPath.tenantServiceAccountPublicKey(serviceAccountId), { method: "DELETE" });
      } else {
        // @stepup id:team-sa-public-key-delete
        res = await fetchApi(apiPath.teamServiceAccountPublicKey(teamId, serviceAccountId), { method: "DELETE" });
      }
      if (!res.ok) {
        if (await handleStepUpError(res, inlineReauth.triggerOnStaleError, { type: "clear" })) return;
        await toastApiError(res, tApi);
        return;
      }
      toast.success(t("saKeyCleared"));
      setClearOpen(false);
      await load();
    } catch {
      toast.error(t("saKeyClearFailed"));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    retryRef.current = async (retry) => {
      if (retry.type === "register") await handleRegister();
      else await handleClear();
    };
  });

  const hasKey = current?.fingerprint != null;

  return (
    <div className="space-y-2" data-testid="sa-public-key-panel">
      <RecentSessionRequiredDialog
        {...inlineReauth.recentSessionDialogProps}
        cancelLabel={tCommon("cancel")}
      />
      <PasskeyReauthDialog
        {...inlineReauth.reauthDialogProps}
        cancelLabel={tCommon("cancel")}
      />
      <p className="text-xs font-medium text-muted-foreground">{t("saKeyTitle")}</p>
      <p className="text-xs text-muted-foreground">{t("saKeyDesc")}</p>

      {loadFailed ? (
        <p className="text-xs text-destructive">{t("saKeyLoadFailed")}</p>
      ) : current === null ? (
        <Loader2 className="h-3 w-3 animate-spin" />
      ) : hasKey ? (
        <div className="space-y-1">
          <p className="text-xs">
            {t("saKeyFingerprint")}:{" "}
            <span className="font-mono break-all" data-testid="sa-public-key-fingerprint">
              {displayFingerprint(current.fingerprint ?? "")}
            </span>
          </p>
          {current.registeredAt && (
            <p className="text-[10px] text-muted-foreground">
              {t("saKeyRegisteredAt", { date: formatDateTime(current.registeredAt, locale) })}
            </p>
          )}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">{t("saKeyNone")}</p>
      )}

      {canChange && (
      <>
      <div className="space-y-1">
        <Label htmlFor={`sa-key-${serviceAccountId}`} className="text-xs">
          {t("saKeyPasteLabel")}
        </Label>
        <Textarea
          id={`sa-key-${serviceAccountId}`}
          value={pasted}
          onChange={(e) => setPasted(e.target.value)}
          placeholder={t("saKeyPastePlaceholder")}
          className="font-mono text-xs"
          rows={3}
          autoComplete="off"
          spellCheck={false}
          disabled={busy}
        />
        {pasteError && <p className="text-xs text-destructive">{pasteError}</p>}
        {pastedFingerprint && (
          <div className="space-y-0.5">
            <p className="text-xs">
              {t("saKeyPastedFingerprint")}:{" "}
              <span className="font-mono break-all" data-testid="sa-public-key-pasted-fingerprint">
                {pastedFingerprint}
              </span>
            </p>
            <p className="text-[10px] text-muted-foreground">{t("saKeyCompareHint")}</p>
            {hasKey && pastedFingerprint !== current?.fingerprint && (
              <p className="text-[10px] text-amber-600 dark:text-amber-400">{t("saKeyReplaceWarning")}</p>
            )}
          </div>
        )}
      </div>

      <div className="flex items-center gap-2">
        <Button
          size="sm"
          className="h-7 text-xs"
          onClick={handleRegister}
          disabled={busy || pastedFingerprint === null}
        >
          {t("saKeyRegister")}
        </Button>
        {hasKey && (
          <Button
            variant="outline"
            size="sm"
            className="h-7 text-xs"
            onClick={() => setClearOpen(true)}
            disabled={busy}
          >
            {t("saKeyClear")}
          </Button>
        )}
      </div>
      </>
      )}

      <AlertDialog open={clearOpen} onOpenChange={setClearOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("saKeyClearTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("saKeyClearWarning")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{tCommon("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                handleClear();
              }}
            >
              {t("saKeyClear")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
