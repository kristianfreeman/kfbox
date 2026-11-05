/** Where the zoomed waveform centres, given the playhead, how many seconds the view shows, where an overview click
 * started the window (`start`, or null if nothing did), and the track's length.
 *
 * Normally on the playhead, as a CDJ's. After an overview click the window starts at the click, the playhead at its
 * left edge, and holds still, playing or not: the playhead line walks across it at play speed. When the line reaches
 * the middle the view takes over, following the playhead from there; it starts at the playhead's own speed, so
 * nothing jumps and nothing slides. A click too near the end for a whole window holds that window to the track's
 * end, as `leadFor` placed it, however far past its middle the playhead goes. A playhead before the window's start
 * (a seek back, a loop wrapping) ends the lead too. `done` says it has served its purpose. */
export function viewCentre(playhead: number, span: number, start: number | null, end: number): { centre: number; done: boolean } {
  if (start === null || playhead < start) return { centre: playhead, done: true };
  const held = start + span / 2;
  // The furthest the view goes while its window is held: the middle of the last whole window.
  const last = Math.max(held, end - span / 2);
  if (playhead >= held && held < last) return { centre: playhead, done: true };
  return { centre: Math.min(Math.max(held, playhead), last), done: false };
}

/** Where the playhead line sits across the view, 0 at its left edge to 1 at its right. */
export function playheadAcross(playhead: number, centre: number, span: number): number {
  return (playhead - (centre - span / 2)) / span;
}

/** Where an overview click at `secs` starts the window: there, or as near the end as a whole window fits. */
export function leadFor(secs: number, span: number, duration: number): number {
  return Math.max(0, Math.min(secs, duration - span));
}
