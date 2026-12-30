import { MAX_DOCUMENT_CHARACTERS } from "@collab/contracts";
import { FileText } from "lucide-preact";
import { useRef, useState } from "preact/hooks";

/** Tells documents without a name apart in the history. */
export function openingWords(text: string): string {
  const line = text.split(/\r?\n/).map((one) => one.replace(/^[\s#>*_-]+/, "").trim()).find(Boolean) ?? "my document";
  const words = [...line];
  return words.length > 60 ? words.slice(0, 60).join("").trimEnd() + "…" : line;
}

/** The person's own document, pasted, chosen or dropped. It is sent as text; the file stays as it is. */
export function DocumentField() {
  const file = useRef<HTMLInputElement>(null);
  const text = useRef<HTMLTextAreaElement>(null);
  const name = useRef<HTMLInputElement>(null);
  const [problem, setProblem] = useState("");
  const [over, setOver] = useState(false);

  function put(element: HTMLInputElement | HTMLTextAreaElement, value: string): void {
    element.value = value;
    element.dispatchEvent(new Event("input", { bubbles: true }));
  }
  async function read(chosen: File | undefined): Promise<void> {
    if (!chosen) return;
    setProblem("");
    // Four bytes is the most one character can take.
    if (chosen.size > MAX_DOCUMENT_CHARACTERS * 4) {
      return setProblem(`“${chosen.name}” is too long. A document can have up to ${MAX_DOCUMENT_CHARACTERS.toLocaleString()} characters.`);
    }
    try {
      // Anything that is not text, such as a PDF or a Word file, fails here.
      const content = new TextDecoder("utf-8", { fatal: true }).decode(await chosen.arrayBuffer());
      if (content.includes("\0")) throw new Error();
      put(text.current!, content);
      put(name.current!, chosen.name);
    } catch {
      setProblem(`“${chosen.name}” is not a plain text or Markdown file. Copy its text and paste it here instead.`);
    }
  }
  return (
    <div class={over ? "document-field document-field-over" : "document-field"}
      onDragOver={(event) => {
        if (!event.dataTransfer?.types.includes("Files")) return;
        event.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(event) => {
        if (!event.dataTransfer?.files.length) return;
        event.preventDefault();
        setOver(false);
        void read(event.dataTransfer.files[0]);
      }}>
      <label>
        Your document
        <textarea ref={text} name="documentText" rows={9} required
          placeholder="Paste a plan or another document here, or drop a text file."
          aria-describedby="document-help" />
      </label>
      <div class="document-field-row">
        <button type="button" class="btn btn-sm" onClick={() => file.current!.click()}>
          <FileText size={15} /> Choose a file…
        </button>
        <input ref={file} type="file" hidden aria-label="Document file" accept=".md,.markdown,.txt,text/plain,text/markdown"
          onChange={(event) => {
            const [chosen] = event.currentTarget.files ?? [];
            void read(chosen);
            // So that the same file can be chosen again after an edit.
            event.currentTarget.value = "";
          }} />
        <label class="document-name">
          <span>Name</span>
          <input ref={name} type="text" name="documentName" maxLength={200} placeholder="Optional" />
        </label>
      </div>
      {problem && <small class="field-error" role="alert">{problem}</small>}
      <small id="document-help">
        Codex and Claude each review it as written. If they object to something, Codex changes only those passages and both check again.
        That takes two calls, or five with changes. Your own file is never changed.
      </small>
    </div>
  );
}
