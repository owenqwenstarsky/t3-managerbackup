/** What the Skills page pieces share: reply shapes, URLs and file helpers. */
import { File, FileCode, FileImage, FileText, Sparkles } from "lucide-react";
import { SKILL_FILE, SKILL_LIMITS, isMarkdownPath } from "../../../../server/skills";
import type { AgentSyncResult, SkillFileInfo, SkillSummary, SkillsUsage } from "../../../../server/shared/types";
import type { SkillsGitView } from "../../components/SkillsGit";


export type SkillsState = { skills: SkillSummary[]; usage: SkillsUsage; git?: SkillsGitView };
export type SkillsReply = SkillsState & { sync: AgentSyncResult; path?: string; imported?: { skills: string[]; files: number; skipped: string[] } };
export type FileData = { path: string; size: number; encoding: "utf8" | "base64"; content: string };
export type UploadFile = { path: string; file: File };

export const enc = encodeURIComponent;
export const skillUrl = (skill: string, rest = "") => `/skills/${enc(skill)}${rest}`;
/** Base64 grows uploads by a third; the server takes about this much per request. */
export const MAX_UPLOAD_BYTES = SKILL_LIMITS.maxTotalBytes;

// --- helpers -----------------------------------------------------------------------

export async function toBase64(f: Blob): Promise<string> {
  const buf = new Uint8Array(await f.arrayBuffer());
  let s = "";
  for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return btoa(s);
}

export function download(url: string) {
  const a = document.createElement("a");
  a.href = `/api${url}`;
  a.download = "";
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/** Files (and folders, recursively) dropped on the page, with their relative paths. */
export async function droppedFiles(dt: DataTransfer): Promise<UploadFile[]> {
  // Entries must be taken synchronously: the DataTransfer is emptied after the event.
  const entries = [...dt.items].map((i) => i.webkitGetAsEntry?.()).filter((e): e is FileSystemEntry => !!e);
  if (!entries.length) return [...dt.files].map((file) => ({ path: file.name, file }));
  const out: UploadFile[] = [];
  const walk = async (entry: FileSystemEntry, prefix: string): Promise<void> => {
    if (entry.isFile) {
      const file = await new Promise<File>((ok, fail) => (entry as FileSystemFileEntry).file(ok, fail));
      out.push({ path: prefix + entry.name, file });
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((ok, fail) => reader.readEntries(ok, fail));
        if (!batch.length) break;
        for (const e of batch) await walk(e, `${prefix}${entry.name}/`);
      }
    }
  };
  for (const e of entries) await walk(e, "");
  return out;
}

export type TreeNode = { kind: "dir"; name: string; path: string; children: TreeNode[] } | { kind: "file"; name: string; path: string; info: SkillFileInfo };

export function buildTree(files: SkillFileInfo[]): TreeNode[] {
  const root: TreeNode[] = [];
  for (const f of files) {
    const parts = f.path.split("/");
    let level = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const p = parts.slice(0, i + 1).join("/");
      let dir = level.find((n): n is Extract<TreeNode, { kind: "dir" }> => n.kind === "dir" && n.path === p);
      if (!dir) {
        dir = { kind: "dir", name: parts[i], path: p, children: [] };
        level.push(dir);
      }
      level = dir.children;
    }
    level.push({ kind: "file", name: parts[parts.length - 1], path: f.path, info: f });
  }
  const sort = (nodes: TreeNode[]) => {
    nodes.sort((a, b) => {
      const rank = (n: TreeNode) => (n.path === SKILL_FILE ? 0 : n.kind === "dir" ? 1 : 2);
      return rank(a) - rank(b) || a.name.localeCompare(b.name);
    });
    for (const n of nodes) if (n.kind === "dir") sort(n.children);
  };
  sort(root);
  return root;
}

export const IMAGE_RE = /\.(png|jpe?g|gif|webp|svg|ico|bmp|avif)$/i;
export function fileIcon(path: string, text: boolean) {
  if (path === SKILL_FILE) return <Sparkles className="size-3.5 text-accent" />;
  if (isMarkdownPath(path)) return <FileText className="size-3.5" />;
  if (IMAGE_RE.test(path)) return <FileImage className="size-3.5" />;
  if (text) return <FileCode className="size-3.5" />;
  return <File className="size-3.5" />;
}

export const dirOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

export interface Actions {
  newSkill: () => void;
  newFile: (skill: string, dir?: string) => void;
  upload: (kind: "files" | "folder", into: { skill: string; dir?: string }) => void;
  renameSkill: (skill: string) => void;
  move: (skill: string, path: string, isDir: boolean) => void;
  deleteSkill: (skill: string) => void;
  deletePath: (skill: string, path: string, isDir: boolean) => void;
  downloadSkill: (skill: string) => void;
  downloadFile: (skill: string, path: string) => void;
}

export type ModalState =
  | { kind: "new-skill" }
  | { kind: "name-upload"; files: UploadFile[] }
  | { kind: "new-file"; skill: string; dir?: string }
  | { kind: "rename-skill"; skill: string }
  | { kind: "move"; skill: string; path: string; isDir: boolean };
