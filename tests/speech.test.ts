import { readFileSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toColumnDefs } from '@zodal/ui';
import {
  SpeechTrackSchema,
  createSpeechPlayer,
  cueAt,
  formatTime,
  mountSpeechPlayer,
  parseSpeechTrack,
  speechTrackCollection,
  wordAt,
  type AudioPort,
  type CueLike,
} from '../src/index.js';

const cue = (start: number, end: number, text: string, extra: Partial<CueLike> = {}): CueLike => ({
  start,
  end,
  text,
  speaker: 'narrator',
  segment: 0,
  words: [],
  ...extra,
});
const CUES = [cue(0, 2, 'One.'), cue(2, 4, 'Two.'), cue(4, 9, 'Three.', { segment: 1 })];

function fakeAudio(): AudioPort & { paused: boolean; duration: number } {
  return {
    currentTime: 0,
    duration: 9,
    paused: true,
    playbackRate: 1,
    play() {
      this.paused = false;
    },
    pause() {
      this.paused = true;
    },
  };
}
const CONFIG = { speeds: [1, 2], skipBackS: 15, skipAheadS: 30 };

describe('the model', () => {
  it('applies defaults and accepts inline bytes or a URL', () => {
    const track = parseSpeechTrack({ title: 'T', audio: { src: 'a.mp3' }, cues: [{ start: 0, end: 1, text: 'Hi.' }] });
    expect(track.cues[0]).toMatchObject({ speaker: 'narrator', segment: 0, words: [] });
    expect(track.mime).toBe('audio/mpeg');
    expect(SpeechTrackSchema.safeParse({ title: 'T', audio: { base64: 'AA==' }, cues: [] }).success).toBe(true);
  });

  it('accepts a source with a link and refuses an unsafe one', () => {
    const base = { title: 'T', audio: { src: 'a' }, cues: [] };
    expect(parseSpeechTrack({ ...base, sources: ['x', { title: 'y', url: '/annals/d/1' }] }).sources.length).toBe(2);
    expect(() => parseSpeechTrack({ ...base, sources: [{ title: 'y', url: 'javascript:x' }] })).toThrow();
    expect(() => parseSpeechTrack({ ...base, sources: [{ title: 'y', url: '//evil.test' }] })).toThrow();
  });

  it('keeps chapters', () => {
    const t = parseSpeechTrack({ title: 'T', audio: { src: 'a' }, cues: [], chapters: [{ start: 5, title: 'Two' }] });
    expect(t.chapters).toEqual([{ start: 5, title: 'Two' }]);
    expect(parseSpeechTrack({ title: 'T', audio: { src: 'a' }, cues: [] }).chapters).toEqual([]);
  });

  it('refuses a track with no audio, saying so', () => {
    expect(() => parseSpeechTrack({ title: 'T', audio: {}, cues: [] })).toThrow(/Not a speech track/);
  });

  it('is a zodal collection whose table omits the audio and the cues', () => {
    const ids = toColumnDefs(speechTrackCollection).map((c: { id: string }) => c.id);
    expect(ids).toContain('title');
    expect(ids).not.toContain('cues');
    expect(ids).not.toContain('audio');
  });
});

describe('transcript logic', () => {
  it('finds the cue being spoken', () => {
    expect(cueAt(CUES, 0)).toBe(0);
    expect(cueAt(CUES, 2.5)).toBe(1);
    expect(cueAt(CUES, 100)).toBe(2);
    expect(cueAt([cue(1, 2, 'x')], 0.5)).toBe(-1);
    expect(cueAt([], 1)).toBe(-1);
  });

  it('lands in the cue a seek targeted, despite rounding', () => {
    expect(cueAt(CUES, 1.995)).toBe(1);
  });

  it('finds the word being spoken', () => {
    const withWords = cue(0, 2, 'a b', { words: [[0, 1, 'a'], [1, 2, 'b']] });
    expect(wordAt(withWords, 1.5)).toBe(1);
    expect(wordAt(cue(0, 1, 'x'), 0.5)).toBe(-1);
    expect(wordAt(undefined, 0.5)).toBe(-1);
  });

  it('formats times', () => {
    expect(formatTime(0)).toBe('0:00');
    expect(formatTime(75)).toBe('1:15');
    expect(formatTime(3725)).toBe('1:02:05');
    expect(formatTime(Number.NaN)).toBe('0:00');
  });
});

describe('the headless player', () => {
  it('plays from a tapped sentence and resumes following', () => {
    const audio = fakeAudio();
    const p = createSpeechPlayer(CUES, audio, CONFIG);
    p.commands.follow(false);
    p.commands.playCue(1);
    expect(audio.currentTime).toBe(2);
    expect(audio.paused).toBe(false);
    expect(p.store.getState()).toMatchObject({ cue: 1, following: true });
  });

  it('clamps skips to the track', () => {
    const audio = fakeAudio();
    const p = createSpeechPlayer(CUES, audio, CONFIG);
    p.events.loaded();
    p.commands.skipAhead();
    expect(audio.currentTime).toBe(9);
    p.commands.skipBack();
    expect(audio.currentTime).toBe(0);
  });

  it('seeks only when a scrub is released', () => {
    const audio = fakeAudio();
    const p = createSpeechPlayer(CUES, audio, CONFIG);
    p.commands.scrub(5);
    expect(audio.currentTime).toBe(0);
    expect(p.store.getState().scrubbing).toBe(5);
    p.commands.commitScrub();
    expect(audio.currentTime).toBe(5);
    expect(p.store.getState().scrubbing).toBeNull();
  });

  it('cycles speed and sets it on the audio', () => {
    const audio = fakeAudio();
    const p = createSpeechPlayer(CUES, audio, CONFIG);
    p.commands.cycleSpeed();
    expect(audio.playbackRate).toBe(2);
    p.commands.cycleSpeed();
    expect(audio.playbackRate).toBe(1);
  });

  it('says so when the browser refuses to start', async () => {
    const audio = fakeAudio();
    audio.play = () => Promise.reject(new Error('blocked'));
    const p = createSpeechPlayer(CUES, audio, CONFIG);
    p.commands.toggle();
    await new Promise((r) => setTimeout(r));
    expect(p.store.getState()).toMatchObject({ status: 'Tap play to start.', failed: true });
  });
});

describe('the DOM renderer', () => {
  let host: HTMLElement;
  beforeEach(() => {
    document.body.innerHTML = '';
    host = document.createElement('div');
    document.body.append(host);
    window.HTMLMediaElement.prototype.pause = vi.fn();
    window.HTMLMediaElement.prototype.play = vi.fn(() => Promise.resolve());
    window.HTMLMediaElement.prototype.load = vi.fn();
    Element.prototype.scrollIntoView = vi.fn();
  });
  const mount = (opts = {}) =>
    mountSpeechPlayer(host, { title: 'T', audio: { src: 'a.mp3' }, cues: CUES }, opts);

  it('holds a seek on an element with no media data, starts arrow keys from it, and makes it when data arrives', () => {
    const { player, audio } = mount({ hotkeys: true });
    expect(audio.readyState).toBe(0); // jsdom loads nothing
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    // Two presses of +5 s, each from the held time, up to the end of the cues.
    expect(player.store.getState().time).toBe(9);
    expect(audio.currentTime).toBe(0);
    audio.dispatchEvent(new Event('canplay'));
    expect(audio.currentTime).toBe(9);
  });

  it('draws one paragraph per segment and one span per sentence, as text', () => {
    mountSpeechPlayer(host, { title: 'T', audio: { src: 'a.mp3' }, cues: [cue(0, 1, '<img src=x onerror=alert(1)>')] });
    expect(host.querySelector('img')).toBeNull();
    host.innerHTML = '';
    mount();
    expect(host.querySelectorAll('.zs-text p').length).toBe(2);
    expect(host.querySelectorAll('.zs-s').length).toBe(3);
  });

  it('links its sources, in a new tab, and never a script link', () => {
    mountSpeechPlayer(host, {
      title: 'T',
      audio: { src: 'a' },
      cues: [],
      sources: ['plain', { title: 'Doc', url: 'https://x.test/d/1' }, { title: 'Bad', url: 'javascript:alert(1)' }],
    });
    const links = [...host.querySelectorAll('.zs-sources a')] as HTMLAnchorElement[];
    expect(links.map((a) => a.textContent)).toEqual(['Doc']);
    expect(links[0].target).toBe('_blank');
    expect(host.querySelector('.zs-sources')!.textContent).toContain('Bad');
  });

  it('names speakers only when there is more than one', () => {
    mount();
    expect(host.querySelector('.zs-who')).toBeNull();
    host.innerHTML = '';
    mountSpeechPlayer(host, { title: 'T', audio: { src: 'a' }, cues: [cue(0, 1, 'a'), cue(1, 2, 'b', { speaker: 'guest', segment: 1 })] });
    expect(host.querySelectorAll('.zs-who').length).toBe(2);
  });

  it('seeks when a sentence is tapped', () => {
    const { audio, player } = mount();
    let at = 0;
    Object.defineProperty(audio, 'currentTime', { get: () => at, set: (v: number) => { at = v; }, configurable: true });
    (host.querySelectorAll('.zs-s')[2] as HTMLElement).click();
    expect(at).toBe(4);
    expect(player.store.getState().cue).toBe(2);
    expect(host.querySelectorAll('.zs-s')[2].classList.contains('zs-on')).toBe(true);
    expect(window.HTMLMediaElement.prototype.play).toHaveBeenCalled();
  });

  it('follows by scrolling its scroller only, never the page around a frame', () => {
    // scrollIntoView also scrolled the annals page around the overview's frame (2026-11-13)
    const box = document.createElement('div');
    document.body.appendChild(box);
    box.scrollTo = vi.fn();
    const into = vi.spyOn(window.HTMLElement.prototype, 'scrollIntoView' as never).mockImplementation((() => undefined) as never);
    mountSpeechPlayer(host, { title: 'T', audio: { src: 'a' }, cues: CUES }, { scroller: box });
    (host.querySelectorAll('.zs-s')[2] as HTMLElement).click();
    expect(box.scrollTo).toHaveBeenCalled();
    expect(into).not.toHaveBeenCalled();
    into.mockRestore();
  });

  it('stops following on a hand scroll and offers the way back', async () => {
    const { audio, player } = mount();
    Object.defineProperty(audio, 'paused', { value: false, configurable: true });
    audio.dispatchEvent(new Event('play'));
    // The page has just scrolled itself to the first sentence, which is not a person scrolling.
    window.dispatchEvent(new Event('wheel'));
    expect(player.store.getState().following).toBe(true);
    const later = Date.now() + 1000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
    window.dispatchEvent(new Event('wheel'));
    clock.mockRestore();
    expect(player.store.getState().following).toBe(false);
    const back = host.querySelector('.zs-follow') as HTMLButtonElement;
    expect(back.hidden).toBe(false);
    back.click();
    expect(player.store.getState().following).toBe(true);
    expect(back.hidden).toBe(true);
  });

  it('puts the transport at the top by default, ahead of the transcript', () => {
    // A host can push the bottom of a widget out of sight (a frame taller than the screen);
    // the top is on screen as soon as the widget is (annals, 2026-11-04).
    mountSpeechPlayer(host, { title: 'T', audio: { src: 'a.mp3' }, cues: CUES, filename: 'o.mp3' }, { download: true });
    const root = host.querySelector('.zs-player')!;
    expect(root.firstElementChild!.classList.contains('zs-bar-top')).toBe(true);
    const controls = [...root.querySelectorAll('.zs-controls > *')].map((n) => n.getAttribute('aria-label') ?? n.className);
    expect(controls).toEqual(['Play', 'Back 10 seconds', 'Ahead 10 seconds', 'Playback speed', 'zs-gap', 'Download audio']);
    expect(root.querySelector('.zs-bar')!.compareDocumentPosition(root.querySelector('.zs-text')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('keeps the bottom bar when asked for it', () => {
    mount({ bar: 'sticky' });
    const root = host.querySelector('.zs-player')!;
    expect(root.querySelector('.zs-bar-sticky')).not.toBeNull();
    expect(root.classList.contains('zs-at-bottom')).toBe(true);
    expect(root.firstElementChild!.classList.contains('zs-text')).toBe(true);
  });

  it('never disables play: on iOS the first tap is what loads the audio', () => {
    mount();
    const play = host.querySelector('.zs-play') as HTMLButtonElement;
    expect(play.disabled).toBe(false);
    play.click();
    expect(window.HTMLMediaElement.prototype.play).toHaveBeenCalled();
  });

  it('offers the download as an icon button that says what a tap did', () => {
    mountSpeechPlayer(host, { title: 'T', audio: { src: 'a.mp3' }, cues: CUES, filename: 'o.mp3' }, { download: true });
    const link = host.querySelector('.zs-bar a.zs-download') as HTMLAnchorElement;
    expect(link.getAttribute('download')).toBe('o.mp3');
    expect(link.getAttribute('aria-label')).toBe('Download audio');
    expect(link.querySelector('svg')).not.toBeNull();
    link.addEventListener('click', (e) => e.preventDefault());
    link.click();
    expect(host.querySelector('.zs-status')!.textContent).toBe('Saving o.mp3…');
    host.innerHTML = '';
    mount();
    expect(host.querySelector('a.zs-download')).toBeNull();
  });

  it('says a sentence can be tapped while it waits at the start', () => {
    const { audio } = mount();
    Object.defineProperty(audio, 'duration', { value: 6, configurable: true });
    audio.dispatchEvent(new Event('loadedmetadata'));
    expect(host.querySelector('.zs-status')!.textContent).toBe('Tap any sentence to play from there.');
  });

  it('leaves no listener or element behind', () => {
    const { destroy, player } = mount();
    destroy();
    expect(host.children.length).toBe(0);
    window.dispatchEvent(new Event('wheel'));
    expect(player.store.getState().following).toBe(true);
  });

  it('plays audio without a transcript: the transport alone, and no hint about sentences', () => {
    const { audio } = mountSpeechPlayer(host, { title: 'T', audio: { src: 'a.mp3' }, cues: [] });
    audio.dispatchEvent(new Event('loadedmetadata'));
    expect(host.querySelector('.zs-text')).toBeNull();
    expect(host.querySelector('.zs-play')).not.toBeNull();
    expect(host.querySelector('.zs-seek')).not.toBeNull();
    expect(host.querySelector('.zs-status')!.textContent).toBe('');
  });

  it("plays through the host's own audio element, keeping its source and where it was moved to", () => {
    const own = document.createElement('audio');
    own.setAttribute('controls', '');
    own.src = 'a.mp3';
    const src = own.getAttribute('src');
    Object.defineProperty(own, 'readyState', { value: 1, configurable: true });
    Object.defineProperty(own, 'duration', { value: 120, configurable: true });
    host.append(own);
    const { audio, player } = mountSpeechPlayer(host, { title: 'T', audio: { src: 'a.mp3' }, cues: [] }, { audio: own });
    expect(audio).toBe(own);
    expect(own.hasAttribute('controls')).toBe(false);
    expect(own.getAttribute('src')).toBe(src);
    expect(own.closest('.zs-player')).not.toBeNull();
    // its metadata had loaded before the player came: the player knows the length anyway
    expect(player.store.getState().duration).toBe(120);
  });

  it("takes over what the host's element did before it came: a seek, a play, a failure", () => {
    const own = document.createElement('audio');
    own.src = 'a.mp3';
    Object.defineProperty(own, 'readyState', { value: 1, configurable: true });
    Object.defineProperty(own, 'duration', { value: 120, configurable: true });
    Object.defineProperty(own, 'currentTime', { value: 75, configurable: true, writable: true });
    Object.defineProperty(own, 'paused', { value: false, configurable: true });
    const { player } = mountSpeechPlayer(host, { title: 'T', audio: { src: 'a.mp3' }, cues: [] }, { audio: own });
    expect(player.store.getState().time).toBe(75);
    expect(player.store.getState().playing).toBe(true);
    host.innerHTML = '';
    const broken = document.createElement('audio');
    broken.src = 'gone.mp3';
    Object.defineProperty(broken, 'error', { value: { code: 4 }, configurable: true });
    mountSpeechPlayer(host, { title: 'T', audio: { src: 'gone.mp3' }, cues: [] }, { audio: broken });
    expect(host.querySelector('.zs-status')!.textContent).toBe('This audio could not be played here.');
  });

  it('offers no way back to a transcript it does not have', () => {
    const { audio, player } = mountSpeechPlayer(host, { title: 'T', audio: { src: 'a.mp3' }, cues: [] });
    audio.dispatchEvent(new Event('play'));
    window.dispatchEvent(new Event('wheel'));
    expect(player.store.getState().following).toBe(true);
    expect((host.querySelector('.zs-follow') as HTMLElement).hidden).toBe(true);
  });

  it('lists chapters, marks the current one and plays from a tapped one', () => {
    const chapters = [{ start: 300, title: 'Later' }, { start: 0, title: 'Opening' }];
    const { audio, player } = mountSpeechPlayer(host, { title: 'T', audio: { src: 'a.mp3' }, cues: [], chapters });
    let at = 0;
    Object.defineProperty(audio, 'currentTime', { get: () => at, set: (v: number) => { at = v; }, configurable: true });
    const buttons = [...host.querySelectorAll('.zs-ch')] as HTMLButtonElement[];
    expect(buttons.map((b) => b.textContent)).toEqual(['0:00 Opening', '5:00 Later']);
    expect(buttons[0].getAttribute('aria-current')).toBe('true');
    // tapped before the audio's length is known, it still goes there (not clamped to 0)
    buttons[1].click();
    expect(at).toBe(300);
    player.tick();
    expect(buttons[1].getAttribute('aria-current')).toBe('true');
    expect(buttons[0].hasAttribute('aria-current')).toBe(false);
    expect(window.HTMLMediaElement.prototype.play).toHaveBeenCalled();
    at = 0;
    Object.defineProperty(audio, 'duration', { value: 600, configurable: true });
    audio.dispatchEvent(new Event('loadedmetadata'));
    player.tick();
    expect(host.querySelector('.zs-status')!.textContent).toBe('Tap a chapter to play from there.');
  });

  it('leaves the keyboard alone unless asked', () => {
    const { player } = mount();
    const spy = vi.spyOn(player.commands, 'toggle');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('the stylesheet', () => {
  const css = readFileSync(join(process.cwd(), 'src/styles.css'), 'utf8');
  it('never sets the host font on its root, and lets [hidden] win', () => {
    expect(css).not.toMatch(/\.zs-player\s*\{[^}]*font/);
    expect(css).toContain('[hidden] { display: none !important; }');
  });
});

describe('the one-file bundle', () => {
  const bundle = join(process.cwd(), 'dist/player.iife.js');
  it.runIf(existsSync(bundle))('loads where there is no `process`, and exposes mount', () => {
    const page = vm.createContext({});
    vm.runInContext(`${readFileSync(bundle, 'utf8')};globalThis.got = typeof ZodalSpeech.mount;`, page);
    expect((page as { got?: string }).got).toBe('function');
    vm.runInContext(`globalThis.vtt = ZodalSpeech.parseWebVtt('WEBVTT\\n\\n00:01.000 --> 00:02.000\\nHi').map((c) => c.text);`, page);
    expect((page as { vtt?: string[] }).vtt).toEqual(['Hi']);
  });
});

describe('touch targets', () => {
  it('gives the seek bar a 44 px hit area without growing it into the buttons above', () => {
    // A phone page review (2026-11-13): the bar was 28 px, the rule is 44 px. Measured in Chromium
    // and WebKit at 390 px: the input spans 44 px and the controls row ends where the track starts.
    const css = readFileSync(join(__dirname, '../src/styles.css'), 'utf8');
    const rule = (sel: string) => css.match(new RegExp(`\\${sel} \\{([^}]*)\\}`))?.[1] ?? '';
    expect(rule('.zs-seek')).toMatch(/height:\s*44px/);
    expect(rule('.zs-track')).toMatch(/height:\s*44px/);
    expect(rule('.zs-track')).not.toMatch(/margin-top:\s*-/);
  });
});
