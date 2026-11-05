import { describe, expect, it } from "vitest";

import { leadFor, playheadAcross, viewCentre } from "./view";

// A 16-bar window at 128 BPM: 30 s, on a 300 s track.
const span = 30;
const end = 300;

describe("the zoomed waveform's view", () => {
  it("centres on the playhead with no overview click", () => {
    expect(viewCentre(100, span, null, end)).toEqual({ centre: 100, done: true });
    expect(playheadAcross(100, 100, span)).toBe(0.5);
  });

  it("starts the window at an overview click, the playhead at its left edge", () => {
    const { centre, done } = viewCentre(100, span, 100, end);
    expect(centre - span / 2).toBe(100);
    expect(playheadAcross(100, centre, span)).toBe(0);
    expect(done).toBe(false);
  });

  it("holds the window still while the playhead walks to its middle, then follows at the playhead's own speed", () => {
    // The click at 100 s, playback from there at 1 s a second, drawn 60 times a second for 20 s.
    let last = -1;
    let lastCentre: number | null = null;
    const steps: number[] = [];
    for (let frame = 0; frame <= 20 * 60; frame++) {
      const playhead = 100 + frame / 60;
      const { centre, done } = viewCentre(playhead, span, 100, end);
      const across = playheadAcross(playhead, centre, span);
      if (playhead < 100 + span / 2) {
        // Held: the window doesn't move, and the line walks right on every frame.
        expect(centre).toBe(100 + span / 2);
        expect(across).toBeGreaterThan(last);
        expect(done).toBe(false);
      } else {
        expect(across).toBeCloseTo(0.5, 9);
        expect(done).toBe(true);
      }
      if (lastCentre !== null) steps.push(centre - lastCentre);
      last = across;
      lastCentre = centre;
    }
    // The view never moves back, and never faster than the playhead: no glide, no jump.
    for (const step of steps) {
      expect(step).toBeGreaterThanOrEqual(0);
      expect(step).toBeLessThanOrEqual(1 / 60 + 1e-9);
    }
  });

  it("holds a window clamped to the track's end, however far the playhead goes", () => {
    const start = leadFor(290, span, end);
    expect(start).toBe(270);
    for (const playhead of [290, 295, 299.9]) {
      const { centre, done } = viewCentre(playhead, span, start, end);
      expect(centre).toBe(285);
      expect(done).toBe(false);
    }
    // A click inside the last window but before its middle walks to the middle and holds there.
    expect(viewCentre(280, span, leadFor(280, span, end), end)).toEqual({ centre: 285, done: false });
    // A track shorter than the window holds it at the start.
    expect(viewCentre(10, 400, leadFor(10, 400, end), end)).toEqual({ centre: 200, done: false });
  });

  it("centres again once the playhead goes back before the window's start", () => {
    expect(viewCentre(90, span, 100, end)).toEqual({ centre: 90, done: true });
  });

  it("keeps the window inside the track near its end", () => {
    expect(leadFor(100, span, 300)).toBe(100);
    expect(leadFor(290, span, 300)).toBe(270);
    expect(leadFor(10, 400, 300)).toBe(0);
  });
});
