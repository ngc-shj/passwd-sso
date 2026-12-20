"use client";

import { useEffect, useRef, useState, useCallback, useMemo } from "react";
import { useTranslations } from "next-intl";
import { useLocale } from "next-intl";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { SectionCardHeader } from "@/components/settings/account/section-card-header";
import { InactiveItemsSection } from "@/components/settings/shared/inactive-items-section";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Switch } from "@/components/ui/switch";
import { CopyButton } from "@/components/passwords/shared/copy-button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Bot, ChevronDown, Loader2, Plus, Trash2, Pencil, KeyRound } from "lucide-react";
import { toast } from "sonner";
import { Separator } from "@/components/ui/separator";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { apiPath } from "@/lib/constants";
import { tenantTeamOptionLabel, useTenantTeamOptions } from "@/hooks/team/use-tenant-team-options";
import { MAX_SA_TOKEN_EXPIRY_DAYS, SA_TOKEN_ISSUABLE_SCOPES } from "@/lib/constants/auth/service-account";
import { formatDateTime } from "@/lib/format/format-datetime";
import { ScopeBadges } from "@/components/settings/developer/scope-badges";
import { ServiceAccountPublicKeyPanel } from "@/components/settings/developer/service-account-public-key-panel";
import { fetchApi } from "@/lib/url-helpers";
import { parseJsonBodyOnce, readApiErrorBody } from "@/lib/http/read-api-error-body";
import { readNonEmptyStringField } from "@/lib/http/read-body-field";
import { tokenMintApiErrorKey } from "@/lib/http/token-mint-error";
import { useFormDirty } from "@/hooks/form/use-form-dirty";
import { FormDirtyBadge } from "@/components/settings/account/form-dirty-badge";
import { API_ERROR } from "@/lib/http/api-error-codes";
import { RecentSessionRequiredDialog } from "@/components/auth/recent-session-required-dialog";
import { PasskeyReauthDialog } from "@/components/auth/passkey-reauth-dialog";
import { useInlineReauth } from "@/hooks/auth/use-inline-reauth";
import { handleStepUpError } from "@/lib/http/handle-step-up-error";
import { MS_PER_DAY } from "@/lib/constants/time";

interface ServiceAccount {
  id: string;
  name: string;
  description: string | null;
  isActive: boolean;
  createdAt: string;
  team?: { name: string; slug: string } | null;
}

// "No team" for the Select, which cannot carry an empty value.
const NO_TEAM = "__none__";
// No choice made: after a 404 the chosen team is gone, and "no team" must be
// chosen deliberately, since the binding cannot be added later.
const TEAM_UNCHOSEN = "";

interface SaToken {
  id: string;
  name: string;
  prefix: string;
  scope: string[];
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  /** false: the creator no longer holds service-account management in this tenant; null: no creator on record. */
  creatorAuthorized?: boolean | null;
}

export function ServiceAccountCard() {
  const t = useTranslations("MachineIdentity");
  const tCommon = useTranslations("Common");
  const tApi = useTranslations("ApiErrors");
  const locale = useLocale();

  const [accounts, setAccounts] = useState<ServiceAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [showInactiveSa, setShowInactiveSa] = useState(false);
  const [expandedSa, setExpandedSa] = useState<Set<string>>(new Set());
  const [saTokens, setSaTokens] = useState<Record<string, SaToken[]>>({});
  const [tokenLoading, setTokenLoading] = useState<Set<string>>(new Set());

  // Create SA dialog
  const [createOpen, setCreateOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createName, setCreateName] = useState("");
  const [createDescription, setCreateDescription] = useState("");
  const [createNameError, setCreateNameError] = useState("");
  // The binding decides which team's entries the SA can be granted; it is set
  // at creation only (serviceAccountCreateSchema).
  const [createTeamId, setCreateTeamId] = useState(NO_TEAM);
  const { teams, loadFailed: teamsLoadFailed, reload: reloadTeams } = useTenantTeamOptions();

  // Edit SA dialog
  const [editOpen, setEditOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editSa, setEditSa] = useState<ServiceAccount | null>(null);
  const [editName, setEditName] = useState("");
  const [editDescription, setEditDescription] = useState("");
  const [editIsActive, setEditIsActive] = useState(true);
  const [editNameError, setEditNameError] = useState("");
  // Paused grants reactivation resumes; null until loaded (or when the load fails).
  const [editResumableCount, setEditResumableCount] = useState<number | null>(null);
  const editSaIdRef = useRef<string | null>(null);
  const [editInitial, setEditInitial] = useState<Record<string, unknown> | null>(null);

  const editCurrent = useMemo(() => ({
    name: editName,
    description: editDescription,
    isActive: editIsActive,
  }), [editName, editDescription, editIsActive]);

  const editHasChanges = useFormDirty(editCurrent, editInitial);

  // Create token dialog
  const [tokenCreateOpen, setTokenCreateOpen] = useState(false);
  const [tokenCreating, setTokenCreating] = useState(false);
  const [tokenForSaId, setTokenForSaId] = useState<string | null>(null);
  const [tokenName, setTokenName] = useState("");
  const [tokenSelectedScopes, setTokenSelectedScopes] = useState<Set<string>>(new Set());
  const [tokenExpiresAt, setTokenExpiresAt] = useState("");
  const [tokenMinExpiresAt, setTokenMinExpiresAt] = useState("");
  const [tokenMaxExpiresAt, setTokenMaxExpiresAt] = useState("");
  const [tokenNameError, setTokenNameError] = useState("");
  const [tokenScopeError, setTokenScopeError] = useState("");
  const [newTokenSecret, setNewTokenSecret] = useState<string | null>(null);
  // The token was created but its one-time secret could not be read.
  const [tokenSecretUnavailable, setTokenSecretUnavailable] = useState(false);
  // Inline step-up reauth — SA edit/delete and token create/revoke are all
  // server-side step-up-gated. The retry arg (owned by the hook) records
  // which mutation was in flight so the post-reauth retry replays the same one.
  type ReauthRetry =
    | { type: "create" }
    | { type: "edit" }
    | { type: "delete"; saId: string }
    | { type: "createToken" }
    | { type: "revokeToken"; saId: string; tokenId: string };
  const handleRetryRef = useRef<(retry: ReauthRetry) => Promise<void>>(async () => {});
  const inlineReauth = useInlineReauth<ReauthRetry>((retry) => handleRetryRef.current(retry));

  const fetchAccounts = useCallback(
    () =>
      fetchApi(apiPath.tenantServiceAccounts())
        .then(async (res) => {
          if (res.ok) {
            const data = await res.json();
            setAccounts(Array.isArray(data) ? data : data.serviceAccounts ?? []);
          }
        })
        .catch(() => {
          // silently fail
        })
        .finally(() => {
          setLoading(false);
        }),
    [],
  );

  useEffect(() => {
    fetchAccounts();
  }, [fetchAccounts]);

  const fetchTokens = useCallback(async (saId: string) => {
    setTokenLoading((prev) => new Set(prev).add(saId));
    try {
      const res = await fetchApi(apiPath.tenantServiceAccountTokens(saId));
      if (res.ok) {
        const data = await res.json();
        const rawTokens = Array.isArray(data) ? data : data.tokens ?? [];
        // Backend returns scope as CSV string; normalize to array for UI
        const normalized = rawTokens.map((tok: Record<string, unknown>) => ({
          ...tok,
          scope: typeof tok.scope === "string" ? (tok.scope as string).split(",").filter(Boolean) : tok.scope,
        }));
        setSaTokens((prev) => ({ ...prev, [saId]: normalized }));
      }
    } catch {
      // silently fail
    } finally {
      setTokenLoading((prev) => {
        const next = new Set(prev);
        next.delete(saId);
        return next;
      });
    }
  }, []);

  const toggleExpand = (saId: string) => {
    setExpandedSa((prev) => {
      const next = new Set(prev);
      if (next.has(saId)) {
        next.delete(saId);
      } else {
        next.add(saId);
        if (!saTokens[saId]) {
          fetchTokens(saId);
        }
      }
      return next;
    });
  };

  // Cancel calls this too: a controlled open change does not fire
  // onOpenChange, so a direct setter would reopen with the old input.
  const handleCreateOpenChange = (open: boolean) => {
    setCreateOpen(open);
    if (!open) {
      setCreateName("");
      setCreateDescription("");
      setCreateNameError("");
      setCreateTeamId(NO_TEAM);
    }
  };

  const handleCreate = async () => {
    // Create is disabled meanwhile; refuse here too, so no other submit path
    // can turn a vanished team into an unbound account.
    if (createTeamId === TEAM_UNCHOSEN) return;
    if (!createName.trim()) {
      setCreateNameError(t("saNameRequired"));
      return;
    }
    if (createName.trim().length > 100) {
      setCreateNameError(t("saNameTooLong"));
      return;
    }
    setCreating(true);
    setCreateNameError("");
    try {
      // @stepup id:service-account-post
      const res = await fetchApi(apiPath.tenantServiceAccounts(), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: createName.trim(),
          ...(createDescription.trim() && { description: createDescription.trim() }),
          ...(createTeamId !== NO_TEAM && createTeamId !== TEAM_UNCHOSEN && { teamId: createTeamId }),
        }),
      });
      if (!res.ok) {
        const body = await readApiErrorBody(res);
        if (body?.error === API_ERROR.SESSION_STEP_UP_REQUIRED) {
          await inlineReauth.triggerOnStaleError({ type: "create" });
        } else if (res.status === 409 && body?.error === API_ERROR.SA_NAME_CONFLICT) {
          setCreateNameError(t("saNameConflict"));
        } else if (res.status === 422 && body?.error === API_ERROR.SA_LIMIT_EXCEEDED) {
          toast.error(t("saLimitReached"));
        } else if (res.status === 404 && createTeamId !== NO_TEAM) {
          toast.error(t("saTeamNotFound"));
          setCreateTeamId(TEAM_UNCHOSEN);
          void reloadTeams();
        } else {
          toast.error(t("saCreateFailed"));
        }
        return;
      }
      toast.success(t("saCreated"));
      handleCreateOpenChange(false);
      fetchAccounts();
    } catch {
      toast.error(t("saCreateFailed"));
    } finally {
      setCreating(false);
    }
  };

  // Paused grants a reactivation resumes; the generic note stays if this fails.
  const loadResumableCount = async (saId: string) => {
    try {
      const res = await fetchApi(apiPath.tenantServiceAccountById(saId));
      if (!res.ok) return;
      const data = (await res.json()) as { resumableGrantCount?: unknown };
      if (editSaIdRef.current === saId && typeof data.resumableGrantCount === "number") {
        setEditResumableCount(data.resumableGrantCount);
      }
    } catch {
      // The count is advisory.
    }
  };

  const openEdit = (sa: ServiceAccount) => {
    const desc = sa.description ?? "";
    setEditSa(sa);
    setEditName(sa.name);
    setEditDescription(desc);
    setEditIsActive(sa.isActive);
    setEditNameError("");
    setEditInitial({ name: sa.name, description: desc, isActive: sa.isActive });
    setEditResumableCount(null);
    editSaIdRef.current = sa.id;
    setEditOpen(true);
    if (!sa.isActive) void loadResumableCount(sa.id);
  };

  const handleEdit = async () => {
    if (!editSa) return;
    if (!editName.trim()) {
      setEditNameError(t("saNameRequired"));
      return;
    }
    if (editName.trim().length > 100) {
      setEditNameError(t("saNameTooLong"));
      return;
    }
    setEditing(true);
    setEditNameError("");
    try {
      // @stepup id:service-account-id-put
      const res = await fetchApi(apiPath.tenantServiceAccountById(editSa.id), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: editName.trim(),
          description: editDescription.trim() || null,
          isActive: editIsActive,
        }),
      });
      if (res.status === 409) {
        setEditNameError(t("saNameConflict"));
        return;
      }
      if (!res.ok) {
        if (await handleStepUpError(res, inlineReauth.triggerOnStaleError, { type: "edit" })) return;
        toast.error(t("saUpdateFailed"));
        return;
      }
      toast.success(t("saUpdated"));
      setEditInitial({ ...editCurrent });
      setEditOpen(false);
      fetchAccounts();
    } catch {
      toast.error(t("saUpdateFailed"));
    } finally {
      setEditing(false);
    }
  };

  const handleDelete = async (saId: string) => {
    try {
      // @stepup id:service-account-id-delete
      const res = await fetchApi(apiPath.tenantServiceAccountById(saId), {
        method: "DELETE",
      });
      if (res.ok) {
        toast.success(t("saDeleted"));
        fetchAccounts();
      } else {
        if (await handleStepUpError(res, inlineReauth.triggerOnStaleError, { type: "delete", saId })) return;
        toast.error(t("saDeleteFailed"));
      }
    } catch {
      toast.error(t("saDeleteFailed"));
    }
  };

  const openTokenCreate = (saId: string) => {
    setTokenForSaId(saId);
    setTokenName("");
    setTokenSelectedScopes(new Set());
    setTokenExpiresAt("");
    setTokenMinExpiresAt(new Date(Date.now() + MS_PER_DAY).toISOString().split("T")[0]);
    // The last UTC day whose end (the expiry sent below) is still within the
    // server's lifetime bound (saTokenCreateSchema).
    setTokenMaxExpiresAt(new Date(Date.now() + (MAX_SA_TOKEN_EXPIRY_DAYS - 1) * MS_PER_DAY).toISOString().split("T")[0]);
    setTokenNameError("");
    setTokenScopeError("");
    setNewTokenSecret(null);
    setTokenSecretUnavailable(false);
    setTokenCreateOpen(true);
  };

  const handleCreateToken = async () => {
    if (!tokenForSaId) return;
    if (!tokenName.trim()) {
      setTokenNameError(t("tokenNameRequired"));
      return;
    }
    if (tokenSelectedScopes.size === 0) {
      setTokenScopeError(t("tokenScopeRequired"));
      return;
    }
    setTokenCreating(true);
    setTokenNameError("");
    setTokenScopeError("");
    try {
      if (!tokenExpiresAt) {
        setTokenNameError(t("tokenExpiresAtRequired"));
        setTokenCreating(false);
        return;
      }
      // The picker honours min/max, a typed date does not; refuse it here
      // rather than as the server's generic 400.
      if (tokenExpiresAt < tokenMinExpiresAt || tokenExpiresAt > tokenMaxExpiresAt) {
        setTokenNameError(t("tokenExpiresAtOutOfRange", { min: tokenMinExpiresAt, max: tokenMaxExpiresAt }));
        setTokenCreating(false);
        return;
      }
      // Set expiry to end-of-day to avoid timezone issues with date-only input
      const expiryDate = new Date(tokenExpiresAt + "T23:59:59Z");
      const body = {
        name: tokenName.trim(),
        scope: Array.from(tokenSelectedScopes),
        expiresAt: expiryDate.toISOString(),
      };
      // @stepup id:sa-token-post
      const res = await fetchApi(
        apiPath.tenantServiceAccountTokens(tokenForSaId),
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }
      );
      if (!res.ok) {
        const body = await readApiErrorBody(res);
        const code = body?.error;
        if (code === API_ERROR.SESSION_STEP_UP_REQUIRED) {
          await inlineReauth.triggerOnStaleError({ type: "createToken" });
        } else if (res.status === 409 && code === API_ERROR.SA_TOKEN_LIMIT_EXCEEDED) {
          toast.error(t("tokenLimitReached"));
        } else if (res.status === 409) {
          toast.error(t("saInactiveError"));
        } else if (res.status === 400) {
          toast.error(t("tokenValidationError"));
        } else {
          const apiKey = tokenMintApiErrorKey(code);
          toast.error(apiKey ? tApi(apiKey) : t("tokenCreateFailed"));
        }
        return;
      }
      // The token exists from here on: nothing below may be reported as a
      // failed creation.
      toast.success(t("tokenCreated"));
      fetchTokens(tokenForSaId);
      const token = readNonEmptyStringField(await parseJsonBodyOnce(res), "token");
      if (token) setNewTokenSecret(token);
      else setTokenSecretUnavailable(true);
    } catch {
      toast.error(t("tokenCreateFailed"));
    } finally {
      setTokenCreating(false);
    }
  };

  const handleRevokeToken = async (saId: string, tokenId: string) => {
    try {
      // @stepup id:sa-token-id-delete
      const res = await fetchApi(
        apiPath.tenantServiceAccountTokenById(saId, tokenId),
        { method: "DELETE" }
      );
      if (res.ok) {
        toast.success(t("tokenRevoked2"));
        fetchTokens(saId);
      } else {
        if (await handleStepUpError(res, inlineReauth.triggerOnStaleError, { type: "revokeToken", saId, tokenId })) return;
        toast.error(t("tokenRevokeFailed"));
      }
    } catch {
      toast.error(t("tokenRevokeFailed"));
    }
  };

  useEffect(() => {
    handleRetryRef.current = async (retry) => {
      if (retry.type === "create") await handleCreate();
      else if (retry.type === "edit") await handleEdit();
      else if (retry.type === "delete") await handleDelete(retry.saId);
      else if (retry.type === "createToken") await handleCreateToken();
      else if (retry.type === "revokeToken") await handleRevokeToken(retry.saId, retry.tokenId);
    };
  });

  const toggleScope = (scope: string, checked: boolean) => {
    setTokenSelectedScopes((prev) => {
      const next = new Set(prev);
      if (checked) next.add(scope);
      else next.delete(scope);
      return next;
    });
    setTokenScopeError("");
  };

  const activeAccounts = accounts.filter((a) => a.isActive);
  const inactiveAccounts = accounts.filter((a) => !a.isActive);

  return (
    <Card>
      <SectionCardHeader
        icon={Bot}
        title={t("saCardTitle")}
        description={t("saCardDescription")}
      />
      <CardContent className="space-y-4">
        <RecentSessionRequiredDialog
          {...inlineReauth.recentSessionDialogProps}
          cancelLabel={tCommon("cancel")}
        />
        <PasskeyReauthDialog
          {...inlineReauth.reauthDialogProps}
          cancelLabel={tCommon("cancel")}
        />
        <section className="space-y-3">
          <Button
            size="sm"
            onClick={() => {
              setCreateOpen(true);
              void reloadTeams();
            }}
          >
            <Plus className="mr-1 h-4 w-4" />
            {t("createServiceAccount")}
          </Button>
        </section>

        <Separator />

        <section className="space-y-3">
        <h3 className="text-sm font-medium">{t("saRegisteredAccounts")}</h3>
        {loading ? (
          <Loader2 className="h-4 w-4 animate-spin" />
        ) : accounts.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("noServiceAccounts")}</p>
        ) : (
          <div className="space-y-2">
          {activeAccounts.length === 0 && inactiveAccounts.length > 0 && (
            <p className="text-sm text-muted-foreground">{t("noActiveServiceAccounts")}</p>
          )}
          {activeAccounts.map((sa) => (
            <Collapsible
              key={sa.id}
              open={expandedSa.has(sa.id)}
              onOpenChange={() => toggleExpand(sa.id)}
            >
              <div className="border rounded-md">
                <div className="flex items-center justify-between p-3">
                  <div className="flex items-center gap-2 min-w-0 flex-1">
                    <CollapsibleTrigger asChild>
                      <button
                        type="button"
                        className="flex items-center gap-2 min-w-0 flex-1 text-left"
                      >
                        <ChevronDown
                          className={`h-4 w-4 shrink-0 transition-transform text-muted-foreground ${expandedSa.has(sa.id) ? "rotate-0" : "-rotate-90"}`}
                        />
                        <span className="text-sm font-medium truncate min-w-0">{sa.name}</span>
                        {sa.description && (
                          <span className="text-xs text-muted-foreground truncate hidden sm:block min-w-0">
                            {sa.description}
                          </span>
                        )}
                        {sa.team && (
                          <Badge variant="outline" className="max-w-[50%]" title={tenantTeamOptionLabel(sa.team)}>
                            <span className="truncate">{t("saBoundTeam", { name: tenantTeamOptionLabel(sa.team) })}</span>
                          </Badge>
                        )}
                        <Badge variant={sa.isActive ? "default" : "secondary"} className="shrink-0">
                          {sa.isActive ? t("saActive") : t("saInactive")}
                        </Badge>
                      </button>
                    </CollapsibleTrigger>
                  </div>
                  <div className="flex flex-col items-end gap-1 shrink-0">
                    <span className="text-xs text-muted-foreground">
                      {t("saCreatedAt", { date: formatDateTime(sa.createdAt, locale) })}
                    </span>
                    <div className="flex items-center gap-1">
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8"
                      onClick={() => openEdit(sa)}
                    >
                      <Pencil className="h-4 w-4" />
                    </Button>
                    <AlertDialog>
                      <AlertDialogTrigger asChild>
                        <Button variant="ghost" size="icon" className="h-8 w-8">
                          <Trash2 className="h-4 w-4 text-destructive" />
                        </Button>
                      </AlertDialogTrigger>
                      <AlertDialogContent>
                        <AlertDialogHeader>
                          <AlertDialogTitle>
                            {t("saDeleteConfirm", { name: sa.name })}
                          </AlertDialogTitle>
                          <AlertDialogDescription>
                            {t("saDeleteWarning")}
                          </AlertDialogDescription>
                        </AlertDialogHeader>
                        <AlertDialogFooter>
                          <AlertDialogCancel>{tCommon("cancel")}</AlertDialogCancel>
                          <AlertDialogAction onClick={() => handleDelete(sa.id)}>
                            {tCommon("delete")}
                          </AlertDialogAction>
                        </AlertDialogFooter>
                      </AlertDialogContent>
                    </AlertDialog>
                    </div>
                  </div>
                </div>

                <CollapsibleContent>
                  <div className="border-t px-3 pb-3 pt-2 space-y-2 bg-muted/20">
                    <div className="flex items-center justify-between">
                      <p className="text-xs font-medium text-muted-foreground">
                        {t("tokens")}
                      </p>
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-7 text-xs"
                        onClick={() => openTokenCreate(sa.id)}
                        disabled={!sa.isActive}
                      >
                        <KeyRound className="h-3 w-3 mr-1" />
                        {t("createToken")}
                      </Button>
                    </div>

                    {tokenLoading.has(sa.id) ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : !saTokens[sa.id] || saTokens[sa.id].length === 0 ? (
                      <p className="text-xs text-muted-foreground">{t("noTokens")}</p>
                    ) : (
                      <div className="space-y-1">
                        {saTokens[sa.id].map((token) => (
                          <div
                            key={token.id}
                            className="flex items-center justify-between border rounded p-2 bg-background"
                          >
                            <div className="space-y-0.5 min-w-0 flex-1">
                              <div className="flex items-center gap-1.5 min-w-0">
                                <span className="text-xs font-medium truncate">
                                  {token.name}
                                </span>
                                <span className="text-xs text-muted-foreground font-mono shrink-0">
                                  {token.prefix}…
                                </span>
                                {token.revokedAt && (
                                  <Badge variant="destructive" className="text-[10px] px-1 h-3.5 shrink-0">
                                    {t("tokenRevoked")}
                                  </Badge>
                                )}
                              </div>
                              <ScopeBadges scopes={token.scope.join(",")} />
                              <div className="text-[10px] text-muted-foreground space-x-2">
                                <span>
                                  {t("tokenLastUsed")}:{" "}
                                  {token.lastUsedAt
                                    ? formatDateTime(token.lastUsedAt, locale)
                                    : t("tokenNeverUsed")}
                                </span>
                                <span>
                                  {t("tokenExpires")}:{" "}
                                  {token.expiresAt
                                    ? formatDateTime(token.expiresAt, locale)
                                    : t("tokenNeverExpires")}
                                </span>
                              </div>
                              {!token.revokedAt && token.creatorAuthorized === false && (
                                <p className="text-[10px] text-amber-600 dark:text-amber-400">{t("tokenCreatorUnauthorized")}</p>
                              )}
                            </div>
                            {!token.revokedAt && (
                              <AlertDialog>
                                <AlertDialogTrigger asChild>
                                  <Button variant="ghost" size="icon" className="h-6 w-6 shrink-0">
                                    <Trash2 className="h-3 w-3 text-destructive" />
                                  </Button>
                                </AlertDialogTrigger>
                                <AlertDialogContent>
                                  <AlertDialogHeader>
                                    <AlertDialogTitle>
                                      {t("tokenRevokeConfirm", { name: token.name })}
                                    </AlertDialogTitle>
                                    <AlertDialogDescription>
                                      {t("tokenRevokeWarning")}
                                    </AlertDialogDescription>
                                  </AlertDialogHeader>
                                  <AlertDialogFooter>
                                    <AlertDialogCancel>{tCommon("cancel")}</AlertDialogCancel>
                                    <AlertDialogAction
                                      onClick={() => handleRevokeToken(sa.id, token.id)}
                                    >
                                      {t("revokeToken")}
                                    </AlertDialogAction>
                                  </AlertDialogFooter>
                                </AlertDialogContent>
                              </AlertDialog>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                    <Separator />
                    <ServiceAccountPublicKeyPanel serviceAccountId={sa.id} />
                  </div>
                </CollapsibleContent>
              </div>
            </Collapsible>
          ))}
          {inactiveAccounts.length > 0 && (
            <InactiveItemsSection
              open={showInactiveSa}
              onOpenChange={setShowInactiveSa}
              triggerLabel={`${t("saInactive")} (${inactiveAccounts.length})`}
            >
              {inactiveAccounts.map((sa) => (
                  <Collapsible
                    key={sa.id}
                    open={expandedSa.has(sa.id)}
                    onOpenChange={() => toggleExpand(sa.id)}
                  >
                    <div className="border rounded-md">
                      <div className="flex items-center justify-between p-3">
                        <div className="flex items-center gap-2 min-w-0 flex-1">
                          <CollapsibleTrigger asChild>
                            <button
                              type="button"
                              className="flex items-center gap-2 min-w-0 flex-1 text-left"
                            >
                              <ChevronDown
                                className={`h-4 w-4 shrink-0 transition-transform text-muted-foreground ${expandedSa.has(sa.id) ? "rotate-0" : "-rotate-90"}`}
                              />
                              <span className="text-sm font-medium truncate min-w-0">{sa.name}</span>
                              {sa.description && (
                                <span className="text-xs text-muted-foreground truncate hidden sm:block min-w-0">
                                  {sa.description}
                                </span>
                              )}
                              {sa.team && (
                                <Badge variant="outline" className="max-w-[50%]" title={tenantTeamOptionLabel(sa.team)}>
                                  <span className="truncate">{t("saBoundTeam", { name: tenantTeamOptionLabel(sa.team) })}</span>
                                </Badge>
                              )}
                              <Badge variant="secondary" className="shrink-0">
                                {t("saInactive")}
                              </Badge>
                            </button>
                          </CollapsibleTrigger>
                        </div>
                        <div className="flex flex-col items-end gap-1 shrink-0">
                          <span className="text-xs text-muted-foreground">
                            {t("saCreatedAt", { date: formatDateTime(sa.createdAt, locale) })}
                          </span>
                          <div className="flex items-center gap-1">
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-8 w-8"
                            onClick={() => openEdit(sa)}
                          >
                            <Pencil className="h-4 w-4" />
                          </Button>
                          <AlertDialog>
                            <AlertDialogTrigger asChild>
                              <Button variant="ghost" size="icon" className="h-8 w-8">
                                <Trash2 className="h-4 w-4 text-destructive" />
                              </Button>
                            </AlertDialogTrigger>
                            <AlertDialogContent>
                              <AlertDialogHeader>
                                <AlertDialogTitle>
                                  {t("saDeleteConfirm", { name: sa.name })}
                                </AlertDialogTitle>
                                <AlertDialogDescription>
                                  {t("saDeleteWarning")}
                                </AlertDialogDescription>
                              </AlertDialogHeader>
                              <AlertDialogFooter>
                                <AlertDialogCancel>{tCommon("cancel")}</AlertDialogCancel>
                                <AlertDialogAction onClick={() => handleDelete(sa.id)}>
                                  {tCommon("delete")}
                                </AlertDialogAction>
                              </AlertDialogFooter>
                            </AlertDialogContent>
                          </AlertDialog>
                          </div>
                        </div>
                      </div>
                      <CollapsibleContent>
                        <div className="border-t px-3 pb-3 pt-2 space-y-2 bg-muted/20">
                          <div className="flex items-center justify-between">
                            <p className="text-xs font-medium text-muted-foreground">
                              {t("tokens")}
                            </p>
                            <Button
                              variant="outline"
                              size="sm"
                              className="h-7 text-xs"
                              onClick={() => openTokenCreate(sa.id)}
                              disabled
                            >
                              <KeyRound className="h-3 w-3 mr-1" />
                              {t("createToken")}
                            </Button>
                          </div>
                          {tokenLoading.has(sa.id) ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : !saTokens[sa.id] || saTokens[sa.id].length === 0 ? (
                            <p className="text-xs text-muted-foreground">{t("noTokens")}</p>
                          ) : (
                            <div className="space-y-1">
                              {saTokens[sa.id].map((token) => (
                                <div
                                  key={token.id}
                                  className="flex items-center justify-between border rounded p-2 bg-background"
                                >
                                  <div className="space-y-0.5 min-w-0 flex-1">
                                    <div className="flex items-center gap-1.5">
                                      <span className="text-xs font-medium truncate">
                                        {token.name}
                                      </span>
                                      <span className="text-xs text-muted-foreground font-mono shrink-0">
                                        {token.prefix}…
                                      </span>
                                      {token.revokedAt && (
                                        <Badge variant="destructive" className="text-[10px] px-1 h-3.5 shrink-0">
                                          {t("tokenRevoked")}
                                        </Badge>
                                      )}
                                    </div>
                                    <div className="flex flex-wrap gap-1">
                                      {token.scope.map((s) => (
                                        <Badge key={s} variant="outline" className="text-[10px] px-1 h-3.5">
                                          {s}
                                        </Badge>
                                      ))}
                                    </div>
                                    <div className="text-[10px] text-muted-foreground space-x-2">
                                      <span>
                                        {t("tokenLastUsed")}:{" "}
                                        {token.lastUsedAt
                                          ? formatDateTime(token.lastUsedAt, locale)
                                          : t("tokenNeverUsed")}
                                      </span>
                                      <span>
                                        {t("tokenExpires")}:{" "}
                                        {token.expiresAt
                                          ? formatDateTime(token.expiresAt, locale)
                                          : t("tokenNeverExpires")}
                                      </span>
                                    </div>
                                    {!token.revokedAt && token.creatorAuthorized === false && (
                                      <p className="text-[10px] text-amber-600 dark:text-amber-400">{t("tokenCreatorUnauthorized")}</p>
                                    )}
                                  </div>
                                  {!token.revokedAt && (
                                    <AlertDialog>
                                      <AlertDialogTrigger asChild>
                                        <Button variant="ghost" size="icon" className="h-6 w-6 shrink-0">
                                          <Trash2 className="h-3 w-3 text-destructive" />
                                        </Button>
                                      </AlertDialogTrigger>
                                      <AlertDialogContent>
                                        <AlertDialogHeader>
                                          <AlertDialogTitle>
                                            {t("tokenRevokeConfirm", { name: token.name })}
                                          </AlertDialogTitle>
                                          <AlertDialogDescription>
                                            {t("tokenRevokeWarning")}
                                          </AlertDialogDescription>
                                        </AlertDialogHeader>
                                        <AlertDialogFooter>
                                          <AlertDialogCancel>{tCommon("cancel")}</AlertDialogCancel>
                                          <AlertDialogAction
                                            onClick={() => handleRevokeToken(sa.id, token.id)}
                                          >
                                            {t("revokeToken")}
                                          </AlertDialogAction>
                                        </AlertDialogFooter>
                                      </AlertDialogContent>
                                    </AlertDialog>
                                  )}
                                </div>
                              ))}
                            </div>
                          )}
                          <Separator />
                          <ServiceAccountPublicKeyPanel serviceAccountId={sa.id} />
                        </div>
                      </CollapsibleContent>
                    </div>
                  </Collapsible>
                ))}
            </InactiveItemsSection>
          )}
          </div>
        )}
        </section>
      </CardContent>

      {/* Create SA dialog */}
      <Dialog
        open={createOpen}
        onOpenChange={handleCreateOpenChange}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("createServiceAccount")}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label>{t("saName")}</Label>
              <Input
                value={createName}
                onChange={(e) => {
                  setCreateName(e.target.value);
                  setCreateNameError("");
                }}
                placeholder={t("saNamePlaceholder")}
                maxLength={100}
              />
              {createNameError && (
                <p className="text-sm text-destructive">{createNameError}</p>
              )}
            </div>
            <div className="space-y-2">
              <Label>{t("saDescription")}</Label>
              <Input
                value={createDescription}
                onChange={(e) => setCreateDescription(e.target.value)}
                placeholder={t("saDescriptionPlaceholder")}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="sa-create-team">{t("saTeam")}</Label>
              <Select value={createTeamId} onValueChange={setCreateTeamId}>
                <SelectTrigger id="sa-create-team" className="w-full">
                  <SelectValue placeholder={t("saTeamNotFound")} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NO_TEAM}>{t("saTeamNone")}</SelectItem>
                  {teams.map((team) => (
                    <SelectItem key={team.id} value={team.id}>
                      {tenantTeamOptionLabel(team)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {teamsLoadFailed && (
                <p className="text-xs text-destructive">{t("saTeamsLoadFailed")}</p>
              )}
              <p className="text-xs text-muted-foreground">{t("saTeamHelp")}</p>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => handleCreateOpenChange(false)}>
              {tCommon("cancel")}
            </Button>
            <Button onClick={handleCreate} disabled={creating || !createName.trim() || createTeamId === TEAM_UNCHOSEN}>
              {creating && <Loader2 className="h-4 w-4 animate-spin mr-1" />}
              {tCommon("create")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Edit SA dialog */}
      <Dialog
        open={editOpen}
        onOpenChange={(open) => {
          setEditOpen(open);
          if (!open) {
            setEditSa(null);
            setEditName("");
            setEditDescription("");
            setEditIsActive(true);
            setEditNameError("");
            setEditInitial(null);
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("editServiceAccount")}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label>{t("saName")}</Label>
              <Input
                value={editName}
                onChange={(e) => {
                  setEditName(e.target.value);
                  setEditNameError("");
                }}
                placeholder={t("saNamePlaceholder")}
                maxLength={100}
              />
              {editNameError && (
                <p className="text-sm text-destructive">{editNameError}</p>
              )}
            </div>
            <div className="space-y-2">
              <Label>{t("saDescription")}</Label>
              <Input
                value={editDescription}
                onChange={(e) => setEditDescription(e.target.value)}
                placeholder={t("saDescriptionPlaceholder")}
              />
            </div>
            <div className="space-y-2">
              <div className="flex items-center gap-3">
                <Switch
                  id="sa-active"
                  checked={editIsActive}
                  onCheckedChange={setEditIsActive}
                />
                <Label htmlFor="sa-active" className={editIsActive ? "" : "text-destructive"}>
                  {editIsActive ? t("saActive") : t("saInactive")}
                </Label>
              </div>
              {!editIsActive && (
                <p className="text-xs text-destructive">
                  {t("saDeactivateWarning")}
                </p>
              )}
              {editIsActive && editSa && !editSa.isActive && (
                <p className="text-xs text-muted-foreground">
                  {editResumableCount === null
                    ? t("saReactivateNote")
                    : t("saReactivateNoteCount", { count: editResumableCount })}
                </p>
              )}
            </div>
          </div>
          <DialogFooter className="flex items-center justify-between sm:justify-between">
            <FormDirtyBadge
              hasChanges={editHasChanges}
              unsavedLabel={tCommon("statusUnsaved")}
              savedLabel={tCommon("statusSaved")}
            />
            <div className="flex gap-2">
              <Button variant="outline" onClick={() => setEditOpen(false)}>
                {tCommon("cancel")}
              </Button>
              <Button onClick={handleEdit} disabled={editing || !editHasChanges}>
                {editing && <Loader2 className="h-4 w-4 animate-spin mr-1" />}
                {tCommon("save")}
              </Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Create token dialog */}
      <Dialog
        open={tokenCreateOpen}
        onOpenChange={(open) => {
          setTokenCreateOpen(open);
          if (!open) {
            setTokenForSaId(null);
            setTokenName("");
            setTokenSelectedScopes(new Set());
            setTokenExpiresAt("");
            setTokenNameError("");
            setTokenScopeError("");
            setNewTokenSecret(null);
            setTokenSecretUnavailable(false);
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("createToken")}</DialogTitle>
          </DialogHeader>
          {newTokenSecret ? (
            <div className="space-y-3 py-2">
              <p className="text-sm font-medium">{t("tokenSecret")}</p>
              <div className="flex items-center gap-2">
                <Input
                  value={newTokenSecret}
                  readOnly
                  autoComplete="off"
                  className="font-mono text-xs"
                />
                <CopyButton getValue={() => newTokenSecret} />
              </div>
              <p className="text-xs text-amber-600 dark:text-amber-400 font-medium">
                {t("tokenSecretWarning")}
              </p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setTokenCreateOpen(false);
                  setNewTokenSecret(null);
                }}
              >
                OK
              </Button>
            </div>
          ) : tokenSecretUnavailable ? (
            <div className="space-y-3 py-2">
              <p role="alert" className="text-sm">{t("tokenCreatedSecretUnavailable")}</p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setTokenCreateOpen(false);
                  setTokenSecretUnavailable(false);
                }}
              >
                OK
              </Button>
            </div>
          ) : (
            <>
              <div className="space-y-4 py-2">
                <div className="space-y-2">
                  <Label>{t("tokenName")}</Label>
                  <Input
                    value={tokenName}
                    onChange={(e) => {
                      setTokenName(e.target.value);
                      setTokenNameError("");
                    }}
                    placeholder={t("tokenNamePlaceholder")}
                  />
                  {tokenNameError && (
                    <p className="text-sm text-destructive">{tokenNameError}</p>
                  )}
                </div>
                <div className="space-y-2">
                  <Label>{t("tokenScope")}</Label>
                  <div className="border rounded-md p-3 space-y-1 max-h-48 overflow-y-auto">
                    {SA_TOKEN_ISSUABLE_SCOPES.map((scope) => (
                      <label
                        key={scope}
                        className="flex items-center gap-2 text-sm py-0.5"
                      >
                        <Checkbox
                          checked={tokenSelectedScopes.has(scope)}
                          onCheckedChange={(checked) =>
                            toggleScope(scope, !!checked)
                          }
                        />
                        {scope}
                      </label>
                    ))}
                  </div>
                  {tokenScopeError && (
                    <p className="text-sm text-destructive">{tokenScopeError}</p>
                  )}
                </div>
                <div className="space-y-2">
                  <Label>{t("tokenExpiresAt")}</Label>
                  <Input
                    type="date"
                    value={tokenExpiresAt}
                    onChange={(e) => setTokenExpiresAt(e.target.value)}
                    min={tokenMinExpiresAt}
                    max={tokenMaxExpiresAt}
                  />
                </div>
              </div>
              <DialogFooter>
                <Button variant="outline" onClick={() => setTokenCreateOpen(false)}>
                  {tCommon("cancel")}
                </Button>
                <Button onClick={handleCreateToken} disabled={tokenCreating || !tokenName.trim() || tokenSelectedScopes.size === 0 || !tokenExpiresAt}>
                  {tokenCreating && (
                    <Loader2 className="h-4 w-4 animate-spin mr-1" />
                  )}
                  {tCommon("create")}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </Card>
  );
}
