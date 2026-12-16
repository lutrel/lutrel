import { SessionContext, type SessionMode } from "@repo/client";
import { StoreProvider, useStore } from "@repo/client/src/providers/StoreProvider";
import { SESSION_SIGNED_OUT } from "@repo/crypto";
import {
  type PendingChange,
  type ProfileEntry,
  type ProfileStore,
  secretsStore,
} from "@repo/store";
import { installFakeSealer } from "@repo/store/testing/fake-sealer";
import { TRPCClientError } from "@trpc/client";
import type { ContextType } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithProviders, waitFor } from "@/test/render";

const trpcClient = {
  record: {
    sync: { query: vi.fn() },
    push: { mutate: vi.fn() },
    onRecordChange: { subscribe: vi.fn(() => ({ unsubscribe: () => undefined })) },
  },
};
vi.mock("@repo/client/src/util/trpc", () => ({
  useTRPC: () => ({}),
  useTRPCClient: () => trpcClient,
}));

const vault = {
  getProfile: vi.fn(async () => null),
  getAccountKeyMaterial: vi.fn(async () => null),
  getBiometricKeyMaterial: vi.fn(async () => null),
  getPendingRecovery: vi.fn(async () => null),
  getSyncCursors: vi.fn(async () => ({})),
  getVaults: vi.fn(async () => []),
  applySync: vi.fn(async () => false),
  getPendingUnderOldKeys: vi.fn(async () => []),
  replacePendingCiphertexts: vi.fn(async () => undefined),
  getRekeyTargets: vi.fn(async () => ({})),
  getPendingChanges: vi.fn(async (): Promise<PendingChange[]> => []),
  ackPendingChange: vi.fn(async () => true),
  failPendingChange: vi.fn(async () => undefined),
  parkPendingChange: vi.fn(async () => undefined),
  countPendingChanges: vi.fn(async () => 0),
  countParkedChanges: vi.fn(async () => 0),
};

const entry: ProfileEntry = {
  profileId: "p-1",
  mode: "linked",
  email: "alice@example.com",
  userId: "u-1",
  name: null,
  databaseName: "lutrel-p-1",
  createdAt: "2026-10-01T00:00:00.000Z",
  lastUsedAt: "2026-10-01T00:00:00.000Z",
  lastExportAt: null,
  demo: false,
};
// One profile on the device, opened on launch.
const listProfiles = vi.fn(async () => [entry]);
const markExported = vi.fn(async () => undefined);
const profiles = {
  list: listProfiles,
  open: vi.fn(async () => vault),
  close: vi.fn(async () => undefined),
  markExported,
} as unknown as ProfileStore;

const detachServer = vi.fn();
const lock = vi.fn();
const onSignedOut = vi.fn();

function session(mode: SessionMode | undefined) {
  return {
    vaultUnlocked: mode !== undefined,
    mode,
    networkOffline: false,
    detachServer,
    lock,
  } as unknown as ContextType<typeof SessionContext>;
}

function ui(mode: SessionMode | undefined) {
  return (
    <SessionContext.Provider value={session(mode)}>
      <StoreProvider profiles={profiles} onSignedOut={onSignedOut}>
        {null}
      </StoreProvider>
    </SessionContext.Provider>
  );
}

function unauthorized(message = "UNAUTHORIZED") {
  return TRPCClientError.from({
    error: { code: -32001, message, data: { code: "UNAUTHORIZED", httpStatus: 401 } },
  });
}

beforeEach(() => {
  installFakeSealer();
  trpcClient.record.sync.query.mockResolvedValue({
    records: [],
    vaults: [],
    cursors: {},
    hasMore: false,
    serverTimestamp: "2026-10-01T00:00:00.000Z",
    keyUpdates: [],
    rotationsDue: [],
  });
});

describe("StoreProvider sync", () => {
  it("doesn't sync while logged in but still unlocking, and starts once the vault is unlocked", async () => {
    const { rerender } = renderWithProviders(ui(undefined));

    // Give any (wrongly) started sync a chance to fire.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(trpcClient.record.sync.query).not.toHaveBeenCalled();
    expect(trpcClient.record.onRecordChange.subscribe).not.toHaveBeenCalled();

    rerender(ui("online"));

    await waitFor(() => expect(trpcClient.record.sync.query).toHaveBeenCalledTimes(1));
    expect(trpcClient.record.onRecordChange.subscribe).toHaveBeenCalledTimes(1);
  });

  it.each(["local", "offline"] as const)("never reaches the server in %s mode", async (mode) => {
    renderWithProviders(ui(mode));

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(trpcClient.record.sync.query).not.toHaveBeenCalled();
    expect(trpcClient.record.onRecordChange.subscribe).not.toHaveBeenCalled();
  });

  it("catches up with a sync when the change stream comes back after dropping", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      type Handlers = { onData: (event: { data: { type: string } }) => void; onError: () => void };
      const streams: Handlers[] = [];
      const subscribe = trpcClient.record.onRecordChange.subscribe as unknown as {
        mockImplementation: (fn: (input: unknown, handlers: Handlers) => unknown) => void;
      };
      subscribe.mockImplementation((_input, handlers) => {
        streams.push(handlers);
        return { unsubscribe: () => undefined };
      });
      renderWithProviders(ui("online"));
      await vi.waitFor(() => expect(trpcClient.record.sync.query).toHaveBeenCalledTimes(1));

      streams[0]!.onData({ data: { type: "connected" } });
      streams[0]!.onError();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(streams).toHaveLength(2);
      expect(trpcClient.record.sync.query).toHaveBeenCalledTimes(1);

      streams[1]!.onData({ data: { type: "connected" } });
      await vi.waitFor(() => expect(trpcClient.record.sync.query).toHaveBeenCalledTimes(2));
    } finally {
      vi.useRealTimers();
    }
  });

  it("goes offline when the server rejects the session", async () => {
    trpcClient.record.sync.query.mockRejectedValue(
      TRPCClientError.from({
        error: {
          code: -32001,
          message: "UNAUTHORIZED",
          data: { code: "UNAUTHORIZED", httpStatus: 401 },
        },
      }),
    );
    renderWithProviders(ui("online"));

    await waitFor(() => expect(detachServer).toHaveBeenCalledTimes(1));
  });

  it("ignores a late rejection of a session that was replaced meanwhile", async () => {
    const unauthorized = TRPCClientError.from({
      error: {
        code: -32001,
        message: "UNAUTHORIZED",
        data: { code: "UNAUTHORIZED", httpStatus: 401 },
      },
    });
    secretsStore.sessionId = "s-old";
    try {
      // The answer arrives after a new session was attached (a password change).
      trpcClient.record.sync.query.mockImplementation(async () => {
        secretsStore.sessionId = "s-new";
        throw unauthorized;
      });
      renderWithProviders(ui("online"));

      await waitFor(() => expect(trpcClient.record.sync.query).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(detachServer).not.toHaveBeenCalled();
    } finally {
      secretsStore.sessionId = undefined;
    }
  });

  it("pushes pending local versions in one record.push before pulling", async () => {
    const RECORD_ID = "0199a3c4-0000-7000-8000-0000000000e1";
    const VAULT_ID = "0199a3c4-0000-7000-8000-0000000000f1";
    const changeId = (i: number) => `0199a3c4-0000-7000-8000-00000000000${i + 1}`;
    const serverRow = ({ syncState: _, ...server }: (typeof versions)[number]) => server;
    const row = {
      recordId: RECORD_ID,
      vaultId: VAULT_ID,
      encryptedData: "data",
      encryptionNonce: "nonce",
      cryptoVersion: 1,
      keyVersion: 1,
      clientUpdatedAt: "2026-10-05T00:00:00.000Z",
      deleted_at: null,
      syncState: "pending" as const,
    };
    const deletedAt = "2026-10-05T00:00:00.000Z";
    const versions = [
      { ...row, version: 1 },
      { ...row, version: 2 },
      { ...row, version: 3, deleted_at: deletedAt },
    ];
    vault.getPendingChanges.mockResolvedValueOnce(
      versions.map((record, i) => ({
        changeId: changeId(i),
        attempts: 0,
        lastError: null,
        parkedAt: null,
        record,
      })),
    );
    trpcClient.record.push.mutate.mockImplementation(
      async ({ changes }: { changes: { clientChangeId: string }[] }) => ({
        results: changes.map((c, i) => ({
          clientChangeId: c.clientChangeId,
          status: "applied",
          record: serverRow(versions[i]!),
        })),
      }),
    );

    renderWithProviders(ui("online"));

    await waitFor(() => expect(trpcClient.record.sync.query).toHaveBeenCalled());
    const { clientUpdatedAt, encryptedData, encryptionNonce, keyVersion } = row;
    const common = { recordId: RECORD_ID, vaultId: VAULT_ID, clientUpdatedAt };
    // Sealed as itself by `fakeSealer`.
    const ciphertext = { encryptedData, encryptionNonce, cryptoVersion: 1, keyVersion };
    expect(trpcClient.record.push.mutate).toHaveBeenCalledExactlyOnceWith({
      changes: [
        { ...common, ...ciphertext, op: "put", clientChangeId: changeId(0), baseVersion: 0 },
        { ...common, ...ciphertext, op: "put", clientChangeId: changeId(1), baseVersion: 1 },
        { ...common, ...ciphertext, op: "delete", clientChangeId: changeId(2), baseVersion: 2 },
      ],
    });
    expect(vault.ackPendingChange.mock.calls).toEqual(
      versions.map((record, i) => [
        changeId(i),
        serverRow(record),
        { isSealed: expect.any(Function) },
      ]),
    );
  });

  it.each([
    ["busy", "SERVICE_UNAVAILABLE", 503],
    ["failing", "INTERNAL_SERVER_ERROR", 500],
    ["throttling", "TOO_MANY_REQUESTS", 429],
  ])(
    "stops the round when the server is %s, counting no change as failed",
    async (_, code, httpStatus) => {
      vault.getPendingChanges.mockResolvedValueOnce([
        {
          changeId: "c1",
          attempts: 0,
          lastError: null,
          parkedAt: null,
          record: {
            recordId: "r1",
            vaultId: "v1",
            encryptedData: "data",
            encryptionNonce: "nonce",
            cryptoVersion: 1,
            keyVersion: 1,
            clientUpdatedAt: "2026-10-05T00:00:00.000Z",
            version: 1,
            syncState: "pending",
          },
        },
      ]);
      trpcClient.record.push.mutate.mockRejectedValue(
        TRPCClientError.from({
          error: {
            code: -32603,
            message: code,
            data: { code, httpStatus },
          },
        }),
      );

      renderWithProviders(ui("online"));

      await waitFor(() => expect(trpcClient.record.push.mutate).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(vault.failPendingChange).not.toHaveBeenCalled();
      expect(vault.parkPendingChange).not.toHaveBeenCalled();
      expect(trpcClient.record.sync.query).not.toHaveBeenCalled();
      expect(detachServer).not.toHaveBeenCalled();
    },
  );

  it("stops pushing at a rejected session: detaches once, counts no change as failed", async () => {
    const record = {
      recordId: "r1",
      vaultId: "v1",
      encryptedData: "data",
      encryptionNonce: "nonce",
      cryptoVersion: 1,
      keyVersion: 1,
      clientUpdatedAt: "2026-10-05T00:00:00.000Z",
      version: 1,
      syncState: "pending" as const,
    };
    vault.getPendingChanges.mockResolvedValueOnce([
      { changeId: "c1", attempts: 0, lastError: null, parkedAt: null, record },
      {
        changeId: "c2",
        attempts: 0,
        lastError: null,
        parkedAt: null,
        record: { ...record, recordId: "r2" },
      },
    ]);
    trpcClient.record.push.mutate.mockRejectedValue(
      TRPCClientError.from({
        error: {
          code: -32001,
          message: "UNAUTHORIZED",
          data: { code: "UNAUTHORIZED", httpStatus: 401 },
        },
      }),
    );

    renderWithProviders(ui("online"));

    await waitFor(() => expect(detachServer).toHaveBeenCalledTimes(1));
    expect(trpcClient.record.push.mutate).toHaveBeenCalledTimes(1);
    expect(vault.failPendingChange).not.toHaveBeenCalled();
    expect(trpcClient.record.sync.query).not.toHaveBeenCalled();
  });
});

describe("StoreProvider sign-out from elsewhere", () => {
  type Handlers = {
    onData: (event: { data: { type: string } }) => void;
    onError: (e?: unknown) => void;
  };
  function captureStreams() {
    const streams: Handlers[] = [];
    const subscribe = trpcClient.record.onRecordChange.subscribe as unknown as {
      mockImplementation: (fn: (input: unknown, handlers: Handlers) => unknown) => void;
    };
    subscribe.mockImplementation((_input, handlers) => {
      streams.push(handlers);
      return { unsubscribe: () => undefined };
    });
    return streams;
  }

  it("locks instead of going offline when the server says the session was signed out", async () => {
    trpcClient.record.sync.query.mockRejectedValue(unauthorized(SESSION_SIGNED_OUT));

    renderWithProviders(ui("online"));

    await waitFor(() => expect(onSignedOut).toHaveBeenCalledTimes(1));
    expect(lock).toHaveBeenCalledTimes(1);
    expect(detachServer).not.toHaveBeenCalled();
  });

  it("still only goes offline when the session merely expired", async () => {
    trpcClient.record.sync.query.mockRejectedValue(unauthorized());

    renderWithProviders(ui("online"));

    await waitFor(() => expect(detachServer).toHaveBeenCalledTimes(1));
    expect(lock).not.toHaveBeenCalled();
    expect(onSignedOut).not.toHaveBeenCalled();
  });

  it("locks on the change stream's signedOut event", async () => {
    const streams = captureStreams();
    renderWithProviders(ui("online"));
    await waitFor(() => expect(streams).toHaveLength(1));

    streams[0]!.onData({ data: { type: "signedOut" } });

    await waitFor(() => expect(onSignedOut).toHaveBeenCalledTimes(1));
    expect(lock).toHaveBeenCalledTimes(1);
  });

  it("locks when the stream's reconnect is refused as signed out", async () => {
    const streams = captureStreams();
    renderWithProviders(ui("online"));
    await waitFor(() => expect(streams).toHaveLength(1));

    streams[0]!.onError(unauthorized(SESSION_SIGNED_OUT));

    await waitFor(() => expect(onSignedOut).toHaveBeenCalledTimes(1));
  });
});

describe("StoreProvider markExported", () => {
  it("records the export and updates the active profile's entry", async () => {
    let store: ReturnType<typeof useStore> | undefined;
    function Probe() {
      store = useStore();
      return null;
    }
    renderWithProviders(
      <SessionContext.Provider value={session(undefined)}>
        <StoreProvider profiles={profiles}>
          <Probe />
        </StoreProvider>
      </SessionContext.Provider>,
    );
    await waitFor(() => expect(store?.active?.entry.profileId).toBe(entry.profileId));

    const exported = { ...entry, lastExportAt: "2026-10-08T00:00:00.000Z" };
    listProfiles.mockResolvedValueOnce([exported]);
    await store?.markExported(entry.profileId);

    expect(markExported).toHaveBeenCalledWith(entry.profileId);
    await waitFor(() => expect(store?.active?.entry.lastExportAt).toBe(exported.lastExportAt));
    expect(store?.profiles).toEqual([exported]);
  });
});
