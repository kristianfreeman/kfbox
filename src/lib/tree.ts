import type { PlaylistItem } from "../ipc/types";

const SEPARATOR = " › ";

/** Where a playlist is dropped in the sidebar: before, after or into another, or at the end of the top level. */
export type Drop = { index: number; place: "before" | "after" | "into" } | { place: "end" };

/** A move for the library to make: into the folder at `folder` (`null` for the top), at `position` among its others
 * once the moved one is lifted out, or last. */
export interface Move {
  folder: number | null;
  position: number | null;
}

const parentPath = (path: string) => path.split(SEPARATOR).slice(0, -1).join(SEPARATOR);
const within = (path: string, of: string) => path === of || path.startsWith(of + SEPARATOR);

/** The move a drop makes, or null for one that would change nothing or put a folder inside itself. */
export function dropMove(playlists: PlaylistItem[], dragged: number, drop: Drop): Move | null {
  const moving = playlists.find((p) => p.index === dragged);
  if (!moving) return null;
  let parent: string;
  let position: number | null;
  if (drop.place === "end") {
    parent = "";
    position = null;
  } else {
    const target = playlists.find((p) => p.index === drop.index);
    if (!target || within(target.path, moving.path)) return null;
    if (drop.place === "into") {
      if (!target.folder) return null;
      parent = target.path;
      position = null;
    } else {
      parent = parentPath(target.path);
      const siblings = playlists.filter((p) => p.index !== dragged && parentPath(p.path) === parent);
      position = siblings.findIndex((p) => p.index === target.index) + (drop.place === "after" ? 1 : 0);
    }
  }
  const folder = parent === "" ? null : (playlists.find((p) => p.folder && p.path === parent)?.index ?? null);
  if (parent !== "" && folder === null) return null;
  // Already there: same folder, and the same place in it (or last, for an append).
  if (parentPath(moving.path) === parent) {
    const siblings = playlists.filter((p) => parentPath(p.path) === parent);
    const now = siblings.findIndex((p) => p.index === dragged);
    if ((position ?? siblings.length - 1) === now) return null;
  }
  return { folder, position };
}

/** A playlist's path once moved under `parent` (empty for the top), and so a path inside it. */
export function movedPath(path: string, moved: string, parent: string): string {
  if (!within(path, moved)) return path;
  const name = moved.split(SEPARATOR).pop() ?? moved;
  return (parent ? parent + SEPARATOR + name : name) + path.slice(moved.length);
}
