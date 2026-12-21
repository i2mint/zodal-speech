# @zodal/speech

A zodal model and player for speech audio with a synced transcript. The sentence being spoken is highlighted and kept in view, tapping a sentence plays from it, and scrolling by hand pauses the following until "Back to now". It works like the transcripts in a podcast app.

```ts
import { mountSpeechPlayer } from '@zodal/speech/vanilla';
import '@zodal/speech/styles.css';

mountSpeechPlayer(document.getElementById('player')!, {
  title: 'Morning overview',
  audio: { src: 'overview.mp3' },
  cues: [
    { start: 0, end: 2.1, text: 'Four sessions ran overnight.' },
    { start: 2.1, end: 4.6, text: 'One of them needs you.' },
  ],
});
```

## What is in it

| Import | What | Needs |
|---|---|---|
| `@zodal/speech` | `SpeechTrackSchema` and friends, `parseSpeechTrack`, `speechTrackCollection`, plus everything below | zod, `@zodal/core` |
| `@zodal/speech/core` | The headless player: `createSpeechPlayer`, `cueAt`, `wordAt`, `formatTime`, `SPEECH_COMMANDS` | no DOM, no zod |
| `@zodal/speech/vanilla` | The DOM renderer: `mountSpeechPlayer` | no framework |
| `@zodal/speech/player.iife.js` | The renderer as one file, with the global `ZodalSpeech.mount`, for a page that inlines its script | nothing |
| `@zodal/speech/styles.css` | The look, tuned through `--zs-*` tokens | |
| `@zodal/speech/speech-track.schema.json` | JSON Schema generated from the Zod schema, for a writer in another language | |

## The model

A **track** is a title, some audio and a list of cues. A **cue** is one sentence with `start` and `end` in seconds, plus its `speaker`, its `segment` (consecutive cues of a segment form a paragraph) and optional `words` as `[start, end, text]` tuples.

The audio is `{ src }` or `{ base64 }`. Use `base64` when one file has to play anywhere: a sandboxed frame has no origin and cannot fetch a sibling file, and a `blob:` URL can be seeked in every browser.

`mountSpeechPlayer` does not validate, so the page-sized bundle stays free of zod. Call `parseSpeechTrack` where data arrives from outside your own code. Cue text is always written as text, never as HTML.

## A library of tracks

`speechTrackCollection` is an ordinary zodal collection, so a list of overviews gets columns, filters and a store like any other, with the audio and cues hidden from the table:

```ts
import { speechTrackCollection } from '@zodal/speech';
import { toColumnDefs } from '@zodal/ui';

const columns = toColumnDefs(speechTrackCollection);
```

## Options

`SpeechPlayerOptionsSchema` declares them: `speeds`, `skipBackS`, `skipAheadS`, `bar` (`top`, the default, pins the transport to the top of the player: a host such as a frame taller than the screen can push a widget's bottom out of sight, never its top; `sticky` keeps it at the bottom of its host, `fixed` at the bottom of the window) and `hotkeys` (Space and the arrow keys, off by default, because an embedded widget does not own the keyboard). `mountSpeechPlayer` also takes `download` to offer the audio as a file, as an icon button in the transport (its tap is announced in the status line, since touch has no tooltip). Skips default to 10 seconds each way, and Play is never disabled: on iOS the first tap is what loads the audio.

Audio without a transcript works too: pass `cues: []` and the transport is drawn alone. A track's `chapters` (`[{ start, title }]`) become a list that plays from a tapped chapter and marks the current one. `mountSpeechPlayer(host, track, { audio })` plays through an `<audio>` element the host already made (one it tracks, or has moved to where a listener stopped); its source and position are kept. A host with its own sticky header sets `--zs-bar-top` to that header's height, so the pinned transport sits below it. The one-file bundle also exposes `ZodalSpeech.parseWebVtt` (from `@zodal/media`), to turn a `.vtt` transcript or chapters file into cues.

## Another renderer

`createSpeechPlayer(cues, audio, config)` holds all the behaviour in a zustand store. A React renderer subscribes to `player.store` and calls `player.commands`, and adds nothing else. `AudioPort` is the part of an audio element the player uses, so a test can pass a plain object. Give it `readyState` and forward `loadeddata` / `canplay` to `player.events.dataReady()` (the DOM renderer does): on an iPhone a seek made on a paused element with no media data never lands, so the player holds it, shows it as `store.time` (which, not `audio.currentTime`, is the position while one is held), and makes it right before the next play or when the data arrives.

`SPEECH_COMMANDS` names each action once, ready to register in acture when an app has a palette, hotkeys or an MCP surface.

## Licence

MIT
