import { getPrimaryWebsite, useRecordsContext, useTotp } from "@repo/client";
import { comboboxInputProps, Listbox, ListboxOption } from "@repo/ui/components/Combobox";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@repo/ui/components/InputGroup";
import { Kbd } from "@repo/ui/components/Kbd";
import { cn } from "@repo/ui/lib/utils";
import { SearchIcon } from "lucide-react";
import { type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import { useHandOffCopySecret } from "@/lib/clipboard";
import { openUrl } from "@/lib/desktop-shell";
import { type QuickLogin, quickAccessResults } from "./quick-access-results";

type Action = "password" | "username" | "totp" | "website";

/** The panel's keys with Cmd held; Enter copies the password. */
const COMMAND_KEYS: Record<string, Action> = { u: "username", t: "totp", o: "website" };

const HINTS: { keys: string; label: string }[] = [
  { keys: "↵", label: "Password" },
  { keys: "⌘U", label: "Username" },
  { keys: "⌘T", label: "One-time code" },
  { keys: "⌘O", label: "Open website" },
  { keys: "esc", label: "Close" },
];

const MISSING: Record<Action, string> = {
  password: "This login has no password.",
  username: "This login has no username.",
  totp: "This login has no one-time code.",
  website: "This login has no website to open.",
};

function copiedValue(
  action: Exclude<Action, "website">,
  record: QuickLogin,
  totp: { isInvalid: boolean; token?: string },
) {
  if (action === "password") return record.password;
  if (action === "username") return record.username;
  return totp.isInvalid ? undefined : totp.token;
}

/** Search over the logins: title and username only, a secret never renders. `onDone` closes the panel. */
export function QuickSearch({ onDone }: { onDone: () => void }) {
  const { records, ready } = useRecordsContext();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [message, setMessage] = useState<string>();
  const listboxId = useId();
  const fieldRef = useRef<HTMLInputElement>(null);
  // The shortcut summons the panel for typing.
  useEffect(() => fieldRef.current?.focus(), []);
  const results = useMemo(() => quickAccessResults(records, query), [records, query]);
  const index = Math.min(active, results.length - 1);
  const selected: QuickLogin | undefined = results[index];
  // Ready before the key press: a copy after an await loses WebKit's user activation.
  const totp = useTotp(selected?.totp || undefined);
  const copy = useHandOffCopySecret();

  async function openWebsite(record: QuickLogin) {
    const url = getPrimaryWebsite(record)?.url;
    if (!url) return setMessage(MISSING.website);
    try {
      await openUrl(url);
      onDone();
    } catch {
      setMessage("The website couldn't be opened.");
    }
  }

  async function run(action: Action, record: QuickLogin | undefined) {
    if (!record) return;
    setMessage(undefined);
    if (action === "website") return openWebsite(record);
    const value = copiedValue(action, record, totp);
    if (!value) return setMessage(MISSING[action]);
    if (await copy(value)) onDone();
    else setMessage("Couldn't copy to the clipboard.");
  }

  function onCommandKey(e: KeyboardEvent<HTMLInputElement>) {
    const action =
      e.metaKey && !e.shiftKey && !e.altKey ? COMMAND_KEYS[e.key.toLowerCase()] : undefined;
    if (!action) return;
    e.preventDefault();
    void run(action, selected);
  }

  return (
    <div className="flex min-h-0 w-full flex-1 flex-col gap-3">
      <InputGroup className="shrink-0">
        <InputGroupAddon align="inline-start">
          <SearchIcon />
        </InputGroupAddon>
        <InputGroupInput
          ref={fieldRef}
          {...comboboxInputProps({
            listboxId,
            open: true,
            count: results.length,
            activeIndex: index,
            onActiveIndexChange: setActive,
            wrap: true,
            onSelect: (i) => void run("password", results[i]),
            onKeyDown: onCommandKey,
          })}
          aria-label="Search logins"
          placeholder="Search logins…"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
            setMessage(undefined);
          }}
        />
      </InputGroup>
      {message && (
        <p role="alert" className="text-destructive text-sm">
          {message}
        </p>
      )}
      <Listbox
        id={listboxId}
        aria-label="Logins"
        className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto"
      >
        {results.map((record, i) => (
          <ListboxOption
            key={record.recordId}
            index={i}
            selected={i === index}
            onPointerMove={() => setActive(i)}
            onClick={() => void run("password", record)}
            className={cn(
              "flex cursor-pointer flex-col rounded-md px-3 py-2",
              i === index ? "bg-primary/8 dark:bg-primary/15" : "hover:bg-foreground/4",
            )}
          >
            <span className="truncate font-medium text-sm">{record.title}</span>
            {record.username && (
              <span className="truncate text-muted-foreground text-xs">{record.username}</span>
            )}
          </ListboxOption>
        ))}
      </Listbox>
      {ready && results.length === 0 && (
        <p className="text-center text-muted-foreground text-sm">
          {query.trim() ? "No logins match." : "No logins yet."}
        </p>
      )}
      <p className="flex shrink-0 flex-wrap gap-x-3 gap-y-1 text-muted-foreground text-xs">
        {HINTS.map(({ keys, label }) => (
          <span key={label} className="flex items-center gap-1">
            <Kbd>{keys}</Kbd>
            {label}
          </span>
        ))}
      </p>
    </div>
  );
}
