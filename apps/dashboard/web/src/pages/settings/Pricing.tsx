/** Settings → Pricing rules for cost estimates. */
import { Plus, RotateCcw, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import type { PriceRule } from "../../../../server/shared/types";
import { Button, Card, IconButton, SectionTitle, inputClass, cx } from "../../components/ui";
import { useUnsavedChangesGuard } from "../../lib/hooks";
import { SettingsGate, useSaveSettings, type SaveFn, type SettingsResponse } from "./shared";

function PricingCard({ s, onSave, saving }: { s: SettingsResponse; onSave: SaveFn; saving: boolean }) {
  const [rows, setRows] = useState<PriceRule[]>(s.pricing);
  useEffect(() => setRows(s.pricing), [s.pricing]);
  const dirty = JSON.stringify(rows) !== JSON.stringify(s.pricing);
  useUnsavedChangesGuard(dirty, "Your pricing changes aren't saved yet. Leave without saving?");
  const update = (i: number, patch: Partial<PriceRule>) => setRows((r) => r.map((row, j) => (j === i ? { ...row, ...patch } : row)));
  const numInput = (i: number, field: keyof Pick<PriceRule, "input" | "output" | "cacheRead" | "cacheWrite">) => (
    <input
      type="number"
      min={0}
      step="0.01"
      className={cx(inputClass, "h-8 text-right tabular")}
      aria-label={`${rows[i].match || "New rule"} ${field}`}
      value={rows[i][field]}
      onChange={(e) => update(i, { [field]: Number(e.target.value) })}
    />
  );
  return (
    <Card className="p-5" id="section-pricing">
      <SectionTitle
        title="Pricing"
        subtitle="USD per million tokens, used for cost estimates. The first rule whose pattern matches a model wins; * matches anything. Subscription accounts aren't billed per token, so these show API-equivalent value."
        action={
          <div className="flex gap-2">
            <Button size="sm" variant="ghost" icon={<RotateCcw className="size-4" />} onClick={() => setRows(s.defaultPricing)}>
              Defaults
            </Button>
            {dirty && (
              <Button size="sm" variant="ghost" onClick={() => setRows(s.pricing)}>
                Discard
              </Button>
            )}
            <Button size="sm" variant="primary" loading={saving} disabled={!dirty} onClick={() => onSave({ pricing: rows.filter((r) => r.match.trim()) }, { success: "Pricing saved" })}>
              Save pricing
            </Button>
          </div>
        }
      />
      <div className="overflow-x-auto -mx-5">
        <table className="w-full text-[13px]">
          <thead>
            <tr className="text-left text-ink-3 border-b border-line">
              <th className="font-medium py-2 pl-5 pr-2">Model pattern</th>
              <th className="font-medium py-2 px-2 text-right w-28">Input</th>
              <th className="font-medium py-2 px-2 text-right w-28">Output</th>
              <th className="font-medium py-2 px-2 text-right w-28">Cache read</th>
              <th className="font-medium py-2 px-2 text-right w-28">Cache write</th>
              <th className="w-12 pr-5" />
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i} className="border-b border-line last:border-0">
                <td className="py-1.5 pl-5 pr-2">
                  <input aria-label="Model pattern" className={cx(inputClass, "h-8 font-mono text-xs")} value={r.match} onChange={(e) => update(i, { match: e.target.value })} placeholder="gpt-6*" />
                </td>
                <td className="py-1.5 px-2">{numInput(i, "input")}</td>
                <td className="py-1.5 px-2">{numInput(i, "output")}</td>
                <td className="py-1.5 px-2">{numInput(i, "cacheRead")}</td>
                <td className="py-1.5 px-2">{numInput(i, "cacheWrite")}</td>
                <td className="py-1.5 pr-5 text-right">
                  <IconButton label={`Remove rule ${r.match || ""}`.trim()} tooltipSide="top" icon={<Trash2 className="size-4" />} onClick={() => setRows((rs) => rs.filter((_, j) => j !== i))} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Button size="sm" icon={<Plus className="size-4" />} onClick={() => setRows((r) => [...r, { match: "", input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }])}>
          Add rule
        </Button>
        <span className="text-xs text-ink-3">Defaults cover Claude and OpenAI GPT models with published prices. Add a rule (for example <span className="font-mono">gpt-oss*</span>) to price others.</span>
      </div>
    </Card>
  );
}

export default function Section() {
  const save = useSaveSettings();
  return <SettingsGate>{(s) => <PricingCard s={s} onSave={save.save} saving={save.saving} />}</SettingsGate>;
}
