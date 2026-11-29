import {
  type ProviderInstanceId,
  type ProviderDriverKind,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import type { VariantProps } from "class-variance-authority";
import { ChevronDownIcon } from "lucide-react";
import { Button, buttonVariants } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { cn } from "~/lib/utils";
import { ModelPickerContent } from "./ModelPickerContent";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import {
  ModelEsque,
  getTriggerDisplayModelLabel,
  getTriggerDisplayModelName,
} from "./providerIconUtils";
import { setModelPickerOpen } from "../../modelPickerOpenState";
import type { ProviderInstanceEntry } from "../../providerInstances";

const STORAGE_KEY_INSTANCE = "t3code:model-picker:instanceId";
const STORAGE_KEY_MODEL = "t3code:model-picker:model";

export const ProviderModelPicker = memo(function ProviderModelPicker(props: {
  /**
   * The instance currently selected in the composer. Drives the trigger
   * icon, label and the default-highlighted combobox row.
   */
  activeInstanceId: ProviderInstanceId;
  model: string;
  lockedProvider: ProviderDriverKind | null;
  lockedContinuationGroupKey?: string | null;
  /** Instance entries rendered in the sidebar + used to resolve display name. */
  instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  keybindings?: ResolvedKeybindingsConfig;
  modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
  activeProviderIconClassName?: string;
  compact?: boolean;
  disabled?: boolean;
  terminalOpen?: boolean;
  open?: boolean;
  triggerVariant?: VariantProps<typeof buttonVariants>["variant"];
  triggerClassName?: string;
  onOpenChange?: (open: boolean) => void;
  onInstanceModelChange: (instanceId: ProviderInstanceId, model: string) => void;
}) {
  const [uncontrolledIsMenuOpen, setUncontrolledIsMenuOpen] = useState(false);
  const isMenuOpen = props.open ?? uncontrolledIsMenuOpen;

  const [hasRestored, setHasRestored] = useState(false);

  // Restore selection from localStorage on mount
  useEffect(() => {
    if (hasRestored || props.instanceEntries.length === 0) return;

    const storedInstanceId = localStorage.getItem(STORAGE_KEY_INSTANCE) as ProviderInstanceId | null;
    const storedModel = localStorage.getItem(STORAGE_KEY_MODEL);

    if (storedInstanceId && storedModel) {
      const instanceExists = props.instanceEntries.some(
        (entry) => entry.instanceId === storedInstanceId,
      );

      if (instanceExists) {
        if (storedInstanceId !== props.activeInstanceId || storedModel !== props.model) {
          props.onInstanceModelChange(storedInstanceId, storedModel);
        }
      } else {
        // If the persisted provider is no longer available, fall back to the first available provider
        const firstInstance = props.instanceEntries[0];
        const firstModel = props.modelOptionsByInstance.get(firstInstance.instanceId)?.[0]?.slug;
        if (firstInstance && firstModel) {
          props.onInstanceModelChange(firstInstance.instanceId, firstModel);
        }
      }
    }
    setHasRestored(true);
  }, [
    props.instanceEntries,
    props.modelOptionsByInstance,
    props.activeInstanceId,
    props.model,
    props.onInstanceModelChange,
    hasRestored,
  ]);

  // Sync selection across tabs
  useEffect(() => {
    const handleStorage = (e: StorageEvent) => {
      if (e.key === STORAGE_KEY_INSTANCE || e.key === STORAGE_KEY_MODEL) {
        const storedInstanceId = localStorage.getItem(
          STORAGE_KEY_INSTANCE,
        ) as ProviderInstanceId | null;
        const storedModel = localStorage.getItem(STORAGE_KEY_MODEL);

        if (storedInstanceId && storedModel) {
          const instanceExists = props.instanceEntries.some(
            (entry) => entry.instanceId === storedInstanceId,
          );
          if (
            instanceExists &&
            (storedInstanceId !== props.activeInstanceId || storedModel !== props.model)
          ) {
            props.onInstanceModelChange(storedInstanceId, storedModel);
          }
        }
      }
    };
    window.addEventListener("storage", handleStorage);
    return () => window.removeEventListener("storage", handleStorage);
  }, [
    props.instanceEntries,
    props.activeInstanceId,
    props.model,
    props.onInstanceModelChange,
  ]);

  // Resolve the active instance entry by exact routing key. The composer
  // resolves fallbacks before rendering this component; if the selected
  // instance disappears, do not infer a replacement from its driver kind.
  const activeEntry = useMemo(() => {
    return (
      props.instanceEntries.find((entry) => entry.instanceId === props.activeInstanceId) ?? null
    );
  }, [props.activeInstanceId, props.instanceEntries]);

  const activeInstanceId = props.activeInstanceId;
  const selectedInstanceOptions = props.modelOptionsByInstance.get(activeInstanceId) ?? [];
  // If the current slug belongs to a different instance (for example after
  // a provider switch or disable), prefer the active instance's first
  // option so the trigger icon and label stay in sync instead of showing
  // a stale foreign slug.
  const selectedModel =
    selectedInstanceOptions.find((option) => option.slug === props.model) ??
    selectedInstanceOptions[0];
  const triggerTitle = selectedModel ? getTriggerDisplayModelName(selectedModel) : props.model;
  const triggerSubtitle = selectedModel?.subProvider;
  const triggerLabel = selectedModel ? getTriggerDisplayModelLabel(selectedModel) : props.model;
  const duplicateDriverCount = props.instanceEntries.filter(
    (entry) => activeEntry !== null && entry.driverKind === activeEntry.driverKind,
  ).length;
  const showInstanceBadge = Boolean(activeEntry?.accentColor) || duplicateDriverCount > 1;

  const setIsMenuOpen = (open: boolean) => {
    props.onOpenChange?.(open);
    if (props.open === undefined) {
      setUncontrolledIsMenuOpen(open);
    }
  };

  useEffect(() => {
    setModelPickerOpen(isMenuOpen);
    return () => {
      setModelPickerOpen(false);
    };
  }, [isMenuOpen]);

  const handleInstanceModelChange = useCallback(
    (instanceId: ProviderInstanceId, model: string) => {
      if (props.disabled) return;
      localStorage.setItem(STORAGE_KEY_INSTANCE, instanceId);
      localStorage.setItem(STORAGE_KEY_MODEL, model);
      props.onInstanceModelChange(instanceId, model);
      setIsMenuOpen(false);
    },
    [props.disabled, props.onInstanceModelChange],
  );

  const handleReset = useCallback(() => {
    localStorage.removeItem(STORAGE_KEY_INSTANCE);
    localStorage.removeItem(STORAGE_KEY_MODEL);
    if (props.instanceEntries.length > 0) {
      const firstInstance = props.instanceEntries[0];
      const firstModel = props.modelOptionsByInstance.get(firstInstance.instanceId)?.[0]?.slug;
      if (firstInstance && firstModel) {
        props.onInstanceModelChange(firstInstance.instanceId, firstModel);
      }
    }
    setIsMenuOpen(false);
  }, [props.instanceEntries, props.modelOptionsByInstance, props.onInstanceModelChange]);

  return (
    <Popover
      open={isMenuOpen}
      onOpenChange={(open) => {
        if (props.disabled) {
          setIsMenuOpen(false);
          return;
        }
        setIsMenuOpen(open);
      }}
    >
      <PopoverTrigger
        render={
          <Button
            size="sm"
            variant={props.triggerVariant ?? "ghost"}
            data-chat-provider-model-picker="true"
            className={cn(
              "min-w-0 justify-start overflow-hidden whitespace-nowrap px-2 text-muted-foreground/70 hover:text-foreground/80 [&_svg]:mx-0",
              props.compact ? "max-w-42 shrink-0" : "max-w-48 shrink sm:max-w-56 sm:px-3",
              props.triggerClassName,
            )}
            disabled={props.disabled}
          />
        }
      >
        <span
          className={cn(
            "flex min-w-0 w-full box-border items-center gap-2 overflow-hidden",
            props.compact ? "max-w-36 sm:pl-1" : undefined,
          )}
        >
          {activeEntry ? (
            <ProviderInstanceIcon
              driverKind={activeEntry.driverKind}
              displayName={activeEntry.displayName}
              accentColor={activeEntry.accentColor}
              showBadge={showInstanceBadge}
              className={showInstanceBadge ? "size-5" : "size-4"}
              iconClassName={cn("size-4", props.activeProviderIconClassName)}
              badgeClassName="right-[-0.125rem] bottom-[-0.125rem] h-3 min-w-3 text-[7px]"
            />
          ) : null}
          <Tooltip>
            <TooltipTrigger
              render={
                <span
                  className={cn(
                    "min-w-0 flex-1 overflow-hidden",
                    triggerSubtitle
                      ? "grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-1"
                      : "truncate",
                  )}
                />
              }
            >
              {triggerSubtitle ? (
                <>
                  <span className="min-w-0 truncate">{triggerSubtitle}</span>
                  <span aria-hidden="true" className="shrink-0 opacity-60">
                    ·
                  </span>
                  <span className="min-w-0 truncate">{triggerTitle}</span>
                </>
              ) : (
                triggerTitle
              )}
            </TooltipTrigger>
            <TooltipPopup side="top">{triggerLabel}</TooltipPopup>
          </Tooltip>
          <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0 opacity-60" />
        </span>
      </PopoverTrigger>
      <PopoverPopup
        align="start"
        className="border-0 bg-transparent p-0 shadow-none before:hidden [--viewport-inline-padding:0] *:data-[slot=popover-viewport]:p-0"
      >
        <div className="flex flex-col overflow-hidden rounded-md border bg-popover shadow-md">
          <ModelPickerContent
            activeInstanceId={activeInstanceId}
            model={props.model}
            lockedProvider={props.lockedProvider}
            lockedContinuationGroupKey={props.lockedContinuationGroupKey ?? null}
            instanceEntries={props.instanceEntries}
            {...(props.keybindings ? { keybindings: props.keybindings } : {})}
            modelOptionsByInstance={props.modelOptionsByInstance}
            terminalOpen={props.terminalOpen ?? false}
            onRequestClose={() => setIsMenuOpen(false)}
            onInstanceModelChange={handleInstanceModelChange}
          />
          <div className="border-t p-1">
            <Button
              variant="ghost"
              size="sm"
              className="h-8 w-full justify-start px-2 text-xs font-normal text-muted-foreground hover:text-foreground"
              onClick={handleReset}
            >
              Reset to default
            </Button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
});
