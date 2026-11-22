/**
 * Add or change one git server credential: an access token, or a GitHub App whose
 * installation tokens T3 Manager mints itself. Secrets go to the server once and are
 * never shown again; on change, blank secret fields keep what's stored.
 */
import { useMutation } from "@tanstack/react-query";
import { Upload } from "lucide-react";
import { useRef, useState } from "react";
import { defaultGitUsername, normalizeGitHost } from "../../../../../server/git";
import type { GitCredentialInput, GitCredentialUpdate, GitSyncResult, Settings } from "../../../../../server/shared/types";
import { Button, Field, Modal, Notice, Segmented, Toggle, inputClass, cx } from "../../../components/ui";
import { api } from "../../../lib/api";

export type GitReply = { settings: Settings; sync: GitSyncResult };
export type StoredCredential = Settings["gitCredentials"][number];
type Kind = "token" | "github-app";

const KINDS: { value: Kind; label: string }[] = [
  { value: "token", label: "Access token" },
  { value: "github-app", label: "GitHub App" },
];

const looksLikePem = (s: string) => /-----BEGIN (?:RSA )?PRIVATE KEY-----/.test(s);
const numeric = (s: string) => /^\d+$/.test(s.trim());

export function CredentialModal(
  props: { onClose: () => void; onDone: (r: GitReply) => void } & (
    | { mode: "add"; existing: string[] }
    | { mode: "change"; current: StoredCredential }
  ),
) {
  const current = props.mode === "change" ? props.current : null;
  const storedKind: Kind = current?.kind ?? "token";
  const [kind, setKind] = useState<Kind>(storedKind);
  const [hostInput, setHostInput] = useState("");
  const [token, setToken] = useState("");
  const [username, setUsername] = useState("");
  const [showUser, setShowUser] = useState(false);
  const [appId, setAppId] = useState(current?.appId ?? "");
  const [installationId, setInstallationId] = useState(current?.installationId ?? "");
  const [privateKey, setPrivateKey] = useState("");
  const [keyFile, setKeyFile] = useState<string | null>(null);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [apiUrl, setApiUrl] = useState("");
  const [showApiUrl, setShowApiUrl] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  // null: follow the scheme typed in the address (http:// turns it on).
  const [httpChoice, setHttpChoice] = useState<boolean | null>(current ? current.allowHttp : null);

  const isApp = kind === "github-app";
  const switching = !!current && kind !== storedKind;
  // A GitHub App lives on github.com unless the admin says otherwise.
  const hostText = props.mode === "add" ? hostInput.trim() || (isApp ? "github.com" : "") : "";
  const parsed = hostText ? normalizeGitHost(hostText) : null;
  const allowHttp = httpChoice ?? (!!parsed && "scheme" in parsed && parsed.scheme === "http");
  const httpChanged = !!current && allowHttp !== current.allowHttp;
  const host = current ? current.host : parsed && "host" in parsed ? parsed.host : "";
  const duplicate = props.mode === "add" && !!host && props.existing.includes(host);

  const pem = privateKey.trim();
  const appIdBad = !!appId.trim() && !numeric(appId);
  const installBad = !!installationId.trim() && !numeric(installationId);
  const pemBad = !!pem && !looksLikePem(pem);
  const apiUrlBad = showApiUrl && !!apiUrl.trim() && !/^https:\/\/[^\s/?#]+/.test(apiUrl.trim());
  // A new App (added, or switched to from a token) needs every field, the key included.
  const needsKey = props.mode === "add" || switching;
  const appComplete = numeric(appId) && numeric(installationId) && (needsKey ? !!pem : true) && !pemBad && !apiUrlBad;
  const appChanged =
    !current || switching || appId.trim() !== (current.appId ?? "") || installationId.trim() !== (current.installationId ?? "") || !!pem || showApiUrl;

  const save = useMutation({
    mutationFn: () => {
      if (props.mode === "add") {
        const body: GitCredentialInput = isApp
          ? { host: hostText, kind: "github-app", appId: appId.trim(), installationId: installationId.trim(), privateKey: pem, apiUrl: (showApiUrl && apiUrl.trim()) || undefined, allowHttp }
          : { host: hostText, kind: "token", token, username: username.trim() || undefined, allowHttp };
        return api<GitReply>("/git/credentials", { body });
      }
      const body: GitCredentialUpdate = isApp
        ? {
            kind: "github-app",
            appId: appId.trim(),
            installationId: installationId.trim(),
            // Blank keeps the stored key; an empty API URL resets it to GitHub's.
            ...(pem ? { privateKey: pem } : {}),
            ...(showApiUrl ? { apiUrl: apiUrl.trim() } : {}),
            allowHttp,
          }
        : { kind: "token", token: token.trim() || undefined, allowHttp, ...(showUser ? { username: username.trim() } : {}) };
      return api<GitReply>(`/git/credentials/${encodeURIComponent(props.current.host)}`, { method: "PUT", body });
    },
    onSuccess: (r) => {
      props.onDone(r);
      props.onClose();
    },
  });

  const tokenReady = props.mode === "add" || switching ? !!token.trim() : !!token.trim() || httpChanged || showUser;
  const canSave = !!host && !duplicate && !save.isPending && (isApp ? appComplete && (appChanged || httpChanged) : tokenReady);

  const readKey = async (file: File | undefined) => {
    if (!file) return;
    setKeyError(null);
    if (file.size > 32768) return setKeyError("That file is too big to be a private key.");
    // Read in the browser; the key only leaves it when you save.
    const text = await file.text();
    if (!looksLikePem(text)) return setKeyError(`${file.name} isn't a PEM private key.`);
    setPrivateKey(text);
    setKeyFile(file.name);
  };

  return (
    <Modal
      open
      onClose={props.onClose}
      title={props.mode === "add" ? "Add a git server" : `Change the credential for ${props.current.host}`}
      subtitle={
        props.mode === "add"
          ? "Every environment can then clone and push over HTTPS without signing in."
          : "The old credential stops being used in every environment right away."
      }
      footer={
        <>
          <Button variant="ghost" onClick={props.onClose}>Cancel</Button>
          <Button variant="primary" disabled={!canSave} loading={save.isPending} onClick={() => save.mutate()}>
            {props.mode === "add" ? "Save" : !isApp && token.trim() ? "Replace token" : "Save"}
          </Button>
        </>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (canSave) save.mutate();
        }}
      >
        <div className="space-y-1.5">
          <span className="block text-[13px] font-medium text-ink">Sign in with</span>
          <Segmented label="Sign in with" value={kind} onChange={setKind} options={KINDS} />
          {switching && (
            <p className="text-xs text-ink-2">
              Saving replaces the stored {storedKind === "github-app" ? "GitHub App" : "token"} for {host}, so fill in everything below.
            </p>
          )}
        </div>

        {props.mode === "add" && (
          <Field
            label="Server address"
            hint={
              parsed && "error" in parsed ? (
                <span className="text-critical-ink">{parsed.error}</span>
              ) : duplicate ? (
                <span className="text-critical-ink">{host} already has a credential. Change it from the list instead.</span>
              ) : host ? (
                <>Saved as <span className="font-mono">{host}</span>. Applies to every repository on this server.</>
              ) : (
                "For example github.com, gitlab.com or git.example.com:8443. Pasting a repository URL works too."
              )
            }
          >
            <input
              className={cx(inputClass, "font-mono text-xs")}
              autoFocus
              value={hostInput}
              onChange={(e) => setHostInput(e.target.value)}
              placeholder="github.com"
            />
          </Field>
        )}

        {isApp ? (
          <>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="App ID" hint={appIdBad ? <span className="text-critical-ink">Only digits.</span> : "On the app's settings page, under About."}>
                <input className={cx(inputClass, "font-mono text-xs")} inputMode="numeric" autoComplete="off" value={appId} onChange={(e) => setAppId(e.target.value)} placeholder="123456" />
              </Field>
              <Field
                label="Installation ID"
                hint={installBad ? <span className="text-critical-ink">Only digits.</span> : "The number at the end of the installation's settings URL."}
              >
                <input
                  className={cx(inputClass, "font-mono text-xs")}
                  inputMode="numeric"
                  autoComplete="off"
                  value={installationId}
                  onChange={(e) => setInstallationId(e.target.value)}
                  placeholder="45678901"
                />
              </Field>
            </div>
            <div>
              <div className="mb-1.5 flex items-center justify-between gap-3">
                <label htmlFor="git-app-key" className="text-[13px] font-medium text-ink">
                  Private key
                </label>
                <Button type="button" size="sm" variant="ghost" icon={<Upload className="size-4" />} onClick={() => fileRef.current?.click()}>
                  Choose file
                </Button>
                <input
                  ref={fileRef}
                  type="file"
                  accept=".pem,.key,application/x-pem-file,text/plain"
                  className="hidden"
                  onChange={(e) => {
                    void readKey(e.target.files?.[0]);
                    e.target.value = "";
                  }}
                />
              </div>
              <textarea
                id="git-app-key"
                className={cx(inputClass, "h-auto min-h-[96px] py-2 font-mono text-[11px] leading-snug resize-y")}
                rows={4}
                spellCheck={false}
                autoComplete="off"
                value={privateKey}
                onChange={(e) => {
                  setPrivateKey(e.target.value);
                  setKeyFile(null);
                  setKeyError(null);
                }}
                placeholder={"-----BEGIN RSA PRIVATE KEY-----\n…\n-----END RSA PRIVATE KEY-----"}
              />
              <p className="mt-1.5 text-xs text-ink-3 leading-relaxed">
                {keyError ? (
                  <span className="text-critical-ink">{keyError}</span>
                ) : pemBad ? (
                  <span className="text-critical-ink">Paste the whole .pem file, including the BEGIN and END lines.</span>
                ) : keyFile ? (
                  <>Read from {keyFile}. It's sent only when you save.</>
                ) : current?.kind === "github-app" ? (
                  <>Leave empty to keep the stored key{current.hint ? ` (${current.hint})` : ""}.</>
                ) : (
                  "The .pem file GitHub gives you under Private keys on the app's settings page."
                )}
              </p>
            </div>
            {showApiUrl ? (
              <Field
                label="API URL"
                hint={
                  apiUrlBad ? (
                    <span className="text-critical-ink">Use an https:// address.</span>
                  ) : (
                    "Only for GitHub Enterprise Server, like https://github.example.com/api/v3. Empty uses GitHub's default."
                  )
                }
              >
                <input className={cx(inputClass, "font-mono text-xs")} value={apiUrl} onChange={(e) => setApiUrl(e.target.value)} placeholder="https://api.github.com" />
              </Field>
            ) : (
              <button type="button" className="text-xs text-ink-3 hover:text-ink" onClick={() => setShowApiUrl(true)}>
                {current?.kind === "github-app" ? "Change the API URL (GitHub Enterprise Server)" : "Set an API URL (GitHub Enterprise Server only)"}
              </button>
            )}
          </>
        ) : (
          <>
            <Field
              label={props.mode === "add" || switching ? "Token" : "New token"}
              hint={props.mode === "change" && !switching ? "Leave empty to keep the current token." : host ? tokenHint(host) : undefined}
            >
              <input
                className={cx(inputClass, "font-mono text-xs")}
                type="password"
                autoComplete="off"
                autoFocus={props.mode === "change"}
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder="Paste the token"
              />
            </Field>
            {showUser ? (
              <Field
                label="Username"
                hint={
                  props.mode === "change"
                    ? `Leave empty to use the default (${defaultGitUsername(host)}).`
                    : `Only needed if your server checks it. Empty uses ${host ? defaultGitUsername(host) : "the default for the server"}.`
                }
              >
                <input className={cx(inputClass, "font-mono text-xs")} value={username} onChange={(e) => setUsername(e.target.value)} placeholder={host ? defaultGitUsername(host) : ""} />
              </Field>
            ) : (
              <button type="button" className="text-xs text-ink-3 hover:text-ink" onClick={() => setShowUser(true)}>
                {props.mode === "change" ? "Change the username too" : "Set a username (only some servers need one)"}
              </button>
            )}
          </>
        )}

        <div className="rounded-lg border border-line px-3 py-2.5">
          <div className="flex items-center justify-between gap-3">
            <div>
              <div className="text-[13px] font-medium">Allow plain HTTP</div>
              <div className="text-xs text-ink-3 mt-0.5">For servers without HTTPS, like a LAN Gitea at http://10.0.0.5:3000.</div>
            </div>
            <Toggle checked={allowHttp} onChange={setHttpChoice} label="Allow plain HTTP" />
          </div>
          {allowHttp && (
            <p className="mt-2 text-xs text-ink-2">
              Credentials are sent unencrypted to <span className="font-mono">http://{host || "…"}</span>. Only use this on a network you trust.
            </p>
          )}
        </div>
        {save.error && <Notice tone="critical">{(save.error as Error).message}</Notice>}
        <button type="submit" className="hidden" />
      </form>
    </Modal>
  );
}

function tokenHint(host: string): string {
  const h = host.replace(/:\d+$/, "");
  if (h === "github.com") return "A fine-grained personal access token with Contents read and write on the repositories people need.";
  if (h === "gitlab.com" || h.startsWith("gitlab.")) return "A personal, project or group access token with read_repository and write_repository.";
  if (h === "bitbucket.org") return "A repository, project or workspace access token.";
  return "A personal access token, or the password for HTTPS access.";
}
