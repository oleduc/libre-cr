// The building blocks of the settings page.

import { type ComponentProps, type ReactNode, useId } from "react";
import { cn } from "cn";

import { Input } from "@/components/ui/input";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";

export function Section({
  title,
  description,
  children,
}: {
  title: string;
  description?: ReactNode;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section
      aria-labelledby={id}
      className="flex animate-in flex-col gap-3 duration-300 fade-in-0 slide-in-from-bottom-1"
    >
      <div className="px-1">
        <h2 id={id} className="font-semibold">
          {title}
        </h2>
        {description ? (
          <p className="mt-0.5 text-[0.8125rem] leading-relaxed text-muted-foreground">
            {description}
          </p>
        ) : null}
      </div>
      <div className="flex flex-col gap-5 rounded-xl border bg-background p-5 shadow-xs">
        {children}
      </div>
    </section>
  );
}

export interface FieldIds {
  id: string;
  "aria-describedby": string | undefined;
  "aria-invalid": boolean | undefined;
}

/** A labelled field. `children` gets what ties the control to its texts. */
export function Field({
  label,
  hint,
  error,
  children,
}: {
  label: string;
  hint?: ReactNode;
  error?: string;
  children: (ids: FieldIds) => ReactNode;
}) {
  const id = useId();
  const note = error ?? hint;
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <label htmlFor={id} className="w-fit font-medium">
        {label}
      </label>
      {children({
        id,
        "aria-describedby": note ? `${id}-note` : undefined,
        "aria-invalid": error ? true : undefined,
      })}
      {note ? (
        <div
          id={`${id}-note`}
          className={cn(
            "text-[0.8125rem] leading-relaxed",
            error ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {note}
        </div>
      ) : null}
    </div>
  );
}

export function TextField({
  label,
  hint,
  error,
  value,
  onChange,
  ...props
}: Omit<ComponentProps<"input">, "onChange" | "value"> & {
  label: string;
  hint?: ReactNode;
  error?: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <Field label={label} hint={hint} error={error}>
      {(ids) => (
        <Input
          autoComplete="off"
          spellCheck={false}
          {...ids}
          {...props}
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
      )}
    </Field>
  );
}

/** One choice out of a few, each with a line that says what it means. */
export function Cards<T extends string>({
  label,
  value,
  onChange,
  options,
  className,
}: {
  label: string;
  value: T;
  onChange: (value: T) => void;
  options: { value: T; title: string; text?: string; icon?: ReactNode }[];
  className?: string;
}) {
  return (
    <RadioGroup
      aria-label={label}
      value={value}
      onValueChange={(v) => onChange(v as T)}
      className={className}
    >
      {options.map((o) => (
        <label
          key={o.value}
          className="flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 transition-colors duration-150 not-has-data-checked:hover:bg-muted/60 has-data-checked:border-ring has-data-checked:bg-ring/5"
        >
          <RadioGroupItem value={o.value} className="mt-0.5" />
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5 font-medium [&>svg]:size-4 [&>svg]:text-muted-foreground">
              {o.icon}
              {o.title}
            </span>
            {o.text ? (
              <span className="mt-0.5 block text-[0.8125rem] leading-snug text-muted-foreground">
                {o.text}
              </span>
            ) : null}
          </span>
        </label>
      ))}
    </RadioGroup>
  );
}

/** A dot that says at a glance how the daemon is doing. */
export function StatusDot({ state }: { state: "ok" | "bad" | "busy" | "off" }) {
  return (
    <span
      aria-hidden
      className={cn(
        "size-2 shrink-0 rounded-full transition-colors duration-300",
        state === "ok" && "bg-success",
        state === "bad" && "bg-destructive",
        state === "off" && "bg-muted-foreground/50",
        state === "busy" && "animate-pulse bg-muted-foreground",
      )}
    />
  );
}

/** Text with commands between backticks. */
export function Prose({ text }: { text: string }) {
  return text.split("`").map((part, i) =>
    i % 2 ? (
      <code key={i} className="font-mono text-[0.9em] font-medium">
        {part}
      </code>
    ) : (
      part
    ),
  );
}
