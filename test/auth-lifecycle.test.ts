import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import codexUsage from "../index.ts";

const model = {
  id: "gpt-5.3-codex",
  name: "GPT-5.3-Codex",
  provider: "openai-codex",
};

type Auth = {
  ok: true;
  apiKey: string | undefined;
  headers: Record<string, string | null> | undefined;
};

function createHarness(auth: Auth) {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
  const statuses: (string | undefined)[] = [];
  let stale = false;
  let staleStatus = false;
  const ctx = {
    get model() {
      if (stale) throw new Error("extension ctx is stale");
      return model;
    },
    modelRegistry: {
      getApiKeyAndHeaders: async () => auth,
      getAvailable: () => [model],
      getAll: () => [model],
    },
    ui: {
      setStatus: (_key: string, value: string | undefined) => {
        if (staleStatus) throw new Error("extension ctx is stale");
        statuses.push(value);
      },
      theme: {
        fg: (_name: string, value: string) => value,
        bg: (_name: string, value: string) => value,
      },
    },
  };
  codexUsage({
    on: (name: string, handler: (event: unknown, ctx: unknown) => void) => {
      handlers.set(name, handler);
    },
  } as never);
  return {
    statuses,
    emit: (name: string) => {
      const handler = handlers.get(name);
      assert.ok(handler, `missing ${name} handler`);
      handler({}, ctx);
    },
    invalidateModel: () => { stale = true; },
    invalidateStatus: () => { staleStatus = true; },
  };
}

function usageResponse(): Response {
  return new Response(JSON.stringify({
    rate_limit: {
      primary_window: { used_percent: 25 },
      secondary_window: { used_percent: 50, reset_after_seconds: 5 },
    },
  }), { status: 200 });
}

const authCases: { name: string; auth: Auth; expected: Record<string, string> }[] = [
  {
    name: "drops nullable headers before Authorization and User-Agent fallback",
    auth: {
      ok: true,
      apiKey: "mock-api-key",
      headers: { Authorization: null, "User-Agent": null, "X-Null": null },
    },
    expected: { Authorization: "Bearer mock-api-key", "User-Agent": "pi-codex-usage" },
  },
  {
    name: "preserves resolved account, authorization, and user-agent headers",
    auth: {
      ok: true,
      apiKey: "unused-api-key",
      headers: {
        authorization: "Bearer resolved-token",
        "chatgpt-account-id": "mock-account",
        "user-agent": "resolved-agent",
        "X-Null": null,
        "X-Empty": "",
      },
    },
    expected: {
      authorization: "Bearer resolved-token",
      "chatgpt-account-id": "mock-account",
      "user-agent": "resolved-agent",
      "X-Empty": "",
    },
  },
  {
    name: "falls back to the API key when resolved headers are absent",
    auth: { ok: true, apiKey: "mock-api-key", headers: undefined },
    expected: { Authorization: "Bearer mock-api-key", "User-Agent": "pi-codex-usage" },
  },
];

for (const { name, auth, expected } of authCases) {
  test(name, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
    const fetchMock = t.mock.method(globalThis, "fetch", async () => usageResponse());
    const originalHeaders = structuredClone(auth.headers);
    const harness = createHarness(auth);
    try {
      harness.emit("session_start");
      await setImmediate();
      assert.equal(fetchMock.mock.callCount(), 1);
      const [url, init] = fetchMock.mock.calls[0].arguments;
      assert.equal(url, "https://chatgpt.com/backend-api/wham/usage");
      assert.deepEqual(init?.headers, expected);
      assert.equal(harness.statuses.at(-1), "codex █████▀▀▘⠀⠀ 5s");
      assert.deepEqual(auth.headers, originalHeaders);
    } finally {
      harness.emit("session_shutdown");
    }
  });
}

test("shutdown prevents a deferred query from redrawing or scheduling refresh", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  let resolvePending!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => { resolvePending = resolve; });
  const fetchMock = t.mock.method(globalThis, "fetch", () => pending);
  const harness = createHarness({ ok: true, apiKey: "mock-api-key", headers: undefined });
  harness.emit("session_start");
  await setImmediate();
  assert.equal(fetchMock.mock.callCount(), 1);
  harness.emit("session_shutdown");
  const shutdownStatuses = [...harness.statuses];
  harness.invalidateModel();
  resolvePending(usageResponse());
  await setImmediate();
  t.mock.timers.tick(60_000);
  await setImmediate();
  assert.deepEqual(harness.statuses, shutdownStatuses);
  assert.equal(harness.statuses.at(-1), undefined);
  assert.equal(fetchMock.mock.callCount(), 1);
});

test("stale model context stops countdown and refresh timers", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const fetchMock = t.mock.method(globalThis, "fetch", async () => usageResponse());
  const harness = createHarness({ ok: true, apiKey: "mock-api-key", headers: undefined });
  try {
    harness.emit("session_start");
    await setImmediate();
    const renderedStatuses = [...harness.statuses];
    harness.invalidateModel();
    t.mock.timers.tick(60_000);
    await setImmediate();
    assert.deepEqual(harness.statuses, renderedStatuses);
    assert.equal(fetchMock.mock.callCount(), 1);
  } finally {
    harness.emit("session_shutdown");
  }
});

test("stale status context is ignored by countdown and shutdown", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  t.mock.method(globalThis, "fetch", async () => usageResponse());
  const harness = createHarness({ ok: true, apiKey: "mock-api-key", headers: undefined });
  harness.emit("session_start");
  await setImmediate();
  const renderedStatuses = [...harness.statuses];
  harness.invalidateStatus();
  t.mock.timers.tick(1_001);
  assert.deepEqual(harness.statuses, renderedStatuses);
  assert.doesNotThrow(() => harness.emit("session_shutdown"));
});
