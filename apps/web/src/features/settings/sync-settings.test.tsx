import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithProviders, screen } from "@/test/render";
import SyncSettings from "./SyncSettings";

const store = vi.hoisted(() => ({ profile: { mode: "linked" } as { mode: string } }));
const sync = vi.hoisted(() => ({
  status: { lastSyncedAt: 1, vaultsMissing: [] as string[], parked: 0 },
  summary: { state: "synced", title: "Up to date", detail: "Everything is synced." },
  canSync: true,
  syncNow: vi.fn(),
  retryParked: vi.fn(async () => {}),
  confirmVaultLoss: vi.fn(async () => {}),
}));

vi.mock("@repo/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@repo/client")>()),
  useStore: () => store,
  useSyncSummary: () => sync,
  useLastSyncedLabel: () => "Last synced just now",
}));

beforeEach(() => {
  store.profile = { mode: "linked" };
  sync.status = { lastSyncedAt: 1, vaultsMissing: [], parked: 0 };
  sync.summary = { state: "synced", title: "Up to date", detail: "Everything is synced." };
  sync.canSync = true;
  vi.clearAllMocks();
});

describe("SyncSettings", () => {
  it("says when the account last synced and syncs on demand", async () => {
    renderWithProviders(<SyncSettings />);

    expect(screen.getByText("Up to date")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(
      "Everything is synced. Last synced just now.",
    );
    await userEvent.click(screen.getByRole("button", { name: "Sync now" }));
    expect(sync.syncNow).toHaveBeenCalledOnce();
  });

  it("holds Sync now while there is nothing it can do", () => {
    sync.canSync = false;
    renderWithProviders(<SyncSettings />);

    expect(screen.getByRole("button", { name: "Sync now" })).toBeDisabled();
  });

  it("offers to drop the vaults the server stopped listing and to retry refused changes", async () => {
    sync.status = { lastSyncedAt: 1, vaultsMissing: ["v-gone"], parked: 2 };
    renderWithProviders(<SyncSettings />);

    await userEvent.click(screen.getByRole("button", { name: "Remove missing vaults" }));
    expect(sync.confirmVaultLoss).toHaveBeenCalledOnce();
    await userEvent.click(screen.getByRole("button", { name: "Retry failed changes" }));
    expect(sync.retryParked).toHaveBeenCalledOnce();
  });

  it("has nothing to sync or repair for a vault without an account", () => {
    store.profile = { mode: "local" };
    sync.status = { lastSyncedAt: 1, vaultsMissing: ["v-gone"], parked: 2 };
    sync.summary = { state: "local", title: "On this device only", detail: "Nothing syncs." };
    renderWithProviders(<SyncSettings />);

    expect(screen.getByRole("status")).toHaveTextContent(/^Nothing syncs\.$/);
    expect(screen.queryByRole("button")).toBeNull();
  });
});
