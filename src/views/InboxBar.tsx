import { Inbox } from "lucide-react";

import type { Store } from "../app/store";
import { fileName } from "../lib/format";

/** Over the table while the Inbox is on screen: what it holds, and adding the selected song or all of them. */
export function InboxBar({ store }: { store: Store }) {
  const settings = store.inboxSettings;
  const folder = settings?.folder ? fileName(settings.folder) : "";
  const shown = store.rows.length;
  const where = settings ? `Copies the file into ${settings.library} as Artist/Artist - Title, then imports the copy` : "";
  const current = store.current;
  const busy = store.saving || store.importing !== null;
  const away = !store.inboxAvailable;
  return (
    <div className="inbox-bar" role="toolbar" aria-label="Inbox">
      <Inbox size={15} strokeWidth={1.75} aria-hidden="true" />
      <span className="inbox-line">
        <strong>{store.counts.inbox === 1 ? "1 new song" : `${store.counts.inbox} new songs`}</strong> in {folder}
        {away ? (
          <span className="warn-text"> · the NAS isn't mounted, so this is the last look</span>
        ) : (
          store.inboxHeld > 0 && <span className="faint"> · {store.inboxHeld} already in the library</span>
        )}
      </span>
      {store.lastRejected ? (
        <button className="btn" onClick={() => void store.undoReject()}>
          Undo reject
        </button>
      ) : (
        store.inboxRejected > 0 && (
          <button className="link" onClick={() => void store.openRejected()}>
            {store.inboxRejected} rejected
          </button>
        )
      )}
      <button
        className="btn"
        disabled={!current?.inbox}
        title="Out of the Inbox for good; the file stays where it is (X)"
        onClick={() => void store.rejectSelected()}
      >
        Reject
      </button>
      <button className="btn" disabled={busy || away || !current?.inbox} title={where} onClick={() => void store.addSelectedFromInbox()}>
        Add
      </button>
      <button
        className="btn quiet-accent"
        disabled={busy || away || shown === 0}
        title={where.replace("the file", "each file").replace("the copy", "the copies")}
        onClick={() => void store.addAllFromInbox()}
      >
        {store.query ? `Add ${shown} shown` : `Add all ${shown}`}
      </button>
    </div>
  );
}
