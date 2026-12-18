// Parses `git diff -U0` into the lines each file changed on the branch (line numbers in the branch's version).

export interface FileDiff {
  file: string;
  /** For a rename, the old path. */
  from?: string;
  status: "added" | "modified" | "deleted" | "renamed";
  /** Lines added or changed, in the new file. */
  changed: number[];
  /** Where lines were only removed: the new-file line just after the removal (a removal touches its neighbours). */
  removedAt: number[];
}

export function parseDiff(text: string): FileDiff[] {
  const out: FileDiff[] = [];
  let cur: FileDiff | null = null;
  for (const line of text.split("\n")) {
    const head = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
    if (head) {
      cur = { file: head[2], status: "modified", changed: [], removedAt: [] };
      if (head[1] !== head[2]) { cur.from = head[1]; cur.status = "renamed"; }
      out.push(cur);
      continue;
    }
    if (!cur) continue;
    if (line.startsWith("new file mode")) cur.status = "added";
    else if (line.startsWith("deleted file mode")) cur.status = "deleted";
    else if (line.startsWith("rename from ")) { cur.from = line.slice(12); cur.status = "renamed"; }
    else if (line.startsWith("rename to ")) cur.file = line.slice(10);
    else if (line.startsWith("+++ ") && line !== "+++ /dev/null") cur.file = line.slice(4).replace(/^b\//, "");
    else {
      const h = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!h) continue;
      const oldCount = h[1] === undefined ? 1 : Number(h[1]);
      const start = Number(h[2]);
      const count = h[3] === undefined ? 1 : Number(h[3]);
      for (let i = 0; i < count; i++) cur.changed.push(start + i);
      if (count === 0 && oldCount > 0) cur.removedAt.push(start + 1);
    }
  }
  return out;
}
