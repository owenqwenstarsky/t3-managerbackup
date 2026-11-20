import { afterEach, describe, expect, it, vi } from "vitest";
import { startSignIn, submitCallback } from "../server/accounts.js";
import { proxy } from "../server/proxy.js";
import { isCoolingDown, resetCredits } from "../server/shared/limits.js";
import type { AccountLimits } from "../server/shared/types.js";
import { copyText } from "../web/src/lib/clipboard.js";
import { buildHash, splitHash } from "../web/src/lib/hooks.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("proxy cooldown reset", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("resets each account by auth_index and reports failures", async () => {
    const calls: { url: string; method: string; body?: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: URL | string, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, method: init?.method ?? "GET", body: init?.body as string | undefined });
        if (url.includes("/credentials")) {
          return jsonResponse({
            files: [
              { id: "a.json", name: "a.json", auth_index: "idx-a", provider: "codex", email: "a@example.com" },
              { id: "b.json", name: "b.json", auth_index: "idx-b", provider: "claude" },
              { id: "c.json", name: "c.json", provider: "claude" },
            ],
          });
        }
        const body = JSON.parse((init?.body as string) ?? "{}");
        if (body.auth_index === "idx-b") return jsonResponse({ error: "auth not found" }, 404);
        return jsonResponse({ status: "ok" });
      }),
    );
    const res = await proxy.resetAllCooldowns();
    const resets = calls.filter((c) => c.url.endsWith("/routing/cooldown/reset"));
    expect(resets.map((c) => JSON.parse(c.body!))).toEqual([{ auth_index: "idx-a" }, { auth_index: "idx-b" }]);
    expect(resets.every((c) => c.method === "POST")).toBe(true);
    expect(res).toEqual({ reset: 1, failed: [{ name: "b.json", error: "auth not found" }] });
  });

  it("maps auth_index onto accounts", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ files: [{ id: "a", name: "a", auth_index: "7" }, { id: "b", name: "b" }] })));
    const accounts = await proxy.accounts();
    expect(accounts.map((a) => a.authIndex)).toEqual(["7", undefined]);
  });

  it("redeems a banked reset through the t3 route", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ auth_id: "a.json", provider: "codex", source: "live", limit_reached: false, windows: [] }));
    vi.stubGlobal("fetch", fetchMock);
    await proxy.consumeResetCredit("codex a@x.json");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [URL, RequestInit];
    expect(String(url)).toContain("/t3/v1/limits/codex%20a%40x.json/reset-credit");
    expect(init.method).toBe("POST");
  });
});

describe("Google Antigravity sign-in", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("uses the redirect flow and replays the pasted localhost:51121 address", async () => {
    const calls: { url: string; method: string; body?: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: URL | string, init?: RequestInit) => {
        calls.push({ url: String(input), method: init?.method ?? "GET", body: init?.body as string | undefined });
        if (String(input).includes("/oauth/auth-url")) return jsonResponse({ status: "ok", url: "https://accounts.google.com/o/oauth2/v2/auth?x=1", state: "ag-state" });
        return jsonResponse({ status: "ok" });
      }),
    );
    // A device request still uses the redirect flow: only ChatGPT has device codes.
    const start = await startSignIn("antigravity", "device");
    expect(start).toEqual({ provider: "antigravity", mode: "redirect", url: "https://accounts.google.com/o/oauth2/v2/auth?x=1", state: "ag-state" });
    const authUrl = new URL(calls[0].url);
    expect(authUrl.pathname).toBe("/v8/management/oauth/auth-url");
    expect(authUrl.searchParams.get("provider")).toBe("antigravity");

    const pasted = "http://localhost:51121/oauth-callback?state=ag-state&code=4%2F0abc&scope=email";
    await submitCallback("ag-state", pasted);
    const cb = calls.find((c) => c.url.endsWith("/v8/management/oauth/callback"))!;
    expect(cb.method).toBe("POST");
    expect(JSON.parse(cb.body!)).toEqual({ state: "ag-state", redirect_url: pasted });
  });
});

describe("resetCredits", () => {
  const base: AccountLimits = { auth_id: "a", provider: "codex", source: "live", limit_reached: false, windows: [] };
  const now = Date.parse("2026-11-08T12:00:00Z");

  it("is undefined when the provider reports nothing", () => {
    expect(resetCredits(base, now)).toBeUndefined();
    expect(resetCredits(undefined, now)).toBeUndefined();
  });

  it("returns the count and the soonest future expiry", () => {
    const l = {
      ...base,
      reset_credits: {
        available: 2,
        credits: [{ expires_at: "2026-11-20T00:00:00Z" }, { expires_at: "2026-11-01T00:00:00Z" }, { expires_at: "2026-11-10T00:00:00Z" }, {}],
      },
    };
    expect(resetCredits(l, now)).toEqual({ available: 2, nextExpiry: Date.parse("2026-11-10T00:00:00Z") });
  });
});

describe("isCoolingDown", () => {
  const now = Date.parse("2026-11-08T12:00:00Z");
  it.each([
    [{ unavailable: true }, true],
    [{ quotaBlocked: true }, true],
    [{ nextRetryAfter: "2026-11-08T12:05:00Z" }, true],
    [{ nextRetryAfter: "2026-11-08T11:55:00Z" }, false],
    [{}, false],
  ])("%j → %s", (a, want) => expect(isCoolingDown(a, now)).toBe(want));
});

describe("copyText", () => {
  function fakeDoc(execResult: boolean | "throw") {
    const appended: { value: string; removed: boolean }[] = [];
    const doc = {
      activeElement: null,
      body: {
        appendChild: (el: { value: string; removed: boolean }) => appended.push(el),
      },
      createElement: () => {
        const el = {
          value: "",
          removed: false,
          style: {},
          setAttribute: () => undefined,
          focus: () => undefined,
          select: () => undefined,
          setSelectionRange: () => undefined,
          remove: () => {
            el.removed = true;
          },
        };
        return el;
      },
      execCommand: vi.fn(() => {
        if (execResult === "throw") throw new Error("nope");
        return execResult;
      }),
    };
    return { doc: doc as unknown as Document, appended, execCommand: doc.execCommand };
  }

  it("uses the Clipboard API in a secure context", async () => {
    const writeText = vi.fn(async () => undefined);
    const { doc, execCommand } = fakeDoc(true);
    const ok = await copyText("hi", { nav: { clipboard: { writeText } } as unknown as Navigator, doc, secure: true });
    expect(ok).toBe(true);
    expect(writeText).toHaveBeenCalledWith("hi");
    expect(execCommand).not.toHaveBeenCalled();
  });

  it("falls back to execCommand over plain HTTP, where navigator.clipboard is missing", async () => {
    const { doc, appended, execCommand } = fakeDoc(true);
    const ok = await copyText("tskey-123", { nav: {} as Navigator, doc, secure: false });
    expect(ok).toBe(true);
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(appended[0].value).toBe("tskey-123");
    expect(appended[0].removed).toBe(true);
  });

  it("falls back when the Clipboard API rejects, and reports failure honestly", async () => {
    const writeText = vi.fn(async () => {
      throw new Error("denied");
    });
    const { doc } = fakeDoc("throw");
    expect(await copyText("x", { nav: { clipboard: { writeText } } as unknown as Navigator, doc, secure: true })).toBe(false);
  });
});

describe("hash params", () => {
  it("splits path and query", () => {
    const { path, params } = splitHash("#/usage?range=7d&key=abc");
    expect(path).toBe("/usage");
    expect(params.get("range")).toBe("7d");
    expect(params.get("key")).toBe("abc");
    expect(splitHash("").path).toBe("/");
  });
  it("builds hashes, dropping empty values", () => {
    expect(buildHash("usage", { env: "alice", key: undefined, range: "" })).toBe("#/usage?env=alice");
    expect(buildHash("/settings")).toBe("#/settings");
  });
});
