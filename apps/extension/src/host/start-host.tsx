import { createRoot } from "react-dom/client";
import type { HostReply, HostRequest, UnlockedState } from "../shared/protocol";
import { createHostApi, type HostDeps } from "./host-api";
import { VaultHost } from "./VaultHost";

/**
 * Mounts the vault host (locked) and resolves the background's requests with it.
 * `onUnlockedChange`: the host's own changes to the unlocked state, for `storage.session`.
 */
export function startHost(
  onUnlockedChange: (unlocked: UnlockedState | null, seq: number) => void,
): (request: HostRequest) => Promise<HostReply> {
  let resolveDeps: (deps: HostDeps) => void = () => undefined;
  const handler = new Promise<HostDeps>((resolve) => {
    resolveDeps = resolve;
  }).then(createHostApi);

  createRoot(document.createElement("div")).render(
    <VaultHost onDeps={resolveDeps} onUnlockedChange={onUnlockedChange} />,
  );
  return async (request) => await (await handler)(request);
}
