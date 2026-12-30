import { Autocomplete as AutocompletePrimitive } from "@base-ui/react/autocomplete"
import { cn } from "cn"

import { Input } from "@/components/ui/input"
import { usePortalContainer } from "@/components/portal"

const Autocomplete = AutocompletePrimitive.Root

function AutocompleteInput(props: AutocompletePrimitive.Input.Props) {
  return <AutocompletePrimitive.Input render={<Input />} {...props} />
}

function AutocompleteContent({
  className,
  children,
  empty,
}: {
  className?: string
  children: AutocompletePrimitive.List.Props["children"]
  empty?: React.ReactNode
}) {
  return (
    <AutocompletePrimitive.Portal container={usePortalContainer()}>
      <AutocompletePrimitive.Positioner sideOffset={4} className="isolate z-50 outline-hidden">
        <AutocompletePrimitive.Popup
          data-slot="autocomplete-content"
          className={cn(
            "w-(--anchor-width) origin-(--transform-origin) rounded-lg bg-popover text-sm text-popover-foreground shadow-md ring-1 ring-foreground/10 outline-hidden duration-100 data-[side=bottom]:slide-in-from-top-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
            className
          )}
        >
          <AutocompletePrimitive.Empty>
            {empty ? <div className="px-3 py-2.5 text-muted-foreground">{empty}</div> : null}
          </AutocompletePrimitive.Empty>
          <AutocompletePrimitive.List className="max-h-[min(18rem,var(--available-height))] scroll-py-1 scrollbar-thin overflow-y-auto overscroll-contain p-1 outline-hidden data-empty:p-0">
            {children}
          </AutocompletePrimitive.List>
        </AutocompletePrimitive.Popup>
      </AutocompletePrimitive.Positioner>
    </AutocompletePrimitive.Portal>
  )
}

function AutocompleteItem({ className, ...props }: AutocompletePrimitive.Item.Props) {
  return (
    <AutocompletePrimitive.Item
      data-slot="autocomplete-item"
      className={cn(
        "flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 outline-hidden select-none data-highlighted:bg-accent data-highlighted:text-accent-foreground",
        className
      )}
      {...props}
    />
  )
}

export { Autocomplete, AutocompleteContent, AutocompleteInput, AutocompleteItem }
