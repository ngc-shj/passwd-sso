import { describe, expect, it, vi } from "vitest";
import { buildPersonalFormSectionsProps } from "@/hooks/personal/personal-form-sections-props";
import type { PersonalLoginFormState } from "@/hooks/personal/use-personal-login-form-state";

describe("buildPersonalFormSectionsProps", () => {
  it("passes submitDisabled through to the action bar", () => {
    const state = createState();
    const build = (submitDisabled?: boolean) =>
      buildPersonalFormSectionsProps({
        tagsTitle: "tags",
        tagsHint: "hint",
        folders: [],
        sectionCardClass: "flat",
        repromptTitle: "reprompt",
        repromptDescription: "desc",
        travelSafeTitle: "travelSafe",
        travelSafeDescription: "travelDesc",
        expirationTitle: "expiration",
        expirationDescription: "expDesc",
        hasChanges: true,
        submitting: false,
        submitDisabled,
        saveLabel: "save",
        cancelLabel: "cancel",
        statusUnsavedLabel: "unsaved",
        statusSavedLabel: "saved",
        onCancel: vi.fn(),
        values: state.values,
        setters: state.setters,
      });

    expect(build(true).actionBarProps.submitDisabled).toBe(true);
    expect(build(false).actionBarProps.submitDisabled).toBe(false);
  });

  it("maps personal section props from state and copy", () => {
    const state = createState();
    const result = buildPersonalFormSectionsProps({
      tagsTitle: "tags",
      tagsHint: "hint",
      folders: [],
      sectionCardClass: "flat",
      repromptTitle: "reprompt",
      repromptDescription: "desc",
      travelSafeTitle: "travelSafe",
      travelSafeDescription: "travelDesc",
      expirationTitle: "expiration",
      expirationDescription: "expDesc",
      hasChanges: true,
      submitting: false,
      saveLabel: "save",
      cancelLabel: "cancel",
      statusUnsavedLabel: "unsaved",
      statusSavedLabel: "saved",
      onCancel: vi.fn(),
      values: state.values,
      setters: state.setters,
    });

    expect(result.tagsAndFolderProps.tagsTitle).toBe("tags");
    expect(result.tagsAndFolderProps.onTagsChange).toBe(state.setters.setSelectedTags);
    expect(result.customFieldsTotpProps.setCustomFields).toBe(state.setters.setCustomFields);
    expect(result.repromptSectionProps.checked).toBe(false);
    expect(result.expirationSectionProps.value).toBeNull();
    expect(result.expirationSectionProps.onChange).toBe(state.setters.setExpiresAt);
    expect(result.expirationSectionProps.title).toBe("expiration");
    expect(result.actionBarProps.hasChanges).toBe(true);
    expect(result.actionBarProps.submitting).toBe(false);
  });
});

function createState(): Pick<PersonalLoginFormState, "values" | "setters"> {
  return {
    values: {
      selectedTags: [],
      folderId: null,
      customFields: [],
      totp: null,
      showTotpInput: false,
      requireReprompt: false,
      travelSafe: true,
      expiresAt: null,
    } as unknown as PersonalLoginFormState["values"],
    setters: {
      setSelectedTags: vi.fn(),
      setFolderId: vi.fn(),
      setCustomFields: vi.fn(),
      setTotp: vi.fn(),
      setShowTotpInput: vi.fn(),
      setRequireReprompt: vi.fn(),
      setTravelSafe: vi.fn(),
      setExpiresAt: vi.fn(),
    } as unknown as PersonalLoginFormState["setters"],
  };
}
