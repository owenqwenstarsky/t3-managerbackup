/** A file that isn't text: an image preview or a download. */
import { Download, File, Trash2, Upload } from "lucide-react";
import { formatBytes } from "../../../../server/skills";
import { Button } from "../../components/ui";
import { IMAGE_RE, dirOf, type Actions, type FileData } from "./shared";

export function BinaryView({ skill, path, data, actions }: { skill: string; path: string; data: FileData; actions: Actions }) {
  const image = IMAGE_RE.test(path) && !/\.svg$/i.test(path);
  const mime = /\.png$/i.test(path) ? "image/png" : /\.gif$/i.test(path) ? "image/gif" : /\.webp$/i.test(path) ? "image/webp" : "image/jpeg";
  return (
    <div className="flex flex-col items-center gap-4 px-6 py-10 text-center">
      {image ? (
        <img src={`data:${mime};base64,${data.content}`} alt={path} className="max-h-80 max-w-full rounded-lg border border-line bg-surface-2 object-contain" />
      ) : (
        <div className="rounded-2xl bg-surface-2 p-4 text-ink-3">
          <File className="size-8" />
        </div>
      )}
      <div>
        <p className="text-sm font-medium">{path.split("/").pop()}</p>
        <p className="mt-0.5 text-[13px] text-ink-3">{formatBytes(data.size)} · not a text file, so it can't be edited here.</p>
      </div>
      <div className="flex flex-wrap justify-center gap-2">
        <Button size="sm" icon={<Download className="size-4" />} onClick={() => actions.downloadFile(skill, path)}>
          Download
        </Button>
        <Button size="sm" variant="ghost" icon={<Upload className="size-4" />} onClick={() => actions.upload("files", { skill, dir: dirOf(path) || undefined })}>
          Upload into this folder
        </Button>
        <Button size="sm" variant="ghost" icon={<Trash2 className="size-4" />} onClick={() => actions.deletePath(skill, path, false)}>
          Delete
        </Button>
      </div>
    </div>
  );
}
