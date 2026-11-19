import type { CatalogEntry } from "../../../server/shared/types";

type Schema = Record<string, unknown>;
export function settingLabel(entry: { key: string; label?: string }): string {
  if (entry.label) return entry.label;
  const words = entry.key.replace(/([a-z0-9])([A-Z])/g, (_match, before: string, after: string) => `${before} ${after.toLowerCase()}`).replace(/[._-]/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}
export function settingSection(entry: { scope: string; section?: string }): string {
  return entry.section || (entry.scope === "client" ? "App" : "Environment");
}
export function enumValues(schema: object): unknown[] | undefined {
  const s = schema as Schema;
  if (Array.isArray(s.enum) && s.enum.length) return s.enum;
  if (Object.hasOwn(s, "const")) return [s.const];
  const union = s.anyOf ?? s.oneOf;
  if (Array.isArray(union) && union.length) {
    const parts = union.map((part) => part && typeof part === "object" ? enumValues(part) : undefined);
    if (parts.every((part) => part !== undefined)) return parts.flatMap((part) => part!);
  }
  return undefined;
}
export function editorKind(schema: object): "enum" | "boolean" | "number" | "integer" | "string" | "json" {
  if (enumValues(schema)) return "enum";
  const type = (schema as Schema).type;
  return type === "boolean" || type === "number" || type === "integer" || type === "string" ? type : "json";
}
export function initialValue(entry: CatalogEntry): string {
  const kind = editorKind(entry.jsonSchema);
  if (Object.hasOwn(entry, "default")) return kind === "string" ? String(entry.default) : JSON.stringify(entry.default);
  if (kind === "enum") return JSON.stringify(enumValues(entry.jsonSchema)![0]);
  return kind === "boolean" ? "false" : kind === "json" ? "null" : "";
}
export function parseEditorValue(entry: CatalogEntry, draft: string): { value?: unknown; error?: string } {
  const kind = editorKind(entry.jsonSchema);
  const schema = entry.jsonSchema as Schema;
  if (kind === "string") return { value: draft };
  if (kind === "number" || kind === "integer") {
    const value = Number(draft);
    if (!draft.trim() || !Number.isFinite(value)) return { error: "Enter a number." };
    if (kind === "integer" && !Number.isInteger(value)) return { error: "Enter a whole number." };
    if (typeof schema.minimum === "number" && value < schema.minimum) return { error: `Minimum: ${schema.minimum}.` };
    if (typeof schema.maximum === "number" && value > schema.maximum) return { error: `Maximum: ${schema.maximum}.` };
    return { value };
  }
  try {
    const value: unknown = JSON.parse(draft);
    if (kind === "enum" && !enumValues(schema)!.some((v) => JSON.stringify(v) === draft)) return { error: "Choose a value." };
    if (kind === "boolean" && typeof value !== "boolean") return { error: "Choose On or Off." };
    return { value };
  } catch { return { error: kind === "enum" ? "Choose a value." : "Enter valid JSON." }; }
}
