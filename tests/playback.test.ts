import { describe, expect, it, vi } from 'vitest';
import { createSpeechPlayer, seekThenPlay, type AudioPort } from '../src/index.js';
import { createMediaPlayer, type MediaPort } from '../src/media.js';

/**
 * An element that behaves like WebKit's (annals, 2026-11-13): a seek lands later (on `land()`),
 * and play() on an ended element whose seek has not landed starts from 0.
 */
function webkitLike(duration = 9) {
  let engineAt = duration;
  let target: number | null = null;
  const listeners = new Set<() => void>();
  const el = {
    duration,
    paused: true,
    ended: true,
    playbackRate: 1,
    volume: 1,
    get seeking() { return target !== null; },
    get currentTime() { return target ?? engineAt; },
    set currentTime(t: number) { target = t; this.ended = false; },
    play: vi.fn(function (this: { paused: boolean }) {
      if (target !== null) target = null, engineAt = 0; // the trap: the pending seek is lost
      el.paused = false;
      return Promise.resolve();
    }),
    pause() { el.paused = true; },
    addEventListener: (_: 'seeked', f: () => void) => { listeners.add(f); },
    removeEventListener: (_: 'seeked', f: () => void) => { listeners.delete(f); },
    /** The seek lands: the engine moves and `seeked` fires. */
    land() {
      if (target === null) return;
      engineAt = target; target = null;
      [...listeners].forEach((f) => f());
    },
    get engineAt() { return engineAt; },
  };
  return el;
}

describe('seekThenPlay', () => {
  it('plays from the chosen point after the end, once the seek has landed', async () => {
    const el = webkitLike();
    const done = seekThenPlay(el, 4);
    expect(el.play).not.toHaveBeenCalled();
    el.land();
    await done;
    expect(el.play).toHaveBeenCalledOnce();
    expect(el.engineAt).toBe(4);
  });

  it('plays at once, inside the tap, when the element had not ended', async () => {
    const el = webkitLike();
    el.ended = false;
    await seekThenPlay(el, 4);
    expect(el.play).toHaveBeenCalledOnce();
  });

  it('plays anyway when a seek ended without saying so', async () => {
    vi.useFakeTimers();
    try {
      const el = webkitLike();
      const done = seekThenPlay(el, 4, { timeoutMs: 100 });
      Object.defineProperty(el, 'seeking', { get: () => false }); // the source went away mid-seek
      vi.advanceTimersByTime(100);
      await done;
      expect(el.play).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('is what the transcript player does when a sentence is tapped after the end', async () => {
    const el = webkitLike();
    const cues = [
      { start: 0, end: 2, text: 'One.', speaker: 'n', segment: 0, words: [] },
      { start: 4, end: 9, text: 'Two.', speaker: 'n', segment: 0, words: [] },
    ];
    const player = createSpeechPlayer(cues, el as unknown as AudioPort, { speeds: [1], skipBackS: 10, skipAheadS: 10 });
    player.commands.playCue(1);
    expect(el.play).not.toHaveBeenCalled();
    el.land();
    await new Promise((r) => setTimeout(r, 0));
    expect(el.play).toHaveBeenCalledOnce();
    expect(el.engineAt).toBe(4);
  });

  it('is what the media player does on seekTo then play after the end', async () => {
    const el = webkitLike();
    const player = createMediaPlayer(el as unknown as MediaPort);
    player.seekTo(4);
    const playing = player.play();
    el.land();
    await playing;
    expect(el.engineAt).toBe(4);
  });
});

describe('a play held for its seek', () => {
  it('is cancelled by a tap on Play meanwhile, which means pause', async () => {
    const el = webkitLike();
    const cues = [{ start: 0, end: 9, text: 'One.', speaker: 'n', segment: 0, words: [] }];
    const player = createSpeechPlayer(cues, el as unknown as AudioPort, { speeds: [1], skipBackS: 10, skipAheadS: 10 });
    player.commands.seek(4, { play: true });
    player.commands.toggle();
    el.land();
    await new Promise((r) => setTimeout(r, 0));
    expect(el.play).not.toHaveBeenCalled();
  });

  it('rejects with AbortError when its signal aborts', async () => {
    const el = webkitLike();
    const stop = new AbortController();
    const done = seekThenPlay(el, 4, { signal: stop.signal });
    stop.abort();
    await expect(done).rejects.toMatchObject({ name: 'AbortError' });
    el.land();
    expect(el.play).not.toHaveBeenCalled();
  });

  it('keeps waiting past the timeout while the seek is still landing', async () => {
    vi.useFakeTimers();
    try {
      const el = webkitLike();
      const done = seekThenPlay(el, 4, { timeoutMs: 100 });
      vi.advanceTimersByTime(500);
      expect(el.play).not.toHaveBeenCalled();
      el.land();
      await done;
      expect(el.engineAt).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the media player', () => {
  it('stays paused when paused while a play waits for its seek', async () => {
    const el = webkitLike();
    const player = createMediaPlayer(el as unknown as MediaPort);
    player.seekTo(4);
    const playing = player.play();
    player.pause();
    el.land();
    await playing;
    expect(el.play).not.toHaveBeenCalled();
  });
});

/**
 * An element that behaves like WebKit's on an iPhone (annals, 2026-12-20): paused, it loads its
 * metadata and no media data (readyState 1). A seek made then never lands: `seeking` stays true and
 * every later seek queues behind it. A seek made right before play() lands, as one on an element
 * that has data does.
 */
function iphoneLike(duration = 60) {
  let at = 0;
  let wedged = false;
  let queued: number | null = null;
  const writes: number[] = [];
  const seekedListeners = new Set<() => void>();
  const el = {
    duration,
    paused: true,
    ended: false,
    playbackRate: 1,
    readyState: 1,
    get seeking() { return wedged || queued !== null; },
    get currentTime() { return queued ?? at; },
    set currentTime(t: number) {
      writes.push(t);
      if (wedged) return; // queued behind the seek that never lands
      if (el.paused && el.readyState < 2) {
        // Lands only if play() follows in the same task; else it never does.
        queued = t;
        setTimeout(() => { if (queued !== null) wedged = true; }, 0);
        return;
      }
      at = t;
    },
    play: vi.fn(() => {
      el.paused = false;
      el.ended = false;
      el.readyState = 4;
      if (queued !== null && !wedged) {
        at = queued;
        queued = null;
        setTimeout(() => [...seekedListeners].forEach((f) => f()), 0); // `seeked`, a task later
      }
      return Promise.resolve();
    }),
    pause() { el.paused = true; },
    addEventListener: (_: 'seeked', f: () => void) => { seekedListeners.add(f); },
    removeEventListener: (_: 'seeked', f: () => void) => { seekedListeners.delete(f); },
    /** The data arrives on its own. */
    load() { el.readyState = 3; },
    writes,
  };
  return el;
}

describe('a seek on a paused element that holds no media data (iPhone)', () => {
  const cues = [{ start: 0, end: 60, text: 'One.', speaker: 'n', segment: 0, words: [] }];
  const make = (el: ReturnType<typeof iphoneLike>) =>
    createSpeechPlayer(cues, el as unknown as AudioPort, { speeds: [1], skipBackS: 10, skipAheadS: 10 });

  it('is held, shown as the time, and made right before the play: the element then plays from there', async () => {
    const el = iphoneLike();
    const player = make(el);
    player.commands.skipAhead();
    expect(el.writes).toEqual([]);
    expect(el.seeking).toBe(false);
    expect(player.store.getState().time).toBe(10);
    player.commands.toggle();
    await Promise.resolve();
    expect(el.writes).toEqual([10]);
    expect(el.currentTime).toBe(10);
    expect(el.play).toHaveBeenCalledTimes(1);
  });

  it('still lands after a wait between the skip and the play (the element would have wedged)', async () => {
    const el = iphoneLike();
    const player = make(el);
    player.commands.skipAhead();
    await new Promise((r) => setTimeout(r, 5));
    player.commands.toggle();
    await new Promise((r) => setTimeout(r, 5));
    expect(el.seeking).toBe(false);
    expect(el.currentTime).toBe(10);
  });

  it('after the end, a held seek then Play plays from there (seekThenPlay would wait for a seek that never lands)', async () => {
    const el = iphoneLike();
    el.ended = true;
    const player = make(el);
    player.commands.seek(50);
    player.commands.toggle();
    await new Promise((r) => setTimeout(r, 20));
    expect(el.play).toHaveBeenCalledTimes(1);
    expect(el.currentTime).toBe(50);
    expect(el.seeking).toBe(false);
  });

  it('after the end, tapping a line or a chapter (seek and play) plays from there', async () => {
    const el = iphoneLike();
    el.ended = true;
    const player = make(el);
    player.commands.seek(40, { play: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(el.play).toHaveBeenCalledTimes(1);
    expect(el.currentTime).toBe(40);
    expect(player.store.getState().time).toBe(40);
  });

  it('after the end, a skip to the very end then Play restarts from 0, as the plain element does', async () => {
    const el = iphoneLike();
    el.ended = true;
    const player = make(el);
    player.commands.seek(60, { play: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(el.play).toHaveBeenCalledTimes(1);
    expect(el.currentTime).toBe(0);
  });

  it('a play event while paused does not make the held seek (a play then pause in one task)', () => {
    const el = iphoneLike();
    const player = make(el);
    player.commands.skipAhead();
    player.events.played();
    expect(el.writes).toEqual([]);
    expect(player.store.getState().time).toBe(10);
  });

  it('a seek is held again after the element drops its data on pause', () => {
    const el = iphoneLike();
    const player = make(el);
    player.commands.toggle();
    expect(el.paused).toBe(false);
    el.pause();
    el.readyState = 1; // iOS drops the buffered data of a paused element
    el.writes.length = 0;
    player.commands.skipAhead();
    expect(el.writes).toEqual([]);
    expect(player.store.getState().time).toBeGreaterThanOrEqual(10);
  });

  it('a seek held before the length was known is capped when it arrives', () => {
    const el = iphoneLike(30);
    const noLength = createSpeechPlayer([], el as unknown as AudioPort, { speeds: [1], skipBackS: 10, skipAheadS: 10 });
    for (let i = 0; i < 5; i++) noLength.commands.skipAhead();
    expect(noLength.store.getState().time).toBe(50);
    noLength.events.loaded();
    expect(noLength.store.getState().time).toBe(30);
    noLength.commands.skipBack();
    expect(noLength.store.getState().time).toBe(20);
  });

  it('the last held seek wins, and skips add up from the held time', () => {
    const el = iphoneLike();
    const player = make(el);
    player.commands.skipAhead();
    player.commands.skipAhead();
    player.commands.skipBack();
    player.commands.seek(33);
    expect(player.store.getState().time).toBe(33);
    player.tick(); // a frame must not put the element's 0 back
    expect(player.store.getState().time).toBe(33);
    expect(el.writes).toEqual([]);
  });

  it('a committed scrub is held the same way', () => {
    const el = iphoneLike();
    const player = make(el);
    player.commands.scrub(25);
    player.commands.commitScrub();
    expect(el.seeking).toBe(false);
    expect(player.store.getState().time).toBe(25);
  });

  it('is made when the data arrives on its own, and later seeks then land', () => {
    const el = iphoneLike();
    const player = make(el);
    player.commands.seek(12);
    el.load();
    player.events.dataReady();
    expect(el.currentTime).toBe(12);
    player.commands.skipAhead();
    expect(el.currentTime).toBe(22);
  });

  it('is made when the host plays the element itself', () => {
    const el = iphoneLike();
    const player = make(el);
    player.commands.seek(7);
    void el.play();
    player.events.played();
    expect(el.currentTime).toBe(7);
  });

  it('a tap on a line plays from it and drops what was held', async () => {
    const el = iphoneLike();
    const player = make(el);
    player.commands.seek(40);
    player.commands.playCue(0);
    await Promise.resolve();
    expect(el.writes).toEqual([0]);
    expect(el.play).toHaveBeenCalledTimes(1);
  });

  it('is not held when the element has data, or when it is playing', () => {
    const el = iphoneLike();
    el.readyState = 3;
    const player = make(el);
    player.commands.seek(5);
    expect(el.writes).toEqual([5]);
    const playing = iphoneLike();
    playing.paused = false;
    make(playing).commands.seek(5);
    expect(playing.writes).toEqual([5]);
  });

  it('an element that does not report readyState is seeked at once, as before', () => {
    const el = iphoneLike() as Partial<ReturnType<typeof iphoneLike>>;
    delete el.readyState;
    const writes: number[] = [];
    const port = { duration: 60, paused: true, playbackRate: 1, play: () => undefined, pause: () => undefined, set currentTime(t: number) { writes.push(t); }, get currentTime() { return 0; } };
    createSpeechPlayer(cues, port as unknown as AudioPort, { speeds: [1], skipBackS: 10, skipAheadS: 10 }).commands.seek(9);
    expect(writes).toEqual([9]);
  });
});
