import type { ReactNode } from "react";
import { cn } from "cn";

export function Callout({
  icon,
  className,
  children,
  ...props
}: {
  icon: ReactNode;
  className?: string;
  children: ReactNode;
  "data-testid"?: string;
}) {
  return (
    <div
      className={cn(
        "flex animate-in gap-2 rounded-lg border px-3 py-2 text-[0.8125rem] leading-relaxed duration-300 fade-in-0 slide-in-from-bottom-1 [&>svg]:mt-0.5 [&>svg]:size-4 [&>svg]:shrink-0",
        className,
      )}
      {...props}
    >
      {icon}
      <div className="min-w-0 flex-1 wrap-break-word">{children}</div>
    </div>
  );
}
