"use client";

import { ShortcutLayer, useGeneratorDefaults } from "@repo/client";
import {
  type GeneratorMode,
  generatePassphrase,
  generatePassword,
  type PassphraseOptions,
  PasswordGeneratorError,
  type PasswordOptions,
} from "@repo/crypto";
import { toast } from "@repo/ui";
import {
  ResponsiveSheet,
  SheetCloseAction,
  SheetIconAction,
} from "@repo/ui/complex-components/ResponsiveSheet";
import { Button } from "@repo/ui/components/Button";
import type { DialogHandle } from "@repo/ui/components/Dialog";
import { useIsMobile } from "@repo/ui/hooks/use-is-mobile";
import { CheckIcon, CopyIcon, RefreshCwIcon } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { useCopySecret } from "@/lib/clipboard";
import GeneratorModeSwitch from "./GeneratorModeSwitch";
import PassphraseOptionsForm from "./PassphraseOptionsForm";
import PasswordOptionsForm from "./PasswordOptionsForm";
import PasswordStrengthMeter from "./PasswordStrengthMeter";

type PasswordGeneratorProps = {
  handle: DialogHandle<unknown>;
  onUse: (password: string) => void;
  /** Opens in this mode instead of the saved default. */
  mode?: GeneratorMode;
  /** Opens right after mounting (once its parent sheet has opened and taken focus). */
  openOnMount?: boolean;
  note?: ReactNode;
};

const TITLE = "Generate password";

/**
 * Seeded from the saved defaults; edits here are for this password only and are thrown away
 * when the sheet closes. A new password on every open and every change of the options.
 */
function useGenerator(open: boolean, modeOverride: GeneratorMode | undefined) {
  const { mode: savedMode, pwOpts: defaultPwOpts, phOpts: defaultPhOpts } = useGeneratorDefaults();
  const defaultMode = modeOverride ?? savedMode;
  const [mode, setMode] = useState<GeneratorMode>(defaultMode);
  const [pwOpts, setPwOpts] = useState<PasswordOptions>(defaultPwOpts);
  const [phOpts, setPhOpts] = useState<PassphraseOptions>(defaultPhOpts);
  const [generated, setGenerated] = useState("");
  const [error, setError] = useState<string | null>(null);

  const regenerate = useCallback(async () => {
    setError(null);
    try {
      setGenerated(
        mode === "password" ? generatePassword(pwOpts) : await generatePassphrase(phOpts),
      );
    } catch (e) {
      if (e instanceof PasswordGeneratorError) setError(e.message);
      else throw e;
    }
  }, [mode, pwOpts, phOpts]);

  // The sheet stays mounted between opens, so discard the previous session's
  // tweaks and start from the saved defaults again.
  useEffect(() => {
    if (!open) return;
    setMode(defaultMode);
    setPwOpts(defaultPwOpts);
    setPhOpts(defaultPhOpts);
  }, [open, defaultMode, defaultPwOpts, defaultPhOpts]);

  useEffect(() => {
    if (!open) return;
    void regenerate();
  }, [open, regenerate]);

  const noCharset = !pwOpts.uppercase && !pwOpts.lowercase && !pwOpts.digits && !pwOpts.symbols;

  return {
    mode,
    setMode,
    pwOpts,
    setPwOpts,
    phOpts,
    setPhOpts,
    generated,
    error,
    regenerate,
    noCharset,
  };
}

/** Opens after mounting, once the parent sheet has opened and taken focus. */
function useOpenOnMount(openOnMount: boolean) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!openOnMount) return;
    const timer = setTimeout(() => setOpen(true));
    return () => clearTimeout(timer);
  }, [openOnMount]);
  return [open, setOpen] as const;
}

function useCopyGenerated(generated: string) {
  const [copied, setCopied] = useState(false);
  const copy = useCopySecret();
  async function handleCopy() {
    if (!generated) return;
    if (!(await copy(generated))) {
      toast.error("Couldn't copy to the clipboard");
      return;
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }
  return { copied, handleCopy };
}

export default function PasswordGenerator({
  onUse,
  handle,
  mode: modeOverride,
  note,
  openOnMount = false,
}: PasswordGeneratorProps) {
  const [open, setOpen] = useOpenOnMount(openOnMount);
  const generator = useGenerator(open, modeOverride);
  const { mode, generated, error } = generator;
  const { copied, handleCopy } = useCopyGenerated(generated);
  const usable = !!generated && !generator.noCharset;

  function handleUse() {
    if (!usable) return;
    onUse(generated);
    setOpen(false);
  }

  return (
    <ShortcutLayer active={open}>
      <ResponsiveSheet
        open={open}
        handle={handle}
        onOpenChange={setOpen}
        title={TITLE}
        actions={
          <GeneratorActions
            copied={copied}
            canCopy={!!generated}
            canUse={usable}
            onCopy={handleCopy}
            onRegenerate={generator.regenerate}
            onUse={handleUse}
          />
        }
      >
        <div className="flex flex-col gap-8 p-4">
          <GeneratorModeSwitch mode={mode} setMode={generator.setMode} />

          <div className="flex flex-col gap-8">
            <div className="flex flex-col gap-1.5">
              <div className="min-h-9 break-all rounded-md border border-input bg-muted/50 px-2.5 py-2 font-mono text-sm">
                {generated || (error && <span className="text-destructive">{error}</span>)}
              </div>
              <PasswordStrengthMeter password={error ? "" : generated} />
            </div>
            {note}

            {mode === "password" ? (
              <PasswordOptionsForm pwOpts={generator.pwOpts} setPwOpts={generator.setPwOpts} />
            ) : (
              <PassphraseOptionsForm phOpts={generator.phOpts} setPhOpts={generator.setPhOpts} />
            )}
          </div>
        </div>
      </ResponsiveSheet>
    </ShortcutLayer>
  );
}

function GeneratorActions({
  copied,
  canCopy,
  canUse,
  onCopy,
  onRegenerate,
  onUse,
}: {
  copied: boolean;
  canCopy: boolean;
  canUse: boolean;
  onCopy: () => void;
  onRegenerate: () => void;
  onUse: () => void;
}) {
  const isMobile = useIsMobile();
  const copyIcon = copied ? <CheckIcon /> : <CopyIcon />;
  return (
    <div className="flex flex-row gap-3">
      <SheetCloseAction className="mr-auto" />
      {/* Labels don't fit next to the close button at phone width, so icon-only there. */}
      {isMobile ? (
        <>
          <SheetIconAction onClick={onCopy} disabled={!canCopy} aria-label="Copy">
            {copyIcon}
          </SheetIconAction>
          <SheetIconAction onClick={onRegenerate} aria-label="Regenerate">
            <RefreshCwIcon />
          </SheetIconAction>
        </>
      ) : (
        <>
          <Button variant="outline" size="lg" onClick={onCopy} disabled={!canCopy}>
            {copyIcon}
            {copied ? "Copied" : "Copy"}
          </Button>
          <Button variant="outline" size="lg" onClick={onRegenerate}>
            <RefreshCwIcon />
            Regenerate
          </Button>
        </>
      )}
      {/* Announces the copy: a changed label or icon isn't read out. */}
      <span className="sr-only" aria-live="polite">
        {copied ? "Copied" : ""}
      </span>
      <Button size="lg" className="sm:ml-auto" onClick={onUse} disabled={!canUse}>
        Use
      </Button>
    </div>
  );
}
