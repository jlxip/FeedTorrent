interface SourceFile {
  path: string[];
  source: string;
  length: number;
  modified: string;
}
interface FilesEntry {
  kind: 'files';
  name: string;
  files: SourceFile[];
  linked: boolean;
  copy: boolean;
}
export type TorrentEntry =
  | { kind: 'torrent'; name: string; data: number[]; original?: SourceFile }
  | {
      kind: 'stored_torrent';
      name: string;
      data: { sha256: string; infohash: string; length: number; source: string };
      original?: SourceFile;
    };
type Entry = FilesEntry | { kind: 'page'; page: number } | TorrentEntry;
export interface Page {
  id: number;
  title: string;
  body: string;
  entries: Entry[];
}
export interface Draft {
  root: number;
  pages: Page[];
}

export function addPage(draft: Draft, parent: Page, reserved?: ReadonlySet<number>) {
  const ids = draft.pages.map((p) => p.id);
  let id = Math.max(...ids) + 1;
  if (!Number.isSafeInteger(id)) id = 1;
  while (ids.includes(id) || reserved?.has(id)) id = id === Number.MAX_SAFE_INTEGER ? 1 : id + 1;
  draft.pages.push({ id, title: 'Untitled page', body: '', entries: [] });
  parent.entries.push({ kind: 'page', page: id });
  return id;
}

export function moveEntryUp(page: Page, index: number, previous = index - 1) {
  const entries = page.entries;
  if (previous < 0 || previous >= index || index >= entries.length) return false;
  [entries[previous], entries[index]] = [entries[index], entries[previous]];
  return true;
}

export function removeEntry(draft: Draft, page: Page, index: number) {
  page.entries.splice(index, 1);
  const reachable = new Set<number>();
  function visit(id: number) {
    if (reachable.has(id)) return;
    reachable.add(id);
    for (const entry of draft.pages.find((p) => p.id === id)?.entries ?? [])
      if (entry.kind === 'page') visit(entry.page);
  }
  visit(draft.root);
  draft.pages = draft.pages.filter((p) => reachable.has(p.id));
}
