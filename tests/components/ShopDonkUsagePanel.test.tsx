import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ShopDonkUsagePanel } from "@/components/usage/ShopDonkUsagePanel";
import type { ShopDonkKeyDescriptor, ShopDonkSyncedUsageResponse } from "@/types/usage";

const mockGetShopDonkSyncedUsage = vi.fn();
const mockOpenExternal = vi.fn(async (_url?: string) => {});

vi.mock("@/lib/api/usage", () => ({
  usageApi: {
    getShopDonkSyncedUsage: (...args: unknown[]) =>
      mockGetShopDonkSyncedUsage(...args),
  },
}));

vi.mock("@/lib/api/settings", () => ({
  settingsApi: {
    openExternal: (url: string) => mockOpenExternal(url),
  },
}));

function renderWithQuery(ui: React.ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>{ui}</QueryClientProvider>,
  );
}

const KEYS: ShopDonkKeyDescriptor[] = [
  {
    keyId: "key_usd_1",
    keyMasked: "sd_ai_...1913",
    providerNames: ["ShopDonk API"],
    apps: ["agy", "claude"],
    isActive: true,
  },
  {
    keyId: "key_vnd_2",
    keyMasked: "sd_ai_...8888",
    providerNames: ["ShopDonk Wallet"],
    apps: ["codex"],
    isActive: false,
  },
];

describe("ShopDonkUsagePanel", () => {
  beforeEach(() => {
    mockGetShopDonkSyncedUsage.mockReset();
    mockOpenExternal.mockClear();
  });

  it("renders authoritative USD Credit quota matching shopdonk.com/doc and gateway request logs", async () => {
    const resp: ShopDonkSyncedUsageResponse = {
      hasKeys: true,
      keys: KEYS,
      selectedKeyId: "key_usd_1",
      syncedAt: "2026-12-25T07:30:00Z",
      source: "shopdonk_gateway",
      fallbackSummaryOnly: false,
      error: null,
      data: {
        ok: true,
        source: "shopdonk_gateway",
        billing_mode: "startup_usd",
        currency: "USD",
        status: "ACTIVE",
        key_masked: "sd_ai_...1913",
        plan_name: "API Gemini $200 Credit USD (+KM $40)",
        days: 1,
        local_delivery: {
          verified: true,
          plan_name: "API Gemini $200 Credit USD (+KM $40)",
          order_code: "71136201519134",
        },
        usd_quota: {
          base_usd: 200.0,
          promo_usd: 40.0,
          total_usd: 240.0,
          used_usd: 111.75,
          today_used_usd: 24.0,
          remaining_usd: 128.25,
          used_pct: 46.56,
          input_usd: 38.92,
          output_usd: 11.99,
          cached_usd: 60.84,
        },
        period_summary: {
          days: 1,
          currency: "USD",
          requests: 2,
          settled_requests: 2,
          failures: 0,
          input_tokens: 15000,
          output_tokens: 1500,
          cache_read_tokens: 550000,
          cache_write_tokens: 0,
          total_tokens: 566500,
          cache_hit_rate: 0.9735,
          total_cost: 24.0,
        },
        hourly: [
          {
            hour: "14:00",
            requests: 2,
            input_tokens: 15000,
            output_tokens: 1500,
            cache_read_tokens: 550000,
            cache_write_tokens: 0,
            total_tokens: 566500,
            cost: 24.0,
          },
        ],
        daily: [],
        by_model: [
          {
            model: "gemini-4-hydrogen",
            requests: 2,
            settled_requests: 2,
            input_tokens: 15000,
            output_tokens: 1500,
            cache_read_tokens: 550000,
            cache_write_tokens: 0,
            total_tokens: 566500,
            cost: 24.0,
          },
        ],
        items: [
          {
            currency: "USD",
            request_id: "rq_1",
            model: "gemini-4-hydrogen",
            status: "SETTLED",
            occurred_at: "2026-12-25T07:08:15Z",
            charged_usd: "15.0000",
            input_tokens: 10000,
            output_tokens: 1000,
            cache_read_tokens: 370000,
            total_tokens: 381000,
          },
        ],
      },
    };
    mockGetShopDonkSyncedUsage.mockResolvedValue(resp);

    renderWithQuery(<ShopDonkUsagePanel keys={KEYS} refreshIntervalMs={0} />);

    await waitFor(() =>
      expect(screen.getByTestId("sd-remaining-usd")).toHaveTextContent(
        "$128.25",
      ),
    );
    expect(screen.getByTestId("sd-used-usd")).toHaveTextContent("$111.75");
    expect(screen.getByTestId("sd-period-cost")).toHaveTextContent("$24.00");
    expect(screen.getByText("#71136201519134")).toBeInTheDocument();
    expect(screen.getByText("$38.92")).toBeInTheDocument();
    expect(screen.getByText("$11.99")).toBeInTheDocument();
    expect(screen.getByText("$60.84")).toBeInTheDocument();
    expect(screen.getByText("$15.0000")).toBeInTheDocument();

    // Switch to Models tab
    await userEvent.click(screen.getByRole("tab", { name: /Models/i }));
    expect(screen.getByText("$24.0000")).toBeInTheDocument();
  });

  it("renders Shop Wallet VND balance & key spend accurately", async () => {
    const resp: ShopDonkSyncedUsageResponse = {
      hasKeys: true,
      keys: [KEYS[1]],
      selectedKeyId: "key_vnd_2",
      syncedAt: "2026-12-25T07:30:00Z",
      source: "shopdonk_gateway",
      fallbackSummaryOnly: false,
      error: null,
      data: {
        ok: true,
        source: "shopdonk_gateway",
        billing_mode: "shop_wallet_vnd",
        currency: "VND",
        status: "ACTIVE",
        key_masked: "sd_ai_...8888",
        plan_name: "Key AI API (Ví ShopDonk)",
        days: 1,
        vnd_quota: {
          currency: "VND",
          wallet_available_vnd: 94024,
          key_cap_vnd: 200000,
          key_used_vnd: 50000,
          key_remaining_cap_vnd: 150000,
          today_used_vnd: 12000,
          used_pct: 25.0,
        },
        period_summary: {
          days: 1,
          currency: "VND",
          requests: 1,
          settled_requests: 1,
          failures: 0,
          input_tokens: 1000,
          output_tokens: 500,
          cache_read_tokens: 4000,
          cache_write_tokens: 0,
          total_tokens: 5500,
          cache_hit_rate: 0.8,
          total_cost: 12000,
        },
        items: [
          {
            currency: "VND",
            request_id: "rq_vnd_1",
            model: "claude-sonnet-5",
            status: "SETTLED",
            occurred_at: "2026-12-25T07:00:00Z",
            charged_vnd: 12000,
            input_tokens: 1000,
            output_tokens: 500,
            cache_read_tokens: 4000,
            total_tokens: 5500,
          },
        ],
      },
    };
    mockGetShopDonkSyncedUsage.mockResolvedValue(resp);

    renderWithQuery(
      <ShopDonkUsagePanel keys={[KEYS[1]]} refreshIntervalMs={0} />,
    );

    await waitFor(() =>
      expect(screen.getByTestId("sd-wallet-vnd")).toHaveTextContent("94.024"),
    );
    expect(screen.getByTestId("sd-key-used-vnd")).toHaveTextContent("50.000");
    expect(screen.getByTestId("sd-today-vnd")).toHaveTextContent("12.000");
  });
});
