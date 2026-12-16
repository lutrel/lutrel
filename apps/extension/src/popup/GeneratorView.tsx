import { CLIPBOARD_CLEAR_PREFERENCE, useGeneratorDefaults } from "@repo/client";
import {
  type GeneratorMode,
  generatePassphrase,
  generatePassword,
  PASSPHRASE_WORDS_RANGE,
  PASSWORD_LENGTH_RANGE,
  type PassphraseOptions,
  PasswordGeneratorError,
  type PasswordOptions,
} from "@repo/crypto";
import { Button } from "@repo/ui/components/Button";
import { FieldError } from "@repo/ui/components/Field";
import { Label } from "@repo/ui/components/Label";
import { Slider } from "@repo/ui/components/Slider";
import { ToggleGroup, ToggleGroupItem } from "@repo/ui/components/ToggleGroup";
import { ArrowLeftIcon, CopyIcon, RefreshCwIcon } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { copyText } from "./clipboard";
import { IconButton } from "./IconButton";
import type { Send } from "./Popup";

type Notice = { text: string; alert?: boolean };

const MODES: { value: GeneratorMode; label: string }[] = [
  { value: "password", label: "Password" },
  { value: "passphrase", label: "Passphrase" },
];

/**
 * The web app's generator, opened with the saved generator defaults (`useGeneratorDefaults`);
 * changes here are for this password only, as in the web app's generator sheet.
 */
export function GeneratorView({ send, onBack }: { send: Send; onBack: () => void }) {
  const defaults = useGeneratorDefaults();
  const [mode, setMode] = useState(defaults.mode);
  const [pwOpts, setPwOpts] = useState<PasswordOptions>(defaults.pwOpts);
  const [phOpts, setPhOpts] = useState<PassphraseOptions>(defaults.phOpts);
  const [generated, setGenerated] = useState("");
  const [notice, setNotice] = useState<Notice | null>(null);
  const lengthId = useId();

  // A passphrase waits for the word list: one started earlier mustn't land over a newer one.
  const latest = useRef(0);
  const regenerate = useCallback(async () => {
    const request = ++latest.current;
    let next = "";
    let error: string | null = null;
    try {
      next = mode === "password" ? generatePassword(pwOpts) : await generatePassphrase(phOpts);
    } catch (e) {
      if (!(e instanceof PasswordGeneratorError)) throw e;
      error = e.message;
    }
    if (request !== latest.current) return;
    setGenerated(next);
    setNotice(error ? { text: error, alert: true } : null);
  }, [mode, pwOpts, phOpts]);

  useEffect(() => {
    void regenerate();
  }, [regenerate]);

  async function copy() {
    if (!generated) return;
    // The background arms the clipboard clear before the password reaches the clipboard.
    if (!(await send({ type: "armClipboardClear" }))) return;
    if (!(await copyText(generated))) return setNotice({ text: "Couldn't copy.", alert: true });
    setNotice({ text: `Password copied. Clears in ${CLIPBOARD_CLEAR_PREFERENCE.fallback} s.` });
  }

  const isPassword = mode === "password";
  const range = isPassword ? PASSWORD_LENGTH_RANGE : PASSPHRASE_WORDS_RANGE;
  const length = isPassword ? pwOpts.length : phOpts.wordCount;
  function setLength(value: number) {
    if (isPassword) setPwOpts({ ...pwOpts, length: value });
    else setPhOpts({ ...phOpts, wordCount: value });
  }

  return (
    <main className="flex flex-col gap-3 p-3">
      <header className="flex items-center gap-2">
        <IconButton label="Back" icon={<ArrowLeftIcon />} onClick={onBack} />
        <h1 className="font-bold font-display text-lg">Generate password</h1>
      </header>
      <ToggleGroup
        variant="segmented"
        aria-label="Kind"
        className="w-full"
        value={[mode]}
        onValueChange={([next]) => {
          if (next) setMode(next as GeneratorMode);
        }}
      >
        {MODES.map((option) => (
          <ToggleGroupItem key={option.value} value={option.value}>
            {option.label}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      <output
        aria-label="Generated password"
        className="min-h-12 break-all rounded-lg border bg-field p-3 font-mono text-sm"
      >
        {generated}
      </output>
      <div className="flex flex-col gap-2">
        <Label id={lengthId}>
          {isPassword ? "Length" : "Words"}: {length}
        </Label>
        <Slider
          aria-labelledby={lengthId}
          min={range.min}
          max={range.max}
          step={1}
          value={length}
          onValueChange={(value) => setLength(Array.isArray(value) ? (value[0] ?? length) : value)}
        />
      </div>
      <div className="flex justify-end gap-2">
        <IconButton
          label="Regenerate"
          variant="outline"
          icon={<RefreshCwIcon />}
          onClick={() => void regenerate()}
        />
        <Button type="button" onClick={() => void copy()} disabled={!generated}>
          <CopyIcon />
          Copy
        </Button>
      </div>
      {notice &&
        (notice.alert ? (
          <FieldError variant="box">{notice.text}</FieldError>
        ) : (
          <p role="status" className="text-muted-foreground text-sm">
            {notice.text}
          </p>
        ))}
    </main>
  );
}
