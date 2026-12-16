import { captureErrorReport, PREF_KEYS, setErrorReportStore } from "@repo/client";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { renderWithProviders } from "@/test/render";
import { ErrorReportsSettings } from "./ErrorReportsSettings";

const store = {
  get: (key: string) => localStorage.getItem(key),
  set: (key: string, value: string) => localStorage.setItem(key, value),
  remove: (key: string) => localStorage.removeItem(key),
};

beforeEach(() => {
  localStorage.clear();
  setErrorReportStore(store);
});

describe("ErrorReportsSettings", () => {
  it("is off until the user turns it on", async () => {
    renderWithProviders(<ErrorReportsSettings />);
    const toggle = screen.getByRole("switch", { name: "Send error reports" });
    expect(toggle).not.toBeChecked();

    await userEvent.click(toggle);

    expect(toggle).toBeChecked();
    expect(localStorage.getItem(PREF_KEYS.errorReports)).toBe("true");
  });

  it("shows what an unsent report holds", async () => {
    captureErrorReport(new TypeError("x"), {
      platform: "web",
      appVersion: "dev",
      os: "macos",
      route: "/",
    });
    renderWithProviders(<ErrorReportsSettings />);

    await userEvent.click(screen.getByRole("button", { name: "View" }));

    expect(screen.getByText(/"name": "TypeError"/)).toBeInTheDocument();
  });

  it("lists unsent reports and deletes them", async () => {
    captureErrorReport(new Error("x"), {
      platform: "web",
      appVersion: "dev",
      os: "macos",
      route: "/",
    });
    renderWithProviders(<ErrorReportsSettings />);
    expect(screen.getByText("1 kept on this device")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Delete" }));

    expect(screen.queryByText("Unsent reports")).not.toBeInTheDocument();
  });
});
