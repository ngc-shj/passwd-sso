"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { useVault, VaultUnlockError } from "@/lib/vault/vault-context";
import { VAULT_SETUP_OUTCOME_UNKNOWN } from "@/lib/vault/vault-unlock-codes";
import { resolveUnlockError } from "./vault-lock-screen";
import { SessionExpiredCard } from "./session-expired-card";
import { preventIMESubmit } from "@/lib/ui/ime-guard";
import { isStepUpRequiredError } from "@/lib/http/handle-step-up-error";
import { useInlineReauth } from "@/hooks/auth/use-inline-reauth";
import { RecentSessionRequiredDialog } from "@/components/auth/recent-session-required-dialog";
import { PasskeyReauthDialog } from "@/components/auth/passkey-reauth-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Loader2, Eye, EyeOff, ShieldCheck, Info } from "lucide-react";
import { getStrength, STRENGTH_COLORS } from "./passphrase-strength";
import { PASSPHRASE_MIN_LENGTH } from "@/lib/validations";

interface VaultSetupWizardProps {
  contextMessage?: string;
}

export function VaultSetupWizard({ contextMessage }: VaultSetupWizardProps) {
  const t = useTranslations("Vault");
  const tApi = useTranslations("ApiErrors");
  const tCommon = useTranslations("Common");
  const { setup } = useVault();

  const [passphrase, setPassphrase] = useState("");
  const [confirm, setConfirm] = useState("");
  const [showPassphrase, setShowPassphrase] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [sessionExpired, setSessionExpired] = useState(false);

  const isValid =
    passphrase.length >= PASSPHRASE_MIN_LENGTH &&
    passphrase === confirm;

  const setupRetryRef = useRef<() => Promise<void>>(async () => {});
  const inlineReauth = useInlineReauth(() => setupRetryRef.current());

  const submitSetup = async () => {
    if (!isValid) return;
    setLoading(true);
    setError("");
    try {
      await setup(passphrase);
    } catch (err) {
      if (isStepUpRequiredError(err)) {
        await inlineReauth.triggerOnStaleError();
        return;
      }
      // The vault may now exist with this passphrase: a retry with another one
      // would leave this one in effect, so the user is told to unlock with it.
      if (err instanceof VaultUnlockError && err.code === VAULT_SETUP_OUTCOME_UNKNOWN) {
        setError(t("setupOutcomeUnknown"));
        return;
      }
      // Setup throws UNAUTHORIZED when the session was refused or has ended:
      // retrying cannot succeed, so route to sign-in as the lock screen does.
      const setupError = t("setupError");
      const resolved = resolveUnlockError(err, {
        lockedUntil: () => setupError,
        rateLimited: setupError,
        unavailable: setupError,
        interrupted: setupError,
        sessionChanged: tApi("sessionChanged"),
        fallback: setupError,
      });
      if (resolved.kind === "sessionExpired") {
        setSessionExpired(true);
      } else {
        setError(resolved.message);
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setupRetryRef.current = () => submitSetup();
  });

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await submitSetup();
  };

  const strength = getStrength(passphrase);

  if (sessionExpired) return <SessionExpiredCard />;

  return (
    <div className="flex min-h-screen items-center justify-center bg-gradient-to-b from-muted/30 to-background p-4">
      <div className="w-full max-w-md space-y-4">
      {contextMessage && (
        <div className="flex items-start gap-3 rounded-lg border border-blue-500/30 bg-blue-50 p-4 text-sm text-blue-800 dark:bg-blue-950/20 dark:text-blue-200">
          <Info className="h-5 w-5 mt-0.5 shrink-0" />
          <p>{contextMessage}</p>
        </div>
      )}
      <Card className="w-full rounded-xl border">
        <CardHeader className="text-center">
          <div className="mx-auto mb-2 flex h-12 w-12 items-center justify-center rounded-full bg-primary/10">
            <ShieldCheck className="h-6 w-6 text-primary" />
          </div>
          <CardTitle>{t("setupTitle")}</CardTitle>
          <CardDescription>{t("setupDescription")}</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} onKeyDown={preventIMESubmit} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="passphrase">{t("passphrase")}</Label>
              <div className="relative">
                <Input
                  id="passphrase"
                  type={showPassphrase ? "text" : "password"}
                  value={passphrase}
                  onChange={(e) => setPassphrase(e.target.value)}
                  placeholder={t("passphrasePlaceholder")}
                  autoComplete="new-password"
                  required
                  // A step-up replay submits these values again: they must stay
                  // the ones the user confirmed.
                  disabled={loading}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="absolute right-1 top-1/2 -translate-y-1/2 h-7 w-7"
                  onClick={() => setShowPassphrase(!showPassphrase)}
                >
                  {showPassphrase ? (
                    <EyeOff className="h-4 w-4" />
                  ) : (
                    <Eye className="h-4 w-4" />
                  )}
                </Button>
              </div>
              {passphrase && (
                <div className="space-y-1">
                  <div className="flex gap-1">
                    {[0, 1, 2, 3].map((i) => (
                      <div
                        key={i}
                        className={`h-1 flex-1 rounded-full ${
                          i < strength.level
                            ? STRENGTH_COLORS[strength.level]
                            : "bg-muted"
                        }`}
                      />
                    ))}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {strength.labelKey ? t(strength.labelKey) : ""}
                  </p>
                </div>
              )}
              {passphrase && passphrase.length < PASSPHRASE_MIN_LENGTH && (
                <p className="text-xs text-destructive">
                  {t("passphraseMinLength")}
                </p>
              )}
            </div>

            <div className="space-y-2">
              <Label htmlFor="confirm">{t("confirmPassphrase")}</Label>
              <Input
                id="confirm"
                type="password"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                placeholder={t("confirmPlaceholder")}
                autoComplete="new-password"
                required
                disabled={loading}
              />
              {confirm && passphrase !== confirm && (
                <p className="text-xs text-destructive">
                  {t("passphraseMismatch")}
                </p>
              )}
            </div>

            <div className="rounded-lg border border-amber-500/30 bg-amber-50 p-3 text-sm text-amber-800 dark:bg-amber-950/20 dark:text-amber-200">
              {t("setupWarning")}
            </div>

            {error && (
              <p className="text-sm text-destructive">{error}</p>
            )}

            <Button
              type="submit"
              className="w-full"
              disabled={!isValid || loading}
            >
              {loading && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
              {t("setupButton")}
            </Button>
          </form>
        </CardContent>
      </Card>
      </div>
      <RecentSessionRequiredDialog
        {...inlineReauth.recentSessionDialogProps}
        cancelLabel={tCommon("cancel")}
      />
      <PasskeyReauthDialog
        {...inlineReauth.reauthDialogProps}
        cancelLabel={tCommon("cancel")}
      />
    </div>
  );
}
