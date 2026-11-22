import { describe, expect, it } from "vitest";
import { envNetworkTicker } from "../server/runtime/envnetworks.js";
import { pickGateway } from "../server/docker.js";

describe("envNetworkTicker", () => {
  function setup() {
    const state = { id: "gw1" as string | undefined, t: 0, runs: 0, fail: false };
    const tick = envNetworkTicker({
      gatewayId: async () => state.id,
      reconcile: async () => { state.runs++; if (state.fail) throw new Error("denied"); },
      now: () => state.t,
    }, 30_000);
    return { state, tick };
  }

  it("converges at start, then only every full interval while the gateway stays the same", async () => {
    const { state, tick } = setup();
    await tick();
    expect(state.runs).toBe(1);
    state.t = 5_000; await tick();
    state.t = 25_000; await tick();
    expect(state.runs).toBe(1);
    state.t = 30_000; await tick();
    expect(state.runs).toBe(2);
  });

  it("converges at once when a new gateway container appears", async () => {
    const { state, tick } = setup();
    await tick();
    state.t = 5_000; state.id = "gw2"; await tick();
    expect(state.runs).toBe(2);
    state.t = 10_000; await tick();
    expect(state.runs).toBe(2);
  });

  it("retries a failed pass for a new gateway on the next check", async () => {
    const { state, tick } = setup();
    await tick();
    state.t = 5_000; state.id = "gw2"; state.fail = true;
    await expect(tick()).rejects.toThrow("denied");
    state.t = 10_000; state.fail = false; await tick();
    expect(state.runs).toBe(3);
    state.t = 15_000; await tick();
    expect(state.runs).toBe(3);
  });

  it("keeps retrying a failed pass for the same gateway until one succeeds", async () => {
    const { state, tick } = setup();
    state.fail = true;
    await expect(tick()).rejects.toThrow("denied");
    state.t = 5_000; await expect(tick()).rejects.toThrow("denied");
    state.t = 10_000; state.fail = false; await tick();
    state.t = 15_000; await tick();
    expect(state.runs).toBe(3);
  });

  it("runs even when there's no gateway at the first check", async () => {
    const { state, tick } = setup();
    state.id = undefined;
    await tick();
    expect(state.runs).toBe(1);
  });
});

describe("pickGateway", () => {
  it("prefers the running container, then the newest", () => {
    expect(pickGateway([{ Id: "old", State: "exited", Created: 2 }, { Id: "new", State: "running", Created: 1 }])?.Id).toBe("new");
    expect(pickGateway([{ Id: "a", State: "created", Created: 1 }, { Id: "b", State: "created", Created: 3 }])?.Id).toBe("b");
    expect(pickGateway([])).toBeUndefined();
  });
});
