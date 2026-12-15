import { DEMO_VAULT_NAME, profileHue, useStore } from "@repo/client";
import { Button } from "@repo/ui/components/Button";
import { Card, CardContent } from "@repo/ui/components/Card";
import { FieldError } from "@repo/ui/components/Field";
import { Spinner } from "@repo/ui/components/Spinner";
import { logError } from "@repo/util";
import { useEffect, useRef, useState } from "react";
import { authPaths } from "@/app/route-paths";
import { PageMeta } from "@/components/PageMeta";
import AuthCardHeader from "./AuthCardHeader";
import DemoUnlockCard from "./DemoUnlockCard";
import { useStartDemo } from "./use-start-demo";

/**
 * The demo, on any build (docs/architecture/local-vaults.md): this device's
 * demo vault to continue or start over, else a new one, started right away.
 */
export default function DemoPage() {
  const store = useStore();
  const demo = useStartDemo();
  const [selectFailed, setSelectFailed] = useState(false);
  const started = useRef(false);
  const existing = store.profiles.find((p) => p.demo);
  const { active } = store;
  const demoActive = existing && active?.entry.profileId === existing.profileId ? active : null;
  const activeIsDemo = !!demoActive;

  useEffect(() => {
    if (!store.loaded || existing || started.current) return;
    started.current = true;
    void demo.start();
  }, [store.loaded, existing, demo]);

  const existingId = existing?.profileId;
  useEffect(() => {
    if (!existingId || activeIsDemo || demo.preparing) return;
    store.selectProfile(existingId).catch((e: unknown) => {
      logError("Opening the demo vault failed", e);
      setSelectFailed(true);
    });
  }, [existingId, activeIsDemo, demo.preparing, store]);

  if (!store.loaded) return null;

  return (
    <>
      <PageMeta
        title="Demo"
        description="Try Lutrel with example data. Everything stays in this browser; nothing is sent to a server."
        canonicalPath={authPaths.demo}
      />
      <div className="flex w-full flex-col gap-4 sm:col-span-full sm:mx-auto sm:max-w-sm">
        {demoActive?.accountKeyMaterial && !demo.preparing ? (
          <DemoUnlockCard
            name={demoActive.entry.name ?? DEMO_VAULT_NAME}
            hue={profileHue(demoActive.entry)}
            demo={demo}
          />
        ) : (
          <Card variant="plain">
            <AuthCardHeader title="Lutrel demo" />
            <CardContent className="flex flex-col gap-4">
              <p className="text-muted-foreground text-sm">
                Explore Lutrel with example data. Everything stays in this browser.
              </p>
              <Button
                size="lg"
                className="w-full"
                disabled={demo.preparing || (!!existing && !selectFailed)}
                onClick={() => void demo.start()}
              >
                {demo.preparing && <Spinner data-icon="inline-start" />}
                {demo.preparing ? "Preparing your demo…" : "Start the demo"}
              </Button>
              {demo.errorMessage && <FieldError variant="box">{demo.errorMessage}</FieldError>}
              {selectFailed && (
                <FieldError variant="box">
                  The demo vault didn&apos;t open. Start a new demo instead.
                </FieldError>
              )}
            </CardContent>
          </Card>
        )}
      </div>
    </>
  );
}
