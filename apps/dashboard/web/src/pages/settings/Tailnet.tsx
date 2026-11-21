/** Settings → Tailnet: the auth key and defaults for new environments. */
import { useEffect, useState } from "react";
import { useConfirm } from "../../components/feedback";
import { Button, Card, Field, SectionTitle, inputClass, cx } from "../../components/ui";
import { useUnsavedChangesGuard } from "../../lib/hooks";
import { SettingsGate, useSaveSettings, type SaveFn, type SettingsResponse } from "./shared";

function TailnetCard({ s, onSave, saving }: { s: SettingsResponse; onSave: SaveFn; saving: boolean }) {
  const confirm = useConfirm();
  const [key, setKey] = useState("");
  const [prefix, setPrefix] = useState(s.hostnamePrefix);
  const [image, setImage] = useState(s.image);
  useEffect(() => {
    setPrefix(s.hostnamePrefix);
    setImage(s.image);
  }, [s.hostnamePrefix, s.image]);
  const defaultsDirty = prefix !== s.hostnamePrefix || image !== s.image;
  useUnsavedChangesGuard(defaultsDirty || !!key.trim(), "Your tailnet settings aren't saved yet. Leave without saving?");
  const saveKey = () => onSave({ tsAuthKey: key.trim() }, { success: "Tailscale auth key saved", onSuccess: () => setKey("") });
  return (
    <Card className="p-5" id="section-tailnet">
      <SectionTitle title="Tailnet and environments" subtitle="Used when creating new environments. Existing ones keep their settings." />
      <div className="grid md:grid-cols-2 gap-5">
        <Field
          label="Tailscale auth key"
          hint={
            <>
              {s.tsAuthKeySet ? <>Saved: <span className="font-mono">{s.tsAuthKeyHint}</span>. </> : "Not set: each new environment shows a login link instead. "}
              Use a <b>reusable</b>, <b>pre-approved</b>, <b>tagged</b> key that is not ephemeral (admin console → Settings → Keys).
            </>
          }
        >
          <div className="flex gap-2">
            <input
              className={inputClass}
              type="password"
              autoComplete="off"
              placeholder={s.tsAuthKeySet ? "Paste a new key to replace it" : "tskey-auth-…"}
              value={key}
              onChange={(e) => setKey(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && key.trim() && saveKey()}
            />
            <Button loading={saving} disabled={!key.trim()} onClick={saveKey}>
              Save
            </Button>
            {s.tsAuthKeySet && (
              <Button
                variant="ghost"
                onClick={async () => {
                  const ok = await confirm({
                    title: "Clear the saved Tailscale auth key?",
                    body: "New environments will each show a login link to join your tailnet instead. Existing environments aren't affected.",
                    confirmLabel: "Clear key",
                    danger: true,
                  });
                  if (ok) onSave({ tsAuthKey: "" }, { success: "Tailscale auth key cleared" });
                }}
              >
                Clear
              </Button>
            )}
          </div>
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Hostname prefix" hint={`New machines are named ${prefix || ""}<name>.`}>
            <input className={inputClass} value={prefix} onChange={(e) => setPrefix(e.target.value.toLowerCase())} />
          </Field>
          <Field label="Environment image">
            <input className={cx(inputClass, "font-mono text-xs")} value={image} onChange={(e) => setImage(e.target.value)} />
          </Field>
          <div className="col-span-2">
            <Button size="sm" loading={saving} disabled={!defaultsDirty} onClick={() => onSave({ hostnamePrefix: prefix, image }, { success: "Environment defaults saved" })}>
              Save environment defaults
            </Button>
          </div>
        </div>
      </div>
    </Card>
  );
}

export default function Section() {
  const save = useSaveSettings();
  return <SettingsGate>{(s) => <TailnetCard s={s} onSave={save.save} saving={save.saving} />}</SettingsGate>;
}
