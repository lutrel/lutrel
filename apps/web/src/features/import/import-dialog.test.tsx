import {
  buildExportData,
  encryptExport,
  exportToJson,
  IMPORT_ERROR_MESSAGES,
  MAX_IMPORT_FILE_BYTES,
} from "@repo/client";
import { getPasswordKekParams, setPasswordKekParams } from "@repo/crypto";
import type { MemberVault } from "@repo/schema";
import { secretsStore } from "@repo/store";
import { Button } from "@repo/ui/components/Button";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeStore, profileEntry } from "@/test/fake-store";
import { fireEvent, renderWithProviders, screen, waitFor } from "@/test/render";
import ImportDialog from "./ImportDialog";
import ImportDropZone from "./ImportDropZone";

const importHook = vi.hoisted(() => ({
  importData: vi.fn(),
  busy: false,
  importError: undefined as "failed" | undefined,
  stopped: undefined as { written: number; total: number } | undefined,
  clearImportError: vi.fn(),
}));
vi.mock("@repo/client/src/hooks/use-import", async (importActual) => ({
  ...(await importActual<object>()),
  useImport: () => importHook,
}));
const store = createFakeStore();
vi.mock("@repo/client/src/providers/StoreProvider", async (importActual) => ({
  ...(await importActual<object>()),
  useStore: () => store,
}));

const PERSONAL = "11111111-1111-4111-8111-111111111111";
const OLD_VAULT = "44444444-4444-4444-8444-444444444444";
const WORK = "55555555-5555-4555-8555-555555555555";
const READ_ONLY = "66666666-6666-4666-8666-666666666666";

const data = buildExportData(
  [{ id: OLD_VAULT, name: "Old personal", kind: "personal" }],
  [
    {
      type: "login",
      id: "22222222-2222-4222-8222-222222222222",
      vaultId: OLD_VAULT,
      title: "Mail",
      createdAt: null,
      updatedAt: "2026-10-02T00:00:00.000Z",
    },
  ],
  new Date("2026-10-08T12:00:00.000Z"),
);

const previous = getPasswordKekParams();
beforeAll(() => setPasswordKekParams({ t: 1, m: 8, p: 1 }));
afterAll(() => setPasswordKekParams(previous));

beforeEach(() => {
  store.profile = { profileId: "p-local", mode: "local", email: null, userId: null };
  store.profiles = [profileEntry(store.profile)];
  store.vault.getVaults.mockResolvedValue([
    { vaultId: PERSONAL, kind: "personal", role: "owner" } as MemberVault,
  ]);
  vi.spyOn(secretsStore, "defaultVaultId", "get").mockReturnValue(PERSONAL);
  importHook.importData.mockResolvedValue({ created: 1, updated: 0, skipped: 0 });
});
afterEach(() => {
  importHook.importError = undefined;
  importHook.stopped = undefined;
  importHook.busy = false;
});

function file(content: string, name = "backup.json") {
  return new File([content], name, {
    type: name.endsWith(".csv") ? "text/csv" : "application/json",
  });
}

const CHROME_CSV = "name,url,username,password,note\r\nMail,https://mail.example.com,a,pw,\r\n";

// The picker shows the name too while it opens the file: wait for the step.
async function expectStepFor(fileName: string) {
  await screen.findByRole("button", { name: "Change file" });
  expect(screen.getByText(fileName)).toBeInTheDocument();
}

async function openDialog() {
  const user = userEvent.setup();
  renderWithProviders(
    <ImportDialog>
      <Button>Import</Button>
    </ImportDialog>,
  );
  await user.click(screen.getByRole("button", { name: "Import" }));
  return user;
}

describe("ImportDialog", () => {
  it("imports a plain JSON export into the personal vault, skipping duplicates", async () => {
    const user = await openDialog();

    await user.upload(screen.getByLabelText("Export file"), file(exportToJson(data)));
    await screen.findByText(/1 record\(s\)/);
    await waitFor(() => expect(screen.getByRole("button", { name: "Import" })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: "Import" }));

    await waitFor(() =>
      expect(importHook.importData).toHaveBeenCalledWith(data, {
        vaultMap: { [OLD_VAULT]: PERSONAL },
        fallbackVaultId: PERSONAL,
        duplicates: "skip",
        trackOrigin: true,
      }),
    );
    await waitFor(() => expect(screen.queryByText(/1 record\(s\)/)).not.toBeInTheDocument());
  });

  it("asks for the backup password of an encrypted backup", async () => {
    const user = await openDialog();

    await user.upload(
      screen.getByLabelText("Export file"),
      file(await encryptExport(data, "backup password")),
    );
    await user.type(await screen.findByLabelText("Backup password"), "not it");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByText(/doesn't open this file/)).toBeInTheDocument();

    await user.clear(screen.getByLabelText("Backup password"));
    await user.type(screen.getByLabelText("Backup password"), "backup password");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByText(/1 record\(s\)/)).toBeInTheDocument();
  });

  it("lets the user pick a writable vault and keep duplicates", async () => {
    // No name metadata: the dialog falls back to "Personal" / "Vault".
    store.vault.getVaults.mockResolvedValue([
      { vaultId: PERSONAL, kind: "personal", role: "owner" } as MemberVault,
      { vaultId: WORK, kind: "shared", role: "write" } as MemberVault,
      { vaultId: READ_ONLY, kind: "shared", role: "read" } as MemberVault,
    ]);
    const user = await openDialog();

    await user.upload(screen.getByLabelText("Export file"), file(exportToJson(data)));
    await user.click(await screen.findByRole("combobox", { name: "“Old personal” goes to" }));
    // The read-only vault isn't offered.
    expect((await screen.findAllByRole("option")).map((o) => o.textContent)).toEqual([
      "Personal",
      "Vault",
    ]);
    await user.click(screen.getByRole("option", { name: "Vault" }));
    await user.click(screen.getByRole("combobox", { name: /Records already in this vault/ }));
    await user.click(await screen.findByRole("option", { name: "Keep both" }));
    await user.click(screen.getByRole("button", { name: "Import" }));

    await waitFor(() =>
      expect(importHook.importData).toHaveBeenCalledWith(data, {
        vaultMap: { [OLD_VAULT]: WORK },
        fallbackVaultId: PERSONAL,
        duplicates: "keep-both",
        trackOrigin: true,
      }),
    );
  });

  it("doesn't read a file over the size limit", async () => {
    const user = await openDialog();
    const huge = file("{}");
    Object.defineProperty(huge, "size", { value: MAX_IMPORT_FILE_BYTES + 1 });
    const read = vi.spyOn(huge, "arrayBuffer");

    await user.upload(screen.getByLabelText("Export file"), huge);

    expect(await screen.findByText(/too large/)).toBeInTheDocument();
    expect(read).not.toHaveBeenCalled();
  });

  it("refuses a file that isn't an export", async () => {
    const user = await openDialog();

    await user.upload(screen.getByLabelText("Export file"), file('{"hello":"world"}'));

    expect(await screen.findByText(/can't import this file/)).toBeInTheDocument();
  });

  it("says how to export a file it can't read", async () => {
    const user = await openDialog();

    await user.upload(
      screen.getByLabelText("Export file"),
      file('{"encrypted":true,"data":"…"}', "bitwarden_encrypted_export.json"),
    );

    expect(await screen.findByText(/Export your vault again as “.json”/)).toBeInTheDocument();
  });

  it("imports another app's export as new items into the picked vault, then reports", async () => {
    store.vault.getVaults.mockResolvedValue([
      { vaultId: PERSONAL, kind: "personal", role: "owner" } as MemberVault,
      { vaultId: WORK, kind: "shared", role: "write" } as MemberVault,
    ]);
    const user = await openDialog();

    await user.upload(screen.getByLabelText("Export file"), file(CHROME_CSV, "chrome.csv"));
    expect(await screen.findByText(/Chrome \/ Edge export: 1 login\./)).toBeInTheDocument();
    await user.click(await screen.findByRole("combobox", { name: "Import into" }));
    await user.click(await screen.findByRole("option", { name: "Vault" }));
    await user.click(screen.getByRole("button", { name: "Import" }));

    await waitFor(() => expect(importHook.importData).toHaveBeenCalledTimes(1));
    const [imported, options] = importHook.importData.mock.calls[0]!;
    expect(imported.records).toMatchObject([{ title: "Mail", username: "a", password: "pw" }]);
    expect(options).toEqual({
      vaultMap: { [imported.vaults[0].id]: WORK },
      fallbackVaultId: WORK,
      duplicates: "keep-both",
    });
    expect(await screen.findByText(/Imported 1 item from Chrome/)).toBeInTheDocument();
    expect(screen.getByText(/Delete it now/)).toBeInTheDocument();
  });

  const OTHER_CSV = "name,url,username,password,note\r\nBank,https://bank.example.com,b,pw2,\r\n";
  const otherData = buildExportData(
    [{ id: OLD_VAULT, name: "Old personal", kind: "personal" }],
    [{ ...data.records[0]!, title: "Bank" }],
    new Date("2026-10-09T12:00:00.000Z"),
  );

  async function importShown(user: ReturnType<typeof userEvent.setup>) {
    await waitFor(() => expect(screen.getByRole("button", { name: "Import" })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: "Import" }));
    await waitFor(() => expect(importHook.importData).toHaveBeenCalledTimes(1));
    return importHook.importData.mock.calls[0]![0];
  }

  it.each([
    ["a plain backup", exportToJson(data), "first.json", exportToJson(otherData), "second.json"],
    ["another app's export", CHROME_CSV, "first.csv", OTHER_CSV, "second.csv"],
    ["a backup after an export", CHROME_CSV, "first.csv", exportToJson(otherData), "second.json"],
  ])("changes the picked file: %s", async (_, first, firstName, second, secondName) => {
    const user = await openDialog();

    await user.upload(screen.getByLabelText("Export file"), file(first, firstName));
    await expectStepFor(firstName);
    await user.click(screen.getByRole("button", { name: "Change file" }));
    expect(screen.queryByText(firstName)).not.toBeInTheDocument();
    await user.upload(screen.getByLabelText("Export file"), file(second, secondName));
    await expectStepFor(secondName);

    expect((await importShown(user)).records).toMatchObject([{ title: "Bank" }]);
  });

  it("changes an encrypted backup before and after its password", async () => {
    const user = await openDialog();
    const encrypted = file(await encryptExport(data, "backup password"), "locked.json");

    await user.upload(screen.getByLabelText("Export file"), encrypted);
    await screen.findByLabelText("Backup password");
    await user.upload(screen.getByLabelText("Export file"), file(CHROME_CSV, "chrome.csv"));
    await user.click(await screen.findByRole("button", { name: "Change file" }));

    await user.upload(screen.getByLabelText("Export file"), encrypted);
    await user.type(await screen.findByLabelText("Backup password"), "backup password");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await user.click(await screen.findByRole("button", { name: "Change file" }));

    expect(screen.getByRole("button", { name: /Choose an export file/ })).toBeInTheDocument();
    expect(screen.queryByLabelText("Backup password")).not.toBeInTheDocument();
  });

  it("drops a failed import's error with the file", async () => {
    importHook.importData.mockResolvedValue(null);
    importHook.importError = "failed";
    importHook.clearImportError.mockImplementation(() => {
      importHook.importError = undefined;
    });
    const user = await openDialog();

    await user.upload(screen.getByLabelText("Export file"), file(exportToJson(data)));
    expect(await screen.findByText(IMPORT_ERROR_MESSAGES.failed)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Change file" }));
    await user.upload(screen.getByLabelText("Export file"), file(exportToJson(otherData)));

    await screen.findByText(/1 record\(s\)/);
    expect(screen.queryByText(IMPORT_ERROR_MESSAGES.failed)).not.toBeInTheDocument();
  });

  it("keeps the file while an import runs", async () => {
    const user = await openDialog();
    // Set once open: a busy dialog doesn't open or close.
    importHook.busy = true;

    await user.upload(screen.getByLabelText("Export file"), file(exportToJson(data)));

    expect(await screen.findByRole("button", { name: "Change file" })).toBeDisabled();
  });

  it("says how far a failed import got", async () => {
    importHook.importData.mockResolvedValue(null);
    importHook.importError = "failed";
    importHook.stopped = { written: 100, total: 250 };
    const user = await openDialog();

    await user.upload(screen.getByLabelText("Export file"), file(CHROME_CSV, "chrome.csv"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Import" })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: "Import" }));

    expect(await screen.findByText(/Imported 100 of 250 items/)).toBeInTheDocument();
  });
});

describe("ImportDropZone", () => {
  function drop(target: Element, files: File[], types = ["Files"]) {
    const dataTransfer = { files, types };
    fireEvent.dragOver(target, { dataTransfer });
    fireEvent.drop(target, { dataTransfer });
  }

  it("lists the supported apps and opens a dropped file in the Import dialog", async () => {
    renderWithProviders(<ImportDropZone />);
    const zone = screen
      .getByText("Drop an export file here")
      .closest("[data-slot=import-drop-zone]")!;
    const apps = screen.getByRole("list", { name: "Supported apps" });
    expect(apps.textContent).toContain("Bitwarden");
    expect(apps.textContent).toContain("Edge");

    fireEvent.dragOver(zone, { dataTransfer: { files: [], types: ["Files"] } });
    expect(zone).toHaveAttribute("data-drag-over");
    drop(zone, [file(CHROME_CSV, "Chrome Passwords.csv")]);

    expect(await screen.findByText(/Chrome \/ Edge export: 1 login/)).toBeTruthy();
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("doesn't reopen the dropped file after Change file", async () => {
    const user = userEvent.setup();
    renderWithProviders(<ImportDropZone />);
    drop(screen.getByText("Drop an export file here"), [file(CHROME_CSV, "dropped.csv")]);

    await user.click(await screen.findByRole("button", { name: "Change file" }));
    // Reopening is async: give it the chance to happen before checking.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText("dropped.csv")).not.toBeInTheDocument();
    await user.upload(screen.getByLabelText("Export file"), file(exportToJson(data)));
    expect(await screen.findByText(/1 record\(s\)/)).toBeInTheDocument();

    // A file dropped after closing opens again.
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    // The step is dropped after the close transition, a tick after the dialog's role is gone.
    await waitFor(() => expect(screen.queryByText(/1 record\(s\)/)).not.toBeInTheDocument());
    drop(screen.getByText("Drop an export file here"), [file(CHROME_CSV, "again.csv")]);
    await expectStepFor("again.csv");
  });

  it("ignores a drag that carries no file", () => {
    renderWithProviders(<ImportDropZone />);
    const zone = screen.getByText("Drop an export file here");
    drop(zone, [], ["text/plain"]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens a chosen file the same way, with the how-to for an unsupported one", async () => {
    const user = userEvent.setup();
    renderWithProviders(<ImportDropZone />);
    await user.upload(screen.getByLabelText("Import file"), file("hello", "notes.json"));

    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(await screen.findByText(/can't import this file|couldn't be read/)).toBeTruthy();
  });
});
