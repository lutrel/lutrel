import { Button } from "@repo/ui/components/Button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@repo/ui/components/Tooltip";
import type { ComponentProps, ReactNode } from "react";

type IconButtonProps = Omit<ComponentProps<typeof Button>, "children" | "title"> & {
  /** The accessible name: it can say more than the tooltip (`Copy password for Mail`). */
  label: string;
  /** The tooltip text, `label` when the same. */
  tip?: string;
  icon: ReactNode;
};

export function IconButton({ label, tip = label, icon, ...props }: IconButtonProps) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button type="button" variant="ghost" size="icon-sm" aria-label={label} {...props} />
        }
      >
        {icon}
      </TooltipTrigger>
      <TooltipContent>{tip}</TooltipContent>
    </Tooltip>
  );
}
