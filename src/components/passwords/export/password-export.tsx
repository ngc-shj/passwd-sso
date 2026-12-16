"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { useVault } from "@/lib/vault/vault-context";
import { decryptData, type EncryptedData } from "@/lib/crypto/crypto-client";
import { buildPersonalEntryAAD, VAULT_TYPE } from "@/lib/crypto/crypto-aad";
import { toast } from "sonner";
import { encryptExport } from "@/lib/crypto/export-crypto";
import { PagePane } from "@/components/layout/page-pane";
import { PageTitleCard } from "@/components/layout/page-title-card";
import { ExportOptionsPanel } from "@/components/passwords/export/export-options-panel";
import { Download, AlertTriangle } from "lucide-react";
import { API_PATH, ENTRY_TYPE } from "@/lib/constants";
import { buildFolderPath } from "@/lib/folder/folder-path";
import type { FolderItem } from "@/components/folders/folder-tree";
import {
  type ExportFormat,
  type ExportEntry,
  PERSONAL_EXPORT_OPTIONS,
  type ExportProfile,
  formatExportContent as formatExportContentShared,
  formatExportDate,
} from "@/lib/format/export-format-common";
import { fetchApi } from "@/lib/url-helpers";

function ExportPanelContent() {
  const t = useTranslations("Export");
  const { encryptionKey, userId } = useVault();
  const [exporting, setExporting] = useState(false);
  const [passwordProtect, setPasswordProtect] = useState(true);
  const [exportPassword, setExportPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [passwordError, setPasswordError] = useState("");
  const [exportProfile, setExportProfile] = useState<ExportProfile>("compatible");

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
    if (!encryptionKey) return;
    if (!validatePassword()) return;
    setExporting(true);

    try {
      // 1. Fetch personal entries and folders in parallel
      const [res, foldersRes] = await Promise.all([
        fetchApi(`${API_PATH.PASSWORDS}?include=blob`),
        fetchApi(API_PATH.FOLDERS),
      ]);
      if (!res.ok) {
        throw new Error("Failed to fetch");
      }
      const rawEntries = await res.json();
      const folders: FolderItem[] = foldersRes.ok ? await foldersRes.json() : [];

      const entries: ExportEntry[] = [];
      let skippedCount = 0;
      for (const raw of rawEntries) {
        if (!raw.encryptedBlob) continue;
        try {
          const aad = raw.aadVersion >= 1 && userId
            ? buildPersonalEntryAAD(userId, raw.id, VAULT_TYPE.BLOB)
            : undefined;
          const plaintext = await decryptData(
            raw.encryptedBlob as EncryptedData,
            encryptionKey,
            aad
          );
          const parsed = JSON.parse(plaintext);
          entries.push({
            entryType: raw.entryType ?? ENTRY_TYPE.LOGIN,
            title: parsed.title ?? "",
            username: parsed.username ?? null,
            password: parsed.password ?? "",
            content: parsed.content ?? null,
            url: parsed.url ?? null,
            notes: parsed.notes ?? null,
            totp: parsed.totp?.secret ?? null,
            cardholderName: parsed.cardholderName ?? null,
            cardNumber: parsed.cardNumber ?? null,
            brand: parsed.brand ?? null,
            expiryMonth: parsed.expiryMonth ?? null,
            expiryYear: parsed.expiryYear ?? null,
            cvv: parsed.cvv ?? null,
            fullName: parsed.fullName ?? null,
            address: parsed.address ?? null,
            givenName: parsed.givenName ?? null,
            familyName: parsed.familyName ?? null,
            middleName: parsed.middleName ?? null,
            familyNameKana: parsed.familyNameKana ?? null,
            givenNameKana: parsed.givenNameKana ?? null,
            addressLine1: parsed.addressLine1 ?? null,
            addressLine2: parsed.addressLine2 ?? null,
            city: parsed.city ?? null,
            state: parsed.state ?? null,
            postalCode: parsed.postalCode ?? null,
            country: parsed.country ?? null,
            phone: parsed.phone ?? null,
            email: parsed.email ?? null,
            dateOfBirth: parsed.dateOfBirth ?? null,
            nationality: parsed.nationality ?? null,
            idNumber: parsed.idNumber ?? null,
            issueDate: parsed.issueDate ?? null,
            expiryDate: parsed.expiryDate ?? null,
            relyingPartyId: parsed.relyingPartyId ?? null,
            relyingPartyName: parsed.relyingPartyName ?? null,
            credentialId: parsed.credentialId ?? null,
            creationDate: parsed.creationDate ?? null,
            deviceInfo: parsed.deviceInfo ?? null,
            bankName: parsed.bankName ?? null,
            accountType: parsed.accountType ?? null,
            accountHolderName: parsed.accountHolderName ?? null,
            accountNumber: parsed.accountNumber ?? null,
            routingNumber: parsed.routingNumber ?? null,
            swiftBic: parsed.swiftBic ?? null,
            iban: parsed.iban ?? null,
            branchName: parsed.branchName ?? null,
            softwareName: parsed.softwareName ?? null,
            licenseKey: parsed.licenseKey ?? null,
            version: parsed.version ?? null,
            licensee: parsed.licensee ?? null,
            purchaseDate: parsed.purchaseDate ?? null,
            expirationDate: parsed.expirationDate ?? null,
            privateKey: parsed.privateKey ?? null,
            publicKey: parsed.publicKey ?? null,
            keyType: parsed.keyType ?? null,
            keySize: parsed.keySize ?? null,
            fingerprint: parsed.fingerprint ?? null,
            sshPassphrase: parsed.passphrase ?? null,
            sshComment: parsed.comment ?? null,
            tags: Array.isArray(parsed.tags) ? parsed.tags : [],
            customFields: Array.isArray(parsed.customFields) ? parsed.customFields : [],
            totpConfig: parsed.totp ?? null,
            generatorSettings: parsed.generatorSettings ?? null,
            passwordHistory: Array.isArray(parsed.passwordHistory) ? parsed.passwordHistory : [],
            requireReprompt: raw.requireReprompt ?? false,
            travelSafe: parsed.travelSafe,
            folderPath: raw.folderId ? (buildFolderPath(raw.folderId, folders) ?? "") : "",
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
        PERSONAL_EXPORT_OPTIONS
      );

      let blob: Blob;
      let filename: string;

      if (passwordProtect) {
        const encrypted = await encryptExport(content, exportPassword, format);
        const encryptedJson = JSON.stringify(encrypted, null, 2);
        blob = new Blob([encryptedJson], { type: "application/json" });
        filename = `passwd-sso-export-${formatExportDate()}.encrypted.json`;
      } else {
        const mimeType = format === "csv" ? "text/csv;charset=utf-8" : "application/json";
        blob = new Blob([content], { type: mimeType });
        filename = `passwd-sso-export-${formatExportDate()}.${format}`;
      }

      // Trigger download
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
      />
    </>
  );

  return content;
}

export function ExportPagePanel() {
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
      <ExportPanelContent />
    </PagePane>
  );
}
