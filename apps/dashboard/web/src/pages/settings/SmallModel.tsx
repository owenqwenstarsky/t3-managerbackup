/** Settings → Small model. */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Wand } from "lucide-react";
import { useEffect, useState } from "react";
import { errorMessage, useToast } from "../../components/feedback";
import { Button, Card, Field, SectionTitle, Select, inputClass } from "../../components/ui";
import { api } from "../../lib/api";
import { useUnsavedChangesGuard } from "../../lib/hooks";
import { SettingsGate, type SettingsResponse } from "./shared";

/** Picks the small model: one fast, cheap model for the dashboard's quick jobs (server/smallmodel.ts). */
function SmallModelCard({ s }: { s: SettingsResponse }) {
  const qc = useQueryClient();
  const toast = useToast();
  const saved = s.smallModel.model;
  const models = useQuery({
    queryKey: ["small-model", "models"],
    queryFn: () => api<{ models: { id: string; ownedBy: string }[] }>("/small-model/models"),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const ids = models.data?.models.map((m) => m.id) ?? [];
  const [model, setModel] = useState(saved);
  // Typing a model id the proxy didn't list (or the list couldn't be read).
  const [custom, setCustom] = useState(false);
  useEffect(() => setModel(saved), [saved]);
  const typing = custom || !models.data || (model !== "" && !ids.includes(model));
  const dirty = model.trim() !== saved;
  useUnsavedChangesGuard(dirty, "Your small model change isn't saved yet. Leave without saving?");
  const save = useMutation({
    mutationFn: () => api<{ smallModel: { model: string } }>("/small-model", { method: "PUT", body: { model: model.trim() } }),
    onSuccess: (r) => {
      qc.setQueryData<SettingsResponse>(["settings"], (old) => (old ? { ...old, smallModel: r.smallModel } : old));
      // Boards show Refine only while a small model is set.
      void qc.invalidateQueries({ queryKey: ["board"] });
      setCustom(false);
      toast.success(r.smallModel.model ? `Small model set to ${r.smallModel.model}` : "Small model turned off");
    },
    onError: (e) => toast.error("Could not save the small model", errorMessage(e)),
  });
  const OTHER = "__other__";
  return (
    <Card className="p-5" id="section-small-model">
      <SectionTitle
        title="Small model"
        subtitle="A fast, cheap model for quick tasks such as refining card descriptions. Usage is charged to the person who uses it and counts toward their limits."
      />
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
        <Field
          label="Model"
          hint={
            models.error
              ? `The pool's models couldn't be listed (${errorMessage(models.error)}). Type a model id the proxy serves.`
              : "Pick a quick model from the pool, like a Haiku, a mini or a Flash model. Off hides Refine on cards."
          }
        >
          {typing ? (
            <div className="flex gap-2">
              <input
                className={inputClass}
                value={model}
                onChange={(e) => setModel(e.target.value)}
                placeholder="Model id, e.g. claude-haiku-5-5"
                spellCheck={false}
                autoComplete="off"
              />
              {models.data && (
                <Button
                  onClick={() => {
                    setCustom(false);
                    setModel(ids.includes(saved) || saved === "" ? saved : "");
                  }}
                >
                  Choose from list
                </Button>
              )}
            </div>
          ) : (
            <Select
              label="Small model"
              value={model}
              disabled={models.isLoading}
              onChange={(v) => {
                if (v === OTHER) {
                  setCustom(true);
                  return;
                }
                setModel(v);
              }}
              className="w-full"
              options={[{ value: "", label: "Off" }, ...ids.map((id) => ({ value: id, label: id })), { value: OTHER, label: "Other model id…" }]}
            />
          )}
        </Field>
        <div className="flex gap-2">
          {dirty && (
            <Button
              variant="ghost"
              onClick={() => {
                setModel(saved);
                setCustom(false);
              }}
            >
              Discard
            </Button>
          )}
          <Button variant="primary" icon={<Wand className="size-4" />} disabled={!dirty || /\s/.test(model.trim())} loading={save.isPending} onClick={() => save.mutate()}>
            Save
          </Button>
        </div>
      </div>
    </Card>
  );
}

export default function Section() {
  return <SettingsGate>{(s) => <SmallModelCard s={s} />}</SettingsGate>;
}
