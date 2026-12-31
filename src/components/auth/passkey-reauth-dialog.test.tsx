// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { PasskeyReauthDialog } from "./passkey-reauth-dialog";

function renderDialog(isReauthenticating: boolean) {
  const onOpenChange = vi.fn();
  render(
    <PasskeyReauthDialog
      open
      onOpenChange={onOpenChange}
      title="title"
      description="description"
      actionLabel="verify"
      cancelLabel="cancel"
      isReauthenticating={isReauthenticating}
      onAction={vi.fn()}
    />,
  );
  fireEvent.keyDown(screen.getByRole("alertdialog"), { key: "Escape" });
  return onOpenChange;
}

describe("PasskeyReauthDialog", () => {
  it("closes on Escape before the ceremony starts", () => {
    expect(renderDialog(false)).toHaveBeenCalledWith(false);
  });

  it("stays open on Escape while the ceremony runs, since closing would not stop the action", () => {
    expect(renderDialog(true)).not.toHaveBeenCalled();
  });
});
