import { Inbox } from "lucide-react";

import type { Store } from "../app/store";
import { fileName } from "../lib/format";

/** Over the table while the Inbox is on screen: what it holds, and adding the selected song or all of them. */
export function InboxBar({ store }: { store: Store }) {
  const settings = store.inboxSettings;
  const folder = settings?.folder ? fileName(settings.folder) : "";
  const shown = store.rows.length;
  const where = settings
    ? `${settings.mode === "move" ? "Moves" : "Copies"} it into ${settings.library}, under its artist, then imports it`
    : "";
  const current = store.current;
  const busy = store.saving || store.importing !== null;
  return (
    <div className="inbox-bar" role="toolbar" aria-label="Inbox">
      <Inbox size={15} strokeWidth={1.75} aria-hidden="true" />
      <span className="inbox-line">
        <strong>{store.counts.inbox === 1 ? "1 new song" : `${store.counts.inbox} new songs`}</strong> in {folder}
        {store.inboxHeld > 0 && <span className="faint"> · {store.inboxHeld} already in the library</span>}
      </span>
      <button className="btn" disabled={busy || !current?.inbox} title={where} onClick={() => void store.addSelectedFromInbox()}>
        Add
      </button>
      <button
        className="btn quiet-accent"
        disabled={busy || shown === 0}
        title={where.replace(" it ", " each ").replace("imports it", "imports them")}
        onClick={() => void store.addAllFromInbox()}
      >
        {store.query ? `Add ${shown} shown` : `Add all ${shown}`}
      </button>
    </div>
  );
}
