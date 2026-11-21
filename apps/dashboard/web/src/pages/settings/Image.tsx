/** Settings → Environment tools: what the environment image contains. */
import { useQuery } from "@tanstack/react-query";
import { Package } from "lucide-react";
import type { ImageInfo } from "../../../../server/shared/types";
import { Card, Notice, RelativeTime, SectionTitle, Skeleton, cx } from "../../components/ui";
import { api } from "../../lib/api";
import { SettingsGate } from "./shared";

/** What the environment image contains, read from the image itself. */
function ImageCard({ image }: { image: string }) {
  const q = useQuery({ queryKey: ["image", image], queryFn: () => api<ImageInfo>("/image"), staleTime: 60_000 });
  const info = q.data;
  const tc = info?.toolchains;
  return (
    <Card className="p-5" id="section-tools">
      <SectionTitle
        title="Environment tools"
        subtitle={
          <>
            Every environment gets these preinstalled. Other versions install on first use (for example{" "}
            <code className="font-mono text-xs">mise use node@18</code>) and are kept in the environment's home folder. To change the list, edit{" "}
            <code className="font-mono text-xs">images/t3-env/toolchains/</code> and rebuild the image.
          </>
        }
      />
      {q.isLoading ? (
        <div className="grid md:grid-cols-2 gap-x-6 gap-y-3">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-12" />
          ))}
        </div>
      ) : q.error ? (
        <Notice tone="critical">{(q.error as Error).message}</Notice>
      ) : info?.missing ? (
        <Notice tone="warning" title={`Image ${info.name} is not built`}>
          Run <code className="font-mono text-xs">docker compose build</code> on the host to build it.
        </Notice>
      ) : !tc ? (
        <Notice tone="info" title="This image doesn't list its tools">
          It was built before toolchains were added. Rebuild it with <code className="font-mono text-xs">docker compose build t3-env-image</code>, then update
          your environments from the Environments page.
        </Notice>
      ) : (
        <>
          <div className="text-xs text-ink-3 mb-3 flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="inline-flex items-center gap-1">
              <Package className="size-3.5" />
              <span className="font-mono">{info.name}</span>
            </span>
            <span>
              <RelativeTime value={tc.built || info.created} prefix="built" />
            </span>
            {tc.toolchains === "minimal" && <span className="text-ink-2">minimal build: one version per language</span>}
          </div>
          <div className="grid md:grid-cols-2 gap-x-6 gap-y-3">
            {tc.languages.map((l) => (
              <div key={l.name} className="min-w-0">
                <div className="text-sm font-medium">{l.name}</div>
                <div className="flex flex-wrap gap-1 mt-1">
                  {l.versions.map((v) => (
                    <span
                      key={v}
                      className={cx(
                        "rounded-md px-1.5 py-0.5 font-mono text-[11px] border",
                        v === l.default ? "border-accent bg-accent-wash text-ink" : "border-line text-ink-2",
                      )}
                      title={v === l.default ? "Default" : undefined}
                    >
                      {v}
                    </span>
                  ))}
                </div>
                {l.tools && <div className="text-xs text-ink-3 mt-1">{l.tools}</div>}
              </div>
            ))}
          </div>
          {tc.missing.length > 0 && (
            <div className="mt-4">
              <Notice tone="warning" title="Some tools failed to install when this image was built">
                <span className="font-mono text-xs">{tc.missing.join(", ")}</span>. Rebuilding the image usually fixes it, since
                these are often a network or rate-limit hiccup. Until then, each is one <code className="font-mono text-xs">mise use -g …</code>{" "}
                away inside an environment.
              </Notice>
            </div>
          )}
          <p className="text-xs text-ink-3 mt-4">
            Also: git, gh, glab, gt (Gitea CLI), jq, yq, ripgrep, fd, fzf, tmux, protoc, buf, shellcheck, database clients (psql, mariadb, redis-cli,
            mongosh, sqlite3) and headless Chromium. Docker is not available inside environments.
          </p>
        </>
      )}
    </Card>
  );
}

export default function Section() {
  return <SettingsGate>{(s) => <ImageCard image={s.image} />}</SettingsGate>;
}
