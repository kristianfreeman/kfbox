import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { LogicalPosition } from "@tauri-apps/api/dpi";
import { CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu } from "@tauri-apps/api/menu";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open, save } from "@tauri-apps/plugin-dialog";

import type { Backend } from "./backend";
import type {
  Analysis,
  Applied,
  AssistantSettings,
  AutoCueEvent,
  Drive,
  HistoryEntry,
  ImportReport,
  Inbox,
  InboxSettings,
  LibraryChange,
  MenuEntry,
  MusicStatus,
  Rejected,
  Listing,
  PlayerTick,
  QuickResult,
  Saved,
  Score,
  Track,
  TrackRow,
  UsbPlan,
  UsbProgress,
  UsbReport,
  WizardTurn,
} from "./types";

const XML_FILTER = [{ name: "rekordbox XML", extensions: ["xml"] }];

/** How long a context menu's resources are kept after it closes, for an action still on its way. */
const MENU_KEPT_MS = 5000;

/** A context menu's items as Tauri's, each calling `choose` with its ID when picked. */
async function menuItems(
  entries: MenuEntry[],
  choose: (id: string) => void,
): Promise<(MenuItem | CheckMenuItem | PredefinedMenuItem | Submenu)[]> {
  return Promise.all(
    entries.map(async (entry) => {
      if ("separator" in entry) return PredefinedMenuItem.new({ item: "Separator" });
      if ("items" in entry)
        return Submenu.new({ text: entry.label, enabled: entry.enabled ?? true, items: await menuItems(entry.items, choose) });
      const options = {
        id: `context:${entry.id}:${Math.random()}`,
        text: entry.label,
        enabled: entry.enabled ?? true,
        action: () => choose(entry.id),
      };
      return entry.checked === undefined ? MenuItem.new(options) : CheckMenuItem.new({ ...options, checked: entry.checked });
    }),
  );
}

export const tauriBackend: Backend = {
  loadRules: () => invoke<string>("load_rules"),
  defaultRules: () => invoke<string>("default_rules"),
  initialPaths: () => invoke<string[]>("initial_paths"),
  openLibrary: () => invoke<Listing>("open_rekordbox_library"),
  openXml: (path) => invoke<Listing>("open_rekordbox", { path }),
  loadPlaylist: (index) => invoke<TrackRow[]>("load_playlist", { index }),
  analyse: (path) => invoke<Analysis>("analyse", { path }),
  analyseRekordbox: (id) => invoke<Analysis>("analyse_rekordbox", { id }),
  trackDetail: (path) => invoke<Track>("track_detail", { path }),
  applyRules: (rules, save) => invoke<[string, Applied][]>("apply_rules", { rules, save }),
  waveform: (path) => invoke<number[]>("waveform", { path }),
  playerLoad: (path) => invoke<number>("player_load", { path }),
  playerPlay: () => invoke<void>("player_play"),
  playerPause: () => invoke<void>("player_pause"),
  playerSeek: (secs) => invoke<void>("player_seek", { secs }),
  playerSetLoop: (from, to) => invoke<void>("player_set_loop", { from, to }),
  playerClearLoop: () => invoke<void>("player_clear_loop"),
  playerScrubBegin: () => invoke<void>("player_scrub_begin"),
  playerScrubTo: (secs) => invoke<void>("player_scrub_to", { secs }),
  playerScrubEnd: () => invoke<void>("player_scrub_end"),
  playerMetronome: (on, level) => invoke<void>("player_metronome", { on, level }),
  playerMetronomeGrid: (beats) => invoke<void>("player_metronome_grid", { beats }),
  onPlayerTick: (listener) => {
    void listen<PlayerTick>("player-tick", (event) => listener(event.payload));
  },
  onPlayerError: (listener) => {
    void listen<{ load_id: number; message: string }>("player-error", (event) => listener(event.payload));
  },
  applyRulesTo: (path, rules) => invoke<Applied>("apply_rules_to", { path, rules }),
  exportXml: (dest, rules) => invoke<number>("export_xml", { dest, rules }),
  saveCues: (summary, edits) => invoke<Saved>("save_cues", { summary, edits }),
  writeRuleCues: (ids, rules) => invoke<Saved>("write_rule_cues", { ids, rules }),
  importFiles: (paths) => invoke<ImportReport>("import_files", { paths }),
  inboxSettings: () => invoke<InboxSettings>("inbox_settings"),
  setInboxSettings: (settings) => invoke<InboxSettings>("set_inbox_settings", { settings }),
  inbox: () => invoke<Inbox>("inbox"),
  analyseInbox: (path) => invoke<Analysis>("analyse_inbox", { path }),
  addFromInbox: (paths) => invoke<ImportReport>("add_from_inbox", { paths }),
  rejectFromInbox: (paths) => invoke<Rejected[]>("reject_from_inbox", { paths }),
  restoreToInbox: (paths) => invoke<number>("restore_to_inbox", { paths }),
  rejectedFromInbox: () => invoke<Rejected[]>("rejected_from_inbox"),
  onInboxChanged: (listener) => {
    void listen("inbox-changed", () => listener());
  },
  musicStatus: () => invoke<MusicStatus>("music_status"),
  musicApprove: () => invoke<MusicStatus>("music_approve"),
  musicResume: () => invoke<MusicStatus>("music_resume"),
  onMusicStatus: (listener) => {
    void listen<MusicStatus>("music-status", (event) => listener(event.payload));
  },
  relocateMissing: (folder) => invoke<Saved>("relocate_missing", { folder }),
  setRating: (ids, stars) => invoke<Saved>("set_rating", { ids, stars }),
  setMyTags: (ids, tags, mode) => invoke<Saved>("set_my_tags", { ids, tags, mode }),
  createPlaylist: (name, folder, ids) => invoke<Saved>("create_playlist", { name, folder, ids }),
  addToPlaylist: (index, ids) => invoke<Saved>("add_to_playlist", { index, ids }),
  removeFromPlaylist: (index, ids) => invoke<Saved>("remove_from_playlist", { index, ids }),
  renamePlaylist: (index, name) => invoke<Saved>("rename_playlist", { index, name }),
  deletePlaylist: (index) => invoke<Saved>("delete_playlist", { index }),
  editGrid: (id, edit) => invoke<Saved>("edit_grid", { id, edit }),
  autoCueEnabled: () => invoke<boolean>("auto_cue_enabled"),
  setAutoCue: (on) => invoke<boolean>("set_auto_cue", { on }),
  onAutoCue: (listener) => {
    void listen<AutoCueEvent>("auto-cue", (event) => listener(event.payload));
  },
  usbDrives: () => invoke<Drive[]>("usb_drives"),
  exportUsb: (destination, playlists, options) => invoke<UsbReport>("export_usb", { destination, playlists, options }),
  usbPlan: (destination, playlists, remove, all) => invoke<UsbPlan>("usb_plan", { destination, playlists, remove, all }),
  movePlaylist: (index, folder, position) => invoke<Saved>("move_playlist", { index, folder, position }),
  createFolder: (name, folder) => invoke<Saved>("create_folder", { name, folder }),
  stickPlaylists: (destination) => invoke<number[]>("stick_playlists", { destination }),
  cancelUsb: () => invoke("cancel_usb"),
  onUsbProgress: (listener) => {
    void listen<UsbProgress>("usb-progress", (event) => listener(event.payload));
  },
  undo: () => invoke<Saved>("undo"),
  redo: () => invoke<Saved>("redo"),
  history: (limit) => invoke<HistoryEntry[]>("history", { limit }),
  restore: (commit) => invoke<Saved>("restore", { commit }),

  assistantSettings: () => invoke<AssistantSettings>("assistant_settings"),
  setAssistantModel: (model) => invoke<AssistantSettings>("set_assistant_model", { model }),
  saveApiKey: (key) => invoke<AssistantSettings>("save_api_key", { key }),
  removeApiKey: () => invoke<AssistantSettings>("remove_api_key"),
  runQuick: (instruction, track, playlist) => invoke<QuickResult>("run_quick", { instruction, track, playlist }),
  wizardTurn: (said) => invoke<WizardTurn>("wizard_turn", { said }),
  wizardReset: () => invoke<void>("wizard_reset"),
  hasSavedRules: () => invoke<boolean>("has_saved_rules"),
  saveRulesKeepingPrevious: (rules) => invoke<void>("save_rules_keeping_previous", { rules }),
  restorePreviousRules: () => invoke<string>("restore_previous_rules"),
  scoreRules: (rules) => invoke<Score>("score_rules", { rules }),
  pickAudio: async (extensions) => {
    const picked = await open({ multiple: true, filters: [{ name: "Audio", extensions }] });
    return picked ?? [];
  },
  pickXml: async () => {
    const picked = await open({ filters: XML_FILTER });
    return typeof picked === "string" ? picked : null;
  },
  pickExportPath: (defaultPath) => save({ defaultPath, filters: XML_FILTER }),
  pickFolder: async () => {
    const picked = await open({ directory: true });
    return typeof picked === "string" ? picked : null;
  },
  nativeMenu: true,
  sidebarShown: (shown) => invoke("sidebar_shown", { shown }),
  contextMenu: async (entries, x, y, choose) => {
    const menu = await Menu.new({ items: await menuItems(entries, choose) });
    await menu.popup(new LogicalPosition(x, y));
    setTimeout(() => void menu.close().catch(() => undefined), MENU_KEPT_MS);
  },
  revealInFinder: (path) => invoke("reveal_in_finder", { path }),
  smokeMode: () => invoke<boolean>("smoke_mode"),
  reportError: (text) => invoke("report_error", { text }),
  smokeDone: (ok, detail) => invoke("smoke_done", { ok, detail }),
  perfMode: () => invoke<number>("perf_mode"),
  perfMark: (name, data) => invoke<void>("perf_mark", { name, data }),
  perfWindow: (shown) => invoke<void>("perf_window", { shown }),
  perfDone: () => invoke<void>("perf_done"),
  onMenu: (listener) => {
    void listen<string>("menu", (event) => listener(event.payload));
  },
  onLibraryChanged: (listener) => {
    void listen<LibraryChange>("library-changed", (event) => listener(event.payload));
  },
  onHistoryChanged: (listener) => {
    void listen("history-changed", () => listener());
  },
  onFileDrop: (listener) => {
    void getCurrentWebview().onDragDropEvent((event) => {
      if (event.payload.type === "drop") listener(event.payload.paths);
    });
  },
};
