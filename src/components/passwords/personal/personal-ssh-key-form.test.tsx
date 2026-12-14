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
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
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
  buildPersonalFormSectionsProps: () => ({
    tagsAndFolderProps: {},
    repromptSectionProps: {},
    travelSafeSectionProps: {},
    expirationSectionProps: {},
    actionBarProps: {},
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
  EntryActionBar: () => (
    <button type="submit" data-testid="submit">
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

    it("keeps a public key the user edited when a later parse fails", async () => {
      mockParseSshPrivateKey.mockResolvedValue(OPENSSH_PARSED);
      mockSubmitEntry.mockResolvedValue(undefined);
      render(<SshKeyForm mode="create" variant="dialog" />);
      await paste(OPENSSH_PEM);
      await waitFor(() => expect(screen.getByTestId("public-key")).toHaveTextContent("ssh-ed25519 PUB"));

      fireEvent.change(screen.getByLabelText("public-key-input"), { target: { value: "ssh-ed25519 EDITED" } });
      await paste(AGE_SECRET.slice(0, -3));
      await waitFor(() => expect(screen.getByTestId("warning")).toBeInTheDocument());

      const { fullBlob } = await submit();
      expect(fullBlob).toMatchObject({ publicKey: "ssh-ed25519 EDITED", keyType: null, fingerprint: null });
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
    ])("refuses to save %s typed into the public key field", async (_case, secret) => {
      mockSubmitEntry.mockResolvedValue(undefined);
      render(<SshKeyForm mode="create" variant="dialog" />);
      fireEvent.change(screen.getByLabelText("public-key-input"), { target: { value: secret } });

      expect(screen.getByTestId("public-key-warning")).toHaveTextContent(/^publicKeyHoldsSecretWarning$/);
      fireEvent.change(screen.getByRole("textbox", { name: "title" }), { target: { value: "x" } });
      await act(async () => {
        fireEvent.click(screen.getByTestId("submit"));
      });
      expect(mockSubmitEntry).not.toHaveBeenCalled();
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
});
