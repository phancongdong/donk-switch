import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Code2, Loader2, Monitor, SquareCode, Terminal } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { HoverTip } from "@/components/ui/hover-tip";
import {
  agyOpenSurface,
  getAgyLaunchTargets,
  type AgyLaunchSurface,
} from "@/lib/api/auth";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import { extractErrorMessage } from "@/utils/errorUtils";

const SURFACES: ReadonlyArray<{
  id: AgyLaunchSurface;
  icon: typeof Monitor;
  labelKey: string;
}> = [
  { id: "desktop", icon: Monitor, labelKey: "mode.agyLaunch.desktop" },
  { id: "ide", icon: SquareCode, labelKey: "mode.agyLaunch.ide" },
  { id: "vscode", icon: Code2, labelKey: "mode.agyLaunch.vscode" },
  { id: "cli", icon: Terminal, labelKey: "mode.agyLaunch.cli" },
];

interface AgyLaunchBarProps {
  className?: string;
}

/**
 * Antigravity quick-launch strip: opens Desktop, Antigravity IDE, VS Code, or `agy` CLI
 * directly from the Antigravity page using the currently active `config.json`.
 */
export function AgyLaunchBar({ className }: AgyLaunchBarProps) {
  const { t } = useTranslation();
  const [pending, setPending] = useState<AgyLaunchSurface | null>(null);
  const { data: targets, isLoading } = useQuery({
    queryKey: ["agyLaunchTargets"],
    queryFn: getAgyLaunchTargets,
    staleTime: 15_000,
    refetchOnWindowFocus: true,
    retry: false,
  });

  const handleOpen = async (surface: AgyLaunchSurface, label: string) => {
    if (pending) return;
    setPending(surface);
    try {
      await agyOpenSurface(surface);
      toast.success(t("mode.agyLaunch.opened", { name: label }));
    } catch (error) {
      toast.error(
        t("mode.agyLaunch.openFailed", {
          name: label,
          detail: extractErrorMessage(error) || t("common.unknown"),
        }),
      );
    } finally {
      setPending(null);
    }
  };

  return (
    <div
      role="group"
      aria-label={t("mode.agyLaunch.label")}
      className={cn(
        "flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface px-3 py-2",
        className,
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs font-medium text-fg-2">
          {t("mode.agyLaunch.label")}
        </span>
        {SURFACES.map(({ id, icon: Icon, labelKey }) => {
          const label = t(labelKey);
          const available = Boolean(targets?.[id]);
          const busy = pending === id;
          const disabled = isLoading || !available || pending !== null;
          const tip =
            !isLoading && !available
              ? t("mode.agyLaunch.notFound", { name: label })
              : t("mode.agyLaunch.hint");

          return (
            <HoverTip key={id} content={tip}>
              <span className="inline-flex">
                <Button
                  type="button"
                  variant="outline"
                  size="compact"
                  disabled={disabled}
                  onClick={() => void handleOpen(id, label)}
                  className="gap-1.5"
                >
                  {busy ? (
                    <Loader2
                      className="h-3.5 w-3.5 animate-spin"
                      aria-hidden="true"
                    />
                  ) : (
                    <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  {label}
                </Button>
              </span>
            </HoverTip>
          );
        })}
      </div>
      <span className="text-caption text-fg-2">
        {t("mode.agyLaunch.hint")}
      </span>
    </div>
  );
}
