// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { mockBackend } from "../ipc/mock";
import { App } from "./App";
import { Store } from "./store";

beforeAll(() => {
  // rAF never fires usefully here, and pending frames outlive the test.
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

afterEach(cleanup);
// The track view's open state is kept between launches; each test starts afresh.
beforeEach(() => localStorage.clear());

const grid = () => within(screen.getByRole("grid"));

async function open() {
  const store = new Store(mockBackend(0));
  render(<App store={store} />);
  await store.start();
  await waitFor(() => grid().getByText("Tideline"));
  await waitFor(() => expect(store.entries.every((e) => !e.busy && e.applied)).toBe(true));
  return store;
}

const selectedRow = () => document.querySelector('[role="row"][aria-selected="true"]');

describe("App", () => {
  it("lists tracks, switches playlist, and shows Rules and History in place of the table, from the keys and the menu", async () => {
    const store = await open();
    // The bar carries no title: the sidebar shows what's open.
    expect(document.querySelector(".heading")).toBeNull();
    expect(store.title).toBe("All tracks");
    const sidebar = within(screen.getByRole("navigation", { name: "Library" }));
    fireEvent.click(sidebar.getByRole("button", { name: /Warm up/ }));
    await waitFor(() => grid().getByText("Salt Flats"));
    expect(grid().queryByText("Tideline")).toBeNull();
    await waitFor(() => expect(store.title).toBe("Warm up"));

    // Rules and History aren't in the sidebar: they're in the menu bar and ⌘K.
    expect(sidebar.queryByRole("button", { name: "Rules" })).toBeNull();
    expect(screen.queryByLabelText("Rules file")).toBeNull();
    fireEvent.keyDown(window, { key: "2", metaKey: true });
    expect((screen.getByLabelText("Rules file") as HTMLTextAreaElement).value).toContain("[[cue]]");
    expect(screen.queryByRole("grid")).toBeNull();
    expect(store.title).toBe("Rules");
    await store.menu("view_history");
    await screen.findByRole("region", { name: "History" });
    fireEvent.click(sidebar.getByRole("button", { name: /Warm up/ }));
    await waitFor(() => grid().getByText("Salt Flats"));
  });

  it("folds a playlist folder in the sidebar, and remembers it", async () => {
    await open();
    const sidebar = () => within(screen.getByRole("navigation", { name: "Library" }));
    expect(sidebar().getByRole("button", { name: /Peak time/ })).toBeTruthy();
    fireEvent.click(sidebar().getByRole("button", { name: "Sets" }));
    expect(sidebar().queryByRole("button", { name: /Peak time/ })).toBeNull();
    expect(sidebar().getByRole("button", { name: "Sets" }).getAttribute("aria-expanded")).toBe("false");
    cleanup();
    await open();
    expect(sidebar().queryByRole("button", { name: /Peak time/ })).toBeNull();
  });

  it("the sidebar's own lists: recently added and no cues, with counts", async () => {
    const store = await open();
    const sidebar = within(screen.getByRole("navigation", { name: "Library" }));
    expect(sidebar.getByRole("button", { name: /All tracks/ }).textContent).toContain("6");
    expect(sidebar.getByRole("button", { name: /Recently added/ }).textContent).toContain("2");
    // A list with nothing in it isn't shown.
    expect(sidebar.queryByRole("button", { name: /No cues/ })).toBeNull();
    fireEvent.click(sidebar.getByRole("button", { name: /Recently added/ }));
    expect(store.rows.map((e) => e.row.title)).toEqual(["Tideline", "Low Orbit"]);

    await store.deleteCue(store.current!.applied!.cues.find((c) => c.existing)!);
    fireEvent.click(sidebar.getByRole("button", { name: /No cues/ }));
    await waitFor(() => expect(store.rows.map((e) => e.row.title)).toEqual(["Tideline"]));
    expect(sidebar.getByRole("button", { name: /No cues/ }).textContent).toContain("1");
  });

  it("imports dropped songs into the library, shows them under Recently added, and lists what it left out", async () => {
    const backend = mockBackend(0);
    let dropped: (paths: string[]) => void = () => {};
    backend.onFileDrop = (listener) => {
      dropped = listener;
    };
    const store = new Store(backend);
    render(<App store={store} />);
    await store.start();
    await waitFor(() => grid().getByText("Tideline"));

    dropped(["/new/Fresh Cut.mp3", "/new/Tideline.mp3", "/new/cover.jpg"]);
    await waitFor(() => expect(store.rows.map((e) => e.row.title)).toContain("Fresh Cut"));
    expect(store.smart).toBe("recent");
    expect(store.current?.row.title).toBe("Fresh Cut");
    expect(store.current?.row.hot).toBe("A");
    const sheet = within(screen.getByRole("dialog", { name: "Import" }));
    expect(sheet.getByText(/Imported 1 track · 1 copy of tracks you have skipped/)).toBeTruthy();
    expect(sheet.getByRole("list", { name: "Duplicates" }).textContent).toContain("the same file as Example Artist – Tideline");
    expect(backend.calls).not.toContain("analyse /new/cover.jpg");
  });

  it("lists missing files and finds them again in a folder", async () => {
    const backend = mockBackend(0);
    backend.missing.add("2");
    const store = new Store(backend);
    render(<App store={store} />);
    await store.start();
    const sidebar = within(screen.getByRole("navigation", { name: "Library" }));
    await waitFor(() => expect(sidebar.getByRole("button", { name: /Missing files/ }).textContent).toContain("1"));
    fireEvent.click(sidebar.getByRole("button", { name: /Missing files/ }));
    expect(store.rows.map((e) => e.row.title)).toEqual(["Low Orbit"]);
    expect(within(grid().getAllByRole("row")[1]!).getByText("Missing")).toBeTruthy();
    await waitFor(() => expect(store.entries.every((e) => !e.busy)).toBe(true));

    await store.findMissing();
    await waitFor(() => expect(store.rows).toHaveLength(0));
    expect(sidebar.queryByRole("button", { name: /Missing files/ })).toBeNull();
    expect(store.status).toContain("Found 1 missing files");
  });

  it("rates with 0 to 5, toggles the library's own My Tags, and edits playlists from the palette", async () => {
    const backend = mockBackend(0);
    const store = new Store(backend);
    render(<App store={store} />);
    await store.start();
    await waitFor(() => expect(store.entries.every((e) => !e.busy)).toBe(true));

    // No track has a rating yet, so there's no Rating column.
    expect(screen.queryByRole("columnheader", { name: "Rating" })).toBeNull();
    fireEvent.keyDown(window, { key: "4" });
    await waitFor(() => expect(store.current?.row.rating).toBe(4));
    expect(
      within(selectedRow() as HTMLElement)
        .getByLabelText("4 stars")
        .querySelector(".unlit")?.textContent,
    ).toBe("★");
    expect(screen.getByRole("columnheader", { name: "Rating" })).toBeTruthy();
    // The track view's stars say the same, and clicking the lit one clears it.
    const stars = within(screen.getByRole("group", { name: "Rating" }));
    expect(stars.getAllByRole("button").map((b) => b.getAttribute("aria-pressed"))).toEqual(["true", "true", "true", "true", "false"]);
    fireEvent.click(stars.getByRole("button", { name: "2 stars" }));
    await waitFor(() => expect(store.current?.row.rating).toBe(2));
    fireEvent.click(stars.getByRole("button", { name: "2 stars" }));
    await waitFor(() => expect(store.current?.row.rating).toBe(0));

    // Only the track's own tags show; the rest are in the picker.
    const tags = within(screen.getByRole("group", { name: "My Tags" }));
    expect(tags.queryByText("Peak")).toBeNull();
    fireEvent.click(tags.getByRole("button", { name: "Tag" }));
    const situation = within(screen.getByRole("group", { name: "Situation" }));
    fireEvent.click(situation.getByRole("button", { name: "Peak" }));
    await waitFor(() => expect(store.current?.row.my_tags).toEqual(["Situation: Peak"]));
    expect(situation.getByRole("button", { name: "Peak" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(tags.getByRole("button", { name: "Remove tag Peak" }));
    await waitFor(() => expect(store.current?.row.my_tags).toEqual([]));

    const palette = () => within(screen.getByRole("dialog", { name: "Command palette" }));
    const type = (text: string) => fireEvent.change(palette().getByLabelText("Command or instruction"), { target: { value: text } });
    const pick = (label: string) => fireEvent.click(palette().getByRole("option", { name: label }));
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    type("Saturday");
    pick("New playlist “Saturday” with Tideline");
    await waitFor(() => expect(store.playlists.map((p) => p.path)).toContain("Saturday"));
    expect(store.playlists.find((p) => p.path === "Saturday")?.count).toBe(1);

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    type("add warm");
    pick("Add Tideline to Warm up");
    await waitFor(() => expect(store.playlists.find((p) => p.path === "Warm up")?.count).toBe(4));

    await store.choose(store.playlists.find((p) => p.path === "Saturday")!);
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    type("Sunday");
    pick("Rename Saturday to “Sunday”");
    await waitFor(() => expect(store.chosenPath).toBe("Sunday"));
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    type("delete playlist");
    pick("Delete playlist Sunday");
    await waitFor(() => expect(store.playlists.map((p) => p.path)).not.toContain("Sunday"));
  });

  it("edits the grid only from the track view, by hand", async () => {
    const backend = mockBackend(0);
    const store = new Store(backend);
    render(<App store={store} />);
    await store.start();
    await waitFor(() => expect(store.entries.every((e) => !e.busy)).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    const grid = within(screen.getByRole("group", { name: "Grid" }));
    fireEvent.click(grid.getByRole("button", { name: "+10 ms" }));
    await waitFor(() => expect(backend.calls).toContain('grid 1 {"kind":"shift","ms":10}'));
    fireEvent.change(grid.getByLabelText("Grid BPM"), { target: { value: "131" } });
    fireEvent.submit(grid.getByLabelText("Grid BPM"));
    await waitFor(() => expect(store.current?.row.bpm).toBe(131));
    // Nothing in the palette writes a grid.
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    fireEvent.change(screen.getByLabelText("Command or instruction"), { target: { value: "grid" } });
    const gridCommands = screen
      .queryAllByRole("option")
      .map((o) => o.textContent ?? "")
      .filter((text) => /grid/i.test(text) && !text.includes("“grid”"));
    expect(gridCommands).toEqual([]);
  });

  it("replaces a rekordbox stick once, after a confirmation, then updates it with its own playlists ticked", async () => {
    const backend = mockBackend(0);
    const store = new Store(backend);
    render(<App store={store} />);
    await store.start();
    await waitFor(() => grid().getByText("Tideline"));

    // The stick shows in the sidebar with what it holds.
    const sidebar = within(screen.getByRole("navigation", { name: "Library" }));
    await waitFor(() => expect(sidebar.getByRole("button", { name: /KF-USB/ }).textContent).toContain("rekordbox export, 40 tracks"));

    fireEvent.click(screen.getByRole("button", { name: /^Update KF-USB/ }));
    fireEvent.click(within(screen.getByRole("menu", { name: "Export" })).getByRole("menuitem", { name: "Replace KF-USB with kfbox…" }));
    const sheet = () => within(screen.getByRole("dialog", { name: "Export to USB" }));
    await waitFor(() => expect(sheet().getByRole("radio", { name: /KF-USB/ })).toHaveProperty("checked", true));
    fireEvent.click(sheet().getByRole("checkbox", { name: /Warm up/ }));
    await waitFor(() => expect(sheet().getByRole("note").textContent).toContain("its PIONEER and Contents folders are deleted"));
    fireEvent.click(sheet().getByRole("button", { name: "Replace with kfbox…" }));
    expect(backend.calls.some((c) => c.startsWith("usb"))).toBe(false);
    fireEvent.click(sheet().getByRole("button", { name: "Delete the rekordbox export and write kfbox's" }));
    await waitFor(() => expect(sheet().getByRole("status").textContent).toContain("3 tracks and 1 playlist on KF-USB"));
    expect(backend.calls).toContain("usb /Volumes/KF-USB 2 replace");
    await waitFor(() => expect(sidebar.getByRole("button", { name: /KF-USB/ }).textContent).toContain("kfbox export, 3 tracks"));

    // The stick is now behind the library by one track's cues: the Export button says so.
    await waitFor(() => expect(screen.getByRole("button", { name: /^Update KF-USB/ }).textContent).toBe("Update KF-USB1"));

    // Now an update: the stick's own playlist ticked, what changes said first, nothing taken off unless asked.
    await store.openSheet(null);
    fireEvent.click(screen.getByRole("button", { name: /^Update KF-USB/ }));
    fireEvent.click(within(screen.getByRole("menu", { name: "Export" })).getByRole("menuitem", { name: "Update KF-USB" }));
    await waitFor(() =>
      expect(sheet().getByLabelText("What changes").textContent).toBe("0 to add · 1 with new cues · 3 already there stay"),
    );
    expect(sheet().getByRole("checkbox", { name: /Warm up/ })).toHaveProperty("checked", true);
    expect(sheet().getByRole("checkbox", { name: /take off tracks/ })).toHaveProperty("checked", false);
    fireEvent.click(sheet().getByRole("button", { name: "Update" }));
    await waitFor(() => expect(backend.calls).toContain("usb /Volumes/KF-USB 2"));
  });

  it("lists the tracks whose drop the rules found early, and says why on the row", async () => {
    const store = await open();
    const sidebar = within(screen.getByRole("navigation", { name: "Library" }));
    expect(sidebar.getByRole("button", { name: /Early drops/ }).textContent).toContain("2");
    fireEvent.click(sidebar.getByRole("button", { name: /Early drops/ }));
    expect(store.rows.map((e) => e.row.title)).toEqual(["Glasshouse", "Night Shift"]);
    const flag = within(grid().getAllByRole("row")[1]!).getByLabelText("early drop?");
    expect(flag.getAttribute("title")).toContain("earlier than any drop cued by hand");

    // Once B and C are set by hand, the drop is no longer the rules' to doubt.
    const id = store.current!.id!;
    await store.saveCues("Set B and C", [
      { op: "add", track: id, slot: "B", start_secs: 30, name: "" },
      { op: "add", track: id, slot: "C", start_secs: 40, name: "" },
    ]);
    await waitFor(() => expect(store.rows.map((e) => e.row.title)).toEqual(["Night Shift"]));
  });

  it("walks the table by keyboard, and the docked track view follows and folds away with T", async () => {
    const store = await open();
    expect(selectedRow()?.textContent).toContain("Tideline");
    fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(selectedRow()?.textContent).toContain("Low Orbit");
    fireEvent.keyDown(window, { key: "End" });
    expect(selectedRow()?.textContent).toContain("Night Shift");
    fireEvent.keyDown(window, { key: "Home" });
    expect(selectedRow()?.textContent).toContain("Tideline");

    // Docked and open from the start: it follows the selection.
    expect(store.trackOpen).toBe(true);
    await waitFor(() => expect(within(screen.getByRole("region", { name: "Track" })).getByRole("heading").textContent).toBe("Tideline"));
    fireEvent.keyDown(window, { key: "ArrowDown" });
    await waitFor(() => expect(within(screen.getByRole("region", { name: "Track" })).getByRole("heading").textContent).toBe("Low Orbit"));

    fireEvent.keyDown(window, { key: "Enter" });
    await screen.findByLabelText("Waveform with cues");
    expect(store.player.key).toBe(store.current?.key);
    fireEvent.keyDown(window, { key: "t" });
    expect(screen.queryByRole("region", { name: "Track" })).toBeNull();
    expect(localStorage.getItem("kfbox.trackOpen")).toBe("false");
    expect(new Store(mockBackend(0)).trackOpen).toBe(false);
    fireEvent.keyDown(window, { key: "t" });
    await screen.findByRole("region", { name: "Track" });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(store.trackOpen).toBe(false);
  });

  it("plays by keyboard: Space, beat and bar seeks, cues, loop, queue and zoom", async () => {
    const store = await open();
    const { player } = store;
    fireEvent.keyDown(window, { key: " " });
    await waitFor(() => expect(player.playing).toBe(true));
    await waitFor(() => expect(player.track).not.toBeNull());
    fireEvent.keyDown(window, { key: " " });
    await waitFor(() => expect(player.playing).toBe(false));

    const beat = 60 / 132;
    await player.seek(0);
    fireEvent.keyDown(window, { key: "ArrowRight" });
    await waitFor(() => expect(player.position()).toBeCloseTo(beat, 3));
    fireEvent.keyDown(window, { key: "ArrowRight", shiftKey: true });
    await waitFor(() => expect(player.position()).toBeCloseTo(5 * beat, 3));
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    await waitFor(() => expect(player.position()).toBeCloseTo(4 * beat, 3));

    fireEvent.keyDown(window, { key: "d" });
    const groove = player.entry?.applied?.cues.find((c) => c.hot === 3)?.start_secs ?? -1;
    await waitFor(() => expect(player.position()).toBeCloseTo(groove, 3));
    // C is only what the rules would place, not a cue in rekordbox, so it isn't jumped to.
    fireEvent.keyDown(window, { key: "c" });
    expect(player.position()).toBeCloseTo(groove, 3);

    fireEvent.keyDown(window, { key: "l" });
    await waitFor(() => expect(player.looping).toBe(true));

    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "q" });
    expect(player.queue.map((e) => e.row.title)).toEqual(["Low Orbit"]);
    fireEvent.keyDown(window, { key: "]" });
    await waitFor(() => expect(player.key).toBe("/music/Low Orbit.mp3"));

    fireEvent.keyDown(window, { key: "+" });
    expect(store.zoomBars).toBe(8);
    fireEvent.keyDown(window, { key: "-" });
    expect(store.zoomBars).toBe(16);
  });

  it("Apply rules writes a track's cues straight in, and Cmd-Z undoes it", async () => {
    const store = await open();
    const dock = within(await screen.findByRole("region", { name: "Track" }));
    const pads = () =>
      within(dock.getByRole("list", { name: "Cues" }))
        .getAllByRole("listitem")
        .map((li) => li.textContent);
    // Pads A to D always; only cues in rekordbox fill them: the D every made-up track has.
    await waitFor(() => expect(pads()).toEqual(["A—", "B—", "C—", "Dmine · bar 73"]));
    // Apply rules is in the deck's ⋯ menu.
    fireEvent.click(dock.getByRole("button", { name: "More" }));
    const apply = within(screen.getByRole("menu", { name: "Track" })).getByRole("menuitem", { name: /Apply rules/ });
    expect(apply.getAttribute("title")).toBe("Fills 3 empty slots");
    fireEvent.click(apply);
    await waitFor(() => expect(store.current?.row.hot).toBe("ABCD"));
    // Saving is normal and isn't announced: the activity view stays as it was.
    expect(screen.getByRole("status").textContent).toBe("Ready");
    expect(store.title).toBe("All tracks");
    // Each cue says its name and its bar.
    expect(
      within(dock.getByRole("list", { name: "Cues" }))
        .getAllByRole("listitem")
        .map((li) => li.textContent),
    ).toEqual(["Astart · bar 1", "B8 to drop · bar 25", "Cdrop · bar 33", "Dmine · bar 73"]);

    fireEvent.keyDown(window, { key: "z", metaKey: true });
    await waitFor(() => expect(store.current?.row.hot).toBe("D"));
    fireEvent.keyDown(window, { key: "z", metaKey: true, shiftKey: true });
    await waitFor(() => expect(store.current?.row.hot).toBe("ABCD"));
  });

  it("the palette's commands filter as you type: apply rules to the list, then to the selection with ⌘R", async () => {
    const store = await open();
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const palette = within(screen.getByRole("dialog", { name: "Command palette" }));
    const commands = () =>
      within(palette.getByRole("group", { name: "Commands" }))
        .getAllByRole("option")
        .map((o) => o.textContent);
    expect(commands()).toContain("Settings…⌘,");
    fireEvent.change(palette.getByLabelText("Command or instruction"), { target: { value: "apply all" } });
    // What's typed could also name a new playlist; that comes after a command it matches.
    expect(commands()).toEqual([
      "Apply rules to all 6 with empty slots",
      "New playlist “apply all” with Tideline",
      "New folder “apply all”",
    ]);
    // A typed command comes before sending the words to the model, so Enter runs it.
    fireEvent.keyDown(palette.getByLabelText("Command or instruction"), { key: "Enter" });
    await waitFor(() => expect(store.entries.every((e) => e.row.hot === "ABCD")).toBe(true));
    expect(screen.queryByRole("dialog")).toBeNull();
    await store.chooseView("history");
    expect(store.history[0]?.summary).toBe("Apply rules to 6 tracks");

    await store.undo();
    await store.chooseView("tracks");
    fireEvent.keyDown(window, { key: "r", metaKey: true });
    await waitFor(() => expect(store.current?.row.hot).toBe("ABCD"));
    expect(store.entries.filter((e) => e.row.hot === "ABCD")).toHaveLength(1);
  });

  it("edits cues in the track view: rename, delete, and set at the playhead", async () => {
    const store = await open();
    const cues = within(await screen.findByRole("list", { name: "Cues" }));
    // The D every made-up track starts with is in rekordbox, so it can be edited.
    fireEvent.doubleClick(cues.getByText("mine · bar 73"));
    const input = cues.getByLabelText("Name of cue D");
    fireEvent.change(input, { target: { value: "groove" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(store.current?.applied?.cues.find((c) => c.hot === 3)?.name).toBe("groove"));

    fireEvent.click(cues.getByRole("button", { name: "Delete cue D" }));
    await waitFor(() => expect(store.current?.row.hot).toBe(""));

    fireEvent.keyDown(window, { key: " " });
    await waitFor(() => expect(store.player.track).not.toBeNull());
    await store.player.seek(10);
    fireEvent.keyDown(window, { key: "B", shiftKey: true });
    await waitFor(() => expect(store.current?.row.hot).toBe("B"));
    const b = store.current?.applied?.cues.find((c) => c.hot === 1);
    const beat = 60 / 132;
    expect(Math.abs((b?.start_secs ?? 0) / beat - Math.round((b?.start_secs ?? 0) / beat))).toBeLessThan(1e-6);
  });

  it("shows why a save failed and changes nothing", async () => {
    const backend = mockBackend(0);
    const store = new Store(backend);
    render(<App store={store} />);
    await store.start();
    await waitFor(() => expect(store.entries.every((e) => !e.busy && e.applied)).toBe(true));
    backend.rekordboxOpen = true;
    const dock = within(await screen.findByRole("region", { name: "Track" }));
    fireEvent.click(dock.getByRole("button", { name: "More" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Apply rules/ }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("rekordbox is running"));
    expect(store.current?.row.hot).toBe("D");
  });

  it("the API key goes in once, is only ever shown masked, and unlocks asking in the palette", async () => {
    const store = await open();
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    let palette = within(screen.getByRole("dialog", { name: "Command palette" }));
    const field = () => palette.getByLabelText("Command or instruction");
    fireEvent.change(field(), { target: { value: "redo the cues on this track" } });
    fireEvent.click(palette.getByRole("button", { name: "Add one in Settings" }));
    expect(screen.queryByRole("dialog", { name: "Command palette" })).toBeNull();

    const settings = within(screen.getByRole("dialog", { name: "Settings" }));
    const key = "sk-ant-test-never-shown";
    fireEvent.change(settings.getByLabelText("API key"), { target: { value: key } });
    fireEvent.click(settings.getByRole("button", { name: "Save" }));
    await waitFor(() => settings.getByText(/Saved in the Keychain/));
    expect(document.body.innerHTML).not.toContain(key);
    fireEvent.change(settings.getByLabelText("Model"), { target: { value: "claude-haiku-5-5" } });
    await waitFor(() => expect(store.assistant?.model).toBe("claude-haiku-5-5"));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    palette = within(screen.getByRole("dialog", { name: "Command palette" }));
    fireEvent.change(field(), { target: { value: "redo the cues on this track" } });
    const ask = within(palette.getByRole("group", { name: "Ask kfbox" }));
    expect(ask.getAllByRole("option").map((o) => o.textContent)).toEqual(["Run on Tideline↵", "Run on all 6 in All tracks⌘↵"]);
    fireEvent.keyDown(field(), { key: "Enter" });
    await waitFor(() => expect(palette.getByRole("status").textContent).toContain("Redid the cues on track 1"));
    expect(palette.getByRole("status").textContent).toContain("Applied the rules");
    await waitFor(() => expect(store.current?.row.hot).toBe("ABCD"));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();

    // It undoes like any other change.
    fireEvent.keyDown(window, { key: "z", metaKey: true });
    await waitFor(() => expect(store.current?.row.hot).toBe("D"));

    // ⌘↵ sends it for the whole list instead, with no single track as the context.
    const backend = (store as unknown as { backend: { asked: string[] } }).backend;
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    palette = within(screen.getByRole("dialog", { name: "Command palette" }));
    fireEvent.change(field(), { target: { value: "tidy the names" } });
    fireEvent.keyDown(field(), { key: "Enter", metaKey: true });
    await waitFor(() => expect(backend.asked.at(-1)).toContain("every track in the list on screen"));
  });

  it("the empty Rules view offers the wizard, which drafts, scores, saves, and undoes the save", async () => {
    const store = await open();
    await store.saveApiKey("sk-ant-test");
    expect(screen.queryByRole("note")).toBeNull();
    fireEvent.keyDown(window, { key: "2", metaKey: true });
    const offer = await screen.findByRole("note");
    fireEvent.click(within(offer).getByRole("button", { name: "Open the rules wizard" }));
    const wizard = within(screen.getByRole("dialog", { name: "Rules wizard" }));
    fireEvent.change(wizard.getByLabelText("How you cue"), { target: { value: "A on the first beat, C on the drop" } });
    fireEvent.click(wizard.getByRole("button", { name: "Draft my rules" }));
    const score = await wizard.findByRole("table", { name: "Score on your hand cues" });
    expect(score.textContent).toContain("A");
    expect(score.textContent).toContain("2 of 2");

    fireEvent.change(wizard.getByLabelText("More guidance"), { target: { value: "D at least 32 bars from the end" } });
    fireEvent.click(wizard.getByRole("button", { name: "Refine" }));
    await waitFor(() => expect(store.wizardBusy).toBe(false));

    store.setRules("# my old rules\n");
    fireEvent.click(wizard.getByRole("button", { name: "Save these rules" }));
    await waitFor(() => expect(store.rulesText).toContain("[[cue]]"));
    expect(screen.queryByRole("note")).toBeNull();
    fireEvent.click(wizard.getByRole("button", { name: "Undo last save" }));
    await waitFor(() => expect(store.rulesText).not.toBe(store.wizardTurn?.draft?.rules));
  });

  it("doesn't treat typing as player keys", async () => {
    const store = await open();
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    const input = screen.getByLabelText("Command or instruction");
    fireEvent.keyDown(input, { key: " " });
    fireEvent.keyDown(input, { key: "c" });
    expect(store.player.key).toBeNull();
  });

  it("the deck plays the selected track, says so in the toolbar, and its cue pads jump", async () => {
    const store = await open();
    const transport = within(screen.getByLabelText("Player"));
    fireEvent.click(transport.getByRole("button", { name: "Play" }));
    await waitFor(() => expect(store.player.playing).toBe(true));
    await waitFor(() => transport.getByRole("button", { name: "Pause" }));
    expect(screen.getByRole("status").textContent).toBe("Tideline · Example Artist");
    const d = within(screen.getByRole("list", { name: "Cues" })).getByText("mine · bar 73");
    fireEvent.click(d);
    const groove = store.player.entry?.applied?.cues.find((c) => c.hot === 3)?.start_secs ?? -1;
    await waitFor(() => expect(store.player.position()).toBeGreaterThanOrEqual(groove));
    // The deck's button pauses its own track.
    fireEvent.click(transport.getByRole("button", { name: "Pause" }));
    await waitFor(() => expect(store.player.playing).toBe(false));
  });

  it("brings the playing track back to the table and the deck from the activity view, without touching the playback", async () => {
    const store = await open();
    const backend = store.backend as ReturnType<typeof mockBackend>;
    const transport = within(screen.getByLabelText("Player"));
    fireEvent.click(transport.getByRole("button", { name: "Play" }));
    await waitFor(() => expect(store.player.playing).toBe(true));
    const playing = store.player.key;
    store.moveSelection(3);
    store.setQuery("Orbit");
    expect(store.selected).not.toBe(playing);
    const calls = backend.calls.length;
    fireEvent.click(screen.getByRole("status").closest(".activity-view")!);
    await waitFor(() => expect(store.selected).toBe(playing));
    expect(store.query).toBe("");
    expect(store.current?.key).toBe(playing);
    expect(store.player.playing).toBe(true);
    expect(backend.calls.slice(calls)).toEqual([]);
    expect(document.querySelector(`.rows .row[aria-selected="true"]`)?.textContent).toContain("Tideline");
  });

  it("the Inbox shows djq's candidates the library lacks, best first, analysed and cued, to add one or all", async () => {
    const store = await open();
    const sidebar = () => within(screen.getByRole("navigation", { name: "Library" }));
    const before = store.total ?? 0;

    // On by default, at the NAS's candidates.
    await waitFor(() => expect(sidebar().getByRole("button", { name: /Inbox/ }).textContent).toContain("3"));
    fireEvent.click(sidebar().getByRole("button", { name: /Inbox/ }));
    await waitFor(() => expect(grid().getByText("Bird in a Cage")).toBeTruthy());
    expect(screen.getByRole("toolbar", { name: "Inbox" }).textContent).toContain(
      "3 new songs in incoming-candidates · 2 already in the library",
    );
    // djq's best first, with its score and fit.
    expect([...document.querySelectorAll(".rows .row .c-fit")].map((c) => c.textContent)).toEqual([
      "0.86 peak",
      "0.71 warm-up",
      "0.64 closing",
    ]);
    // The rules run on each, as on any track.
    await waitFor(() => expect(store.entries.every((e) => !e.busy && e.applied)).toBe(true));
    expect(store.entries.every((e) => e.inbox && !e.id)).toBe(true);

    // Add the selected one: it leaves the Inbox and joins the library, as a change in History.
    store.select(store.entries.find((e) => e.row.title === "Lizard Lurker")!.key);
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(store.counts.inbox).toBe(2));
    expect(store.entries.map((e) => e.row.title)).not.toContain("Lizard Lurker");
    expect(store.total).toBe(before + 1);
    expect(store.status).toContain("Added 1 track");

    // Add all the rest.
    fireEvent.click(screen.getByRole("button", { name: "Add all 2" }));
    await waitFor(() => expect(store.counts.inbox).toBe(0));
    expect(screen.getByText(/Nothing new in the Inbox/)).toBeTruthy();
    await store.chooseView("history");
    expect(store.history.map((h) => h.summary).slice(0, 2)).toEqual([
      "Apply rules to 2 tracks",
      "Add 2 tracks from the Inbox, copied to ~/Music/DJ (undoing keeps the files)",
    ]);

    // Back in the library, the added songs are there.
    await store.chooseSmart("all");
    await waitFor(() => grid().getByText("Bird in a Cage"));
    expect(store.entries.find((e) => e.row.title === "Bird in a Cage")?.id).toBeTruthy();
  });

  it("X rejects the selected Inbox song for good, Undo takes it back, and the rejected list restores any", async () => {
    const store = await open();
    await store.chooseSmart("inbox");
    await waitFor(() => expect(store.entries.every((e) => !e.busy && e.applied)).toBe(true));
    expect(store.current?.row.title).toBe("Bird in a Cage");

    fireEvent.keyDown(window, { key: "x" });
    await waitFor(() => expect(store.entries.map((e) => e.row.title)).toEqual(["Dobermann (Original Mix)", "Lizard Lurker"]));
    // The next one is selected.
    expect(store.current?.row.title).toBe("Dobermann (Original Mix)");
    expect(store.counts.inbox).toBe(2);
    expect(store.status).toBe("Rejected Bird in a Cage");
    // It stays out when the Inbox is looked at again.
    await store.refreshInbox();
    expect(store.entries.map((e) => e.row.title)).not.toContain("Bird in a Cage");

    fireEvent.click(screen.getByRole("button", { name: "Undo reject" }));
    await waitFor(() => expect(store.entries.map((e) => e.row.title)).toContain("Bird in a Cage"));
    expect(store.current?.row.title).toBe("Bird in a Cage");

    // Two rejected, from the button and from ⌘K, then restored from the list.
    fireEvent.click(screen.getByRole("button", { name: "Reject" }));
    await waitFor(() => expect(store.counts.inbox).toBe(2));
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    fireEvent.change(screen.getByLabelText("Command or instruction"), { target: { value: "reject" } });
    fireEvent.click(await screen.findByRole("option", { name: /Reject Dobermann/ }));
    await waitFor(() => expect(store.counts.inbox).toBe(1));
    fireEvent.click(screen.getByRole("button", { name: "Undo reject" }));
    await waitFor(() => expect(store.counts.inbox).toBe(2));
    fireEvent.click(screen.getByRole("button", { name: "1 rejected" }));
    const list = within(await screen.findByRole("list", { name: "Rejected songs" }));
    expect(list.getByText("Bird in a Cage")).toBeTruthy();
    fireEvent.click(list.getByRole("button", { name: "Restore" }));
    await waitFor(() => expect(store.counts.inbox).toBe(3));
    expect(screen.getByText("Nothing is rejected.")).toBeTruthy();
  });

  it("while the NAS isn't mounted the Inbox shows its last look, unavailable, and comes back when it is", async () => {
    const store = await open();
    const backend = store.backend as ReturnType<typeof mockBackend>;
    await store.chooseSmart("inbox");
    await waitFor(() => expect(store.entries.every((e) => !e.busy && e.applied)).toBe(true));

    backend.inboxAvailable = false;
    backend.inboxChanged();
    await waitFor(() => expect(store.inboxAvailable).toBe(false));
    expect(store.entries).toHaveLength(3);
    expect(store.entries.every((e) => e.error === "the NAS isn't mounted" && e.path === "")).toBe(true);
    expect(screen.getByRole("toolbar", { name: "Inbox" }).textContent).toContain("the NAS isn't mounted");
    expect((screen.getByRole("button", { name: "Add" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Add all 3" }) as HTMLButtonElement).disabled).toBe(true);

    // Mounted again, and seen as soon as the window comes forward.
    backend.inboxAvailable = true;
    window.dispatchEvent(new Event("focus"));
    await waitFor(() => expect(store.inboxAvailable).toBe(true));
    expect(store.entries.every((e) => !e.error && e.path)).toBe(true);
  });

  it("Settings says how Music's DJ Library stands, and the first backfill waits for a yes", async () => {
    const store = await open();
    const backend = store.backend as ReturnType<typeof mockBackend>;
    store.openSheet("settings");
    await screen.findByText("3 songs to add when Music has the DJ Library open");
    backend.musicTell({ state: "approve", pending: 3, added: 0, note: "Music's DJ Library is missing 3 songs from your library folder" });
    fireEvent.click(await screen.findByRole("button", { name: "Add all 3" }));
    await screen.findByText("Music's DJ Library has every song in your library folder");
    backend.musicTell({ state: "copying", pending: 2, added: 1, note: "Music is copying files into its own folder" });
    fireEvent.click(await screen.findByRole("button", { name: "Resume" }));
    await waitFor(() => expect(store.music?.state).toBe("adding"));
  });

  it("hides and shows the sidebar from the toolbar and with Control-Command-S, and remembers it", async () => {
    const store = await open();
    fireEvent.click(screen.getByRole("button", { name: "Hide sidebar" }));
    expect(store.sidebarOpen).toBe(false);
    expect(document.querySelector(".app")?.classList.contains("no-sidebar")).toBe(true);
    expect(screen.queryByRole("navigation", { name: "Library" })).toBeNull();
    expect((store.backend as ReturnType<typeof mockBackend>).calls).toContain("sidebar false");
    expect(new Store(mockBackend(0)).sidebarOpen).toBe(false);
    fireEvent.keyDown(window, { key: "s", ctrlKey: true, metaKey: true });
    expect(store.sidebarOpen).toBe(true);
    await screen.findByRole("navigation", { name: "Library" });
  });

  it("searches from the toolbar's button or slash, in the palette: a track picked is selected and in view", async () => {
    const store = await open();
    expect(screen.queryByLabelText("Search tracks")).toBeNull();
    fireEvent.keyDown(window, { key: "/" });
    let input = screen.getByLabelText("Command or instruction");
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: "placeholder" } });
    const found = within(screen.getByRole("group", { name: "Tracks" }));
    expect(found.getAllByRole("option").map((o) => o.textContent)).toEqual(["Paper Engine · Placeholder", "Glasshouse · Placeholder"]);
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.queryByRole("dialog", { name: "Command palette" })).toBeNull();
    expect(selectedRow()?.textContent).toContain("Glasshouse");
    expect(store.rows).toHaveLength(6);
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    input = screen.getByLabelText("Command or instruction");
    fireEvent.change(input, { target: { value: "orbit" } });
    fireEvent.click(within(screen.getByRole("group", { name: "Tracks" })).getByRole("option", { name: /Low Orbit/ }));
    expect(store.current?.row.title).toBe("Low Orbit");
  });

  it("leaves keys alone while typing rules", async () => {
    const store = await open();
    fireEvent.keyDown(window, { key: "2", metaKey: true });
    const rules = screen.getByLabelText("Rules file");
    rules.focus();
    fireEvent.keyDown(rules, { key: "ArrowDown" });
    fireEvent.keyDown(rules, { key: "t" });
    expect(store.current?.row.title).toBe("Tideline");
    expect(store.trackOpen).toBe(true);
  });

  it("draws only the rows on screen in a large library, and follows the selection", async () => {
    const backend = mockBackend(0);
    const row = (i: number) => ({
      id: `${i}`,
      path: `/m/${i}.mp3`,
      title: `Track ${i}`,
      artist: "A",
      album: "",
      genre: "",
      bpm: 120,
      key: "",
      duration_secs: 60,
      added: "",
      hot: "",
      memory: 0,
      missing: false,
      rating: 0,
      my_tags: [],
    });
    backend.loadPlaylist = async () => Array.from({ length: 5000 }, (_, i) => row(i));
    const store = new Store(backend);
    render(<App store={store} />);
    await store.openLibrary();
    await waitFor(() => grid().getByText("Track 0"));
    const drawn = () => document.querySelectorAll(".rows .row").length;
    expect(drawn()).toBeLessThan(60);

    fireEvent.keyDown(window, { key: "End" });
    fireEvent.scroll(screen.getByRole("grid"));
    await waitFor(() => grid().getByText("Track 4999"));
    expect(drawn()).toBeLessThan(60);
    expect(grid().queryByText("Track 0")).toBeNull();
  });

  it("never moves the table when a row is clicked, only when the keyboard moves the selection out of view", async () => {
    const backend = mockBackend(0);
    backend.loadPlaylist = async () =>
      Array.from({ length: 120 }, (_, i) => ({
        id: `${i}`,
        path: `/m/${i}.mp3`,
        title: `Track ${i}`,
        artist: "A",
        album: "",
        genre: "",
        bpm: 120,
        key: "",
        duration_secs: 60,
        added: "",
        hot: "",
        memory: 0,
        missing: false,
        rating: 0,
        my_tags: [],
      }));
    const store = new Store(backend);
    render(<App store={store} />);
    await store.openLibrary();
    await waitFor(() => grid().getByText("Track 0"));
    const table = screen.getByRole("grid");
    // jsdom lays nothing out: the table is 400 px tall, scrolled to the middle.
    Object.defineProperty(table, "clientHeight", { configurable: true, value: 400 });
    table.scrollTop = 60 * 32;
    fireEvent.scroll(table);
    await waitFor(() => grid().getByText("Track 70"));
    const row = grid().getByText("Track 72").closest('[role="row"]') as HTMLElement;
    const placed = row.style.top;
    fireEvent.click(row);
    await waitFor(() => expect(store.current?.row.title).toBe("Track 72"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(table.scrollTop).toBe(60 * 32);
    expect((grid().getByText("Track 72").closest('[role="row"]') as HTMLElement).style.top).toBe(placed);
    // The keyboard moving it past the bottom scrolls just enough.
    for (let i = 0; i < 12; i++) fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(store.current?.row.title).toBe("Track 84");
    expect(table.scrollTop).toBe(85 * 32 - (400 - 28));
  });

  it("snaps clicks on the waveforms to a nearby cue or the beat, and S turns it off and it stays off", async () => {
    const store = await open();
    await waitFor(() => expect(store.gridSecs.length).toBeGreaterThan(0));
    const cue = store.current?.applied?.cues.find((c) => c.existing)?.start_secs ?? -1;
    const beats = store.gridSecs;
    // 10 points a second: within 8 points of the cue lands on it.
    expect(store.snapped(cue + 0.5, 10)).toEqual({ secs: cue, to: "cue" });
    // Further off, the nearest beat.
    const near = beats.reduce((best, b) => (Math.abs(b - (cue + 3)) < Math.abs(best - (cue + 3)) ? b : best));
    expect(store.snapped(cue + 3, 10)).toEqual({ secs: near, to: "beat" });
    const button = screen.getByRole("button", { name: "Snap" });
    expect(button.getAttribute("aria-pressed")).toBe("true");
    fireEvent.keyDown(window, { key: "s" });
    expect(store.snap).toBe(false);
    expect(button.getAttribute("aria-pressed")).toBe("false");
    expect(store.snapped(cue + 0.5, 10)).toEqual({ secs: cue + 0.5, to: null });
    expect(new Store(mockBackend(0)).snap).toBe(false);
    fireEvent.click(button);
    expect(store.snap).toBe(true);
  });

  it("switches the metronome from its button, K and the menu, keeps it and its level, and sends the loaded grid", async () => {
    const store = await open();
    const backend = store.backend as ReturnType<typeof mockBackend>;
    expect(store.metronome).toBe(false);
    const button = screen.getByRole("button", { name: "Metronome" });
    fireEvent.click(button);
    expect(button.getAttribute("aria-pressed")).toBe("true");
    expect(backend.calls.at(-1)).toBe("metronome on 1");
    fireEvent.keyDown(window, { key: "k" });
    expect(backend.calls.at(-1)).toBe("metronome off 1");
    await store.menu("toggle_metronome");
    expect(store.metronome).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    fireEvent.click(within(screen.getByRole("group", { name: "Metronome level" })).getByRole("button", { name: "Large" }));
    expect(backend.calls.at(-1)).toBe("metronome on 2");
    const again = new Store(mockBackend(0));
    expect([again.metronome, again.metronomeLevel]).toEqual([true, 2]);
    // Playing a track hands the engine that track's grid.
    fireEvent.click(within(screen.getByLabelText("Player")).getByRole("button", { name: "Play" }));
    await waitFor(() => expect(backend.calls.some((c) => /^metronome grid [1-9]/.test(c))).toBe(true));
    store.toggleMetronome();
    store.setMetronomeLevel(1);
  });

  it("right-clicking a row selects it and offers what fits it, in a native menu", async () => {
    const store = await open();
    const backend = store.backend as ReturnType<typeof mockBackend>;
    fireEvent.contextMenu(grid().getByText("Paper Engine"), { clientX: 40, clientY: 90 });
    expect(store.current?.row.title).toBe("Paper Engine");
    expect(backend.menuLabels()).toEqual([
      "Play",
      "Add to Queue",
      "-",
      "Apply Rules",
      "Add to Playlist ›",
      "Rating ›",
      "-",
      "Reveal in Finder",
    ]);
    backend.pick("Rating › ★★★");
    await waitFor(() => expect(store.current?.row.rating).toBe(3));
    fireEvent.contextMenu(grid().getByText("Paper Engine"));
    backend.pick("Add to Playlist › Warm up");
    await waitFor(() => expect(store.playlists.find((p) => p.path === "Warm up")?.count).toBe(4));
    fireEvent.contextMenu(grid().getByText("Paper Engine"));
    backend.pick("Reveal in Finder");
    expect(backend.calls).toContain("reveal /music/Paper Engine.mp3");

    // The header's: the columns, ticked, and the list's own order.
    fireEvent.contextMenu(screen.getByRole("columnheader", { name: "BPM" }));
    expect(backend.menuLabels()).toContain("Genre");
    backend.pick("Genre");
    expect(await screen.findByRole("columnheader", { name: "Genre" })).toBeTruthy();

    // A playlist's, in the sidebar.
    const sidebar = within(screen.getByRole("navigation", { name: "Library" }));
    fireEvent.contextMenu(sidebar.getByRole("button", { name: /Warm up/ }));
    backend.pick("Show Playlist");
    await waitFor(() => expect(store.chosenPath).toBe("Warm up"));

    // The deck's, and a cue pad's.
    fireEvent.contextMenu(screen.getByRole("region", { name: /Track|Deck/ }));
    backend.pick("Metronome");
    expect(store.metronome).toBe(true);
    const pad = await waitFor(() => {
      const found = document.querySelector(".cue-pad:not(.empty)");
      if (!found) throw new Error("no cue pad yet");
      return found as HTMLElement;
    });
    fireEvent.contextMenu(pad);
    expect(backend.menuLabels()).toEqual(["Play from Here", "Move the Playhead Here", "-", "Delete Cue"]);
  });

  it("the Inbox's rows say when each song arrived, sort by any column, and have their own menu", async () => {
    const store = await open();
    const backend = store.backend as ReturnType<typeof mockBackend>;
    await store.chooseSmart("inbox");
    await waitFor(() => expect(store.entries.every((e) => !e.busy && e.applied)).toBe(true));
    const added = [...document.querySelectorAll(".rows .row .c-added")].map((c) => c.textContent);
    expect(added).toHaveLength(3);
    for (const text of added) expect(text).toMatch(/^\d{1,2} Nov 2026, \d\d:\d\d$/);
    // Newest arrival first, then the other way; the library's own table keeps its order.
    fireEvent.click(screen.getByRole("columnheader", { name: "Added" }));
    expect(store.rows.map((e) => e.row.title)).toEqual(["Bird in a Cage", "Dobermann (Original Mix)", "Lizard Lurker"]);
    fireEvent.click(screen.getByRole("columnheader", { name: "Added ↓" }));
    expect(store.rows[0]?.row.title).toBe("Lizard Lurker");
    fireEvent.click(screen.getByRole("columnheader", { name: "Fit" }));
    expect(store.rows.map((e) => e.djq?.score)).toEqual([0.86, 0.71, 0.64]);
    await store.chooseSmart("all");
    expect(store.sort).toBeNull();
    await store.chooseSmart("inbox");
    expect(store.sort).toEqual({ column: "fit", descending: true });

    fireEvent.contextMenu(grid().getByText("Lizard Lurker"));
    expect(backend.menuLabels()).toEqual(["Play", "-", "Add to the Library", "Reject", "-", "Reveal in Finder", "Rejected Songs…"]);
    backend.pick("Reject");
    await waitFor(() => expect(store.counts.inbox).toBe(2));
    const sidebar = within(screen.getByRole("navigation", { name: "Library" }));
    fireEvent.contextMenu(sidebar.getByRole("button", { name: /Inbox/ }));
    backend.pick("Rejected Songs (1)…");
    expect(await screen.findByRole("list", { name: "Rejected songs" })).toBeTruthy();
  });

  it("drags playlists in and out of folders and round each other, and deletes a folder once it's empty", async () => {
    const store = await open();
    const backend = store.backend as ReturnType<typeof mockBackend>;
    const sidebar = () => within(screen.getByRole("navigation", { name: "Library" }));
    const paths = () => store.playlists.map((p) => p.path);
    const row = (name: RegExp) => sidebar().getByRole("button", { name });
    // A press, a move past the slop, the pointer over where it goes (a fraction of the row's height), and a let go.
    const drag = async (from: RegExp, to: RegExp | null, at: number) => {
      fireEvent.pointerDown(row(from), { button: 0, clientY: 0 });
      fireEvent.pointerMove(window, { clientY: 20 });
      if (to) fireEvent.pointerMove(row(to), { clientY: at });
      else fireEvent.pointerMove(sidebar().getByRole("heading", { name: "Playlists" }), { clientY: 0 });
      fireEvent.pointerUp(window);
      // The release's click isn't a click on what's under it.
      fireEvent.click(row(from));
    };
    expect(paths()).toEqual(["Sets", "Sets › Peak time", "Warm up"]);
    await store.choose(store.playlists.find((p) => p.path === "Sets › Peak time")!);

    // Peak time out of Sets, to the end of the top level; the list on screen follows it.
    await drag(/Peak time/, null, 0);
    await waitFor(() => expect(paths()).toEqual(["Sets", "Warm up", "Peak time"]));
    expect(store.chosenPath).toBe("Peak time");
    // Warm up into Sets, through the folder's middle.
    await drag(/Warm up/, /Sets/, 0.5);
    await waitFor(() => expect(paths()).toEqual(["Sets", "Sets › Warm up", "Peak time"]));
    // Peak time above Sets, through Sets' top.
    await drag(/Peak time/, /Sets/, 0);
    await waitFor(() => expect(paths()).toEqual(["Peak time", "Sets", "Sets › Warm up"]));

    // Sets can't go while it holds Warm up; out it comes, and then it can.
    fireEvent.contextMenu(row(/^Sets/));
    expect(backend.menuLabels()).toContain("Delete Folder (Drag Its Playlists Out First)");
    await drag(/Warm up/, /Peak time/, 1);
    await waitFor(() => expect(paths()).toEqual(["Peak time", "Warm up", "Sets"]));
    fireEvent.contextMenu(row(/^Sets/));
    backend.pick("Delete Folder");
    await waitFor(() => expect(paths()).toEqual(["Peak time", "Warm up"]));
    await store.chooseView("history");
    expect(store.history.map((h) => h.summary).slice(0, 2)).toEqual(["Delete playlist Sets", "Move Warm up"]);
  });

  it("exports all tracks to a stick, with or without playlists, and remembers it for that stick", async () => {
    const store = await open();
    const backend = store.backend as ReturnType<typeof mockBackend>;
    await store.openUsb();
    fireEvent.click(await screen.findByRole("checkbox", { name: /All tracks/ }));
    await waitFor(() => expect(store.usbPlan?.add).toBe(6));
    // Nothing else ticked is fine: all tracks is enough.
    for (const ticked of screen
      .getAllByRole("checkbox")
      .filter((c) => (c as HTMLInputElement).checked && !/All tracks/.test(c.parentElement?.textContent ?? ""))) {
      fireEvent.click(ticked);
    }
    await waitFor(() => expect(store.usbPlan?.add).toBe(6));
    // The stand-in stick holds rekordbox's export, so this replaces it, as its own button would after asking.
    await store.exportUsb(true);
    await waitFor(() => expect(store.usbReport?.tracks).toBe(6));
    store.openSheet(null);
    await store.openUsb();
    expect(store.usbAll).toBe(true);
    expect(backend.calls.some((c) => c.startsWith("usb /Volumes/KF-USB"))).toBe(true);
  });

  it("clicks select, double clicks open, and headers sort", async () => {
    const store = await open();
    fireEvent.click(grid().getByText("Paper Engine"));
    expect(store.current?.row.title).toBe("Paper Engine");
    fireEvent.doubleClick(grid().getByText("Paper Engine"));
    expect(store.trackOpen).toBe(true);
    fireEvent.click(screen.getByRole("columnheader", { name: "BPM" }));
    expect(store.rows[0]?.row.bpm).toBe(128);
    expect(screen.getByRole("columnheader", { name: "BPM ↑" }).getAttribute("aria-sort")).toBe("ascending");
  });
});
