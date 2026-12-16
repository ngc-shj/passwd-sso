// @vitest-environment jsdom
/**
 * SshKeyForm — auto-parse SSH key + submit blob.
 *
 * Covers:
 *   - successful parse populates publicKey/keyType/keySize/fingerprint and
 *     clears the format warning
 *   - failed parse renders the privateKeyFormatWarningWithAge
 *   - submit emits SSH_KEY entry type with parsed metadata in the blob
 *   - §Sec-2: parse failure does NOT echo the user-entered private key
 *     into the rendered DOM
 *   - age keys: classic and post-quantum keys derive their recipient, also from a
 *     whole age-keygen file; edit mode re-parses the stored key
 *   - key field rules: a failed parse changes nothing, a clear empties the key
 *     fields, a parse that settles after a newer paste or a clear is dropped
 *   - a public key field holding private-key text disables save and the submit
 */

import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import type { SshKeyFields as RealSshKeyFields } from "@/components/entry-fields/ssh-key-fields";
import { AGE_PQ_RECIPIENT } from "@/__tests__/fixtures/age-pq-recipient";

type SshKeyFieldsProps = React.ComponentProps<typeof RealSshKeyFields>;

const { mockSubmitEntry, mockParseSshPrivateKey } = vi.hoisted(() => ({
  mockSubmitEntry: vi.fn(),
  mockParseSshPrivateKey: vi.fn(),
}));

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

vi.mock("@/hooks/personal/use-personal-base-form-model", () => ({
  usePersonalBaseFormModel: (args: { variant?: "page" | "dialog"; initialTitle?: string | null }) => {
    const [title, setTitle] = React.useState(args.initialTitle ?? "");
    return {
      folders: [],
      submitting: false,
      title,
      setTitle,
      selectedTags: [],
      setSelectedTags: vi.fn(),
      folderId: null,
      setFolderId: vi.fn(),
      requireReprompt: false,
      setRequireReprompt: vi.fn(),
      expiresAt: null,
      setExpiresAt: vi.fn(),
      handleCancel: vi.fn(),
      handleBack: vi.fn(),
      submitEntry: mockSubmitEntry,
      isDialogVariant: args.variant === "dialog",
    };
  },
}));

vi.mock("@/hooks/personal/personal-form-sections-props", () => ({
  buildPersonalFormSectionsProps: ({ submitDisabled }: { submitDisabled?: boolean }) => ({
    tagsAndFolderProps: {},
    repromptSectionProps: {},
    travelSafeSectionProps: {},
    expirationSectionProps: {},
    actionBarProps: { submitDisabled },
  }),
}));

vi.mock("@/hooks/form/use-before-unload-guard", () => ({
  useBeforeUnloadGuard: vi.fn(),
}));

vi.mock("@/hooks/form/use-entry-has-changes", () => ({
  useEntryHasChanges: () => true,
}));

vi.mock("@/components/passwords/entry/entry-form-tags", () => ({
  toTagPayload: () => [],
}));

vi.mock("@/lib/format/ssh-key", () => ({
  parseSshPrivateKey: (...args: unknown[]) => mockParseSshPrivateKey(...args),
}));

vi.mock("@/components/entry-fields/ssh-key-fields", () => ({
  SshKeyFields: ({
    privateKey,
    onPrivateKeyChange,
    publicKey,
    onPublicKeyChange,
    keyType,
    fingerprint,
    comment,
    onCommentChange,
    privateKeyWarning,
    publicKeyWarning,
  }: Pick<
    SshKeyFieldsProps,
    | "privateKey"
    | "onPrivateKeyChange"
    | "publicKey"
    | "onPublicKeyChange"
    | "keyType"
    | "fingerprint"
    | "comment"
    | "onCommentChange"
    | "privateKeyWarning"
    | "publicKeyWarning"
  >) => (
    <>
      <textarea
        aria-label="private-key"
        value={privateKey}
        onChange={(e) => onPrivateKeyChange(e.target.value)}
      />
      <input
        aria-label="public-key-input"
        value={publicKey}
        onChange={(e) => onPublicKeyChange(e.target.value)}
      />
      <input
        aria-label="comment"
        value={comment}
        onChange={(e) => onCommentChange(e.target.value)}
      />
      <p data-testid="public-key">{publicKey}</p>
      <p data-testid="key-type">{keyType}</p>
      <p data-testid="fingerprint">{fingerprint}</p>
      {privateKeyWarning && <p data-testid="warning">{privateKeyWarning}</p>}
      {publicKeyWarning && <p data-testid="public-key-warning">{publicKeyWarning}</p>}
    </>
  ),
}));

vi.mock("@/components/passwords/entry/entry-form-ui", () => ({
  EntryActionBar: ({ submitDisabled }: { submitDisabled?: boolean }) => (
    <button type="submit" data-testid="submit" disabled={submitDisabled}>
      submit
    </button>
  ),
  EntryPrimaryCard: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ENTRY_DIALOG_FLAT_PRIMARY_CARD_CLASS: "",
  ENTRY_DIALOG_FLAT_SECTION_CLASS: "",
}));

vi.mock("@/components/passwords/entry/entry-tags-and-folder-section", () => ({
  EntryTagsAndFolderSection: () => null,
}));
vi.mock("@/components/passwords/entry/entry-reprompt-section", () => ({
  EntryRepromptSection: () => null,
}));
vi.mock("@/components/passwords/entry/entry-travel-safe-section", () => ({
  EntryTravelSafeSection: () => null,
}));
vi.mock("@/components/passwords/entry/entry-expiration-section", () => ({
  EntryExpirationSection: () => null,
}));

vi.mock("@/components/ui/button", () => ({
  Button: ({ children, type, onClick }: React.ComponentProps<"button">) => (
    <button type={type} onClick={onClick}>
      {children}
    </button>
  ),
}));
vi.mock("@/components/ui/input", () => ({
  Input: (props: React.ComponentProps<"input">) => <input {...props} />,
}));
vi.mock("@/components/ui/label", () => ({
  Label: ({ children, ...rest }: React.ComponentProps<"label">) => (
    <label {...rest}>{children}</label>
  ),
}));
vi.mock("@/components/ui/card", () => ({
  Card: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  CardContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  CardHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  CardTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
}));

import { SshKeyForm } from "./personal-ssh-key-form";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("SshKeyForm", () => {
  it("populates derived fields when the private key parses successfully", async () => {
    mockParseSshPrivateKey.mockResolvedValue({
      publicKey: "ssh-ed25519 AAA...",
      keyType: "ed25519",
      keySize: 256,
      fingerprint: "SHA256:abc",
      comment: "alice@host",
    });
    render(<SshKeyForm mode="create" variant="dialog" />);

    await act(async () => {
      fireEvent.change(screen.getByLabelText("private-key"), {
        target: { value: "-----BEGIN OPENSSH PRIVATE KEY-----\n..." },
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId("public-key")).toHaveTextContent("ssh-ed25519 AAA...");
    });
    expect(screen.getByTestId("key-type")).toHaveTextContent("ed25519");
    expect(screen.getByTestId("fingerprint")).toHaveTextContent("SHA256:abc");
    expect(screen.queryByTestId("warning")).toBeNull();
  });

  it("renders privateKeyFormatWarningWithAge when parse returns null", async () => {
    mockParseSshPrivateKey.mockResolvedValue(null);
    render(<SshKeyForm mode="create" variant="dialog" />);

    await act(async () => {
      fireEvent.change(screen.getByLabelText("private-key"), {
        target: { value: "garbage" },
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId("warning")).toHaveTextContent(/^privateKeyFormatWarningWithAge$/);
    });
  });

  it("does NOT echo the user-entered private key into the warning DOM (§Sec-2)", async () => {
    mockParseSshPrivateKey.mockResolvedValue(null);
    render(<SshKeyForm mode="create" variant="dialog" />);

    await act(async () => {
      fireEvent.change(screen.getByLabelText("private-key"), {
        target: { value: "SENTINEL_NOT_A_SECRET_ZJYK" },
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId("warning")).toBeInTheDocument();
    });
    expect(screen.getByTestId("warning").textContent).not.toContain("SENTINEL_NOT_A_SECRET_ZJYK");
  });

  it("submits with parsed metadata captured into the SSH_KEY blob", async () => {
    mockParseSshPrivateKey.mockResolvedValue({
      publicKey: "ssh-ed25519 PUB",
      keyType: "ed25519",
      keySize: 256,
      fingerprint: "SHA256:fp",
      comment: "alice@host",
    });
    mockSubmitEntry.mockResolvedValue(undefined);
    render(<SshKeyForm mode="create" variant="dialog" />);

    fireEvent.change(screen.getByRole("textbox", { name: "title" }), {
      target: { value: "Prod key" },
    });
    await act(async () => {
      fireEvent.change(screen.getByLabelText("private-key"), {
        target: { value: "-----BEGIN OPENSSH PRIVATE KEY-----\n..." },
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId("public-key")).toHaveTextContent("ssh-ed25519 PUB");
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId("submit"));
    });

    await waitFor(() => expect(mockSubmitEntry).toHaveBeenCalled());
    const args = mockSubmitEntry.mock.calls[0][0];
    expect(args.entryType).toBe("SSH_KEY");
    const fullBlob = JSON.parse(args.fullBlob);
    expect(fullBlob).toMatchObject({
      title: "Prod key",
      keyType: "ed25519",
      keySize: 256,
      fingerprint: "SHA256:fp",
      publicKey: "ssh-ed25519 PUB",
    });
  });

  describe("key paste and key fields", () => {
    // Throwaway test keypair, never used for real data.
    // Generated with: age-keygen -pq=false ; public key via: age-keygen -y <identity-file>
    const AGE_SECRET = "AGE-SECRET-KEY-1H2WWZVVYC944R7AZ4KPFM7578KJL4J7CHMFHWP6PQ9F3RY3XMNLQ9TPHYF";
    const AGE_PUBLIC = "age1nvmpye8eh393mae5ccfc4ks2yt0ghvress0sf9eg36h4g3urq57q8a6psq";
    // Throwaway post-quantum identity: age-keygen (v1.4.0 default); recipient AGE_PQ_RECIPIENT
    const AGE_PQ_SECRET = "AGE-SECRET-KEY-PQ-1JPALGTKJXKNP0FWKYMAV4CVJLD9GWJYTNYKLJG6ZYWL6E6LWDXPSFARVWA";
    const OPENSSH_PEM = "-----BEGIN OPENSSH PRIVATE KEY-----\n...";
    const OPENSSH_PARSED = {
      publicKey: "ssh-ed25519 PUB",
      keyType: "ed25519",
      keySize: 256,
      fingerprint: "SHA256:fp",
      comment: "alice@host",
    };

    async function paste(value: string) {
      await act(async () => {
        fireEvent.change(screen.getByLabelText("private-key"), { target: { value } });
      });
    }

    async function submit() {
      fireEvent.change(screen.getByRole("textbox", { name: "title" }), {
        target: { value: "age key" },
      });
      await act(async () => {
        fireEvent.click(screen.getByTestId("submit"));
      });
      await waitFor(() => expect(mockSubmitEntry).toHaveBeenCalled());
      const args = mockSubmitEntry.mock.calls[0][0];
      return {
        fullBlob: JSON.parse(args.fullBlob) as Record<string, unknown>,
        overviewBlob: JSON.parse(args.overviewBlob) as Record<string, unknown>,
      };
    }

    it("derives the age public key and keyType from a pasted age secret key", async () => {
      render(<SshKeyForm mode="create" variant="dialog" />);
      await paste(AGE_SECRET);

      await waitFor(() => expect(screen.getByTestId("public-key")).toHaveTextContent(AGE_PUBLIC));
      expect(screen.getByTestId("key-type")).toHaveTextContent("age");
      expect(screen.getByTestId("fingerprint")).toBeEmptyDOMElement();
      expect(screen.queryByTestId("warning")).toBeNull();
      expect(mockParseSshPrivateKey).not.toHaveBeenCalled();
    });

    it("replaces the age-derived fields when an OpenSSH key is pasted after an age key", async () => {
      mockParseSshPrivateKey.mockResolvedValue({
        publicKey: "ssh-ed25519 PUB",
        keyType: "ed25519",
        keySize: 256,
        fingerprint: "SHA256:fp",
        comment: "",
      });
      render(<SshKeyForm mode="create" variant="dialog" />);
      await paste(AGE_SECRET);
      await waitFor(() => expect(screen.getByTestId("public-key")).toHaveTextContent(AGE_PUBLIC));

      await paste("-----BEGIN OPENSSH PRIVATE KEY-----\n...");

      await waitFor(() => expect(screen.getByTestId("public-key")).toHaveTextContent("ssh-ed25519 PUB"));
      expect(screen.getByTestId("public-key")).not.toHaveTextContent(AGE_PUBLIC);
      expect(screen.getByTestId("key-type")).toHaveTextContent("ed25519");
      expect(screen.getByTestId("fingerprint")).toHaveTextContent("SHA256:fp");
    });

    it("parses a whole age-keygen file and stores it as pasted", async () => {
      render(<SshKeyForm mode="create" variant="dialog" />);
      const file = `# created: 2026-01-01T00:00:00Z\n# public key: ${AGE_PUBLIC}\n${AGE_SECRET}\n`;
      await paste(file);

      await waitFor(() => expect(screen.getByTestId("public-key")).toHaveTextContent(AGE_PUBLIC));
      expect(screen.getByTestId("key-type")).toHaveTextContent("age");
      expect(screen.queryByTestId("warning")).toBeNull();
      expect(mockParseSshPrivateKey).not.toHaveBeenCalled();
      mockSubmitEntry.mockResolvedValue(undefined);
      const { fullBlob } = await submit();
      expect(fullBlob.privateKey).toBe(file);
    });

    it("derives a post-quantum recipient from the key, not from the file's comment", async () => {
      render(<SshKeyForm mode="create" variant="dialog" />);
      await paste(`# public key: ${AGE_PUBLIC}\n${AGE_PQ_SECRET}\n`);

      await waitFor(() => expect(screen.getByTestId("public-key")).toHaveTextContent(AGE_PQ_RECIPIENT));
      expect(screen.getByTestId("public-key")).not.toHaveTextContent(AGE_PUBLIC);
      expect(screen.queryByTestId("warning")).toBeNull();
    });

    it("shows the warning for a file holding two age keys", async () => {
      mockParseSshPrivateKey.mockResolvedValue(null);
      render(<SshKeyForm mode="create" variant="dialog" />);
      await paste(`${AGE_SECRET}\n${AGE_PQ_SECRET}\n`);

      await waitFor(() => expect(screen.getByTestId("warning")).toHaveTextContent(/^privateKeyFormatWarningWithAge$/));
      expect(screen.getByTestId("public-key")).toBeEmptyDOMElement();
    });

    it("stores a post-quantum age key with the recipient it derives", async () => {
      mockSubmitEntry.mockResolvedValue(undefined);
      render(<SshKeyForm mode="create" variant="dialog" />);
      await paste(AGE_PQ_SECRET);

      await waitFor(() => expect(screen.getByTestId("public-key")).toHaveTextContent(AGE_PQ_RECIPIENT));
      expect(screen.getByTestId("key-type")).toHaveTextContent(/^age$/);
      expect(screen.queryByTestId("warning")).toBeNull();
      expect(mockParseSshPrivateKey).not.toHaveBeenCalled();
      const { fullBlob, overviewBlob } = await submit();
      expect(fullBlob).toMatchObject({ privateKey: AGE_PQ_SECRET, keyType: "age", publicKey: AGE_PQ_RECIPIENT });
      expect(overviewBlob).toMatchObject({ keyType: "age", publicKey: AGE_PQ_RECIPIENT });
    });

    it("ignores an OpenSSH parse that settles after a later age paste", async () => {
      let resolveOpenSsh: (value: typeof OPENSSH_PARSED) => void = () => {};
      mockParseSshPrivateKey.mockReturnValueOnce(
        new Promise((resolve) => {
          resolveOpenSsh = resolve;
        }),
      );
      render(<SshKeyForm mode="create" variant="dialog" />);
      fireEvent.change(screen.getByLabelText("private-key"), { target: { value: OPENSSH_PEM } });
      await paste(AGE_SECRET);
      await waitFor(() => expect(screen.getByTestId("public-key")).toHaveTextContent(AGE_PUBLIC));

      await act(async () => {
        resolveOpenSsh(OPENSSH_PARSED);
      });

      expect(screen.getByTestId("public-key")).toHaveTextContent(AGE_PUBLIC);
      expect(screen.getByTestId("key-type")).toHaveTextContent(/^age$/);
      expect(screen.getByTestId("fingerprint")).toBeEmptyDOMElement();
    });

    it("ignores an OpenSSH parse that fails after a later age paste", async () => {
      let resolveOpenSsh: (value: null) => void = () => {};
      mockParseSshPrivateKey.mockReturnValueOnce(
        new Promise((resolve) => {
          resolveOpenSsh = resolve;
        }),
      );
      render(<SshKeyForm mode="create" variant="dialog" />);
      fireEvent.change(screen.getByLabelText("private-key"), { target: { value: OPENSSH_PEM } });
      await paste(AGE_SECRET);
      await waitFor(() => expect(screen.getByTestId("public-key")).toHaveTextContent(AGE_PUBLIC));

      await act(async () => {
        resolveOpenSsh(null);
      });

      expect(screen.getByTestId("public-key")).toHaveTextContent(AGE_PUBLIC);
      expect(screen.getByTestId("key-type")).toHaveTextContent(/^age$/);
      expect(screen.queryByTestId("warning")).toBeNull();
    });

    it("ignores an OpenSSH parse that settles after the field is cleared", async () => {
      let resolveOpenSsh: (value: typeof OPENSSH_PARSED) => void = () => {};
      mockParseSshPrivateKey.mockReturnValueOnce(
        new Promise((resolve) => {
          resolveOpenSsh = resolve;
        }),
      );
      render(<SshKeyForm mode="create" variant="dialog" />);
      fireEvent.change(screen.getByLabelText("private-key"), { target: { value: OPENSSH_PEM } });
      await paste("");

      await act(async () => {
        resolveOpenSsh(OPENSSH_PARSED);
      });

      expect(screen.getByTestId("public-key")).toBeEmptyDOMElement();
      expect(screen.getByTestId("fingerprint")).toBeEmptyDOMElement();
      expect(screen.getByLabelText("comment")).toHaveValue("");
    });

    it("keeps a comment the user edited when a key without a comment follows", async () => {
      mockParseSshPrivateKey.mockResolvedValue(OPENSSH_PARSED);
      mockSubmitEntry.mockResolvedValue(undefined);
      render(<SshKeyForm mode="create" variant="dialog" />);
      await paste(OPENSSH_PEM);
      await waitFor(() => expect(screen.getByLabelText("comment")).toHaveValue("alice@host"));

      fireEvent.change(screen.getByLabelText("comment"), { target: { value: "my laptop" } });
      await paste(AGE_SECRET);
      await waitFor(() => expect(screen.getByTestId("public-key")).toHaveTextContent(AGE_PUBLIC));

      const { fullBlob } = await submit();
      expect(fullBlob).toMatchObject({ keyType: "age", comment: "my laptop" });
    });

    it("clears the warning when a complete key follows a truncated one", async () => {
      render(<SshKeyForm mode="create" variant="dialog" />);
      await paste(AGE_SECRET.slice(0, -3));
      await waitFor(() => expect(screen.getByTestId("warning")).toBeInTheDocument());

      await paste(AGE_SECRET);

      await waitFor(() => expect(screen.getByTestId("public-key")).toHaveTextContent(AGE_PUBLIC));
      expect(screen.queryByTestId("warning")).toBeNull();
    });

    it("keeps the key fields as they were when a pasted key does not parse", async () => {
      render(<SshKeyForm mode="create" variant="dialog" />);
      await paste(AGE_SECRET);
      await waitFor(() => expect(screen.getByTestId("public-key")).toHaveTextContent(AGE_PUBLIC));

      await paste(AGE_SECRET.slice(0, -3));

      await waitFor(() => expect(screen.getByTestId("warning")).toHaveTextContent(/^privateKeyFormatWarningWithAge$/));
      expect(screen.getByTestId("public-key")).toHaveTextContent(AGE_PUBLIC);
      expect(screen.getByTestId("key-type")).toHaveTextContent(/^age$/);
    });

    it("replaces the OpenSSH fields when a post-quantum age key follows", async () => {
      mockParseSshPrivateKey.mockResolvedValue(OPENSSH_PARSED);
      render(<SshKeyForm mode="create" variant="dialog" />);
      await paste(OPENSSH_PEM);
      await waitFor(() => expect(screen.getByTestId("fingerprint")).toHaveTextContent("SHA256:fp"));

      await paste(AGE_PQ_SECRET);

      await waitFor(() => expect(screen.getByTestId("public-key")).toHaveTextContent(AGE_PQ_RECIPIENT));
      expect(screen.getByTestId("key-type")).toHaveTextContent(/^age$/);
      expect(screen.getByTestId("fingerprint")).toBeEmptyDOMElement();
    });

    it.each([
      ["a classic", AGE_SECRET, AGE_PUBLIC],
      ["a post-quantum", AGE_PQ_SECRET, AGE_PQ_RECIPIENT],
    ])("replaces a hand-typed public key with the one %s key derives", async (_case, secret, recipient) => {
      render(<SshKeyForm mode="create" variant="dialog" />);
      fireEvent.change(screen.getByLabelText("public-key-input"), { target: { value: "age1pq1typed" } });

      await paste(secret);

      await waitFor(() => expect(screen.getByTestId("public-key")).toHaveTextContent(recipient));
      expect(screen.getByTestId("public-key")).not.toHaveTextContent("age1pq1typed");
    });

    it("clears the key fields but keeps the comment when the private key is cleared", async () => {
      mockParseSshPrivateKey.mockResolvedValue(OPENSSH_PARSED);
      mockSubmitEntry.mockResolvedValue(undefined);
      render(<SshKeyForm mode="create" variant="dialog" />);
      await paste(OPENSSH_PEM);
      await waitFor(() => expect(screen.getByTestId("fingerprint")).toHaveTextContent("SHA256:fp"));

      await paste("");

      expect(screen.getByTestId("public-key")).toBeEmptyDOMElement();
      expect(screen.getByTestId("key-type")).toBeEmptyDOMElement();
      expect(screen.getByTestId("fingerprint")).toBeEmptyDOMElement();
      expect(screen.getByLabelText("comment")).toHaveValue("alice@host");
      const { fullBlob } = await submit();
      expect(fullBlob).toMatchObject({ publicKey: null, keyType: null, keySize: null, fingerprint: null, comment: "alice@host" });
    });

    it("clears the warning when the private key is cleared", async () => {
      render(<SshKeyForm mode="create" variant="dialog" />);
      await paste(AGE_SECRET.slice(0, -3));
      await waitFor(() => expect(screen.getByTestId("warning")).toBeInTheDocument());

      await paste("");

      expect(screen.queryByTestId("warning")).toBeNull();
    });

    it("shows the warning and keeps the key fields when the OpenSSH parser rejects", async () => {
      render(<SshKeyForm mode="create" variant="dialog" />);
      await paste(AGE_SECRET);
      await waitFor(() => expect(screen.getByTestId("public-key")).toHaveTextContent(AGE_PUBLIC));
      mockParseSshPrivateKey.mockRejectedValue(new Error("bad key"));

      await paste(OPENSSH_PEM);

      await waitFor(() => expect(screen.getByTestId("warning")).toHaveTextContent(/^privateKeyFormatWarningWithAge$/));
      expect(screen.getByTestId("public-key")).toHaveTextContent(AGE_PUBLIC);
      expect(screen.getByTestId("key-type")).toHaveTextContent(/^age$/);
    });

    it("does not parse a stored private key that is only whitespace", async () => {
      render(
        <SshKeyForm
          mode="edit"
          variant="dialog"
          initialData={{
            id: "e6",
            title: "blank key",
            privateKey: "   ",
            publicKey: "ssh-ed25519 STORED",
            keyType: "ed25519",
            keySize: 256,
            fingerprint: "SHA256:stored",
            passphrase: null,
            comment: null,
            notes: null,
            tags: [],
          }}
        />,
      );
      await act(async () => {});

      expect(mockParseSshPrivateKey).not.toHaveBeenCalled();
      expect(screen.queryByTestId("warning")).toBeNull();
      expect(screen.getByTestId("public-key")).toHaveTextContent("ssh-ed25519 STORED");
    });

    it("fills in the recipient of a post-quantum age entry saved without one", async () => {
      mockSubmitEntry.mockResolvedValue(undefined);
      render(
        <SshKeyForm
          mode="edit"
          variant="dialog"
          initialData={{
            id: "e4",
            title: "pq age key",
            privateKey: AGE_PQ_SECRET,
            // saved before post-quantum recipients were derived
            publicKey: null,
            keyType: "age",
            keySize: null,
            fingerprint: null,
            passphrase: null,
            comment: null,
            notes: null,
            tags: [],
          }}
        />,
      );
      await waitFor(() => expect(screen.getByTestId("public-key")).toHaveTextContent(AGE_PQ_RECIPIENT));

      const { fullBlob } = await submit();
      expect(fullBlob).toMatchObject({
        privateKey: AGE_PQ_SECRET,
        publicKey: AGE_PQ_RECIPIENT,
        keyType: "age",
      });
    });

    it("replaces the stored recipient of a post-quantum age entry with the derived one", async () => {
      mockSubmitEntry.mockResolvedValue(undefined);
      render(
        <SshKeyForm
          mode="edit"
          variant="dialog"
          initialData={{
            id: "e5",
            title: "pq age key",
            privateKey: AGE_PQ_SECRET,
            // typed by hand before post-quantum recipients were derived
            publicKey: "age1pq1storedrecipient",
            keyType: null,
            keySize: null,
            fingerprint: null,
            passphrase: null,
            comment: null,
            notes: null,
            tags: [],
          }}
        />,
      );
      await waitFor(() => expect(screen.getByTestId("public-key")).toHaveTextContent(AGE_PQ_RECIPIENT));
      expect(screen.getByTestId("public-key")).not.toHaveTextContent("age1pq1storedrecipient");

      const { fullBlob } = await submit();
      expect(fullBlob.publicKey).toBe(AGE_PQ_RECIPIENT);
    });

    it("round-trips an age entry through edit and save, keeping its comment", async () => {
      mockSubmitEntry.mockResolvedValue(undefined);
      render(
        <SshKeyForm
          mode="edit"
          variant="dialog"
          initialData={{
            id: "e3",
            title: "age key",
            privateKey: AGE_SECRET,
            publicKey: AGE_PUBLIC,
            // null, so the key-type wait below proves the mount-time parse ran
            keyType: null,
            keySize: null,
            fingerprint: null,
            passphrase: null,
            comment: "backup identity",
            notes: null,
            tags: [],
          }}
        />,
      );
      await waitFor(() => expect(screen.getByTestId("key-type")).toHaveTextContent(/^age$/));

      const { fullBlob } = await submit();
      expect(fullBlob).toMatchObject({
        privateKey: AGE_SECRET,
        publicKey: AGE_PUBLIC,
        keyType: "age",
        keySize: null,
        fingerprint: null,
        comment: "backup identity",
      });
    });

    it("keeps the stored key fields of an entry whose private key does not auto-parse", async () => {
      mockParseSshPrivateKey.mockResolvedValue(null);
      mockSubmitEntry.mockResolvedValue(undefined);
      const rsaPem = "-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----";
      render(
        <SshKeyForm
          mode="edit"
          variant="dialog"
          initialData={{
            id: "e2",
            title: "legacy rsa",
            privateKey: rsaPem,
            publicKey: "ssh-rsa AAAAB3 imported",
            keyType: "rsa",
            keySize: 4096,
            fingerprint: "SHA256:stored",
            passphrase: null,
            comment: "ops@host",
            notes: null,
            tags: [],
          }}
        />,
      );

      await waitFor(() => expect(screen.getByTestId("warning")).toBeInTheDocument());
      expect(screen.getByTestId("public-key")).toHaveTextContent("ssh-rsa AAAAB3 imported");
      expect(screen.getByTestId("fingerprint")).toHaveTextContent("SHA256:stored");
      const { fullBlob } = await submit();
      expect(fullBlob).toMatchObject({
        privateKey: rsaPem,
        publicKey: "ssh-rsa AAAAB3 imported",
        keyType: "rsa",
        keySize: 4096,
        fingerprint: "SHA256:stored",
        comment: "ops@host",
      });
    });

    describe("public key holding a secret", () => {
      it.each([
        ["an age secret key", AGE_SECRET],
        ["an OpenSSH private key", OPENSSH_PEM],
        ["an encrypted PKCS#8 private key", "-----BEGIN ENCRYPTED PRIVATE KEY-----\nMIIE..."],
        ["a PuTTY key file header", "PuTTY-User-Key-File-3: ssh-ed25519\nEncryption: none"],
        ["a key body missing its BEGIN line", "QUFBQQ==\n-----END OPENSSH PRIVATE KEY-----"],
        ["lower-case armor", "-----begin rsa private key-----\nQUFBQQ=="],
        // The character before "IBA" carries the low bits of the DER length: all four occur.
        ["a PKCS#1 RSA key body without armor", "MIIEowIBAAKCAQEAxyz"],
        ["a PKCS#8 key body without armor", "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC"],
        ["a PKCS#8 key body of another length", "MIIEvAIBADANBgkqhkiG9w0BAQEFAASC"],
        ["a PKCS#8 key body of a third length", "MIIEvgIBADANBgkqhkiG9w0BAQEFAASC"],
        ["an EC (SEC1, P-256) key body without armor", "MHcCAQEEIAxyz"],
        ["an EC (PKCS#8, P-256) key body without armor", "MIGHAgEAMBMGByqGSM49AgEG"],
        ["an EC (SEC1, P-521) key body without armor", "MIHcAgEBBEIBxyz"],
        ["an Ed25519 PKCS#8 key body without armor", "MC4CAQAwBQYDK2VwBCIEIA"],
        ["an Ed448 PKCS#8 key body without armor", "MEcCAQAwBQYDK2VxBDsE"],
        ["a PGP private key block", "-----BEGIN PGP PRIVATE KEY BLOCK-----\n\nlQOYBF..."],
        ["an SSH2 (RFC 4716 style) private key", "---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----\nP2/56wAAA..."],
        ["an OpenSSH key body without its armor lines", "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ"],
        ["the private section of a PuTTY key file", "Private-Lines: 1\nAAAAIGx0Y2"],
      ])("disables save for %s typed into the public key field", (_case, secret) => {
        render(<SshKeyForm mode="create" variant="dialog" />);
        fireEvent.change(screen.getByLabelText("public-key-input"), { target: { value: secret } });

        expect(screen.getByTestId("public-key-warning")).toHaveTextContent(/^publicKeyHoldsSecretWarning$/);
        expect(screen.getByTestId("submit")).toBeDisabled();
      });

      it("refuses a submit that bypasses the disabled button while the public key holds a secret", async () => {
        mockSubmitEntry.mockResolvedValue(undefined);
        render(<SshKeyForm mode="create" variant="dialog" />);
        fireEvent.change(screen.getByRole("textbox", { name: "title" }), { target: { value: "x" } });
        fireEvent.change(screen.getByLabelText("public-key-input"), { target: { value: AGE_SECRET } });

        await act(async () => {
          fireEvent.submit(screen.getByTestId("submit").closest("form") as HTMLFormElement);
        });
        expect(mockSubmitEntry).not.toHaveBeenCalled();

        fireEvent.change(screen.getByLabelText("public-key-input"), { target: { value: AGE_PUBLIC } });
        expect(screen.getByTestId("submit")).toBeEnabled();
        await act(async () => {
          fireEvent.submit(screen.getByTestId("submit").closest("form") as HTMLFormElement);
        });
        expect(mockSubmitEntry).toHaveBeenCalledTimes(1);
      });

      it.each([
        ["in lower case", "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA backup of my private key"],
        ["in upper case", "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA BACKUP OF MY PRIVATE KEY"],
        ["after the word send", "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA do not send my private key"],
        ["after a single dash", "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA front-end private key"],
        ["after two dashes", "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA a--begin private key note"],
        ["after dashes without begin or end", "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA ----- private key notes"],
      ])("does not flag an ssh public key whose comment mentions a private key %s", (_case, value) => {
        render(<SshKeyForm mode="create" variant="dialog" />);
        fireEvent.change(screen.getByLabelText("public-key-input"), { target: { value } });
        expect(screen.queryByTestId("public-key-warning")).toBeNull();
        expect(screen.getByTestId("submit")).toBeEnabled();
      });

      it.each([
        ["an age recipient", AGE_PUBLIC],
        ["a post-quantum age recipient", AGE_PQ_RECIPIENT],
        ["an SPKI public key in PEM", "-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAxyz\n-----END PUBLIC KEY-----"],
        ["an Ed25519 SPKI body", "MCowBQYDK2VwAyEAxyz"],
        ["an EC (P-256) SPKI body", "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE"],
        ["an EC (P-521) SPKI body", "MIGbMBAGByqGSM49AgEGBSuBBAAjA4GGAAQ"],
        // Near misses of the DER markers, one character off each.
        ["a near miss of the DER marker", "MIIEvRIBAxyz"],
        ["a one-character DER length", "MIIxAIBAxyz"],
        ["a near miss of the one-byte length marker", "MIFxAgEAxyz"],
        ["a near miss of the one-byte length version", "MIGHAgECxyz"],
        ["a near miss of the short length marker", "MZcCAQAxyz"],
        ["a near miss of the short length version", "MHcCAQIxyz"],
        ["an SSH2 public key", "---- BEGIN SSH2 PUBLIC KEY ----\nAAAAC3NzaC1lZDI1NTE5AAAA\n---- END SSH2 PUBLIC KEY ----"],
      ])("shows no public key warning for %s", (_case, value) => {
        render(<SshKeyForm mode="create" variant="dialog" />);
        fireEvent.change(screen.getByLabelText("public-key-input"), { target: { value } });
        expect(screen.queryByTestId("public-key-warning")).toBeNull();
        expect(screen.getByTestId("submit")).toBeEnabled();
      });
    });

    it("accepts leading whitespace and a CRLF line ending on a single line", async () => {
      render(<SshKeyForm mode="create" variant="dialog" />);
      await paste(`   ${AGE_SECRET}\r\n`);

      await waitFor(() => expect(screen.getByTestId("public-key")).toHaveTextContent(AGE_PUBLIC));
      expect(screen.queryByTestId("warning")).toBeNull();
    });

    it("routes a lowercase age prefix to the OpenSSH parser and shows the warning", async () => {
      mockParseSshPrivateKey.mockResolvedValue(null);
      render(<SshKeyForm mode="create" variant="dialog" />);
      await paste(AGE_SECRET.toLowerCase());

      await waitFor(() => expect(screen.getByTestId("warning")).toHaveTextContent(/^privateKeyFormatWarningWithAge$/));
      expect(mockParseSshPrivateKey).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("public-key")).toBeEmptyDOMElement();
    });

    it("re-parses an age privateKey from initialData in edit mode", async () => {
      render(
        <SshKeyForm
          mode="edit"
          variant="dialog"
          initialData={{
            id: "e1",
            title: "age key",
            privateKey: AGE_SECRET,
            publicKey: null,
            keyType: null,
            keySize: null,
            fingerprint: null,
            passphrase: null,
            comment: null,
            notes: null,
            tags: [],
          }}
        />,
      );

      await waitFor(() => expect(screen.getByTestId("public-key")).toHaveTextContent(AGE_PUBLIC));
      expect(screen.getByTestId("key-type")).toHaveTextContent("age");
    });

    it("submits the age blob and overview with null literals for the unset fields", async () => {
      mockSubmitEntry.mockResolvedValue(undefined);
      render(<SshKeyForm mode="create" variant="dialog" />);
      await paste(AGE_SECRET);
      await waitFor(() => expect(screen.getByTestId("public-key")).toHaveTextContent(AGE_PUBLIC));

      const { fullBlob, overviewBlob } = await submit();

      expect(fullBlob).toMatchObject({
        title: "age key",
        privateKey: AGE_SECRET,
        publicKey: AGE_PUBLIC,
        keyType: "age",
        keySize: null,
        fingerprint: null,
        passphrase: null,
        comment: null,
      });
      expect(overviewBlob).toMatchObject({
        title: "age key",
        keyType: "age",
        fingerprint: null,
        publicKey: AGE_PUBLIC,
        comment: null,
      });
    });
  });
});
