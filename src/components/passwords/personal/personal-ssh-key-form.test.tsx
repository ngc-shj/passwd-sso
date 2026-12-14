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
 */

import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, act, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import type { SshKeyFields as RealSshKeyFields } from "@/components/entry-fields/ssh-key-fields";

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

  describe("age secret key paste", () => {
    // Throwaway test keypair, never used for real data.
    // Generated with: age-keygen -pq=false ; public key via: age-keygen -y <identity-file>
    const AGE_SECRET = "AGE-SECRET-KEY-1H2WWZVVYC944R7AZ4KPFM7578KJL4J7CHMFHWP6PQ9F3RY3XMNLQ9TPHYF";
    const AGE_PUBLIC = "age1nvmpye8eh393mae5ccfc4ks2yt0ghvress0sf9eg36h4g3urq57q8a6psq";
    // Throwaway post-quantum identity: age-keygen (v1.4.0 default)
    const AGE_PQ_SECRET = "AGE-SECRET-KEY-PQ-1JPALGTKJXKNP0FWKYMAV4CVJLD9GWJYTNYKLJG6ZYWL6E6LWDXPSFARVWA";
    // A second throwaway post-quantum identity: 32 random bytes, bech32-encoded.
    const AGE_PQ_SECRET_2 = "AGE-SECRET-KEY-PQ-14TKZS5EP84AKVUUMNYS2Z9FMJ7650P28LQMDM38AG8FFAFXJUM4SDVU0Y6";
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

    it("clears the age-derived fields when an OpenSSH key is pasted after an age key", async () => {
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

    it("shows the warning, clears derived fields and still saves for a truncated age key", async () => {
      render(<SshKeyForm mode="create" variant="dialog" />);
      await paste(AGE_SECRET);
      await waitFor(() => expect(screen.getByTestId("public-key")).toHaveTextContent(AGE_PUBLIC));

      const truncated = AGE_SECRET.slice(0, -3);
      await paste(truncated);

      await waitFor(() => expect(screen.getByTestId("warning")).toHaveTextContent(/^privateKeyFormatWarningWithAge$/));
      expect(screen.getByTestId("public-key")).toBeEmptyDOMElement();
      expect(screen.getByTestId("key-type")).toBeEmptyDOMElement();
      mockSubmitEntry.mockResolvedValue(undefined);
      const { fullBlob } = await submit();
      expect(fullBlob.privateKey).toBe(truncated);
      expect(fullBlob.publicKey).toBeNull();
    });

    it("shows the warning for a multi-line age-keygen file without routing it to the age parser", async () => {
      mockParseSshPrivateKey.mockResolvedValue(null);
      render(<SshKeyForm mode="create" variant="dialog" />);
      const file = `# created: 2026-01-01T00:00:00Z\n# public key: ${AGE_PUBLIC}\n${AGE_SECRET}\n`;
      await paste(file);

      await waitFor(() => expect(screen.getByTestId("warning")).toHaveTextContent(/^privateKeyFormatWarningWithAge$/));
      expect(mockParseSshPrivateKey).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("public-key")).toBeEmptyDOMElement();
      mockSubmitEntry.mockResolvedValue(undefined);
      const { fullBlob } = await submit();
      expect(fullBlob.privateKey).toBe(file);
    });

    it("stores a post-quantum age key as keyType age with no public key", async () => {
      mockSubmitEntry.mockResolvedValue(undefined);
      render(<SshKeyForm mode="create" variant="dialog" />);
      await paste(AGE_PQ_SECRET);

      await waitFor(() => expect(screen.getByTestId("key-type")).toHaveTextContent("age"));
      expect(screen.getByTestId("public-key")).toBeEmptyDOMElement();
      expect(screen.queryByTestId("warning")).toBeNull();
      expect(mockParseSshPrivateKey).not.toHaveBeenCalled();
      const { fullBlob, overviewBlob } = await submit();
      expect(fullBlob).toMatchObject({ privateKey: AGE_PQ_SECRET, keyType: "age", publicKey: null });
      expect(overviewBlob).toMatchObject({ keyType: "age", publicKey: null });
    });

    it("clears every OpenSSH-derived field, including the auto-filled comment, when a broken key follows", async () => {
      mockParseSshPrivateKey.mockResolvedValue(OPENSSH_PARSED);
      mockSubmitEntry.mockResolvedValue(undefined);
      render(<SshKeyForm mode="create" variant="dialog" />);
      await paste(OPENSSH_PEM);
      await waitFor(() => expect(screen.getByTestId("fingerprint")).toHaveTextContent("SHA256:fp"));

      await paste(AGE_SECRET.slice(0, -3));

      await waitFor(() => expect(screen.getByTestId("warning")).toBeInTheDocument());
      expect(screen.getByTestId("fingerprint")).toBeEmptyDOMElement();
      const { fullBlob } = await submit();
      expect(fullBlob).toMatchObject({
        publicKey: null,
        keyType: null,
        keySize: null,
        fingerprint: null,
        comment: null,
      });
    });

    it("clears the OpenSSH-derived fields when a later parse rejects", async () => {
      mockParseSshPrivateKey.mockResolvedValueOnce(OPENSSH_PARSED);
      mockSubmitEntry.mockResolvedValue(undefined);
      render(<SshKeyForm mode="create" variant="dialog" />);
      await paste(OPENSSH_PEM);
      await waitFor(() => expect(screen.getByTestId("fingerprint")).toHaveTextContent("SHA256:fp"));

      mockParseSshPrivateKey.mockRejectedValueOnce(new Error("bad key"));
      await paste(`${OPENSSH_PEM}corrupted`);

      await waitFor(() => expect(screen.getByTestId("warning")).toBeInTheDocument());
      const { fullBlob } = await submit();
      expect(fullBlob).toMatchObject({ publicKey: null, keyType: null, keySize: null, fingerprint: null });
    });

    it("does not carry an OpenSSH key's auto-filled comment over to an age key", async () => {
      mockParseSshPrivateKey.mockResolvedValue(OPENSSH_PARSED);
      mockSubmitEntry.mockResolvedValue(undefined);
      render(<SshKeyForm mode="create" variant="dialog" />);
      await paste(OPENSSH_PEM);
      await waitFor(() => expect(screen.getByTestId("fingerprint")).toHaveTextContent("SHA256:fp"));
      expect(screen.getByLabelText("comment")).toHaveValue("alice@host");

      await paste(AGE_SECRET);
      await waitFor(() => expect(screen.getByTestId("public-key")).toHaveTextContent(AGE_PUBLIC));

      const { fullBlob } = await submit();
      expect(fullBlob).toMatchObject({ keyType: "age", comment: null });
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

    it("releases the auto-filled comment when the private key is cleared", async () => {
      mockParseSshPrivateKey.mockResolvedValue(OPENSSH_PARSED);
      render(<SshKeyForm mode="create" variant="dialog" />);
      await paste(OPENSSH_PEM);
      await waitFor(() => expect(screen.getByLabelText("comment")).toHaveValue("alice@host"));

      await paste("");

      expect(screen.getByLabelText("comment")).toHaveValue("");
      expect(screen.getByTestId("public-key")).toBeEmptyDOMElement();
    });

    it("keeps a comment the user edited when the private key is cleared", async () => {
      mockParseSshPrivateKey.mockResolvedValue(OPENSSH_PARSED);
      render(<SshKeyForm mode="create" variant="dialog" />);
      await paste(OPENSSH_PEM);
      await waitFor(() => expect(screen.getByLabelText("comment")).toHaveValue("alice@host"));
      fireEvent.change(screen.getByLabelText("comment"), { target: { value: "my laptop" } });

      await paste("");

      expect(screen.getByLabelText("comment")).toHaveValue("my laptop");
    });

    it("clears the warning when a complete key follows a truncated one", async () => {
      render(<SshKeyForm mode="create" variant="dialog" />);
      await paste(AGE_SECRET.slice(0, -3));
      await waitFor(() => expect(screen.getByTestId("warning")).toBeInTheDocument());

      await paste(AGE_SECRET);

      await waitFor(() => expect(screen.getByTestId("public-key")).toHaveTextContent(AGE_PUBLIC));
      expect(screen.queryByTestId("warning")).toBeNull();
    });

    it("clears an OpenSSH-derived public key when a post-quantum age key follows", async () => {
      mockParseSshPrivateKey.mockResolvedValue(OPENSSH_PARSED);
      render(<SshKeyForm mode="create" variant="dialog" />);
      await paste(OPENSSH_PEM);
      await waitFor(() => expect(screen.getByTestId("public-key")).toHaveTextContent("ssh-ed25519 PUB"));

      await paste(AGE_PQ_SECRET);

      await waitFor(() => expect(screen.getByTestId("key-type")).toHaveTextContent(/^age$/));
      expect(screen.getByTestId("public-key")).toBeEmptyDOMElement();
    });

    it("keeps a hand-typed recipient when a post-quantum age key is pasted", async () => {
      mockSubmitEntry.mockResolvedValue(undefined);
      render(<SshKeyForm mode="create" variant="dialog" />);
      fireEvent.change(screen.getByLabelText("public-key-input"), { target: { value: "age1pq1typed" } });

      await paste(AGE_PQ_SECRET);
      await waitFor(() => expect(screen.getByTestId("key-type")).toHaveTextContent(/^age$/));

      const { fullBlob } = await submit();
      expect(fullBlob).toMatchObject({ keyType: "age", publicKey: "age1pq1typed" });
    });

    it("brings a public key the user edited back with its own key after a failed parse", async () => {
      mockParseSshPrivateKey.mockImplementation(async (pem: string) => (pem === OPENSSH_PEM ? OPENSSH_PARSED : null));
      mockSubmitEntry.mockResolvedValue(undefined);
      render(<SshKeyForm mode="create" variant="dialog" />);
      await paste(OPENSSH_PEM);
      await waitFor(() => expect(screen.getByTestId("public-key")).toHaveTextContent("ssh-ed25519 PUB"));
      fireEvent.change(screen.getByLabelText("public-key-input"), { target: { value: "ssh-ed25519 EDITED" } });

      await paste(AGE_SECRET.slice(0, -3));
      await waitFor(() => expect(screen.getByTestId("warning")).toBeInTheDocument());
      expect(screen.getByTestId("public-key")).toBeEmptyDOMElement();

      await paste(OPENSSH_PEM);
      await waitFor(() => expect(screen.getByTestId("public-key")).toHaveTextContent("ssh-ed25519 EDITED"));
    });

    it("keeps the stored recipient of a post-quantum age entry through edit and save", async () => {
      mockSubmitEntry.mockResolvedValue(undefined);
      render(
        <SshKeyForm
          mode="edit"
          variant="dialog"
          initialData={{
            id: "e4",
            title: "pq age key",
            privateKey: AGE_PQ_SECRET,
            publicKey: "age1pq1storedrecipient",
            // null, so the key-type wait below proves the mount-time parse ran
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
      await waitFor(() => expect(screen.getByTestId("key-type")).toHaveTextContent(/^age$/));
      expect(screen.getByTestId("public-key")).toHaveTextContent("age1pq1storedrecipient");

      const { fullBlob } = await submit();
      expect(fullBlob).toMatchObject({
        privateKey: AGE_PQ_SECRET,
        publicKey: "age1pq1storedrecipient",
        keyType: "age",
      });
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

    function renderStoredEntry(overrides: { privateKey: string; publicKey: string | null; keyType?: string | null; keySize?: number | null; fingerprint?: string | null; comment?: string | null }) {
      render(
        <SshKeyForm
          mode="edit"
          variant="dialog"
          initialData={{
            id: "e5",
            title: "stored key",
            keyType: null,
            keySize: null,
            fingerprint: null,
            passphrase: null,
            comment: null,
            notes: null,
            tags: [],
            ...overrides,
          }}
        />,
      );
    }

    it("drops a stored post-quantum recipient when a different post-quantum key replaces the key", async () => {
      mockSubmitEntry.mockResolvedValue(undefined);
      renderStoredEntry({ privateKey: AGE_PQ_SECRET, publicKey: "age1pq1storedrecipient", keyType: "age" });
      await waitFor(() => expect(screen.getByTestId("public-key")).toHaveTextContent("age1pq1storedrecipient"));

      await paste(AGE_PQ_SECRET_2);
      await waitFor(() => expect(screen.getByTestId("public-key")).toBeEmptyDOMElement());

      const { fullBlob } = await submit();
      expect(fullBlob).toMatchObject({ privateKey: AGE_PQ_SECRET_2, keyType: "age", publicKey: null });
    });

    it("drops a typed recipient when the post-quantum key it was typed for is replaced", async () => {
      render(<SshKeyForm mode="create" variant="dialog" />);
      fireEvent.change(screen.getByLabelText("public-key-input"), { target: { value: "age1pq1typed" } });
      await paste(AGE_PQ_SECRET);
      await waitFor(() => expect(screen.getByTestId("key-type")).toHaveTextContent(/^age$/));
      expect(screen.getByTestId("public-key")).toHaveTextContent("age1pq1typed");

      await paste(AGE_PQ_SECRET_2);

      await waitFor(() => expect(screen.getByTestId("public-key")).toBeEmptyDOMElement());
    });

    it("keeps a recipient typed for the post-quantum key already in the field when it re-parses", async () => {
      render(<SshKeyForm mode="create" variant="dialog" />);
      await paste(AGE_PQ_SECRET);
      await waitFor(() => expect(screen.getByTestId("key-type")).toHaveTextContent(/^age$/));
      fireEvent.change(screen.getByLabelText("public-key-input"), { target: { value: "age1pq1typed" } });

      // A broken paste in between shows the warning; its clearing proves the re-parse ran.
      await paste(AGE_PQ_SECRET.slice(0, -3));
      await waitFor(() => expect(screen.getByTestId("warning")).toBeInTheDocument());
      await paste(`${AGE_PQ_SECRET}\n`);
      await waitFor(() => expect(screen.queryByTestId("warning")).toBeNull());

      expect(screen.getByTestId("public-key")).toHaveTextContent("age1pq1typed");
    });

    it("drops an edited SSH public key when a post-quantum age key replaces the SSH key", async () => {
      mockParseSshPrivateKey.mockResolvedValue(OPENSSH_PARSED);
      render(<SshKeyForm mode="create" variant="dialog" />);
      await paste(OPENSSH_PEM);
      await waitFor(() => expect(screen.getByTestId("public-key")).toHaveTextContent("ssh-ed25519 PUB"));
      fireEvent.change(screen.getByLabelText("public-key-input"), { target: { value: "ssh-ed25519 EDITED" } });

      await paste(AGE_PQ_SECRET);

      await waitFor(() => expect(screen.getByTestId("key-type")).toHaveTextContent(/^age$/));
      expect(screen.getByTestId("public-key")).toBeEmptyDOMElement();
    });

    it("drops a stored SSH public key when a post-quantum age key replaces an unparseable stored key", async () => {
      mockParseSshPrivateKey.mockResolvedValue(null);
      const rsaPem = "-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----";
      renderStoredEntry({ privateKey: rsaPem, publicKey: "ssh-rsa AAAAB3 imported", keyType: "rsa" });
      await waitFor(() => expect(screen.getByTestId("warning")).toBeInTheDocument());

      await paste(AGE_PQ_SECRET);

      await waitFor(() => expect(screen.getByTestId("key-type")).toHaveTextContent(/^age$/));
      expect(screen.getByTestId("public-key")).toBeEmptyDOMElement();
    });

    it("restores the stored fields when the original unparseable key is pasted back", async () => {
      mockSubmitEntry.mockResolvedValue(undefined);
      const rsaPem = "-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----";
      mockParseSshPrivateKey.mockImplementation(async (pem: string) => (pem === OPENSSH_PEM ? OPENSSH_PARSED : null));
      renderStoredEntry({
        privateKey: rsaPem,
        publicKey: "ssh-rsa AAAAB3 imported",
        keyType: "rsa",
        keySize: 4096,
        fingerprint: "SHA256:stored",
        comment: "ops@host",
      });
      await waitFor(() => expect(screen.getByTestId("warning")).toBeInTheDocument());
      await paste(OPENSSH_PEM);
      await waitFor(() => expect(screen.getByTestId("fingerprint")).toHaveTextContent("SHA256:fp"));

      await paste(rsaPem);

      await waitFor(() => expect(screen.getByTestId("fingerprint")).toHaveTextContent("SHA256:stored"));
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

    it.each([
      ["an age secret key", AGE_SECRET],
      ["an OpenSSH private key", OPENSSH_PEM],
      ["an encrypted PKCS#8 private key", "-----BEGIN ENCRYPTED PRIVATE KEY-----\nMIIE..."],
      ["a PuTTY key file", "PuTTY-User-Key-File-3: ssh-ed25519\nEncryption: none\nPrivate-Lines: 1\nAAAA"],
      ["a key body missing its BEGIN line", "b3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----"],
      ["a PGP private key block", "-----BEGIN PGP PRIVATE KEY BLOCK-----\n\nlQOYBF..."],
      ["an SSH2 (RFC 4716 style) private key", "---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----\nP2/56wAAA..."],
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
    ])("does not flag an ssh public key whose comment mentions a private key %s", (_case, value) => {
      render(<SshKeyForm mode="create" variant="dialog" />);
      fireEvent.change(screen.getByLabelText("public-key-input"), { target: { value } });
      expect(screen.queryByTestId("public-key-warning")).toBeNull();
      expect(screen.getByTestId("submit")).toBeEnabled();
    });

    it("restores a stored post-quantum recipient when the stored key is pasted back", async () => {
      mockSubmitEntry.mockResolvedValue(undefined);
      renderStoredEntry({ privateKey: AGE_PQ_SECRET, publicKey: "age1pq1storedrecipient", keyType: "age" });
      await paste(AGE_PQ_SECRET_2);
      await waitFor(() => expect(screen.getByTestId("public-key")).toBeEmptyDOMElement());

      await paste(AGE_PQ_SECRET);

      await waitFor(() => expect(screen.getByTestId("public-key")).toHaveTextContent("age1pq1storedrecipient"));
      const { fullBlob } = await submit();
      expect(fullBlob).toMatchObject({ privateKey: AGE_PQ_SECRET, publicKey: "age1pq1storedrecipient" });
    });

    it("restores a stored public key cleared by an interim post-quantum key when the stored key is pasted back", async () => {
      mockSubmitEntry.mockResolvedValue(undefined);
      mockParseSshPrivateKey.mockResolvedValue(null);
      const rsaPem = "-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----";
      renderStoredEntry({ privateKey: rsaPem, publicKey: "ssh-rsa AAAAB3 imported", keyType: "rsa", keySize: 4096 });
      await waitFor(() => expect(screen.getByTestId("warning")).toBeInTheDocument());
      await paste(AGE_PQ_SECRET);
      await waitFor(() => expect(screen.getByTestId("public-key")).toBeEmptyDOMElement());

      await paste(rsaPem);

      await waitFor(() => expect(screen.getByTestId("public-key")).toHaveTextContent("ssh-rsa AAAAB3 imported"));
      const { fullBlob } = await submit();
      expect(fullBlob).toMatchObject({ publicKey: "ssh-rsa AAAAB3 imported", keyType: "rsa", keySize: 4096 });
    });

    it("restores a stored comment replaced by an interim OpenSSH key when the stored age key is pasted back", async () => {
      mockSubmitEntry.mockResolvedValue(undefined);
      mockParseSshPrivateKey.mockResolvedValue(OPENSSH_PARSED);
      renderStoredEntry({ privateKey: AGE_PQ_SECRET, publicKey: null, keyType: "age", comment: "backup identity" });
      await paste(OPENSSH_PEM);
      await waitFor(() => expect(screen.getByLabelText("comment")).toHaveValue("alice@host"));

      await paste(AGE_PQ_SECRET);

      await waitFor(() => expect(screen.getByLabelText("comment")).toHaveValue("backup identity"));
    });

    it("drops the restored stored public key again when a post-quantum key follows the restore", async () => {
      const rsaPem = "-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----";
      mockParseSshPrivateKey.mockImplementation(async (pem: string) => (pem === OPENSSH_PEM ? OPENSSH_PARSED : null));
      renderStoredEntry({ privateKey: rsaPem, publicKey: "ssh-rsa AAAAB3 imported", keyType: "rsa" });
      await paste(AGE_PQ_SECRET);
      await waitFor(() => expect(screen.getByTestId("key-type")).toHaveTextContent(/^age$/));
      await paste(OPENSSH_PEM);
      await waitFor(() => expect(screen.getByTestId("public-key")).toHaveTextContent("ssh-ed25519 PUB"));
      await paste(rsaPem);
      await waitFor(() => expect(screen.getByTestId("public-key")).toHaveTextContent("ssh-rsa AAAAB3 imported"));

      await paste(AGE_PQ_SECRET);

      await waitFor(() => expect(screen.getByTestId("key-type")).toHaveTextContent(/^age$/));
      expect(screen.getByTestId("public-key")).toBeEmptyDOMElement();
    });

    it("keeps a public key typed for the stored key and an edited comment through an interim parse", async () => {
      mockSubmitEntry.mockResolvedValue(undefined);
      const rsaPem = "-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----";
      mockParseSshPrivateKey.mockImplementation(async (pem: string) => (pem === OPENSSH_PEM ? OPENSSH_PARSED : null));
      renderStoredEntry({ privateKey: rsaPem, publicKey: "ssh-rsa AAAAB3 imported", keyType: "rsa", comment: "ops@host" });
      await waitFor(() => expect(screen.getByTestId("warning")).toBeInTheDocument());
      fireEvent.change(screen.getByLabelText("public-key-input"), { target: { value: "ssh-rsa HAND" } });
      await paste(OPENSSH_PEM);
      await waitFor(() => expect(screen.getByTestId("fingerprint")).toHaveTextContent("SHA256:fp"));
      fireEvent.change(screen.getByLabelText("comment"), { target: { value: "mine" } });

      await paste(rsaPem);

      await waitFor(() => expect(screen.getByTestId("key-type")).toHaveTextContent(/^rsa$/));
      const { fullBlob } = await submit();
      expect(fullBlob).toMatchObject({ publicKey: "ssh-rsa HAND", comment: "mine", keyType: "rsa" });
    });

    it("shows the stored public key, not one typed for an interim key, when the stored key is pasted back", async () => {
      const rsaPem = "-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----";
      mockParseSshPrivateKey.mockImplementation(async (pem: string) => (pem === OPENSSH_PEM ? OPENSSH_PARSED : null));
      renderStoredEntry({ privateKey: rsaPem, publicKey: "ssh-rsa AAAAB3 imported", keyType: "rsa" });
      await paste(OPENSSH_PEM);
      await waitFor(() => expect(screen.getByTestId("fingerprint")).toHaveTextContent("SHA256:fp"));
      fireEvent.change(screen.getByLabelText("public-key-input"), { target: { value: "ssh-ed25519 HAND" } });

      await paste(rsaPem);

      await waitFor(() => expect(screen.getByTestId("public-key")).toHaveTextContent("ssh-rsa AAAAB3 imported"));
    });

    it("restores the stored fields when the stored key is pasted back with extra whitespace", async () => {
      const rsaPem = "-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----";
      mockParseSshPrivateKey.mockImplementation(async (pem: string) => (pem === OPENSSH_PEM ? OPENSSH_PARSED : null));
      renderStoredEntry({ privateKey: rsaPem, publicKey: "ssh-rsa AAAAB3 imported", keyType: "rsa", fingerprint: "SHA256:stored" });
      await paste(OPENSSH_PEM);
      await waitFor(() => expect(screen.getByTestId("fingerprint")).toHaveTextContent("SHA256:fp"));

      await paste(`${rsaPem}\n`);

      await waitFor(() => expect(screen.getByTestId("fingerprint")).toHaveTextContent("SHA256:stored"));
      expect(screen.getByTestId("key-type")).toHaveTextContent(/^rsa$/);
    });

    it("keeps a comment edited after an interim OpenSSH key when the stored age key is pasted back", async () => {
      mockParseSshPrivateKey.mockResolvedValue(OPENSSH_PARSED);
      renderStoredEntry({ privateKey: AGE_PQ_SECRET, publicKey: null, keyType: "age", comment: "backup identity" });
      await paste(OPENSSH_PEM);
      await waitFor(() => expect(screen.getByLabelText("comment")).toHaveValue("alice@host"));
      fireEvent.change(screen.getByLabelText("comment"), { target: { value: "mine" } });

      await paste(AGE_PQ_SECRET);

      await waitFor(() => expect(screen.getByTestId("key-type")).toHaveTextContent(/^age$/));
      expect(screen.getByLabelText("comment")).toHaveValue("mine");
    });

    it("keeps a recipient typed beside a key pasted with surrounding whitespace", async () => {
      render(<SshKeyForm mode="create" variant="dialog" />);
      await paste(`${AGE_PQ_SECRET}\n`);
      await waitFor(() => expect(screen.getByTestId("key-type")).toHaveTextContent(/^age$/));
      fireEvent.change(screen.getByLabelText("public-key-input"), { target: { value: "age1pq1typed" } });
      await paste(AGE_PQ_SECRET.slice(0, -3));
      await waitFor(() => expect(screen.getByTestId("warning")).toBeInTheDocument());

      await paste(AGE_PQ_SECRET);

      await waitFor(() => expect(screen.queryByTestId("warning")).toBeNull());
      expect(screen.getByTestId("public-key")).toHaveTextContent("age1pq1typed");
    });

    it("keeps the recipient of a post-quantum key stored with surrounding whitespace", async () => {
      renderStoredEntry({ privateKey: `${AGE_PQ_SECRET}\n`, publicKey: "age1pq1storedrecipient" });

      await waitFor(() => expect(screen.getByTestId("key-type")).toHaveTextContent(/^age$/));
      expect(screen.getByTestId("public-key")).toHaveTextContent("age1pq1storedrecipient");
    });

    it("does not let a post-quantum key adopt a public key stored without a private key", async () => {
      renderStoredEntry({ privateKey: "", publicKey: "ssh-rsa AAAAB3 orphan" });
      expect(screen.getByTestId("public-key")).toHaveTextContent("ssh-rsa AAAAB3 orphan");

      await paste(AGE_PQ_SECRET);

      await waitFor(() => expect(screen.getByTestId("key-type")).toHaveTextContent(/^age$/));
      expect(screen.getByTestId("public-key")).toBeEmptyDOMElement();
    });

    it("keeps a recipient typed before any key through a truncated paste of its key", async () => {
      render(<SshKeyForm mode="create" variant="dialog" />);
      fireEvent.change(screen.getByLabelText("public-key-input"), { target: { value: "age1pq1typed" } });
      await paste(AGE_PQ_SECRET.slice(0, -3));
      await waitFor(() => expect(screen.getByTestId("warning")).toBeInTheDocument());

      await paste(AGE_PQ_SECRET);

      await waitFor(() => expect(screen.queryByTestId("warning")).toBeNull());
      expect(screen.getByTestId("public-key")).toHaveTextContent("age1pq1typed");
    });

    it("does not revive a recipient typed before any key once the key field is cleared", async () => {
      render(<SshKeyForm mode="create" variant="dialog" />);
      fireEvent.change(screen.getByLabelText("public-key-input"), { target: { value: "age1pq1typed" } });
      await paste(AGE_SECRET.slice(0, -3));
      await waitFor(() => expect(screen.getByTestId("warning")).toBeInTheDocument());
      await paste("");

      await paste(AGE_PQ_SECRET);

      await waitFor(() => expect(screen.getByTestId("key-type")).toHaveTextContent(/^age$/));
      expect(screen.getByTestId("public-key")).toBeEmptyDOMElement();
    });

    it("shows no public key warning for an age recipient", () => {
      render(<SshKeyForm mode="create" variant="dialog" />);
      fireEvent.change(screen.getByLabelText("public-key-input"), { target: { value: AGE_PUBLIC } });
      expect(screen.queryByTestId("public-key-warning")).toBeNull();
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

  // Rounds 2-5 of the review each found another action sequence in which the key
  // fields paired a key with another key's public key or lost the stored fields, so the
  // invariants are checked over every sequence of up to three actions instead of by
  // example. The expectations are stated per key, not by replaying the form's rules.
  describe("key field invariants over every short action sequence", () => {
    const CLASSIC = "AGE-SECRET-KEY-1H2WWZVVYC944R7AZ4KPFM7578KJL4J7CHMFHWP6PQ9F3RY3XMNLQ9TPHYF";
    const CLASSIC_PUBLIC = "age1nvmpye8eh393mae5ccfc4ks2yt0ghvress0sf9eg36h4g3urq57q8a6psq";
    const PQ1 = "AGE-SECRET-KEY-PQ-1JPALGTKJXKNP0FWKYMAV4CVJLD9GWJYTNYKLJG6ZYWL6E6LWDXPSFARVWA";
    const PQ2 = "AGE-SECRET-KEY-PQ-14TKZS5EP84AKVUUMNYS2Z9FMJ7650P28LQMDM38AG8FFAFXJUM4SDVU0Y6";
    const OPENSSH = "-----BEGIN OPENSSH PRIVATE KEY-----\nseq";
    const RSA = "-----BEGIN RSA PRIVATE KEY-----\nseq\n-----END RSA PRIVATE KEY-----";
    const BROKEN = CLASSIC.slice(0, -3);
    const OPENSSH_FIELDS = { publicKey: "ssh-ed25519 SEQ", keyType: "ed25519", keySize: 256, fingerprint: "SHA256:seq", comment: "seq@host" };

    // What a key yields on its own: derived fields, or none (post-quantum, unparseable).
    const DERIVED: Record<string, { publicKey: string; keyType: string; fingerprint: string } | undefined> = {
      [OPENSSH]: OPENSSH_FIELDS,
      [CLASSIC]: { publicKey: CLASSIC_PUBLIC, keyType: "age", fingerprint: "" },
    };
    const PARSES = new Set([OPENSSH, CLASSIC, PQ1, PQ2]);

    type Stored = { privateKey: string; publicKey: string; keyType: string; keySize: number; fingerprint: string; comment: string };
    const SCENARIOS: { name: string; stored: Stored | null }[] = [
      { name: "create", stored: null },
      {
        name: "stored unparseable RSA key",
        stored: { privateKey: RSA, publicKey: "ssh-rsa STORED", keyType: "rsa", keySize: 4096, fingerprint: "SHA256:stored", comment: "stored comment" },
      },
      {
        name: "stored post-quantum key",
        stored: { privateKey: PQ1, publicKey: "age1pq1stored", keyType: "age", keySize: 0, fingerprint: "", comment: "stored comment" },
      },
    ];

    type Action = { kind: "paste"; key: string } | { kind: "typePublicKey" } | { kind: "typeComment" };
    const ACTIONS: Action[] = [
      ...[OPENSSH, CLASSIC, PQ1, PQ2, BROKEN, RSA, ""].map((key) => ({ kind: "paste" as const, key })),
      { kind: "typePublicKey" },
      { kind: "typeComment" },
    ];
    const describeAction = (a: Action) =>
      a.kind === "paste" ? `paste ${a.key === "" ? "<clear>" : a.key.slice(0, 22)}` : a.kind;

    async function settle() {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }

    function sequences(length: number): Action[][] {
      if (length === 0) return [[]];
      return sequences(length - 1).flatMap((seq) => ACTIONS.map((a) => [...seq, a]));
    }

    it.each(SCENARIOS)("holds for every sequence of up to three actions ($name)", async ({ stored }) => {
      mockParseSshPrivateKey.mockImplementation(async (pem: string) => (pem === OPENSSH ? OPENSSH_FIELDS : null));
      const violations: string[] = [];

      for (const seq of sequences(3)) {
        render(
          stored ? (
            <SshKeyForm
              mode="edit"
              variant="dialog"
              initialData={{ id: "seq", title: "t", passphrase: null, notes: null, tags: [], ...stored }}
            />
          ) : (
            <SshKeyForm mode="create" variant="dialog" />
          ),
        );
        await settle();

        let key = stored?.privateKey ?? "";
        // Public keys typed while each key was in the field; "" = typed with no key yet.
        const typedFor = new Map<string, Set<string>>();
        // Who owns the comment: the user (stored or typed; only a key's own comment
        // replaces it) or the form (it follows the key in the field).
        let commentOwner: { by: "user" | "form"; value: string } = { by: "user", value: stored?.comment ?? "" };
        const trail: string[] = [];

        for (const [step, action] of seq.entries()) {
          trail.push(describeAction(action));
          if (action.kind === "paste") {
            // Pasting the value already in the field fires no change event.
            if (action.key !== key) {
              fireEvent.change(screen.getByLabelText("private-key"), { target: { value: action.key } });
              key = action.key;
              if (key === "") typedFor.delete("");
              // The next key that parses takes over what was typed before any key.
              if (PARSES.has(key) && typedFor.has("")) {
                typedFor.set(key, new Set([...(typedFor.get(key) ?? []), ...(typedFor.get("") ?? [])]));
                typedFor.delete("");
              }
              if (key === OPENSSH) commentOwner = { by: "form", value: OPENSSH_FIELDS.comment };
              else if (commentOwner.by === "form") {
                commentOwner = { by: "form", value: stored !== null && key === stored.privateKey ? stored.comment : "" };
              }
            }
          } else if (action.kind === "typePublicKey") {
            const value = `typed-${step}`;
            fireEvent.change(screen.getByLabelText("public-key-input"), { target: { value } });
            typedFor.set(key, new Set([...(typedFor.get(key) ?? []), value]));
          } else {
            fireEvent.change(screen.getByLabelText("comment"), { target: { value: "user comment" } });
            commentOwner = { by: "user", value: "user comment" };
          }
          await settle();

          const shown = {
            publicKey: screen.getByTestId("public-key").textContent ?? "",
            keyType: screen.getByTestId("key-type").textContent ?? "",
            fingerprint: screen.getByTestId("fingerprint").textContent ?? "",
            comment: (screen.getByLabelText("comment") as HTMLInputElement).value,
          };
          const fail = (what: string) => violations.push(`${trail.join(" > ")}: ${what} ${JSON.stringify(shown)}`);
          const isStored = stored !== null && key === stored.privateKey;
          const derived = DERIVED[key];
          const typedHere = typedFor.get(key) ?? new Set<string>();
          const pendingTyped = PARSES.has(key) ? new Set<string>() : (typedFor.get("") ?? new Set<string>());

          // No key ever shows a public key that belongs to another key.
          const allowed = new Set(["", ...typedHere, ...pendingTyped]);
          if (derived) allowed.add(derived.publicKey);
          if (isStored) allowed.add(stored.publicKey);
          if (key === "" && shown.publicKey !== "" && !typedHere.has(shown.publicKey)) fail("public key with no private key:");
          else if (!allowed.has(shown.publicKey)) fail("public key from another key:");

          // A key the user typed nothing for shows exactly its own public key.
          if (key !== "" && typedHere.size === 0 && pendingTyped.size === 0) {
            const own = derived?.publicKey ?? (isStored ? stored.publicKey : "");
            if (shown.publicKey !== own) fail(`public key is not ${JSON.stringify(own)}:`);
          }

          // Key metadata is the key's own: derived, stored, or nothing.
          const ownType = derived?.keyType ?? (PARSES.has(key) ? "age" : isStored ? stored.keyType : "");
          const ownFingerprint = derived?.fingerprint ?? (isStored && !PARSES.has(key) ? stored.fingerprint : "");
          if (shown.keyType !== ownType) fail(`key type is not ${JSON.stringify(ownType)}:`);
          if (shown.fingerprint !== ownFingerprint) fail(`fingerprint is not ${JSON.stringify(ownFingerprint)}:`);

          // The comment is the user's until a key brings its own; then it follows the key
          // in the field: that key's comment, the stored comment for the stored key, or none.
          if (shown.comment !== commentOwner.value) fail(`comment is not ${JSON.stringify(commentOwner.value)}:`);
        }
        cleanup();
      }

      expect(violations).toEqual([]);
    }, 300_000);
  });
});
