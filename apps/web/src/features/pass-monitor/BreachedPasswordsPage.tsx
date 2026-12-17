import { breachCountLabel, formatTimeAgo } from "@repo/client";
import { toast } from "@repo/ui";
import { Button } from "@repo/ui/components/Button";
import { Label } from "@repo/ui/components/Label";
import { Spinner } from "@repo/ui/components/Spinner";
import { Switch } from "@repo/ui/components/Switch";
import { logError } from "@repo/util";
import { MonitorList, MonitorPage, useChangeFootnote } from "./MonitorPage";
import { MonitorRecordItem } from "./MonitorRecordItem";
import { useBreach } from "./PassMonitorContext";

const HOW_IT_WORKS =
  "Checks your passwords against Have I Been Pwned. Only the first 5 characters of each " +
  "password's SHA-1 hash leave this device; the match happens here.";

function statusLine({
  checking,
  offline,
  lastCheckedAt,
}: {
  checking: boolean;
  offline: boolean;
  lastCheckedAt: string | null;
}) {
  if (checking) return "Checking…";
  if (!lastCheckedAt) return null;
  const last = `Last checked ${formatTimeAgo(Date.parse(lastCheckedAt))}`;
  return offline ? `Offline. ${last}.` : `${last}.`;
}

type Breach = ReturnType<typeof useBreach>;

/** Why there is no result: offline, or the service didn't answer. */
function checkError({ enabled, breached, checking, offline, failed }: Breach) {
  if (!enabled || breached !== null || checking) return undefined;
  if (offline) return "You're offline. The breach check runs once you're back online.";
  return failed ? "Couldn't reach Have I Been Pwned. Try again later." : undefined;
}

function breachCheckToggle(setEnabled: Breach["setEnabled"]) {
  return (on: boolean) => {
    setEnabled(on).catch((error: unknown) => {
      logError("Failed to change the breach check", error);
      toast.error("Couldn't change the breach check. Try again.");
    });
  };
}

export default function BreachedPasswordsPage() {
  const breach = useBreach();
  const { enabled, breached } = breach;
  const changeFootnote = useChangeFootnote(breached?.map(({ record }) => record));
  const toggle = breachCheckToggle(breach.setEnabled);

  if (enabled === false) {
    return (
      <MonitorPage
        title="Breached passwords"
        description={HOW_IT_WORKS}
        count={0}
        empty="The breach check is off."
        status={
          <Button className="self-start" onClick={() => toggle(true)}>
            Turn on breach check
          </Button>
        }
      >
        {null}
      </MonitorPage>
    );
  }

  return (
    <MonitorPage
      title="Breached passwords"
      description="These passwords appeared in data breaches. Change them wherever you use them."
      count={breached?.length}
      empty="No breached passwords."
      footnote={changeFootnote}
      error={checkError(breach)}
      actions={
        enabled ? (
          <div className="flex shrink-0 items-center gap-2">
            <Label htmlFor="breach-check-switch" className="text-muted-foreground text-sm">
              Breach check
            </Label>
            <Switch id="breach-check-switch" checked onCheckedChange={() => toggle(false)} />
          </div>
        ) : undefined
      }
      status={enabled && <CheckStatus breach={breach} />}
    >
      <MonitorList>
        {breached?.map(({ record, count }) => (
          <MonitorRecordItem
            key={record.recordId}
            record={record}
            reason={breachCountLabel(count)}
            action="change-password"
          />
        ))}
      </MonitorList>
    </MonitorPage>
  );
}

function CheckStatus({ breach }: { breach: Breach }) {
  const { checking, failed, breached } = breach;
  const status = statusLine(breach);
  if (!status) return null;
  return (
    <p className="flex items-center gap-2 text-muted-foreground text-xs">
      {checking && <Spinner className="size-3" aria-hidden />}
      {status}
      {failed && !checking && breached !== null && " Some passwords couldn't be checked."}
    </p>
  );
}
