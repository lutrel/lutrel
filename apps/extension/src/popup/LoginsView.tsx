import {
  CLIPBOARD_CLEAR_PREFERENCE,
  formatTotpToken,
  hostCoversPage,
  TOTP_PERIOD_MS,
} from "@repo/client";
import { Button } from "@repo/ui/components/Button";
import { Empty, EmptyDescription } from "@repo/ui/components/Empty";
import { FieldError } from "@repo/ui/components/Field";
import { Input } from "@repo/ui/components/Input";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@repo/ui/components/Item";
import { Spinner } from "@repo/ui/components/Spinner";
import { TotpRing } from "@repo/ui/components/TotpRing";
import {
  FingerprintPatternIcon,
  KeyRoundIcon,
  LaptopIcon,
  LockIcon,
  PaletteIcon,
  ShieldCheckIcon,
  TextCursorInputIcon,
  UserIcon,
  WandSparklesIcon,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { CredentialsPurpose, LoginItem, LoginList, VaultStatus } from "../shared/protocol";
import { copyText } from "./clipboard";
import { IconButton } from "./IconButton";
import { PendingLogin } from "./PendingLogin";
import type { Send } from "./Popup";
import {
  canFill,
  currentPage,
  type FillOutcome,
  fillCodeOnPage,
  fillPage,
  type Page,
  requestFillAccess,
} from "./page";
import { relyingParty } from "./relying-party";

const SEARCH_DELAY_MS = 120;
/** How often a list that says "syncing" is asked for again: the popup has no push channel. */
export const SYNC_POLL_MS = 1500;

const FILL_FAILED: Record<Exclude<FillOutcome, "filled">, string> = {
  no_form: "No sign-in form found on this page.",
  moved: "The page changed. Open the popup again.",
  no_script: "Reload the page, then fill again.",
};

const NO_CODE_FIELD = "No one-time code field found on this page.";

type Notice = { text: string; alert?: boolean; code?: { expiresAt: number; period: number } };

/** Ring and digits tick together; the period is fixed at copy time so a re-render doesn't restart the ring. */
function CodeRing({ expiresAt, period }: { expiresAt: number; period: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  return (
    <TotpRing
      period={period}
      periodMs={TOTP_PERIOD_MS}
      seconds={Math.max(0, Math.ceil((expiresAt - now) / 1000))}
      className="shrink-0"
    />
  );
}

/** What a fill puts on the page: the login, or its current TOTP code (on a 2FA page). */
type FillKind = "login" | "code";

/** Why a fill of `login` on `page` needs the user's confirm (`fitsPage` is false). */
function mismatch(login: LoginItem, page: Page): string {
  if (login.host && hostCoversPage(login.host, page.host))
    return `${page.host} isn't secure (http), and ${login.title} was saved for a secure site.`;
  return login.host
    ? `${login.title} is saved for ${login.host}, not ${page.host}.`
    : `${login.title} has no website saved for ${page.host}.`;
}

function LoginRow({
  login,
  page,
  onFill,
  onCopy,
  onCopyCode,
}: {
  login: LoginItem;
  page: Page | null;
  onFill: (login: LoginItem, kind: FillKind) => void;
  onCopy: (login: LoginItem, field: "username" | "password") => void;
  onCopyCode: (login: LoginItem) => void;
}) {
  return (
    <li>
      <Item size="xs">
        <ItemContent className="min-w-0">
          <ItemTitle className="max-w-full">{login.title}</ItemTitle>
          {(login.username ?? login.host) && (
            <ItemDescription className="truncate">{login.username ?? login.host}</ItemDescription>
          )}
        </ItemContent>
        <ItemActions className="gap-1">
          {page && (
            <Button type="button" size="xs" onClick={() => onFill(login, "login")}>
              Fill
            </Button>
          )}
          {page && login.hasTotp && (
            <IconButton
              label={`Fill one-time code for ${login.title}`}
              tip="Fill one-time code"
              icon={<TextCursorInputIcon />}
              onClick={() => onFill(login, "code")}
            />
          )}
          <IconButton
            label={`Copy username for ${login.title}`}
            tip="Copy username"
            icon={<UserIcon />}
            onClick={() => onCopy(login, "username")}
          />
          <IconButton
            label={`Copy password for ${login.title}`}
            tip="Copy password"
            icon={<KeyRoundIcon />}
            onClick={() => onCopy(login, "password")}
          />
          {login.hasTotp && (
            <IconButton
              label={`Copy one-time code for ${login.title}`}
              tip="Copy one-time code"
              icon={<ShieldCheckIcon />}
              onClick={() => onCopyCode(login)}
            />
          )}
        </ItemActions>
      </Item>
    </li>
  );
}

export function LoginsView({
  status,
  send,
  onGenerate,
  onAppearance,
  onBiometric,
  onDesktop,
}: {
  status: VaultStatus;
  send: Send;
  onGenerate: () => void;
  onAppearance: () => void;
  onBiometric: () => void;
  onDesktop: () => void;
}) {
  // undefined while the tab is read; null for a page that can't be filled.
  const [page, setPage] = useState<Page | null>();
  const [query, setQuery] = useState("");
  const [list, setList] = useState<LoginList | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [needsAccess, setNeedsAccess] = useState(false);
  const [confirming, setConfirming] = useState<{ login: LoginItem; kind: FillKind } | null>(null);

  useEffect(() => {
    currentPage().then(setPage, () => setPage(null));
  }, []);

  const syncing = list?.syncing === true;
  const ask = useCallback(
    (isStale: () => boolean) =>
      void send({ type: "logins", query, ...(page && { pageUrl: page.url }) }).then((reply) => {
        if (!isStale() && reply?.logins) setList(reply.logins);
      }),
    [page, query, send],
  );

  useEffect(() => {
    if (page === undefined) return;
    let stale = false;
    const timer = setTimeout(() => ask(() => stale), query ? SEARCH_DELAY_MS : 0);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [page, query, ask]);

  // Its own effect: a flip of `syncing` starts or stops the poll without asking again at once.
  useEffect(() => {
    if (page === undefined || !syncing) return;
    let stale = false;
    const poll = setInterval(() => ask(() => stale), SYNC_POLL_MS);
    return () => {
      stale = true;
      clearInterval(poll);
    };
  }, [page, syncing, ask]);

  async function credentialsOf(login: LoginItem, purpose: CredentialsPurpose) {
    const reply = await send({ type: "credentials", recordId: login.recordId, purpose });
    if (!reply?.credentials && reply?.status.unlocked)
      setNotice({ text: "That login isn't in the vault anymore.", alert: true });
    return reply?.credentials;
  }

  async function copy(login: LoginItem, field: "username" | "password") {
    // The background arms the clipboard clear before it hands out a password.
    const credentials = await credentialsOf(
      login,
      field === "password" ? "copyPassword" : "copyUsername",
    );
    if (!credentials) return;
    const value = credentials[field];
    if (!value) return setNotice({ text: `This login has no ${field}.`, alert: true });
    if (!(await copyText(value))) return setNotice({ text: "Couldn't copy.", alert: true });
    const clears = CLIPBOARD_CLEAR_PREFERENCE.fallback;
    setNotice({
      text: field === "password" ? `Password copied. Clears in ${clears} s.` : "Username copied.",
    });
  }

  /** The login's current TOTP code; the host keeps its secret. */
  async function codeOf(login: LoginItem, purpose: "copy" | "fill") {
    const reply = await send({ type: "totp", recordId: login.recordId, purpose });
    if (!reply?.totp && reply?.status.unlocked)
      setNotice({ text: "Couldn't make a one-time code for this login.", alert: true });
    return reply?.totp;
  }

  async function copyCode(login: LoginItem) {
    // The background arms the clipboard clear before it hands out the code.
    const totp = await codeOf(login, "copy");
    if (!totp) return;
    if (!(await copyText(totp.code))) return setNotice({ text: "Couldn't copy.", alert: true });
    const clears = CLIPBOARD_CLEAR_PREFERENCE.fallback;
    setNotice({
      text: `Code ${formatTotpToken(totp.code)} copied, valid for ${totp.expiresIn} s. Clears in ${clears} s.`,
      code: {
        expiresAt: Date.now() + totp.expiresIn * 1000,
        period: Math.floor(Date.now() / TOTP_PERIOD_MS),
      },
    });
  }

  /** Fills on a fitting website only; anything else needs the user's deliberate confirm. */
  async function fill(login: LoginItem, kind: FillKind, confirmed = false) {
    if (!page) return;
    if (!login.fitsPage && !confirmed) return setConfirming({ login, kind });
    setConfirming(null);
    if (!(await canFill(page))) return setNeedsAccess(true);
    let outcome: FillOutcome;
    if (kind === "code") {
      const totp = await codeOf(login, "fill");
      if (!totp) return;
      outcome = await fillCodeOnPage(page, totp.code);
    } else {
      const credentials = await credentialsOf(login, "fill");
      if (!credentials) return;
      outcome = await fillPage(page, credentials);
    }
    if (outcome === "filled") return window.close();
    const text = kind === "code" && outcome === "no_form" ? NO_CODE_FIELD : FILL_FAILED[outcome];
    setNotice({ text, alert: true });
  }

  function allowAccess() {
    if (!page) return;
    // First thing in the click: the browser shows its prompt only for a user action.
    requestFillAccess(page).then(
      (granted) => {
        setNeedsAccess(!granted);
        setNotice(granted ? { text: "Allowed. Reload the page, then fill." } : null);
      },
      () => setNotice({ text: "Couldn't ask for access to this site.", alert: true }),
    );
  }

  const active = status.profiles.find((profile) => profile.profileId === status.activeProfileId);
  const suggested = !query.trim() ? (list?.suggested ?? []) : [];
  const rowProps = {
    page: page ?? null,
    onFill: (login: LoginItem, kind: FillKind) => void fill(login, kind),
    onCopy: (login: LoginItem, field: "username" | "password") => void copy(login, field),
    onCopyCode: (login: LoginItem) => void copyCode(login),
  };

  return (
    <main className="flex flex-col gap-3 p-3">
      <header className="flex items-center gap-2">
        <Input
          type="search"
          aria-label="Search logins"
          placeholder="Search logins"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          autoFocus
        />
        <IconButton label="Generate" icon={<WandSparklesIcon />} onClick={onGenerate} />
        <IconButton label="Appearance" icon={<PaletteIcon />} onClick={onAppearance} />
        {relyingParty() && (
          <IconButton label="Touch ID" icon={<FingerprintPatternIcon />} onClick={onBiometric} />
        )}
        <IconButton label="Desktop app" icon={<LaptopIcon />} onClick={onDesktop} />
        <IconButton label="Lock" icon={<LockIcon />} onClick={() => void send({ type: "lock" })} />
      </header>
      <PendingLogin send={send} />
      {needsAccess && page && (
        <div role="alert" className="flex items-center justify-between gap-2 text-sm">
          <p>Lutrel isn't allowed on {page.host}.</p>
          <Button type="button" size="sm" onClick={allowAccess}>
            Allow on this site
          </Button>
        </div>
      )}
      {confirming && page && (
        <div
          role="alertdialog"
          aria-label="Fill on this page?"
          className="flex flex-col gap-2 rounded-xl border border-destructive/30 p-3 text-sm"
        >
          <p>{mismatch(confirming.login, page)} Fill it anyway?</p>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => setConfirming(null)}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              onClick={() => void fill(confirming.login, confirming.kind, true)}
            >
              Fill anyway
            </Button>
          </div>
        </div>
      )}
      {notice &&
        (notice.alert ? (
          <FieldError variant="box">{notice.text}</FieldError>
        ) : (
          <div role="status" className="flex items-center gap-2 text-muted-foreground text-sm">
            {notice.code && <CodeRing {...notice.code} />}
            <p>{notice.text}</p>
          </div>
        ))}
      {suggested.length > 0 && page && (
        <section aria-label={`Suggested for ${page.host}`}>
          <h2 className="mb-1 font-semibold text-muted-foreground text-xs uppercase">
            Suggested for {page.host}
          </h2>
          <ul>
            {suggested.map((login) => (
              <LoginRow key={login.recordId} login={login} {...rowProps} />
            ))}
          </ul>
        </section>
      )}
      {list && (
        <section aria-label={query.trim() ? "Results" : "All logins"}>
          <h2 className="mb-1 font-semibold text-muted-foreground text-xs uppercase">
            {query.trim() ? "Results" : "All logins"}
          </h2>
          {list.results.length === 0 ? (
            <Empty className="p-4">
              <EmptyDescription className="flex items-center justify-center gap-2">
                {syncing && <Spinner />}
                {syncing ? "Syncing…" : query.trim() ? "No logins match." : "No logins yet."}
              </EmptyDescription>
            </Empty>
          ) : (
            <ul>
              {list.results.map((login) => (
                <LoginRow key={login.recordId} login={login} {...rowProps} />
              ))}
            </ul>
          )}
        </section>
      )}
      <footer className="text-muted-foreground text-xs">{active?.label}</footer>
    </main>
  );
}
