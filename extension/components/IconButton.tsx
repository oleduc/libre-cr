import type { ComponentProps, ReactElement, ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/** An icon with a tooltip. `label` names it for screen readers. */
export function IconButton({
  label,
  tooltip = label,
  children,
  render,
  ...props
}: Omit<ComponentProps<typeof Button>, "render"> & {
  label: string;
  tooltip?: ReactNode;
  /** What the button triggers, e.g. a menu. */
  render?: ReactElement;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        aria-label={label}
        render={<Button type="button" variant="ghost" size="icon-sm" render={render} {...props} />}
      >
        {children}
      </TooltipTrigger>
      <TooltipContent>{tooltip}</TooltipContent>
    </Tooltip>
  );
}
