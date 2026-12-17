import { Button } from "@repo/ui/components/Button";
import { CardContent } from "@repo/ui/components/Card";
import { useIsMobile } from "@repo/ui/hooks/use-is-mobile";
import { cn } from "@repo/ui/lib/utils";
import { ChevronLeftIcon } from "lucide-react";

/**
 * Back and, in a two-step flow, the step. On a phone they share a top row. From `sm` Back hangs
 * in the gutter beside the title, in a zero-height sticky wrapper: it follows a scroll without
 * taking room from the column.
 */
export default function StepBar({
  onBack,
  step,
  disabled,
}: {
  onBack?: () => void;
  /** Absent when there is only one step. */
  step?: 1 | 2;
  disabled: boolean;
}) {
  const isMobile = useIsMobile();
  const back = onBack && <BackButton onBack={onBack} disabled={disabled} phone={isMobile} />;

  if (isMobile) {
    return (
      <CardContent className="flex min-h-8 items-center justify-between">
        {back ?? <span />}
        {step && <StepProgress step={step} />}
      </CardContent>
    );
  }

  return (
    <>
      {step && (
        <CardContent className="flex justify-center">
          <StepProgress step={step} />
        </CardContent>
      )}
      {back && <div className="sticky top-18 z-10 -mb-6 h-0">{back}</div>}
    </>
  );
}

function BackButton({
  onBack,
  disabled,
  phone,
}: {
  onBack: () => void;
  disabled: boolean;
  phone: boolean;
}) {
  if (phone) {
    return (
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="-ml-2.5 h-12 text-muted-foreground text-sm"
        aria-label="Back"
        onClick={onBack}
        disabled={disabled}
      >
        <ChevronLeftIcon data-icon="inline-start" />
        Back
      </Button>
    );
  }
  return (
    <Button
      type="button"
      variant="outline"
      size="icon"
      className="absolute top-0 -left-14"
      aria-label="Back"
      onClick={onBack}
      disabled={disabled}
    >
      <ChevronLeftIcon />
    </Button>
  );
}

function StepProgress({ step }: { step: 1 | 2 }) {
  return (
    <p className="flex items-center gap-2.5 text-muted-foreground text-xs">
      Step {step} of 2
      <span aria-hidden className="flex gap-1">
        {[1, 2].map((n) => (
          <span
            key={n}
            className={cn("h-1 w-5 rounded-full", n <= step ? "bg-primary" : "bg-foreground/15")}
          />
        ))}
      </span>
    </p>
  );
}
