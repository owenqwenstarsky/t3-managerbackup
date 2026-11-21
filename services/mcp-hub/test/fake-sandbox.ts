/** An in-memory sandbox provider for the hub's tests. */
import { type CreateParams, ProviderError, type SandboxClient, type SandboxInfo } from "../src/modules/sandbox/provider.js";

export class FakeProvider implements SandboxClient {
  boxes = new Map<string, SandboxInfo>();
  creates: CreateParams[] = [];
  extends: { id: string; ttl: number }[] = [];
  runs: { id: string; command: string; timeout: number }[] = [];
  gets = 0;
  private n = 0;

  add(labels: Record<string, string>, state = "ready"): SandboxInfo {
    const s: SandboxInfo = { id: `sb-${++this.n}`, name: "x", state, labels, size: "small", cpu: 2, memory: 4, disk: 51, createdAt: new Date(this.n * 1000).toISOString() };
    this.boxes.set(s.id, s);
    return s;
  }
  async create(p: CreateParams) {
    this.creates.push(p);
    return this.add(p.labels);
  }
  async list(labels: Record<string, string>) {
    return [...this.boxes.values()].filter((s) => Object.entries(labels).every(([k, v]) => s.labels[k] === v));
  }
  async get(id: string) {
    this.gets++;
    const s = this.boxes.get(id);
    if (!s) throw new ProviderError(404, "sandbox_not_found", "no such sandbox");
    return s;
  }
  async remove(id: string) {
    this.boxes.delete(id);
  }
  async extend(id: string, ttl: number) {
    this.extends.push({ id, ttl });
  }
  async run(id: string, command: string, timeout: number) {
    this.runs.push({ id, command, timeout });
    return { exitCode: 0, output: "ok" };
  }
  async startCommand() {
    return "7";
  }
  async commandExitCode() {
    return 0;
  }
  async stopCommand() {}
  async uploadUrl(id: string, p: string) {
    return { url: `https://signed.example/up/${id}${p}`, method: "PUT" };
  }
  async downloadUrl(id: string, p: string) {
    return { url: `https://signed.example/down/${id}${p}`, method: "GET" };
  }
  async fileInfo() {
    return { size: 3, isDir: false };
  }
  async check() {}
}
