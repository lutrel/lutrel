import { cn } from "@repo/ui/lib/utils";

/** The app icon, from the host app's `/favicon.svg`. Size via `className` (default 36px). */
function BrandMark({ className, ...props }: Omit<React.ComponentProps<"img">, "src" | "alt">) {
  return (
    <img
      data-slot="brand-mark"
      src="/favicon.svg"
      alt=""
      aria-hidden
      className={cn("size-9 shrink-0", className)}
      {...props}
    />
  );
}

/** Brand mark plus the "Lutrel" wordmark. */
function BrandLockup({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="brand-lockup"
      className={cn("inline-flex items-center gap-3", className)}
      {...props}
    >
      <BrandMark />
      <span className="font-bold font-display text-xl tracking-[-0.02em]">Lutrel</span>
    </span>
  );
}

export { BrandLockup, BrandMark };
