import { ERROR_REPORTS_HINT, useErrorReports } from "@repo/client";
import { Button, OptionToggle, SettingsSection, toast } from "@repo/ui-native";
import { useState } from "react";
import { Text, View } from "react-native";
import { nativeClipboard } from "@/lib/clipboard";

export function ErrorReportsSection() {
  const { enabled, setEnabled, unsent, clearUnsent } = useErrorReports();
  const [shown, setShown] = useState(false);

  return (
    <SettingsSection title="Error reports" description={ERROR_REPORTS_HINT}>
      <OptionToggle label="Send error reports" checked={enabled} onChange={setEnabled} />
      {unsent.length > 0 && (
        <View className="gap-2">
          <Button variant="ghost" onPress={() => setShown(!shown)}>
            {shown ? "Hide unsent reports" : "View unsent reports"}
          </Button>
          {shown && (
            <Text selectable className="font-mono text-foreground text-xs">
              {JSON.stringify(unsent, null, 2)}
            </Text>
          )}
          <Button
            variant="outline"
            onPress={() =>
              void nativeClipboard.write(JSON.stringify(unsent, null, 2)).then(
                () => toast.success("Reports copied"),
                () => toast.error("Couldn't copy the reports"),
              )
            }
          >
            {`Copy unsent reports (${unsent.length})`}
          </Button>
          <Button variant="ghost" onPress={clearUnsent}>
            Delete unsent reports
          </Button>
        </View>
      )}
    </SettingsSection>
  );
}
