import {
  accountEventDetail,
  accountEventTitle,
  isNotableAccountEvent,
  SessionContext,
  useAccountActivity,
  useStore,
} from "@repo/client";
import { Button } from "@repo/ui/components/Button";
import { Spinner } from "@repo/ui/components/Spinner";
import { HistoryIcon, TriangleAlertIcon } from "lucide-react";
import { useContext } from "react";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow } from "./SettingsRow";

type Activity = ReturnType<typeof useAccountActivity>;

function activityStatus(online: boolean, { error, isPending }: Activity) {
  if (!online) return "Not connected";
  if (error) return "Could not load the activity";
  return isPending ? "Loading activity…" : "No activity yet";
}

/** Older events on demand, and the error of the last page that failed. */
function ActivityFootnote({ error, hasMore, loadMore, loadingMore }: Activity) {
  if (!error && !hasMore) return null;
  return (
    <>
      {error && <span className="text-destructive">Could not load more activity. </span>}
      {hasMore && (
        <Button
          variant="link"
          size="sm"
          className="h-auto px-0"
          disabled={loadingMore}
          onClick={loadMore}
        >
          {loadingMore ? "Loading…" : "Show older activity"}
        </Button>
      )}
    </>
  );
}

/** The account's security activity (linked profiles, `online` only), newest first. */
export default function ActivitySettings() {
  const { mode } = useContext(SessionContext);
  const { profile } = useStore();
  const activity = useAccountActivity();
  const { events } = activity;
  if (profile?.mode !== "linked") return null;
  const online = mode === "online";

  if (!online || events.length === 0)
    return (
      <SettingsGroup label="Account activity">
        <SettingsRow
          label={activityStatus(online, activity)}
          hint={online ? undefined : "Connect to your account to see its activity."}
          control={
            online && activity.isPending ? <Spinner aria-label="Loading activity" /> : undefined
          }
        />
      </SettingsGroup>
    );

  return (
    <SettingsGroup label="Account activity" list footnote={<ActivityFootnote {...activity} />}>
      {events.map((event) => (
        <ActivityRow key={event.id} event={event} />
      ))}
    </SettingsGroup>
  );
}

function ActivityRow({ event }: { event: Activity["events"][number] }) {
  const notable = isNotableAccountEvent(event);
  return (
    <li>
      <SettingsRow
        icon={notable ? TriangleAlertIcon : HistoryIcon}
        iconTone={notable ? "warning" : "neutral"}
        label={accountEventTitle(event)}
        hint={
          <span title={new Date(event.createdAt).toLocaleString()}>
            {accountEventDetail(event)}
          </span>
        }
      />
    </li>
  );
}
