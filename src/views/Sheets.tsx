import { X } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";

import { importSummary, type Store } from "../app/store";
import type { Drive, UsbPlan } from "../ipc/types";

/** A dialog over the window, closed by Escape, the backdrop or its button. */
function Sheet({ store, title, children }: { store: Store; title: string; children: ReactNode }) {
  return (
    <div className="overlay" onMouseDown={() => store.openSheet(null)}>
      <section className="sheet" role="dialog" aria-label={title} onMouseDown={(e) => e.stopPropagation()}>
        <header className="sheet-head">
          <h2>{title}</h2>
          <button className="close" aria-label="Close" onClick={() => store.openSheet(null)}>
            <X size={15} strokeWidth={1.75} aria-hidden="true" />
          </button>
        </header>
        <div className="sheet-body">{children}</div>
      </section>
    </div>
  );
}

/** The model, and the API key: entered here once, kept in the Keychain, never shown again. */
export function SettingsSheet({ store }: { store: Store }) {
  const [key, setKey] = useState("");
  const settings = store.assistant;
  const save = (event: FormEvent) => {
    event.preventDefault();
    void store.saveApiKey(key).then(() => setKey(""));
  };
  return (
    <Sheet store={store} title="Settings">
      <h3>Cues</h3>
      <label className="field toggle">
        <input type="checkbox" checked={store.autoCue} onChange={(e) => void store.setAutoCue(e.target.checked)} />
        <span>Auto-cue</span>
      </label>
      <p className="faint">
        When kfbox opens, and when songs come in, it puts your rules' cues on every track with an empty slot, as one change in History you
        can undo. It never moves a cue that's there, and a cue you delete or undo stays gone. While rekordbox is open, it waits.
      </p>
      <h3>Inbox</h3>
      <p className="faint">
        A folder kfbox looks through, and the folders in it, for songs your library doesn't have: djq's candidates on the NAS. They show
        under Inbox with djq's fit and the rules' cues, to hear and add. Adding copies the file, untouched, into your library folder as
        Artist/Artist - Title and imports the copy; the original is never changed, so clearing out the NAS never loses a track.
      </p>
      <div className="field folder-field">
        <span>Inbox folder</span>
        <span className="path" title={store.inboxSettings?.folder ?? undefined}>
          {store.inboxSettings?.folder ?? "None"}
        </span>
        <button onClick={() => void store.pickInboxFolder()}>Choose…</button>
        {store.inboxSettings?.folder && (
          <button className="link" onClick={() => void store.setInboxSettings({ folder: null })}>
            Stop
          </button>
        )}
      </div>
      <div className="field folder-field">
        <span>Library folder</span>
        <span className="path" title={store.inboxSettings?.library}>
          {store.inboxSettings?.library ?? ""}
        </span>
        <button onClick={() => void store.pickLibraryFolder()}>Choose…</button>
      </div>
      <h3>Music</h3>
      <p className="faint">
        Songs in your library folder are added to Music's DJ Library, where they are, whenever Music is open with that library. kfbox never
        changes Music's settings and never touches another library.
      </p>
      {store.music && (
        <div className="field music-field">
          <span className={store.music.state === "copying" || store.music.state === "suspect" ? "warn-text" : "faint"}>
            {store.music.note}
          </span>
          {store.music.state === "approve" && (
            <button onClick={() => void store.musicApprove()}>Add {store.music.pending === 1 ? "it" : `all ${store.music.pending}`}</button>
          )}
          {store.music.state === "copying" && <button onClick={() => void store.musicResume()}>Resume</button>}
        </div>
      )}
      <h3>Assistant</h3>
      <p className="faint">⌘K and the rules wizard use Claude through Anthropic's API.</p>
      <label className="field">
        <span>Model</span>
        <select aria-label="Model" value={settings?.model ?? ""} onChange={(e) => void store.setModel(e.target.value)}>
          {settings?.models.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label}
            </option>
          ))}
        </select>
      </label>
      {settings?.key_saved ? (
        <div className="field">
          <span>API key</span>
          <span className="saved-key">Saved in the Keychain ••••••••</span>
          <button onClick={() => void store.removeApiKey()}>Remove</button>
        </div>
      ) : (
        <form className="field" onSubmit={save}>
          <span>API key</span>
          <input
            type="password"
            aria-label="API key"
            autoComplete="off"
            spellCheck={false}
            placeholder="sk-ant-…"
            value={key}
            onChange={(e) => setKey(e.target.value)}
          />
          <button className="quiet-accent" disabled={!key.trim()}>
            Save
          </button>
        </form>
      )}
      <p className="faint">The key is stored in the macOS Keychain. kfbox only reads it to make a request, and never shows it again.</p>
      <h3>Rules</h3>
      <button onClick={() => store.openSheet("wizard")}>Write my rules with the wizard…</button>
    </Sheet>
  );
}

/** The rules wizard: say how you cue, see the draft scored on your hand cues, refine, save. */
export function WizardSheet({ store }: { store: Store }) {
  const [said, setSaid] = useState("");
  const turn = store.wizardTurn;
  const draft = turn?.draft;
  const fixes = draft?.score.slots.reduce((sum, s) => sum + s.fixes, 0) ?? 0;
  const noKey = store.assistant !== null && !store.assistant.key_saved;
  const send = (event: FormEvent) => {
    event.preventDefault();
    void store.wizardSay(said).then(() => setSaid(""));
  };
  return (
    <Sheet store={store} title="Rules wizard">
      {noKey && (
        <p className="error">
          The wizard uses an LLM, which needs an API key.{" "}
          <button className="link" onClick={() => store.openSheet("settings")}>
            Add one in Settings
          </button>
        </p>
      )}
      {!turn && (
        <p className="faint">
          Say how you set your cues, such as "A on the first beat, B 8 bars before the drop, C on the drop, D on the last groove". The
          wizard reads the tracks you cued by hand, writes rules, and scores them on those tracks.
        </p>
      )}
      {turn && <p className="reply">{turn.reply}</p>}
      {draft && (
        <>
          <table className="score" aria-label="Score on your hand cues">
            <tbody>
              <tr>
                {draft.score.slots.map((s) => (
                  <th key={s.slot}>{s.slot}</th>
                ))}
              </tr>
              <tr>
                {draft.score.slots.map((s) => (
                  <td key={s.slot}>
                    {s.hits} of {s.tracks}
                  </td>
                ))}
              </tr>
              {fixes > 0 && (
                <tr aria-label="On your fixes">
                  {draft.score.slots.map((s) => (
                    <td key={s.slot}>{s.fixes ? `${s.fix_hits} of ${s.fixes} fixes` : ""}</td>
                  ))}
                </tr>
              )}
            </tbody>
          </table>
          <p className="faint">
            Hits: the rule's cue in the same bar as yours, on {draft.score.tracks.length} tracks you cued by hand
            {fixes > 0 && `, and where you moved or deleted ${fixes} cues kfbox placed`}.
          </p>
          <textarea className="draft" aria-label="Draft rules" readOnly value={draft.rules} />
          <div className="actions-row">
            <button className="quiet-accent" onClick={() => void store.saveWizardRules()}>
              Save these rules
            </button>
            <button onClick={() => void store.restorePreviousRules()}>Undo last save</button>
            <button onClick={() => void store.wizardStartOver()}>Start over</button>
          </div>
        </>
      )}
      {store.wizardError && (
        <p className="error" role="alert">
          {store.wizardError}
        </p>
      )}
      <form onSubmit={send} className="wizard-say">
        <textarea
          aria-label={turn ? "More guidance" : "How you cue"}
          placeholder={turn ? "More guidance, such as: D is always at least 32 bars from the end" : "How do you set your cues?"}
          value={said}
          disabled={store.wizardBusy || noKey}
          onChange={(e) => setSaid(e.target.value)}
        />
        <button className="quiet-accent" disabled={store.wizardBusy || noKey || !said.trim()}>
          {store.wizardBusy ? "Working…" : turn ? "Refine" : "Draft my rules"}
        </button>
      </form>
    </Sheet>
  );
}

/** What the last import left out or couldn't analyse, and why. */
export function ImportSheet({ store }: { store: Store }) {
  const report = store.importReport;
  if (!report) return null;
  return (
    <Sheet store={store} title="Import">
      <p>{importSummary(report)}.</p>
      {report.duplicates.length > 0 && (
        <>
          <h3>Duplicates</h3>
          <ul className="report" aria-label="Duplicates">
            {report.duplicates.map((d) => (
              <li key={d.path}>
                <span className="path">{d.path}</span>
                <span className="faint">
                  {d.kind === "copy" ? "the same file as" : "imported, but looks like"} {d.of.artist} – {d.of.title}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
      {report.already.length > 0 && (
        <>
          <h3>Already in the library</h3>
          <ul className="report" aria-label="Already in the library">
            {report.already.map((path) => (
              <li key={path}>
                <span className="path">{path}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      {report.problems.length > 0 && (
        <>
          <h3>Problems</h3>
          <ul className="report" aria-label="Problems">
            {report.problems.map((p) => (
              <li key={p.path}>
                <span className="path">{p.path}</span>
                <span className="faint">{p.why}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </Sheet>
  );
}

const gigabytes = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;

/** One line on what a stick holds. */
export function stickLine(drive: Drive): string {
  const stick = drive.stick;
  if (!stick) return "no export yet";
  return `${stick.ours ? "kfbox" : "rekordbox"} export, ${stick.tracks} tracks`;
}

/** What the export will do, said before anything is written. */
function PlanLine({ plan }: { plan: UsbPlan }) {
  if (plan.replaces) return null;
  const parts = [`${plan.add} to add`, `${plan.cues_changed} with new cues`, `${plan.keep} already there stay`];
  if (plan.remove > 0) parts.push(`${plan.remove} come off`);
  if (plan.missing > 0) parts.push(`${plan.missing} missing their files`);
  return (
    <p className="faint" aria-label="What changes">
      {parts.join(" · ")}
      {plan.copy_bytes > 0 && ` · ${gigabytes(plan.copy_bytes)} to copy`}
    </p>
  );
}

/** USB export: a drive, the playlists to put on it, what will change, and how it's going. */
export function UsbSheet({ store }: { store: Store }) {
  const [confirming, setConfirming] = useState(false);
  const drive = store.drives.find((d) => d.path === store.usbDrive);
  const plan = store.usbPlan;
  const progress = store.usbProgress;
  const report = store.usbReport;
  const updating = drive?.stick?.ours ?? false;
  const replacing = plan?.replaces ?? false;
  const ready = !!drive && store.usbSomething && !!plan && !store.usbBusy;
  return (
    <Sheet store={store} title="Export to USB">
      <h3>Drive</h3>
      {store.drives.length === 0 ? (
        <p className="faint">No drives found. Plug in a USB stick and it shows here.</p>
      ) : (
        <div className="choices" role="radiogroup" aria-label="Drive">
          {store.drives.map((d) => (
            <label key={d.path} className="choice">
              <input
                type="radio"
                name="drive"
                checked={d === drive}
                onChange={() => {
                  setConfirming(false);
                  void store.chooseDrive(d);
                }}
                disabled={store.usbBusy}
              />
              <span>{d.name}</span>
              <span className="faint">
                {d.total_bytes ? `${gigabytes(d.free_bytes)} free · ` : ""}
                {stickLine(d)}
              </span>
            </label>
          ))}
        </div>
      )}
      <h3>Tracks and playlists</h3>
      <label className="choice all-tracks">
        <input type="checkbox" checked={store.usbAll} onChange={(e) => void store.setUsbAll(e.target.checked)} disabled={store.usbBusy} />
        <span>All tracks</span>
        <span className="faint">{store.total ?? 0} tracks, browsed under Tracks on the CDJs</span>
      </label>
      <div className="choices" role="group" aria-label="Playlists to export">
        {store.playlists.map((p) => (
          <label key={p.path} className="choice" style={{ paddingLeft: `${(p.path.split(" › ").length - 1) * 14}px` }}>
            <input
              type="checkbox"
              checked={store.usbChosen.includes(p.index)}
              onChange={() => void store.toggleUsbPlaylist(p.index)}
              disabled={store.usbBusy}
            />
            <span>{p.path.split(" › ").pop()}</span>
            <span className="faint">{p.folder ? "folder" : `${p.count} tracks`}</span>
          </label>
        ))}
      </div>
      {updating && (
        <label className="choice">
          <input
            type="checkbox"
            checked={store.usbRemove}
            onChange={(e) => void store.setUsbRemove(e.target.checked)}
            disabled={store.usbBusy}
          />
          <span>
            {store.usbAll
              ? "Also take off tracks that are no longer in the library"
              : "Also take off tracks that aren't in these playlists"}
          </span>
          <span />
        </label>
      )}
      {plan && <PlanLine plan={plan} />}
      {replacing && plan?.stick && (
        <p className="warn-note" role="note">
          This stick holds a rekordbox export ({plan.stick.tracks} tracks). kfbox replaces it rather than adding to it: its PIONEER and
          Contents folders are deleted and {plan.add} tracks are written fresh. Other files on the stick stay, and it isn't reformatted.
          After that, it's a kfbox stick, and later exports only update it.
        </p>
      )}
      {progress && (
        <div className="usb-progress">
          <progress aria-label="Export progress" max={progress.total || 1} value={progress.done} />
          <span className="faint">
            {progress.stage}
            {progress.title && `: ${progress.title}`} {progress.total > 0 && `(${progress.done} of ${progress.total})`}
          </span>
        </div>
      )}
      {store.usbError && (
        <p className="error" role="alert">
          {store.usbError}
        </p>
      )}
      {report && (
        <p role="status">
          {report.tracks} {report.tracks === 1 ? "track" : "tracks"} and {report.playlists}{" "}
          {report.playlists === 1 ? "playlist" : "playlists"} on {drive?.name}
          {report.reused > 0 && `, ${report.reused} already there`}
          {report.removed > 0 && `, ${report.removed} taken off`}
          {report.verified ? ", checked." : ", not checked."}
          {report.failed.length > 0 && ` Left out: ${report.failed.join("; ")}.`}
        </p>
      )}
      <div className="actions-row">
        {store.usbBusy ? (
          <button onClick={() => store.cancelUsb()}>Stop</button>
        ) : replacing ? (
          confirming ? (
            <>
              <button
                className="quiet-accent"
                onClick={() => {
                  setConfirming(false);
                  void store.exportUsb(true);
                }}
              >
                Delete the rekordbox export and write kfbox's
              </button>
              <button onClick={() => setConfirming(false)}>Cancel</button>
            </>
          ) : (
            <button className="quiet-accent" disabled={!ready} onClick={() => setConfirming(true)}>
              Replace with kfbox…
            </button>
          )
        ) : (
          <button className="quiet-accent" disabled={!ready} onClick={() => void store.exportUsb()}>
            {updating ? "Update" : "Export"}
          </button>
        )}
      </div>
    </Sheet>
  );
}

/** The songs rejected from the Inbox, newest first, each with a way back in. */
export function RejectedSheet({ store }: { store: Store }) {
  const songs = [...store.rejectedSongs].reverse();
  return (
    <Sheet store={store} title="Rejected">
      <p className="faint">
        Rejected songs stay out of the Inbox, under any name the NAS gives them. Their files are left where they are. Restore one to see it
        in the Inbox again.
      </p>
      {songs.length === 0 ? (
        <p>Nothing is rejected.</p>
      ) : (
        <>
          <ul className="report rejected-list" aria-label="Rejected songs">
            {songs.map((song) => (
              <li key={song.path}>
                <span>
                  {song.title}
                  {song.artist && <span className="faint"> · {song.artist}</span>}
                </span>
                <span className="path faint">{song.path}</span>
                <button onClick={() => void store.restoreRejected([song.path])}>Restore</button>
              </li>
            ))}
          </ul>
          <div className="actions-row">
            <button onClick={() => void store.restoreRejected(songs.map((s) => s.path))}>Restore all {songs.length}</button>
          </div>
        </>
      )}
    </Sheet>
  );
}
