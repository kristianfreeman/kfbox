import {
  ChevronDown,
  ChevronRight,
  CircleDashed,
  Clock,
  FileQuestionMark,
  Folder,
  Inbox,
  ListFilter,
  ListMusic,
  Music,
  TriangleAlert,
  Usb,
  type LucideIcon,
} from "lucide-react";

import { sidebarMenu, type SidebarTarget } from "../app/menus";
import { SMART_LABELS, type Smart, type Store } from "../app/store";
import { useEffect, useRef, useState, type MouseEvent, type PointerEvent } from "react";

import { dropMove, type Drop } from "../lib/tree";
import type { PlaylistItem } from "../ipc/types";
import { stickLine } from "./Sheets";

const SEPARATOR = " › ";

/** The library's own lists. All tracks and Recently added are always there; the rest only when they hold something. */
const LISTS: { id: Smart; icon: LucideIcon; always?: boolean; warn?: boolean }[] = [
  { id: "all", icon: Music, always: true },
  { id: "recent", icon: Clock, always: true },
  { id: "nocues", icon: CircleDashed },
  { id: "early", icon: TriangleAlert, warn: true },
  { id: "missing", icon: FileQuestionMark },
];

const ICON = { size: 15, strokeWidth: 1.75, "aria-hidden": true } as const;

/** Playlists inside a folded folder are hidden. */
function hidden(playlist: PlaylistItem, collapsed: string[]): boolean {
  return collapsed.some((folder) => playlist.path.startsWith(folder + SEPARATOR));
}

/** How far the pointer moves before a press on a playlist becomes a drag. */
const DRAG_SLOP = 4;

/** Where on a row the pointer is: the top or bottom of a playlist, or the top, middle or bottom of a folder. */
function placeOn(event: PointerEvent<HTMLElement>, folder: boolean): "before" | "after" | "into" {
  const rect = event.currentTarget.getBoundingClientRect();
  const y = (event.clientY - rect.top) / (rect.height || 1);
  if (!folder) return y < 0.5 ? "before" : "after";
  return y < 0.25 ? "before" : y > 0.75 ? "after" : "into";
}

/** Dragging playlists and folders in the sidebar: where it started, whether it's moving yet, and where it would land. */
function useDrag(store: Store) {
  const [dragging, setDragging] = useState<{ index: number; y: number; moving: boolean } | null>(null);
  const [drop, setDrop] = useState<Drop | null>(null);
  // The click that ends a drag isn't a click on what's under it.
  const dragged = useRef(false);
  useEffect(() => {
    if (!dragging) return;
    const move = (event: globalThis.PointerEvent) => {
      if (!dragging.moving && Math.abs(event.clientY - dragging.y) > DRAG_SLOP) setDragging({ ...dragging, moving: true });
    };
    const up = () => {
      if (dragging.moving) {
        dragged.current = true;
        if (drop) void store.movePlaylist(dragging.index, drop);
      }
      setDragging(null);
      setDrop(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setDragging(null);
      setDrop(null);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("keydown", escape);
    };
  }, [dragging, drop, store]);
  const moving = dragging?.moving ? dragging.index : null;
  // Only a drop that would move something is shown.
  const landing = moving !== null && drop && dropMove(store.playlists, moving, drop) ? drop : null;
  return {
    moving,
    landing,
    /** A press on a playlist or folder, which may become a drag. */
    press: (playlist: PlaylistItem) => (event: PointerEvent<HTMLElement>) => {
      if (event.button !== 0 || !store.libraryOpen) return;
      setDragging({ index: playlist.index, y: event.clientY, moving: false });
    },
    /** The pointer over a row while dragging. */
    over: (playlist: PlaylistItem) => (event: PointerEvent<HTMLElement>) => {
      if (moving === null) return;
      event.stopPropagation();
      setDrop({ index: playlist.index, place: placeOn(event, playlist.folder) });
    },
    /** The pointer off every row, such as below the playlists: the end of the top level. Over the library's own
     * lists, nowhere. */
    below: (event: PointerEvent<HTMLElement>) => {
      if (moving === null) return;
      setDrop((event.target as HTMLElement).closest(".source") ? null : { place: "end" });
    },
    /** Whether a click is the end of a drag, and so not a click. */
    wasDrag: () => {
      const was = dragged.current;
      dragged.current = false;
      return was;
    },
  };
}

export function Sidebar({ store, away = false }: { store: Store; away?: boolean }) {
  const onTracks = store.view === "tracks";
  const drag = useDrag(store);
  const dropClass = (playlist: PlaylistItem) => {
    const landing = drag.landing;
    const marks = [drag.moving === playlist.index ? "dragging" : ""];
    if (landing && landing.place !== "end" && landing.index === playlist.index) marks.push(`drop-${landing.place}`);
    return marks.filter(Boolean).join(" ");
  };
  const lists = LISTS.filter((list) => list.always || store.counts[list.id] > 0);
  const menu = (target: SidebarTarget) => (event: MouseEvent) => {
    event.preventDefault();
    store.showMenu(sidebarMenu(store, target), event.clientX, event.clientY);
  };
  return (
    <nav
      className={drag.moving !== null ? "sidebar dragging-playlist" : "sidebar"}
      aria-label="Library"
      aria-hidden={away || undefined}
      inert={away || undefined}
      onPointerMove={drag.below}
    >
      <h2>Library</h2>
      {lists.map(({ id, icon: Icon, warn }) => (
        <button
          key={id}
          className={warn ? "source warn" : "source"}
          aria-current={onTracks && store.chosenPath === null && store.smart === id}
          onClick={() => void store.chooseSmart(id)}
          onContextMenu={menu({ kind: "smart", smart: id })}
        >
          <Icon {...ICON} />
          <span className="name">{SMART_LABELS[id]}</span>
          <span className="count">{store.counts[id]}</span>
        </button>
      ))}
      {store.inboxOn && (
        <button
          className="source"
          aria-current={onTracks && store.inboxShown}
          title={store.inboxSettings?.folder ?? undefined}
          onClick={() => void store.chooseSmart("inbox")}
          onContextMenu={menu({ kind: "inbox" })}
        >
          <Inbox {...ICON} />
          <span className="name">{SMART_LABELS.inbox}</span>
          <span className="count">{store.counts.inbox}</span>
        </button>
      )}
      {store.playlists.length > 0 && <h2>Playlists</h2>}
      {store.playlists
        .filter((playlist) => !hidden(playlist, store.collapsed))
        .map((playlist) => {
          const parts = playlist.path.split(SEPARATOR);
          const indent = { paddingLeft: `${8 + (parts.length - 1) * 14}px` };
          const name = parts[parts.length - 1];
          if (playlist.folder) {
            const shut = store.collapsed.includes(playlist.path);
            const Chevron = shut ? ChevronRight : ChevronDown;
            return (
              <button
                className={`source folder ${dropClass(playlist)}`}
                style={indent}
                key={playlist.path}
                aria-expanded={!shut}
                onClick={() => !drag.wasDrag() && store.toggleFolder(playlist.path)}
                onContextMenu={menu({ kind: "folder", playlist })}
                onPointerDown={drag.press(playlist)}
                onPointerMove={drag.over(playlist)}
              >
                <Chevron size={12} strokeWidth={2} aria-hidden="true" className="chevron" />
                <Folder {...ICON} />
                <span className="name">{name}</span>
              </button>
            );
          }
          const Icon = playlist.smart ? ListFilter : ListMusic;
          return (
            <button
              className={`source ${dropClass(playlist)}`}
              style={indent}
              key={playlist.path}
              aria-current={onTracks && store.chosenPath === playlist.path}
              onClick={() => !drag.wasDrag() && void store.choose(playlist)}
              onContextMenu={menu({ kind: "playlist", playlist })}
              onPointerDown={drag.press(playlist)}
              onPointerMove={drag.over(playlist)}
            >
              <span className="chevron-space" />
              <Icon {...ICON} />
              <span className="name">{name}</span>
              <span className="count">{playlist.count}</span>
            </button>
          );
        })}
      {drag.landing?.place === "end" && <div className="drop-end-line" aria-hidden="true" />}
      {store.drives.length > 0 && <h2>Devices</h2>}
      {store.drives.map((drive) => {
        const behind = store.behind[drive.path] ?? 0;
        return (
          <button
            key={drive.path}
            className="source device"
            title={`${drive.path} · ${stickLine(drive)}`}
            onClick={() => void store.openUsb(drive)}
            onContextMenu={menu({ kind: "drive", drive })}
          >
            <Usb {...ICON} />
            <span className="name">
              {drive.name}
              <span className="device-line">
                {stickLine(drive)}
                {drive.total_bytes ? ` · ${(drive.free_bytes / 1e9).toFixed(0)} GB free` : ""}
              </span>
            </span>
            {behind > 0 && (
              <span className="count behind" title={`${behind} to update`}>
                <span className="dot" aria-hidden="true" />
                {behind}
              </span>
            )}
          </button>
        );
      })}
    </nav>
  );
}
