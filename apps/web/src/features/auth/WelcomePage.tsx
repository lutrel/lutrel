import { useStore } from "@repo/client";
import { BrandMark } from "@repo/ui/components/BrandMark";
import { buttonVariants } from "@repo/ui/components/Button";
import { cn } from "@repo/ui/lib/utils";
import { Link, Redirect, useSearchParams } from "wouter";
import { authPaths } from "@/app/route-paths";
import { PageMeta } from "@/components/PageMeta";
import AuthTextLink from "./AuthTextLink";

const choice = (variant: "default" | "outline") =>
  cn(buttonVariants({ variant }), "h-12 w-full rounded-xl font-semibold text-base");

/**
 * First visit (ADR 0001 D2): no vault on this device yet, so create one or
 * log in to an account. A device that already holds a vault goes to its unlock.
 */
export default function WelcomePage() {
  const { loaded, profiles } = useStore();
  const [searchParams] = useSearchParams();
  const invite = searchParams.get("invite");

  if (!loaded) return null;
  if (profiles.length > 0) return <Redirect to={authPaths.unlock} replace />;

  const createHref =
    invite === null ? authPaths.create : `${authPaths.create}?${new URLSearchParams({ invite })}`;

  return (
    <>
      <PageMeta
        title="Welcome"
        description="Start a Lutrel vault on this device, or log in to your account. Zero-knowledge, end-to-end encrypted."
        canonicalPath={authPaths.welcome}
      />
      <div className="flex w-full max-w-sm flex-col items-center gap-[clamp(1rem,4dvh,2rem)] self-center text-center max-sm:my-auto">
        <div className="flex flex-col items-center gap-[clamp(0.5rem,2dvh,1rem)]">
          <BrandMark className="size-[clamp(4rem,14dvh,7rem)]" />
          <h1 className="font-bold font-display text-4xl tracking-[-0.02em]">Lutrel</h1>
          <p className="text-balance text-muted-foreground">
            Local-first, zero-knowledge password manager made for everyone.
          </p>
        </div>
        <nav aria-label="Get started" className="flex w-full flex-col gap-3">
          <Link href={createHref} className={choice("default")}>
            Create a new vault
          </Link>
          <Link href={authPaths.accountLogin} className={choice("outline")}>
            Log in to an existing account
          </Link>
        </nav>
        <p className="text-muted-foreground text-sm">
          Have a backup or another app&apos;s export?{" "}
          <AuthTextLink href={authPaths.restore}>Import it</AuthTextLink>
          <br />
          Just looking? <AuthTextLink href={authPaths.demo}>Try the demo</AuthTextLink>
        </p>
      </div>
    </>
  );
}
