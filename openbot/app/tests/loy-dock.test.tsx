import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, render, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LoyDock } from "@/components/shell/loy-dock";
import { agentKeys } from "@/lib/agents/queries";
import { authKeys } from "@/lib/auth/queries";
import { deploymentKeys } from "@/lib/deployment/queries";
import { duetChannelKeys } from "@/lib/duet-channels/queries";
import { settleReactWork } from "./settle-react-work";

/**
 * The Loy glass dock (unit J): one navigation surface. The avatar expands the
 * panel, search finds real channels/tasks/bots/destinations, collapse leaves
 * the avatar only and is remembered, Escape closes and returns focus, and
 * Voice is honestly disabled where the deployment has no voice.
 */

beforeAll(() => GlobalRegistrator.register({ url: "http://localhost:3010" }));
afterEach(cleanup);
afterEach(() => window.localStorage.clear());
afterAll(async () => {
  await settleReactWork();
  GlobalRegistrator.unregister();
});

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

function draw(
  voice = false,
  seed: { approvals?: unknown; tasks?: unknown[] } = {},
) {
  global.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/approvals")
      return Response.json(seed.approvals ?? { requests: [], questions: [] });
    if (url === "/api/openduet/tasks")
      return Response.json({ tasks: seed.tasks ?? [] });
    if (url.startsWith("/api/bots/attention"))
      return Response.json({ bots: [] });
    return Response.json({});
  }) as unknown as typeof fetch;
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(authKeys.currentUser(), {
    id: "u",
    email: "maya@example.com",
    name: "Maya",
    role: "admin",
    onboarding: null,
  });
  client.setQueryData(deploymentKeys.capabilities(), {
    generativeUi: true,
    selfHostBanner: false,
    localEvaluation: true,
    voice,
  });
  client.setQueryData(agentKeys.list(), [
    {
      id: "openduet",
      name: "Loy",
      title: "Your Bot",
      roleDescription: "",
      avatarSeed: "openduet",
      visibility: "private",
      endpoint: null,
      builtIn: true,
      hasAuth: false,
      hasCallbackToken: false,
      hidden: false,
      pinned: true,
      systemOwned: true,
      canManage: true,
      mine: true,
    },
  ]);
  client.setQueryData(duetChannelKeys.list("openduet"), {
    everythingId: "c-everything",
    channels: [
      {
        id: "c-solar",
        name: "Solar leads",
        purpose: "BFIDC pipeline",
        icon: "sprout",
        colour: "amber",
        dressed: true,
        archivedAt: null,
        agentIds: ["openduet"],
        threadId: "t-solar",
        summary: null,
        lastMessage: null,
        lastMessageAt: "2026-12-13T00:00:00Z",
        createdAt: "2026-12-02T00:00:00Z",
      },
    ],
  });
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => <LoyDock onNewChannel={() => {}} />,
    }),
    history: createMemoryHistory({ initialEntries: ["/tasks"] }),
  });
  return render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
}

test("the avatar expands the panel with every destination, Escape closes it and returns focus", async () => {
  const user = userEvent.setup({ document });
  const view = draw();
  const avatar = await view.findByRole("button", { name: /navigation/ });
  expect(avatar.getAttribute("aria-expanded")).toBe("false");
  expect(avatar.getAttribute("data-presence")).toBe("idle");
  await user.click(avatar);
  expect(avatar.getAttribute("aria-expanded")).toBe("true");
  const panel = await view.findByRole("dialog", { name: /navigation/ });
  for (const label of ["Chat", "Tasks", "Make", "Approvals"]) {
    expect(within(panel).getByRole("button", { name: label })).toBeTruthy();
  }
  expect(within(panel).getByRole("link", { name: /Solar leads/ })).toBeTruthy();
  expect(within(panel).getByRole("button", { name: "Manage" })).toBeTruthy();
  expect(within(panel).getByRole("link", { name: "Settings" })).toBeTruthy();
  await user.keyboard("{Escape}");
  expect(view.queryByRole("dialog", { name: /navigation/ })).toBeNull();
  expect(document.activeElement).toBe(avatar);
});

test("search finds the channel and destinations, and labels an empty result", async () => {
  const user = userEvent.setup({ document });
  const view = draw();
  await user.click(await view.findByRole("button", { name: "Search" }));
  const field = await view.findByRole("searchbox", {
    name: /Search channels/,
  });
  await user.type(field, "solar");
  const results = await view.findByRole("list", { name: "Search results" });
  expect(
    within(results).getByRole("button", { name: /Solar leads/ }),
  ).toBeTruthy();
  await user.clear(field);
  await user.type(field, "zzzqqq");
  expect(await view.findByText(/No matches for/)).toBeTruthy();
});

test("collapse leaves the avatar only, is remembered, and tapping it restores the bar", async () => {
  const user = userEvent.setup({ document });
  const view = draw();
  await user.click(await view.findByRole("button", { name: /navigation/ }));
  await user.click(
    await view.findByRole("button", { name: "Collapse to avatar only" }),
  );
  expect(view.queryByRole("navigation", { name: "Main" })).toBeNull();
  expect(window.localStorage.getItem("loy.dock.form")).toBe("avatar");
  const avatar = view.getByRole("button", { name: /Show .* navigation/ });
  await user.click(avatar);
  expect(await view.findByRole("navigation", { name: "Main" })).toBeTruthy();
  expect(window.localStorage.getItem("loy.dock.form")).toBe("bar");
});

test("voice is disabled with its reason where the deployment has none, enabled where it has", async () => {
  const off = draw(false);
  const disabled = await off.findByRole("button", {
    name: "Voice, not available on this deployment",
  });
  expect((disabled as HTMLButtonElement).disabled).toBe(true);
  cleanup();
  const on = draw(true);
  const enabled = await on.findByRole("button", { name: "Voice" });
  expect((enabled as HTMLButtonElement).disabled).toBe(false);
});

test("PWA install and update events surface wired buttons in the dock", async () => {
  const user = userEvent.setup({ document });
  const view = draw();
  await view.findByRole("navigation", { name: "Main" });
  let installed = false;
  let updated = false;
  (window as unknown as { loyInstall: () => Promise<string> }).loyInstall =
    async () => {
      installed = true;
      return "accepted";
    };
  (window as unknown as { loyApplyUpdate: () => void }).loyApplyUpdate = () => {
    updated = true;
  };
  window.dispatchEvent(new CustomEvent("loy:install-available"));
  await user.click(await view.findByRole("button", { name: "Install" }));
  expect(installed).toBe(true);
  window.dispatchEvent(new CustomEvent("loy:update-available"));
  await user.click(await view.findByRole("button", { name: "Update" }));
  expect(updated).toBe(true);
});

test("Tasks badge means the same in the bar and the panel, Approvals stays approvals-only", async () => {
  const user = userEvent.setup({ document });
  // One task waiting on the person plus one loose pending approval:
  // needs-input (Tasks) = 2, approvals-only (Approvals/avatar) = 1.
  // The panel previously showed the approvals-only count on Tasks too.
  const view = draw(false, {
    approvals: {
      requests: [
        {
          id: "appr-1",
          status: "pending",
          createdAt: "2026-12-13T00:00:00Z",
          action: {
            botId: "openduet",
            toolRef: "gmail/GMAIL_SEND_EMAIL",
            effect: "write",
            scope: "lead@example.com",
            threadId: "t-other",
            args: {},
            target: {},
          },
        },
      ],
      questions: [],
    },
    tasks: [
      {
        id: "task-1",
        botId: "openduet",
        channelId: "c-solar",
        threadId: "t-task-1",
        title: "Draft BFIDC proposal",
        why: "Waiting on survey date",
        origin: "asked",
        suggestionId: null,
        sourceApp: null,
        sourceLink: null,
        status: "needs_input",
        failure: null,
        failedAt: null,
        resolvedAt: null,
        createdAt: "2026-12-12T00:00:00Z",
        updatedAt: "2026-12-13T00:00:00Z",
      },
    ],
  });
  const bar = await view.findByRole("navigation", { name: "Main" });
  const barTasks = await within(bar).findByRole("link", {
    name: "Tasks, 2 waiting",
  });
  expect(barTasks.querySelector("[data-dock-badge]")?.textContent).toBe("2");
  expect(
    view.container.querySelector("[data-dock-approval-badge]")?.textContent,
  ).toBe("1");
  await user.click(await view.findByRole("button", { name: /navigation/ }));
  const panel = await view.findByRole("dialog", { name: /navigation/ });
  const panelTasks = within(panel).getByRole("button", {
    name: "Tasks, 2 waiting",
  });
  expect(
    panelTasks.querySelector('[data-dock-panel-badge="g-tasks"]')?.textContent,
  ).toBe("2");
  const panelApprovals = within(panel).getByRole("button", {
    name: "Approvals, 1 waiting",
  });
  expect(
    panelApprovals.querySelector('[data-dock-panel-badge="g-approvals"]')
      ?.textContent,
  ).toBe("1");
});
