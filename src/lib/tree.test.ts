import { describe, expect, it } from "vitest";

import type { PlaylistItem } from "../ipc/types";
import { dropMove, movedPath } from "./tree";

const item = (index: number, path: string, folder = false): PlaylistItem => ({ index, path, folder, count: 0, smart: false });

// Sets/ (Peak time, Closing), Warm up, Vibe/ (Dark)
const playlists = [
  item(0, "Sets", true),
  item(1, "Sets › Peak time"),
  item(2, "Sets › Closing"),
  item(3, "Warm up"),
  item(4, "Vibe", true),
  item(5, "Vibe › Dark"),
];

describe("dropping a playlist in the sidebar", () => {
  it("goes before or after a row, among that row's siblings", () => {
    // Warm up before Sets: first at the top.
    expect(dropMove(playlists, 3, { index: 0, place: "before" })).toEqual({ folder: null, position: 0 });
    // Dark after Peak time: into Sets, second.
    expect(dropMove(playlists, 5, { index: 1, place: "after" })).toEqual({ folder: 0, position: 1 });
    // Closing before Peak time: a reorder inside Sets.
    expect(dropMove(playlists, 2, { index: 1, place: "before" })).toEqual({ folder: 0, position: 0 });
  });

  it("goes into a folder last, or to the end of the top level", () => {
    expect(dropMove(playlists, 3, { index: 4, place: "into" })).toEqual({ folder: 4, position: null });
    expect(dropMove(playlists, 5, { place: "end" })).toEqual({ folder: null, position: null });
  });

  it("does nothing where nothing would change, or a folder would go inside itself", () => {
    expect(dropMove(playlists, 3, { index: 3, place: "before" })).toBeNull();
    expect(dropMove(playlists, 1, { index: 2, place: "before" })).toBeNull();
    expect(dropMove(playlists, 5, { index: 4, place: "into" })).toBeNull();
    expect(dropMove(playlists, 4, { index: 5, place: "after" })).toBeNull();
    expect(dropMove(playlists, 0, { index: 0, place: "into" })).toBeNull();
    expect(dropMove(playlists, 1, { index: 3, place: "into" })).toBeNull();
  });

  it("names a moved playlist, and what's in a moved folder, by where it went", () => {
    expect(movedPath("Vibe › Dark", "Vibe › Dark", "")).toBe("Dark");
    expect(movedPath("Vibe › Dark", "Vibe", "Sets")).toBe("Sets › Vibe › Dark");
    expect(movedPath("Warm up", "Vibe", "Sets")).toBe("Warm up");
  });
});
