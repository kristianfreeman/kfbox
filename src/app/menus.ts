import type { MenuEntry } from "../ipc/types";
import type { Cue, Drive, PlaylistItem } from "../ipc/types";
import { COLUMN_LABELS, METRONOME_LEVELS, ruleCuesFor, SMART_LABELS, type ColumnId, type Entry, type Smart, type Store } from "./store";

/** A context menu's item as built here: a command, one that ticks, a separator, or a submenu. */
export type Item =
  { label: string; run: () => unknown; enabled?: boolean; checked?: boolean } | "-" | { label: string; items: Item[]; enabled?: boolean };

/** A context menu, ready to show: its entries, and what each item's ID runs. */
export interface ContextMenu {
  entries: MenuEntry[];
  run: Map<string, () => unknown>;
}

/** Turns items into a menu to show, giving each command an ID, and drops separators at the ends or doubled. */
export function contextMenu(items: Item[]): ContextMenu {
  const run = new Map<string, () => unknown>();
  const convert = (list: Item[]): MenuEntry[] => {
    const entries: MenuEntry[] = [];
    for (const item of list) {
      if (item === "-") {
        if (entries.length && !("separator" in entries[entries.length - 1]!)) entries.push({ separator: true });
      } else if ("items" in item) {
        entries.push({ label: item.label, items: convert(item.items), enabled: item.enabled ?? item.items.length > 0 });
      } else {
        const id = String(run.size + 1);
        run.set(id, item.run);
        entries.push({
          id,
          label: item.label,
          enabled: item.enabled ?? true,
          ...(item.checked === undefined ? {} : { checked: item.checked }),
        });
      }
    }
    if (entries.length && "separator" in entries[entries.length - 1]!) entries.pop();
    return entries;
  };
  return { entries: convert(items), run };
}

const STAR_LABELS = ["No rating", "★", "★★", "★★★", "★★★★", "★★★★★"];

/** A track row's menu. The row is selected first, as in the Finder, so every item acts on it. */
export function rowMenu(store: Store, entry: Entry): Item[] {
  const play: Item = {
    label: store.player.key === entry.key && store.player.playing ? "Pause" : "Play",
    run: () => {
      store.openTrack();
      store.playPauseSelected();
    },
    enabled: Boolean(entry.path),
  };
  const reveal: Item = {
    label: "Reveal in Finder",
    run: () => store.revealInFinder(entry.path),
    enabled: Boolean(entry.path) && !entry.row.missing,
  };
  if (entry.inbox) {
    return [
      play,
      "-",
      { label: "Add to the Library", run: () => store.addSelectedFromInbox(), enabled: store.inboxAvailable && !store.saving },
      { label: "Reject", run: () => store.rejectSelected() },
      "-",
      reveal,
      { label: "Rejected Songs…", run: () => store.openRejected() },
    ];
  }
  const editable = store.editablePlaylist;
  const playlists = store.addablePlaylists.filter((p) => p.path !== editable?.path);
  const library = Boolean(entry.id) && store.libraryOpen;
  return [
    play,
    { label: "Add to Queue", run: () => store.enqueueSelected(), enabled: Boolean(entry.path) },
    "-",
    { label: "Apply Rules", run: () => store.applyRulesToSelected(), enabled: library && ruleCuesFor(entry) > 0 },
    { label: "Add to Playlist", items: library ? playlists.map((p) => ({ label: p.path, run: () => store.addToPlaylist(p) })) : [] },
    ...(editable && library ? [{ label: `Remove from ${editable.path.split(" › ").pop()}`, run: () => store.removeFromPlaylist() }] : []),
    {
      label: "Rating",
      enabled: library,
      items: STAR_LABELS.map((label, stars) => ({ label, run: () => store.rate(stars), checked: entry.row.rating === stars })),
    },
    "-",
    reveal,
  ];
}

/** The table header's menu: which columns show, and going back to the list's own order. */
export function headerMenu(store: Store): Item[] {
  return [
    ...(Object.keys(COLUMN_LABELS) as ColumnId[]).map((id) => ({
      label: COLUMN_LABELS[id],
      run: () => store.toggleColumn(id),
      checked: store.columns.includes(id),
    })),
    "-",
    { label: "Unsorted (the List's Own Order)", run: () => store.setSort(null), enabled: store.sort !== null },
  ];
}

/** What a sidebar item is. */
export type SidebarTarget =
  | { kind: "smart"; smart: Smart }
  | { kind: "inbox" }
  | { kind: "playlist"; playlist: PlaylistItem }
  | { kind: "folder"; playlist: PlaylistItem }
  | { kind: "drive"; drive: Drive };

/** A sidebar item's menu. */
export function sidebarMenu(store: Store, target: SidebarTarget): Item[] {
  switch (target.kind) {
    case "smart":
      return [
        { label: `Show ${SMART_LABELS[target.smart]}`, run: () => store.chooseSmart(target.smart) },
        ...(target.smart === "missing" ? [{ label: "Find Missing Files in a Folder…", run: () => store.findMissing() }] : []),
      ];
    case "inbox":
      return [
        { label: "Show Inbox", run: () => store.chooseSmart("inbox") },
        { label: "Look Again", run: () => store.refreshInbox() },
        "-",
        { label: `Rejected Songs (${store.inboxRejected})…`, run: () => store.openRejected() },
        { label: "Inbox Settings…", run: () => store.openSheet("settings") },
        "-",
        { label: "Reveal in Finder", run: () => store.revealInFinder(store.inboxSettings?.folder ?? ""), enabled: store.inboxAvailable },
      ];
    case "playlist":
      return [
        { label: "Show Playlist", run: () => store.choose(target.playlist) },
        "-",
        { label: "Export to USB…", run: () => store.openUsb(), enabled: store.libraryOpen },
        "-",
        {
          label: "Delete Playlist",
          // The playlist is shown first, so what's deleted is what's on screen; History can bring it back.
          run: async () => {
            await store.choose(target.playlist);
            await store.deletePlaylist();
          },
          enabled: store.libraryOpen && !target.playlist.smart,
        },
      ];
    case "folder": {
      const open = !store.collapsed.includes(target.playlist.path);
      const empty = !store.playlists.some((p) => p.path.startsWith(`${target.playlist.path} › `));
      return [
        { label: open ? "Collapse" : "Expand", run: () => store.toggleFolder(target.playlist.path) },
        "-",
        {
          label: empty ? "Delete Folder" : "Delete Folder (Drag Its Playlists Out First)",
          run: () => store.deleteFolder(target.playlist),
          enabled: empty && store.libraryOpen,
        },
      ];
    }
    case "drive":
      return [
        { label: "Export to USB…", run: () => store.openUsb(target.drive) },
        { label: "Reveal in Finder", run: () => store.revealInFinder(target.drive.path) },
      ];
  }
}

/** The deck's menu: the transport, cues at the playhead, and the waveform's own switches. */
export function deckMenu(store: Store): Item[] {
  const entry = store.current;
  const here = Boolean(entry) && store.player.key === entry?.key;
  const savable = here && Boolean(entry?.id) && store.libraryOpen;
  return [
    { label: here && store.player.playing ? "Pause" : "Play", run: () => store.playPauseSelected(), enabled: Boolean(entry?.path) },
    { label: "Back to Start", run: () => store.player.restart(), enabled: here },
    "-",
    { label: "Set Memory Cue at Playhead", run: () => store.setCueAtPlayhead("memory"), enabled: savable },
    {
      label: "Set Hot Cue at Playhead",
      enabled: savable,
      items: "ABCDEFGH".split("").map((slot) => ({ label: slot, run: () => store.setCueAtPlayhead(slot) })),
    },
    {
      label: "Apply Rules",
      run: () => store.applyRulesToSelected(),
      enabled: Boolean(entry?.id) && entry !== undefined && ruleCuesFor(entry) > 0,
    },
    "-",
    { label: "Snap to Cues and Beats", run: () => store.toggleSnap(), checked: store.snap },
    { label: "Metronome", run: () => store.toggleMetronome(), checked: store.metronome },
    {
      label: "Metronome Level",
      items: METRONOME_LEVELS.map((name, level) => ({
        label: name,
        run: () => store.setMetronomeLevel(level),
        checked: store.metronomeLevel === level,
      })),
    },
    "-",
    { label: "Zoom In", run: () => store.zoomBy(2) },
    { label: "Zoom Out", run: () => store.zoomBy(0.5) },
  ];
}

/** A cue's menu, on its pad or its flag on the waveform. */
export function cueMenu(store: Store, cue: Cue): Item[] {
  const saved = cue.existing && cue.id !== null;
  return [
    { label: "Play from Here", run: () => store.playFrom(cue.start_secs) },
    { label: "Move the Playhead Here", run: () => store.seekInView(cue.start_secs) },
    "-",
    { label: "Delete Cue", run: () => store.deleteCue(cue), enabled: saved && !store.saving },
  ];
}
