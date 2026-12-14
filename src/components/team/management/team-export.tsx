"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { encryptExport } from "@/lib/crypto/export-crypto";
import { PagePane } from "@/components/layout/page-pane";
import { PageTitleCard } from "@/components/layout/page-title-card";
import { ExportOptionsPanel } from "@/components/passwords/export/export-options-panel";
import { AlertTriangle, Download } from "lucide-react";
import { API_PATH, apiPath } from "@/lib/constants";
import { ENTRY_TYPE } from "@/lib/constants";
import {
  type ExportFormat,
  type ExportEntry,
  TEAM_EXPORT_OPTIONS,
  type ExportProfile,
  formatExportContent as formatExportContentShared,
  formatExportDate,
} from "@/lib/format/export-format-common";
import { useTeamVault } from "@/lib/team/team-vault-context";
import { VAULT_TYPE } from "@/lib/crypto/crypto-aad";
import { openTeamEntryField } from "@/lib/crypto/crypto-team";
import { buildFolderPath } from "@/lib/folder/folder-path";
import type { FolderItem } from "@/components/folders/folder-tree";
import { fetchApi } from "@/lib/url-helpers";

interface TeamExportPanelContentProps {
  teamId?: string;
}

function TeamExportPanelContent({ teamId: scopedTeamId }: TeamExportPanelContentProps) {
  const t = useTranslations("Export");
  const { getEntryDecryptionKey } = useTeamVault();
  const [exporting, setExporting] = useState(false);
  const [passwordProtect, setPasswordProtect] = useState(true);
  const [exportPassword, setExportPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [passwordError, setPasswordError] = useState("");
  const [exportProfile, setExportProfile] = useState<ExportProfile>("compatible");

  if (!scopedTeamId) return null;

  const resetState = () => {
    setPasswordProtect(true);
    setExportPassword("");
    setConfirmPassword("");
    setPasswordError("");
    setExportProfile("compatible");
  };

  const validatePassword = (): boolean => {
    if (!passwordProtect) return true;
    if (exportPassword.length < 8) {
      setPasswordError(t("passwordTooShort"));
      return false;
    }
    if (exportPassword !== confirmPassword) {
      setPasswordError(t("passwordMismatch"));
      return false;
    }
    setPasswordError("");
    return true;
  };

  const handleExport = async (format: ExportFormat) => {
    if (!validatePassword()) return;
    setExporting(true);

    try {
      // Fetch list of all team passwords and folders in parallel
      const [listRes, foldersRes] = await Promise.all([
        fetchApi(apiPath.teamPasswords(scopedTeamId)),
        fetchApi(apiPath.teamFolders(scopedTeamId)),
      ]);
      if (!listRes.ok) throw new Error("Failed to fetch list");
      const list: { id: string; entryType: string }[] = await listRes.json();
      const folders: FolderItem[] = foldersRes.ok ? await foldersRes.json() : [];

      // Fetch full details for each entry and decrypt
      const entries: ExportEntry[] = [];
      let skippedCount = 0;
      for (const item of list) {
        try {
          const res = await fetchApi(apiPath.teamPasswordById(scopedTeamId, item.id));
          if (!res.ok) {
            skippedCount++;
            continue;
          }
          const raw = await res.json();

          // Decrypt the blob with correct key (ItemKey-derived for v>=1, TeamKey for v0)
          const itemKeyVersion = (raw.itemKeyVersion as number) ?? 0;
          const decryptKey = await getEntryDecryptionKey(scopedTeamId, raw.id, {
            itemKeyVersion,
            encryptedItemKey: raw.encryptedItemKey,
            itemKeyIv: raw.itemKeyIv,
            itemKeyAuthTag: raw.itemKeyAuthTag,
            itemKeyId: raw.itemKeyId ?? null,
            teamKeyVersion: raw.teamKeyVersion ?? 1,
          });
          const json = await openTeamEntryField(
            {
              ciphertext: raw.encryptedBlob,
              iv: raw.blobIv,
              authTag: raw.blobAuthTag,
            },
            decryptKey,
            { teamId: scopedTeamId, entryId: raw.id, vaultType: VAULT_TYPE.BLOB, itemKeyVersion },
          );
          const data = JSON.parse(json);

          entries.push({
            entryType: raw.entryType ?? ENTRY_TYPE.LOGIN,
            title: data.title ?? "",
            username: data.username ?? null,
            password: data.password ?? "",
            content: data.content ?? null,
            url: data.url ?? null,
            notes: data.notes ?? null,
            totp: data.totp?.secret ?? null,
            cardholderName: data.cardholderName ?? null,
            cardNumber: data.cardNumber ?? null,
            brand: data.brand ?? null,
            expiryMonth: data.expiryMonth ?? null,
            expiryYear: data.expiryYear ?? null,
            cvv: data.cvv ?? null,
            fullName: data.fullName ?? null,
            address: data.address ?? null,
            givenName: data.givenName ?? null,
            familyName: data.familyName ?? null,
            middleName: data.middleName ?? null,
            familyNameKana: data.familyNameKana ?? null,
            givenNameKana: data.givenNameKana ?? null,
            addressLine1: data.addressLine1 ?? null,
            addressLine2: data.addressLine2 ?? null,
            city: data.city ?? null,
            state: data.state ?? null,
            postalCode: data.postalCode ?? null,
            country: data.country ?? null,
            phone: data.phone ?? null,
            email: data.email ?? null,
            dateOfBirth: data.dateOfBirth ?? null,
            nationality: data.nationality ?? null,
            idNumber: data.idNumber ?? null,
            issueDate: data.issueDate ?? null,
            expiryDate: data.expiryDate ?? null,
            relyingPartyId: data.relyingPartyId ?? null,
            relyingPartyName: data.relyingPartyName ?? null,
            credentialId: data.credentialId ?? null,
            creationDate: data.creationDate ?? null,
            deviceInfo: data.deviceInfo ?? null,
            bankName: data.bankName ?? null,
            accountType: data.accountType ?? null,
            accountHolderName: data.accountHolderName ?? null,
            accountNumber: data.accountNumber ?? null,
            routingNumber: data.routingNumber ?? null,
            swiftBic: data.swiftBic ?? null,
            iban: data.iban ?? null,
            branchName: data.branchName ?? null,
            softwareName: data.softwareName ?? null,
            licenseKey: data.licenseKey ?? null,
            version: data.version ?? null,
            licensee: data.licensee ?? null,
            purchaseDate: data.purchaseDate ?? null,
            expirationDate: data.expirationDate ?? null,
            privateKey: data.privateKey ?? null,
            publicKey: data.publicKey ?? null,
            keyType: data.keyType ?? null,
            keySize: data.keySize ?? null,
            fingerprint: data.fingerprint ?? null,
            sshPassphrase: data.passphrase ?? null,
            sshComment: data.comment ?? null,
            tags: Array.isArray(raw.tags) ? raw.tags : [],
            customFields: Array.isArray(data.customFields) ? data.customFields : [],
            totpConfig: data.totp ?? null,
            generatorSettings: data.generatorSettings ?? null,
            passwordHistory: Array.isArray(data.passwordHistory) ? data.passwordHistory : [],
            requireReprompt: raw.requireReprompt ?? false,
            travelSafe: data.travelSafe,
            folderPath: raw.teamFolderId ? (buildFolderPath(raw.teamFolderId, folders) ?? "") : "",
            isFavorite: raw.isFavorite ?? false,
            expiresAt: raw.expiresAt ? String(raw.expiresAt) : null,
          });
        } catch {
          skippedCount++;
        }
      }

      const written =
        exportProfile === "compatible"
          ? entries.filter(
              (e) => !(e.entryType === ENTRY_TYPE.SSH_KEY && e.keyType === "age")
            )
          : entries;
      const ageExcludedCount = entries.length - written.length;

      const content = formatExportContentShared(
        written,
        format,
        exportProfile,
        TEAM_EXPORT_OPTIONS
      );

      let blob: Blob;
      let filename: string;

      if (passwordProtect) {
        const encrypted = await encryptExport(content, exportPassword, format);
        const encryptedJson = JSON.stringify(encrypted, null, 2);
        blob = new Blob([encryptedJson], { type: "application/json" });
        filename = `passwd-sso-team-export-${formatExportDate()}.encrypted.json`;
      } else {
        const mimeType = format === "csv" ? "text/csv;charset=utf-8" : "application/json";
        blob = new Blob([content], { type: mimeType });
        filename = `passwd-sso-team-export-${formatExportDate()}.${format}`;
      }

      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);

      // Async nonblocking audit log
      fetchApi(API_PATH.AUDIT_LOGS_EXPORT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          teamId: scopedTeamId,
          entryCount: written.length,
          format,
          filename,
          encrypted: passwordProtect,
          includeTeams: false,
        }),
      }).catch(() => {});

      if (skippedCount > 0) {
        toast.warning(t("exportSkipped", { count: String(skippedCount) }));
      }

      if (ageExcludedCount > 0) {
        toast.warning(t("exportAgeExcluded", { count: String(ageExcludedCount) }));
      }

      resetState();
    } catch {
      toast.error(t("exportFailed"));
    } finally {
      setExporting(false);
    }
  };

  const content = (
    <>
      <div className="flex items-start gap-3 rounded-lg border border-yellow-500/30 bg-yellow-500/10 p-3">
          <AlertTriangle className="h-5 w-5 text-yellow-600 shrink-0 mt-0.5" />
          <p className="text-sm text-yellow-800 dark:text-yellow-200">
            {passwordProtect ? t("encryptedWarning") : t("warning")}
          </p>
        </div>

        <ExportOptionsPanel
          t={t}
          exportProfile={exportProfile}
          onExportProfileChange={setExportProfile}
          passwordProtect={passwordProtect}
          onPasswordProtectChange={(checked) => {
            setPasswordProtect(checked);
            setPasswordError("");
            if (!checked) {
              setExportPassword("");
              setConfirmPassword("");
            }
          }}
          exportPassword={exportPassword}
          onExportPasswordChange={(value) => {
            setExportPassword(value);
            setPasswordError("");
          }}
          confirmPassword={confirmPassword}
          onConfirmPasswordChange={(value) => {
            setConfirmPassword(value);
            setPasswordError("");
          }}
          passwordError={passwordError}
          exporting={exporting}
          onExport={handleExport}
          idPrefix="team-"
          showProtectTopBorder={false}
        />
    </>
  );

  return content;
}

interface TeamExportPagePanelProps {
  teamId?: string;
}

export function TeamExportPagePanel({ teamId }: TeamExportPagePanelProps) {
  const t = useTranslations("Export");
  return (
    <PagePane
      header={
        <PageTitleCard
          icon={<Download className="h-5 w-5" />}
          title={t("title")}
          description={t("description")}
        />
      }
    >
      <TeamExportPanelContent teamId={teamId} />
    </PagePane>
  );
}
