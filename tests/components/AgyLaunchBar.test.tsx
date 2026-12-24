import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { toast } from "sonner";
import { AgyLaunchBar } from "@/components/providers/mode/AgyLaunchBar";
import { server } from "../msw/server";
import { createTestQueryClient } from "../utils/testQueryClient";

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  },
}));

const TAURI_ENDPOINT = "http://tauri.local";

function renderLaunchBar() {
  const queryClient = createTestQueryClient();
  return render(
    <QueryClientProvider client={queryClient}>
      <AgyLaunchBar />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
});

describe("AgyLaunchBar", () => {
  it("enables detected surfaces and invokes agy_open_surface", async () => {
    const user = userEvent.setup();
    const launched: string[] = [];
    server.use(
      http.post(`${TAURI_ENDPOINT}/get_agy_launch_targets`, () =>
        HttpResponse.json({
          desktop: true,
          ide: true,
          vscode: false,
          cli: true,
        }),
      ),
      http.post(`${TAURI_ENDPOINT}/agy_open_surface`, async ({ request }) => {
        const body = (await request.json()) as { surface: string };
        launched.push(body.surface);
        return HttpResponse.json(null);
      }),
    );

    renderLaunchBar();

    const desktopBtn = await screen.findByRole("button", {
      name: "mode.agyLaunch.desktop",
    });
    const ideBtn = screen.getByRole("button", { name: "mode.agyLaunch.ide" });
    const vscodeBtn = screen.getByRole("button", {
      name: "mode.agyLaunch.vscode",
    });
    const cliBtn = screen.getByRole("button", { name: "mode.agyLaunch.cli" });

    await waitFor(() => expect(desktopBtn).toBeEnabled());
    expect(ideBtn).toBeEnabled();
    expect(vscodeBtn).toBeDisabled();
    expect(cliBtn).toBeEnabled();

    await user.click(desktopBtn);
    await user.click(ideBtn);
    await user.click(cliBtn);

    expect(launched).toEqual(["desktop", "ide", "cli"]);
    expect(toast.success).toHaveBeenCalledTimes(3);
  });

  it("shows an error toast when launching a surface fails", async () => {
    const user = userEvent.setup();
    server.use(
      http.post(`${TAURI_ENDPOINT}/get_agy_launch_targets`, () =>
        HttpResponse.json({
          desktop: true,
          ide: false,
          vscode: false,
          cli: false,
        }),
      ),
      http.post(`${TAURI_ENDPOINT}/agy_open_surface`, () =>
        HttpResponse.json("launch boom", { status: 500 }),
      ),
    );

    renderLaunchBar();

    const desktopBtn = await screen.findByRole("button", {
      name: "mode.agyLaunch.desktop",
    });
    await waitFor(() => expect(desktopBtn).toBeEnabled());
    await user.click(desktopBtn);

    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
  });
});
