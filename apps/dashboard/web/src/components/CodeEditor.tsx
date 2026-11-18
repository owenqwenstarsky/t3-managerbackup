import { LanguageDescription, syntaxHighlighting } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import type { Extension } from "@codemirror/state";
import { EditorView, lineNumbers } from "@codemirror/view";
import CodeMirror from "@uiw/react-codemirror";
import { useEffect, useMemo, useState } from "react";
import { editorHighlight, editorTheme } from "./MarkdownEditor";

/** Plain text and code files (scripts, JSON, YAML…), highlighted by file name. */
export function CodeEditor({ value, onChange, filename, label, height }: { value: string; onChange: (v: string) => void; filename: string; label: string; height: number | string }) {
  const [lang, setLang] = useState<Extension | null>(null);
  useEffect(() => {
    let live = true;
    setLang(null);
    const desc = LanguageDescription.matchFilename(languages, filename);
    desc
      ?.load()
      .then((l) => live && setLang(l))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [filename]);
  const extensions = useMemo<Extension[]>(
    () => [
      lineNumbers(),
      syntaxHighlighting(editorHighlight),
      EditorView.contentAttributes.of({ "aria-label": label }),
      editorTheme,
      // The shared theme hides gutters (the markdown editor has none); code wants line numbers.
      EditorView.theme({
        ".cm-gutters": { display: "flex", backgroundColor: "transparent", border: "none", color: "var(--ink-3)" },
        ".cm-lineNumbers .cm-gutterElement": { padding: "0 6px 0 12px", fontSize: "11.5px" },
        ".cm-line": { padding: "0 14px 0 6px" },
      }),
      ...(lang ? [lang] : []),
    ],
    [label, lang],
  );
  return (
    <div className="rounded-xl border border-line bg-surface overflow-hidden focus-within:border-accent focus-within:ring-2 focus-within:ring-accent/20 transition" style={{ height }}>
      <CodeMirror
        value={value}
        onChange={onChange}
        extensions={extensions}
        theme="none"
        height="100%"
        style={{ height: "100%" }}
        basicSetup={{ lineNumbers: false, foldGutter: false, highlightActiveLineGutter: false, autocompletion: false, searchKeymap: true }}
      />
    </div>
  );
}
