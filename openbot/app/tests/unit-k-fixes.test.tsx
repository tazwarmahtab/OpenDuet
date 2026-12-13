import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { cleanup, render } from "@testing-library/react";
import {
  LoadingState,
  safeErrorMessage,
} from "@/components/shell/route-states";
import { waitingOnYou } from "@/lib/approvals";
import { activeGroups } from "@/lib/tasks/groups";
import { cacheHeadersFor } from "../serve";

beforeAll(() => GlobalRegistrator.register({ url: "http://localhost:3010" }));
afterEach(cleanup);
afterAll(() => GlobalRegistrator.unregister());

test("loading state is announced, not blank", () => {
  const view = render(<LoadingState label="Loading tasks" rows={2} />);
  const status = view.getByRole("status", { name: "Loading tasks" });
  expect(status.getAttribute("aria-busy")).toBe("true");
  expect(view.getByText("Loading tasks…")).toBeTruthy();
});

test("raw engine errors never reach the person", () => {
  expect(
    safeErrorMessage(
      new TypeError("Cannot read properties of undefined (reading 'id')"),
      "Couldn't start. Try again.",
    ),
  ).toBe("Couldn't start. Try again.");
  expect(safeErrorMessage(new Error("No company sign-in is set up."), "x")).toBe(
    "No company sign-in is set up.",
  );
  expect(safeErrorMessage(undefined, "Fallback.")).toBe("Fallback.");
});

test("malformed approval inbox degrades to empty", () => {
  const bad = { requests: "nope", questions: null } as never;
  expect(waitingOnYou(bad)).toEqual({ requests: [], questions: [], count: 0 });
  const partial = {
    requests: [{ status: "pending" }, null],
    questions: [],
  } as never;
  expect(waitingOnYou(partial).count).toBe(0);
});

test("task-attached approval is carried on the task item for in-place deciding", () => {
  const request = {
    id: "r1",
    status: "pending",
    createdAt: "2026-12-13T00:00:00Z",
    action: {
      botId: "openduet",
      toolRef: "gmail.send",
      effect: "send",
      scope: "email",
      threadId: "t1",
      args: {},
      target: {},
    },
  } as never;
  const task = {
    id: "task1",
    title: "Send the email",
    status: "working",
    threadId: "t1",
    channelId: "c1",
    updatedAt: "2026-12-13T00:00:00Z",
    origin: "asked",
  } as never;
  const groups = activeGroups({
    tasks: [task],
    conversation: () => undefined,
    requests: [request],
    questions: [],
    working: [],
    handled: [],
    now: Date.parse("2026-12-13T01:00:00Z"),
    order: "newest" as never,
    query: "",
  });
  const item = groups.flatMap((group) => group.items)[0];
  expect(item?.kind).toBe("task");
  if (item?.kind === "task") expect(item.request?.id).toBe("r1");
});

test("PWA entry files revalidate", () => {
  expect(cacheHeadersFor("/sw.js")["cache-control"]).toBe("no-cache");
  expect(cacheHeadersFor("/sw.js")["service-worker-allowed"]).toBe("/");
  expect(cacheHeadersFor("/manifest.webmanifest")["cache-control"]).toBe(
    "no-cache",
  );
  expect(cacheHeadersFor("/assets/app.js")).toEqual({});
});
