import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Activity,
  AlertCircle,
  CheckCircle2,
  ExternalLink,
  KeyRound,
  Loader2,
  RefreshCw,
} from "lucide-react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Button } from "@/components/ui/button";
import { PageTabs } from "@/components/ui/page-tabs";
import { settingsApi } from "@/lib/api/settings";
import { usageApi } from "@/lib/api/usage";
import { cn } from "@/lib/utils";
import type {
  ShopDonkGatewayLogItem,
  ShopDonkKeyDescriptor,
  ShopDonkModelRow,
  ShopDonkSyncedUsageResponse,
} from "@/types/usage";

const RANGE_OPTIONS = [
  { days: 1, label: "Today" },
  { days: 7, label: "7d" },
  { days: 14, label: "14d" },
  { days: 30, label: "30d" },
  { days: 0, label: "All" },
] as const;

type ChartMetric = "cost" | "tokens";
type DetailTab = "logs" | "models";

function formatUsd(value: number | null | undefined, digits = 2): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return `$${value.toLocaleString("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })}`;
}

function formatUsdLog(value: string | number | null | undefined): string {
  const num = typeof value === "string" ? Number.parseFloat(value) : value;
  if (typeof num !== "number" || !Number.isFinite(num)) return "—";
  if (num > 0 && num < 0.01) return `$${num.toFixed(4)}`;
  return `$${num.toFixed(4)}`;
}

function formatVnd(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return `${Math.round(value).toLocaleString("vi-VN")} ₫`;
}

function formatCompactTokens(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "0";
  if (value >= 1e9) return `${(value / 1e9).toFixed(2)}B`;
  if (value >= 1e6) return `${(value / 1e6).toFixed(2)}M`;
  if (value >= 1e3) return `${(value / 1e3).toFixed(1)}K`;
  return value.toLocaleString("en-US");
}

function formatLocalTime(iso: string | undefined, showDate: boolean): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return showDate
    ? d.toLocaleString(undefined, {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
      })
    : d.toLocaleTimeString(undefined, {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
      });
}

function statusBadgeStyle(status: string): string {
  const s = status.toUpperCase();
  if (s === "ACTIVE" || s === "SETTLED") {
    return "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20";
  }
  if (s === "RESERVED" || s === "PENDING") {
    return "bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20";
  }
  return "bg-red-500/10 text-red-600 dark:text-red-400 border-red-500/20";
}

export interface ShopDonkUsagePanelProps {
  keys: ShopDonkKeyDescriptor[];
  refreshIntervalMs?: number;
}

export function ShopDonkUsagePanel({
  keys,
  refreshIntervalMs = 60_000,
}: ShopDonkUsagePanelProps) {
  const [selectedKeyId, setSelectedKeyId] = useState<string | undefined>(
    () => keys.find((k) => k.isActive)?.keyId ?? keys[0]?.keyId,
  );
  const [days, setDays] = useState<number>(1);
  const [selectedModel, setSelectedModel] = useState<string>("");
  const [chartMetric, setChartMetric] = useState<ChartMetric>("cost");
  const [detailTab, setDetailTab] = useState<DetailTab>("logs");

  const tzOffsetMinutes = useMemo(() => {
    const offset = -new Date().getTimezoneOffset();
    return Number.isFinite(offset) ? offset : 420;
  }, []);

  const activeKeyId =
    selectedKeyId && keys.some((k) => k.keyId === selectedKeyId)
      ? selectedKeyId
      : (keys.find((k) => k.isActive)?.keyId ?? keys[0]?.keyId);

  const query = useQuery<ShopDonkSyncedUsageResponse>({
    queryKey: [
      "shopdonk-synced-usage",
      activeKeyId ?? "default",
      days,
      selectedModel || "all",
      tzOffsetMinutes,
    ],
    queryFn: () =>
      usageApi.getShopDonkSyncedUsage({
        keyId: activeKeyId,
        days,
        limit: 150,
        model: selectedModel || undefined,
        tzOffsetMinutes,
      }),
    refetchInterval: refreshIntervalMs > 0 ? refreshIntervalMs : false,
    staleTime: 15_000,
  });

  const payload = query.data?.data ?? null;
  const isVnd =
    payload?.billing_mode === "shop_wallet_vnd" || payload?.currency === "VND";
  const usd = payload?.usd_quota ?? null;
  const vnd = payload?.vnd_quota ?? null;
  const period = payload?.period_summary ?? null;
  const lifetime = payload?.lifetime_usage ?? null;
  const items: ShopDonkGatewayLogItem[] = payload?.items ?? [];
  const models: ShopDonkModelRow[] =
    (payload?.by_model && payload.by_model.length > 0
      ? payload.by_model
      : lifetime?.by_model) ?? [];

  const availableModels = useMemo(() => {
    const set = new Set<string>();
    for (const row of lifetime?.by_model ?? []) {
      if (row.model) set.add(row.model);
    }
    for (const row of payload?.by_model ?? []) {
      if (row.model) set.add(row.model);
    }
    if (selectedModel) set.add(selectedModel);
    return Array.from(set).sort();
  }, [lifetime?.by_model, payload?.by_model, selectedModel]);

  const chartData = useMemo(() => {
    if (!payload) return [];
    if (days === 1 && payload.hourly && payload.hourly.length > 0) {
      return payload.hourly.map((b) => ({
        label: b.hour,
        cost: b.cost,
        tokens: b.total_tokens,
        requests: b.requests,
      }));
    }
    if (payload.daily && payload.daily.length > 0) {
      return payload.daily.map((b) => ({
        label: b.day.slice(5),
        cost: b.cost,
        tokens: b.total_tokens,
        requests: b.requests,
      }));
    }
    return [];
  }, [days, payload]);

  const activeKeyDesc = keys.find((k) => k.keyId === activeKeyId) ?? keys[0];

  const handleOpenChecker = () => {
    void settingsApi.openExternal("https://shopdonk.com/doc#kiem-tra-han-muc");
  };

  return (
    <div
      id="main-content"
      data-testid="shopdonk-usage-panel"
      className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto scroll-stable px-6 pb-6 pt-1"
    >
      {/* Controls bar: Key selector + Range + Model filter + Sync */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {/* Range buttons */}
          <div
            role="group"
            aria-label="ShopDonk date range"
            className="flex h-8 items-center gap-0.5 rounded-[8px] border border-border-strong bg-surface p-[2px]"
          >
            {RANGE_OPTIONS.map((opt) => (
              <button
                key={opt.days}
                type="button"
                aria-pressed={days === opt.days}
                onClick={() => setDays(opt.days)}
                className={cn(
                  "h-[26px] rounded-[5px] px-2.5 text-caption font-medium transition-colors",
                  days === opt.days
                    ? "bg-subtle font-semibold text-fg-1"
                    : "text-fg-2 hover:text-fg-1",
                )}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {/* Key selector */}
          {keys.length > 1 ? (
            <label className="inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-border-strong bg-surface px-2.5 text-caption text-fg-2">
              <KeyRound className="h-3.5 w-3.5 shrink-0 text-fg-3" />
              <select
                aria-label="Select ShopDonk API key"
                value={activeKeyId ?? ""}
                onChange={(e) => {
                  setSelectedKeyId(e.target.value);
                  setSelectedModel("");
                }}
                className="bg-transparent text-caption font-medium text-fg-1 focus:outline-none"
              >
                {keys.map((k) => (
                  <option key={k.keyId} value={k.keyId}>
                    {k.providerNames[0] || "ShopDonk"} · {k.keyMasked}
                    {k.isActive ? " (Active)" : ""}
                  </option>
                ))}
              </select>
            </label>
          ) : activeKeyDesc ? (
            <span className="inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-border bg-surface px-2.5 text-caption text-fg-2">
              <KeyRound className="h-3.5 w-3.5 shrink-0 text-fg-3" />
              <span className="font-mono text-fg-1">
                {activeKeyDesc.keyMasked}
              </span>
              {activeKeyDesc.apps.length > 0 && (
                <span className="text-fg-3">
                  · {activeKeyDesc.apps.join(", ")}
                </span>
              )}
            </span>
          ) : null}

          {/* Model filter */}
          {availableModels.length > 0 && (
            <select
              aria-label="Filter by model"
              value={selectedModel}
              onChange={(e) => setSelectedModel(e.target.value)}
              className="h-8 rounded-[8px] border border-border-strong bg-surface px-2.5 text-caption text-fg-1 focus:outline-none"
            >
              <option value="">All Models</option>
              {availableModels.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          )}
        </div>

        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="neutral"
            size="compact"
            onClick={handleOpenChecker}
            className="gap-1.5 text-caption"
          >
            <ExternalLink className="h-3.5 w-3.5" />
            shopdonk.com
          </Button>
          <Button
            type="button"
            variant="neutral"
            size="compact"
            disabled={query.isFetching}
            onClick={() => void query.refetch()}
            className="gap-1.5 text-caption"
          >
            <RefreshCw
              className={cn(
                "h-3.5 w-3.5",
                query.isFetching && "animate-spin",
              )}
            />
            {query.isFetching ? "Syncing..." : "Sync ShopDonk"}
          </Button>
        </div>
      </div>

      {/* Loading / Error states */}
      {query.isLoading && !payload ? (
        <div className="flex items-center justify-center gap-2 rounded-panel border border-border bg-surface py-16 text-body text-fg-2">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>Syncing live usage &amp; quota from ShopDonk Gateway...</span>
        </div>
      ) : query.data?.error && !payload ? (
        <div className="flex items-start gap-3 rounded-panel border border-red-500/30 bg-red-500/5 p-4 text-body text-fg-1">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-500" />
          <div className="flex flex-col gap-1">
            <p className="m-0 font-medium">
              Could not sync ShopDonk Gateway usage
            </p>
            <p className="m-0 text-caption text-fg-2">{query.data.error}</p>
          </div>
        </div>
      ) : payload ? (
        <>
          {/* Authoritative Quota & Balance Summary Card (100% parity with shopdonk.com/doc) */}
          <section className="overflow-hidden rounded-panel border border-border bg-surface">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-5 py-3.5">
              <div className="flex flex-wrap items-center gap-2">
                <CheckCircle2 className="h-4 w-4 text-emerald-500" />
                <h2 className="m-0 text-body font-semibold text-fg-1">
                  {payload.local_delivery?.plan_name ||
                    payload.plan_name ||
                    "ShopDonk API"}
                </h2>
                {payload.local_delivery?.order_code && (
                  <span className="rounded bg-subtle px-1.5 py-0.5 font-mono text-caption text-fg-2">
                    #{payload.local_delivery.order_code}
                  </span>
                )}
                <span
                  className={cn(
                    "rounded-full border px-2 py-0.5 text-[11px] font-medium",
                    statusBadgeStyle(payload.status || "ACTIVE"),
                  )}
                >
                  {payload.status || "ACTIVE"}
                  {!isVnd && usd ? ` (${usd.used_pct.toFixed(2)}%)` : ""}
                  {isVnd && vnd && vnd.used_pct != null
                    ? ` (${vnd.used_pct.toFixed(2)}%)`
                    : ""}
                </span>
              </div>
              <span className="text-caption text-fg-3">
                Synced directly with ShopDonk Gateway (matches Check API Key)
              </span>
            </div>

            {/* Hero 4 KPI Grid */}
            {!isVnd && usd ? (
              <div className="grid grid-cols-2 divide-y divide-border md:grid-cols-4 md:divide-x md:divide-y-0">
                <div className="flex flex-col gap-1 px-5 py-4">
                  <span className="text-caption text-fg-2">
                    Remaining Balance (USD)
                  </span>
                  <span
                    data-testid="sd-remaining-usd"
                    className="text-2xl font-semibold tabular-nums text-emerald-600 dark:text-emerald-400"
                  >
                    {formatUsd(usd.remaining_usd)}
                  </span>
                  <span className="text-caption tabular-nums text-fg-3">
                    Total {formatUsd(usd.total_usd)}
                    {usd.promo_usd > 0
                      ? ` (${formatUsd(usd.base_usd)} + ${formatUsd(usd.promo_usd)} bonus)`
                      : ""}
                  </span>
                </div>

                <div className="flex flex-col gap-1 px-5 py-4">
                  <span className="text-caption text-fg-2">
                    Lifetime Used (USD)
                  </span>
                  <span
                    data-testid="sd-used-usd"
                    className="text-2xl font-semibold tabular-nums text-fg-1"
                  >
                    {formatUsd(usd.used_usd)}
                  </span>
                  <span className="text-caption tabular-nums text-fg-3">
                    {usd.used_pct.toFixed(2)}% of total quota
                  </span>
                </div>

                <div className="flex flex-col gap-1 px-5 py-4">
                  <span className="text-caption text-fg-2">
                    {days === 1
                      ? "Used Today (VN)"
                      : days === 0
                        ? "Recent Settled Cost"
                        : `Used (${days}d)`}
                  </span>
                  <span
                    data-testid="sd-period-cost"
                    className="text-2xl font-semibold tabular-nums text-fg-1"
                  >
                    {days === 1 && typeof usd.today_used_usd === "number"
                      ? formatUsd(usd.today_used_usd)
                      : formatUsd(period?.total_cost ?? usd.used_usd)}
                  </span>
                  <span className="text-caption tabular-nums text-fg-3">
                    {days === 1 && typeof usd.today_used_usd === "number"
                      ? `${period?.settled_requests ?? 0} settled reqs today`
                      : `${period?.settled_requests ?? lifetime?.settled_requests ?? 0} settled reqs`}
                  </span>
                </div>

                <div className="flex flex-col gap-1 px-5 py-4">
                  <span className="text-caption text-fg-2">
                    Tokens &amp; Cache Hit
                  </span>
                  <span className="text-2xl font-semibold tabular-nums text-fg-1">
                    {formatCompactTokens(
                      period?.total_tokens ?? lifetime?.total_tokens ?? 0,
                    )}
                  </span>
                  <span className="text-caption tabular-nums text-fg-3">
                    Cache Hit{" "}
                    {(((period?.cache_hit_rate ?? 0) * 100)).toFixed(1)}% ·
                    Lifetime{" "}
                    {formatCompactTokens(lifetime?.total_tokens ?? 0)}
                  </span>
                </div>
              </div>
            ) : isVnd && vnd ? (
              <div className="grid grid-cols-2 divide-y divide-border md:grid-cols-4 md:divide-x md:divide-y-0">
                <div className="flex flex-col gap-1 px-5 py-4">
                  <span className="text-caption text-fg-2">
                    Available Shop Wallet
                  </span>
                  <span
                    data-testid="sd-wallet-vnd"
                    className="text-2xl font-semibold tabular-nums text-emerald-600 dark:text-emerald-400"
                  >
                    {formatVnd(vnd.wallet_available_vnd)}
                  </span>
                  <span className="text-caption text-fg-3">
                    Pool Accounts · VND
                  </span>
                </div>

                <div className="flex flex-col gap-1 px-5 py-4">
                  <span className="text-caption text-fg-2">
                    Key Total Spent
                  </span>
                  <span
                    data-testid="sd-key-used-vnd"
                    className="text-2xl font-semibold tabular-nums text-fg-1"
                  >
                    {formatVnd(vnd.key_used_vnd)}
                  </span>
                  <span className="text-caption tabular-nums text-fg-3">
                    {vnd.key_cap_vnd != null
                      ? `Cap ${formatVnd(vnd.key_cap_vnd)} (Left ${formatVnd(vnd.key_remaining_cap_vnd)})`
                      : "Unlimited key cap"}
                  </span>
                </div>

                <div className="flex flex-col gap-1 px-5 py-4">
                  <span className="text-caption text-fg-2">
                    Spent Today (VN)
                  </span>
                  <span
                    data-testid="sd-today-vnd"
                    className="text-2xl font-semibold tabular-nums text-fg-1"
                  >
                    {formatVnd(vnd.today_used_vnd)}
                  </span>
                  <span className="text-caption tabular-nums text-fg-3">
                    {period?.settled_requests ?? 0} settled reqs in range
                  </span>
                </div>

                <div className="flex flex-col gap-1 px-5 py-4">
                  <span className="text-caption text-fg-2">
                    Tokens &amp; Cache Hit
                  </span>
                  <span className="text-2xl font-semibold tabular-nums text-fg-1">
                    {formatCompactTokens(
                      period?.total_tokens ?? lifetime?.total_tokens ?? 0,
                    )}
                  </span>
                  <span className="text-caption tabular-nums text-fg-3">
                    Cache Hit{" "}
                    {(((period?.cache_hit_rate ?? 0) * 100)).toFixed(1)}% ·{" "}
                    {lifetime?.requests ?? 0} lifetime reqs
                  </span>
                </div>
              </div>
            ) : null}

            {/* USD Breakdown bar (matches Check API Key: Input / Output 5x / Cached) */}
            {!isVnd && usd && (
              <div className="flex flex-wrap items-center justify-between gap-4 border-t border-border bg-subtle/40 px-5 py-2.5 text-caption">
                <div className="flex flex-wrap items-center gap-4 tabular-nums">
                  <span>
                    <span className="text-fg-3">USD Input (Prompt): </span>
                    <strong className="text-fg-1">
                      {formatUsd(usd.input_usd)}
                    </strong>
                  </span>
                  <span>
                    <span className="text-fg-3">USD Output (5x): </span>
                    <strong className="text-fg-1">
                      {formatUsd(usd.output_usd)}
                    </strong>
                  </span>
                  <span>
                    <span className="text-fg-3">USD Cached: </span>
                    <strong className="text-fg-1">
                      {formatUsd(usd.cached_usd)}
                    </strong>
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <div className="h-1.5 w-28 overflow-hidden rounded-full bg-border">
                    <div
                      className="h-full rounded-full bg-emerald-500 transition-all"
                      style={{
                        width: `${Math.min(100, Math.max(0, usd.used_pct))}%`,
                      }}
                    />
                  </div>
                  <span className="tabular-nums text-fg-2">
                    {usd.used_pct.toFixed(2)}%
                  </span>
                </div>
              </div>
            )}

            {/* Chart section */}
            {chartData.length > 0 && (
              <div className="border-t border-border px-5 py-4">
                <div className="mb-3 flex items-center justify-between">
                  <span className="flex items-center gap-1.5 text-caption font-medium text-fg-2">
                    <Activity className="h-3.5 w-3.5" />
                    {days === 1
                      ? chartMetric === "cost"
                        ? `Billed Cost · hourly (${isVnd ? "VND" : "USD"})`
                        : "Tokens · hourly"
                      : chartMetric === "cost"
                        ? `Billed Cost · daily (${isVnd ? "VND" : "USD"})`
                        : "Tokens · daily"}
                  </span>
                  <div className="flex items-center gap-1 rounded-[6px] border border-border bg-subtle/50 p-0.5 text-caption">
                    <button
                      type="button"
                      onClick={() => setChartMetric("cost")}
                      className={cn(
                        "rounded-[4px] px-2 py-0.5 text-[11px] font-medium",
                        chartMetric === "cost"
                          ? "bg-surface text-fg-1 shadow-sm"
                          : "text-fg-2 hover:text-fg-1",
                      )}
                    >
                      Cost ({isVnd ? "VND" : "USD"})
                    </button>
                    <button
                      type="button"
                      onClick={() => setChartMetric("tokens")}
                      className={cn(
                        "rounded-[4px] px-2 py-0.5 text-[11px] font-medium",
                        chartMetric === "tokens"
                          ? "bg-surface text-fg-1 shadow-sm"
                          : "text-fg-2 hover:text-fg-1",
                      )}
                    >
                      Tokens
                    </button>
                  </div>
                </div>
                <div className="h-[180px] w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart
                      data={chartData}
                      margin={{ top: 4, right: 8, left: 0, bottom: 0 }}
                    >
                      <CartesianGrid
                        strokeDasharray="3 3"
                        vertical={false}
                        stroke="var(--border)"
                        opacity={0.5}
                      />
                      <XAxis
                        dataKey="label"
                        tick={{ fontSize: 11, fill: "var(--fg-3)" }}
                        axisLine={false}
                        tickLine={false}
                      />
                      <YAxis
                        tick={{ fontSize: 11, fill: "var(--fg-3)" }}
                        axisLine={false}
                        tickLine={false}
                        width={54}
                        tickFormatter={(val: number) =>
                          chartMetric === "tokens"
                            ? formatCompactTokens(val)
                            : isVnd
                              ? `${Math.round(val).toLocaleString("vi-VN")}`
                              : `$${val.toFixed(2)}`
                        }
                      />
                      <Tooltip
                        formatter={(val: unknown) => {
                          const num = Number(val ?? 0);
                          if (chartMetric === "tokens") {
                            return [formatCompactTokens(num), "Tokens"];
                          }
                          return [
                            isVnd ? formatVnd(num) : formatUsd(num, 4),
                            "Billed Cost",
                          ];
                        }}
                        contentStyle={{
                          borderRadius: 8,
                          border: "1px solid var(--border)",
                          background: "var(--surface)",
                          fontSize: 12,
                        }}
                      />
                      <Bar
                        dataKey={chartMetric}
                        fill="#0891b2"
                        radius={[3, 3, 0, 0]}
                        maxBarSize={28}
                      />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              </div>
            )}
          </section>

          {query.data?.fallbackSummaryOnly && (
            <div className="rounded-panel border border-amber-500/30 bg-amber-500/5 px-4 py-2.5 text-caption text-fg-2">
              Summary quota synced directly from ShopDonk. Per-request breakdown
              is available for native ShopDonk keys once gateway logs are
              recorded.
            </div>
          )}

          {/* Request Logs & Models Detail Table */}
          <section className="flex shrink-0 flex-col overflow-hidden rounded-panel border border-border bg-surface">
            <PageTabs<DetailTab>
              aria-label="ShopDonk usage details"
              className="h-11 pe-2 ps-4"
              value={detailTab}
              onValueChange={setDetailTab}
              idPrefix="sd-usage-tab"
              controls="sd-usage-tabpanel"
              items={[
                {
                  value: "logs",
                  label: (
                    <span className="inline-flex items-center gap-1.5">
                      Gateway Request Logs
                      <span className="rounded-[4px] bg-subtle px-1.5 text-caption font-medium tabular-nums text-fg-3">
                        {items.length}
                      </span>
                    </span>
                  ),
                },
                {
                  value: "models",
                  label: (
                    <span className="inline-flex items-center gap-1.5">
                      Models
                      <span className="rounded-[4px] bg-subtle px-1.5 text-caption font-medium tabular-nums text-fg-3">
                        {models.length}
                      </span>
                    </span>
                  ),
                },
              ]}
            />

            <div id="sd-usage-tabpanel" className="overflow-x-auto">
              {detailTab === "logs" ? (
                items.length === 0 ? (
                  <p className="py-10 text-center text-body text-fg-3">
                    No settled Gateway requests recorded in this range.
                  </p>
                ) : (
                  <table className="w-full border-collapse text-left text-caption">
                    <thead>
                      <tr className="border-b border-border bg-subtle/40 text-fg-2">
                        <th className="px-4 py-2.5 font-medium">Time</th>
                        <th className="px-4 py-2.5 font-medium">Model</th>
                        <th className="px-4 py-2.5 font-medium">Status</th>
                        <th className="px-4 py-2.5 text-right font-medium">
                          Billed Cost
                        </th>
                        <th className="px-4 py-2.5 text-right font-medium">
                          Input
                        </th>
                        <th className="px-4 py-2.5 text-right font-medium">
                          Output
                        </th>
                        <th className="px-4 py-2.5 text-right font-medium">
                          Cache Read
                        </th>
                        <th className="px-4 py-2.5 text-right font-medium">
                          Total Tokens
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {items.map((item, idx) => (
                        <tr
                          key={item.request_id || `${item.occurred_at}-${idx}`}
                          className="hover:bg-subtle/40"
                        >
                          <td className="whitespace-nowrap px-4 py-2.5 font-mono text-fg-2">
                            {formatLocalTime(item.occurred_at, days !== 1)}
                          </td>
                          <td className="px-4 py-2.5 font-mono text-fg-1">
                            {item.model}
                          </td>
                          <td className="px-4 py-2.5">
                            <span
                              className={cn(
                                "inline-block rounded-full border px-2 py-0.5 text-[11px] font-medium",
                                statusBadgeStyle(item.status),
                              )}
                            >
                              {item.status}
                            </span>
                          </td>
                          <td className="whitespace-nowrap px-4 py-2.5 text-right font-mono font-semibold tabular-nums text-fg-1">
                            {isVnd
                              ? formatVnd(item.charged_vnd ?? 0)
                              : formatUsdLog(item.charged_usd)}
                          </td>
                          <td className="whitespace-nowrap px-4 py-2.5 text-right tabular-nums text-fg-2">
                            {formatCompactTokens(item.input_tokens ?? 0)}
                          </td>
                          <td className="whitespace-nowrap px-4 py-2.5 text-right tabular-nums text-fg-2">
                            {formatCompactTokens(item.output_tokens ?? 0)}
                          </td>
                          <td className="whitespace-nowrap px-4 py-2.5 text-right tabular-nums text-fg-2">
                            {formatCompactTokens(item.cache_read_tokens ?? 0)}
                          </td>
                          <td className="whitespace-nowrap px-4 py-2.5 text-right tabular-nums text-fg-1">
                            {formatCompactTokens(item.total_tokens ?? 0)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )
              ) : models.length === 0 ? (
                <p className="py-10 text-center text-body text-fg-3">
                  No model breakdown available yet.
                </p>
              ) : (
                <table className="w-full border-collapse text-left text-caption">
                  <thead>
                    <tr className="border-b border-border bg-subtle/40 text-fg-2">
                      <th className="px-4 py-2.5 font-medium">Model</th>
                      <th className="px-4 py-2.5 text-right font-medium">
                        Requests
                      </th>
                      <th className="px-4 py-2.5 text-right font-medium">
                        Input
                      </th>
                      <th className="px-4 py-2.5 text-right font-medium">
                        Output
                      </th>
                      <th className="px-4 py-2.5 text-right font-medium">
                        Cache Read
                      </th>
                      <th className="px-4 py-2.5 text-right font-medium">
                        Total Tokens
                      </th>
                      <th className="px-4 py-2.5 text-right font-medium">
                        Billed Cost
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {models.map((row) => (
                      <tr key={row.model} className="hover:bg-subtle/40">
                        <td className="px-4 py-2.5 font-mono text-fg-1">
                          {row.model}
                        </td>
                        <td className="px-4 py-2.5 text-right tabular-nums text-fg-2">
                          {row.requests.toLocaleString("en-US")}
                        </td>
                        <td className="px-4 py-2.5 text-right tabular-nums text-fg-2">
                          {formatCompactTokens(row.input_tokens ?? 0)}
                        </td>
                        <td className="px-4 py-2.5 text-right tabular-nums text-fg-2">
                          {formatCompactTokens(row.output_tokens ?? 0)}
                        </td>
                        <td className="px-4 py-2.5 text-right tabular-nums text-fg-2">
                          {formatCompactTokens(row.cache_read_tokens ?? 0)}
                        </td>
                        <td className="px-4 py-2.5 text-right tabular-nums text-fg-1">
                          {formatCompactTokens(row.total_tokens ?? 0)}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono font-semibold tabular-nums text-fg-1">
                          {typeof row.cost === "number"
                            ? isVnd
                              ? formatVnd(row.cost)
                              : formatUsd(row.cost, 4)
                            : "—"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </section>
        </>
      ) : null}
    </div>
  );
}
