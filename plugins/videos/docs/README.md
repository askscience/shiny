# videos: your videos and free, legal streaming

> Part of the Shiny plugin set · [Plugins overview](../../../docs/plugins/README.md)

`videos` is one player for the user's own video files (a library indexed from
`~/Videos` and any folders they add) and for free, legal streaming
(**Discover**: the Internet Archive, PeerTube, Wikimedia Commons, NASA,
TED and video podcasts) and for **YouTube**, played in YouTube's own embed
player.
It mirrors the Music plugin: the same window shape, the same kind of tools.
Paid services (Netflix, Disney+, Prime Video) are not in it: their terms
allow them only in their own players, so they stay in the Browser.

| | |
|---|---|
| **Category** | `Media` |
| **Version** | `0.1.1` |
| **Runtime** | `process` (`shiny-plugin-videos`) |
| **Rust crate** | `shiny-videos-plugin` |
| **Replaces** | `youtube` (`replaces = ["youtube"]`) |
| **Agent tools** | 7, see [tools.md](./tools.md) |
| **REST routes** | 46 under `/api/videos`, see [routes.md](./routes.md) |
| **Window surface** | yes, see [window.md](./window.md) |
| **Database tables** | 9, see [architecture.md](./architecture.md) |
| **Dependencies** | `shiny-plugin-sdk`, `reqwest` (rustls), `axum`, `tokio`, `futures`, `roxmltree`, `chrono`, `url`, `sha2`, `hex`, `serde`, `uuid`; ffmpeg and ffprobe on the system (optional) |

## What it does

- **Library.** Scans the video folders (default: the XDG videos directory
  and `~/Videos`; the user can set others in the home or under `/media`,
  `/mnt`), incrementally: only new or changed files are probed again with
  ffprobe (length, size, codecs, embedded text subtitles). Titles, shows,
  seasons, episodes and years come from the file names (`Show S01E02`,
  `Show 1x02`, a `Season 2` folder, `Film (1968)`).
- **Home.** The window opens on a showcase: chips, a hero banner of
  YouTube picks, and shelves from every source (continue watching, YouTube
  topics, shows, films, podcasts, NASA, TED). See [window.md](./window.md).
- **Browsing.** Overview (continue watching, shows, recently added), Continue
  watching, Shows (episodes by season with the next one to watch), Films,
  Folders, Recently watched and Favourites, plus search over titles, shows
  and file names.
- **Playback.** A `<video>` player over the window: play, pause, seek, ten
  seconds back and forward, previous and next, volume and mute, speed,
  subtitles and fullscreen, with keyboard shortcuts. It resumes where the
  user stopped; a video seen to 92% counts as watched and starts from the
  top next time. The next video in the queue (the next episode) follows.
- **Formats.** What the desktop's engine plays (H.264, VP8, VP9, AV1 with
  AAC, MP3, Opus, Vorbis in MP4 or WebM) plays as it is, with HTTP ranges.
  A playable stream in the wrong container (MKV, MOV, AVI with H.264) is
  remuxed by ffmpeg without re-encoding, which takes seconds and starts on
  its own. Anything else (HEVC, MPEG-4 Part 2, AC3) is converted to H.264
  and AAC once the user agrees. Copies are kept in
  `~/.cache/liteaura-videos/converted` (at most 20 GB, the least recently
  played go first).
- **Subtitles.** Files beside the video (`film.srt`, `film.it.srt`,
  `film.eng.vtt`), text tracks inside it, and the captions a source offers
  (NASA), all served as WebVTT. The last language picked comes back by
  itself.
- **Thumbnails.** Made from the video by ffmpeg the first time a card shows
  it, and cached.
- **Desktop widget.** "Continue watching" (2x2, 4x2): the video stopped
  halfway with its thumbnail, title and progress, and the next two beside it
  at 4x2; play opens Videos and carries on. See
  [window.md](./window.md#widget).
- **Opens files from Files.** Double-clicking a video in Files plays it. A
  file outside the video folders is indexed on its own and kept out of the
  library views.
- **Lists.** Watch later (a video leaves it once watched) and lists the user
  names; favourites; watched marks.
- **Discover.** Free, legal videos played from the source itself:
  - **Internet Archive**: public-domain feature films, animation,
    documentaries, classic TV, silent films, sci-fi and horror, comedy;
  - **PeerTube** (through Sepia Search, across instances): popular, recent,
    films, science, education, animals, art; licences shown as given;
  - **Wikimedia Commons**: nature, space, history, animals, science, cities,
    in VP9 WebM;
  - **NASA** (images.nasa.gov): space, earth, Mars, the Moon, launches,
    telescopes, with captions.
  - **TED** (TED's video podcast feeds): talks by topic and TED-Ed, MP4,
    CC BY-NC-ND 4.0; the feeds stopped growing in 2023;
  - **Video podcasts**: search (iTunes, video feeds only), a starter shelf
    of active shows (TWiT, Democracy Now!, tagesschau, c't uplink, UCTV,
    DW), any feed URL the user pastes, and subscriptions with their newest
    episodes.
  A video's page shows its licence and a link to the source. Played or
  listed, a Discover video becomes a row like a file, so it resumes and
  joins lists.
- **YouTube.** Search, a personal home (topic chips from what the user
  searches and watches, a shelf per topic, "up next" for the last watch,
  trending at first) and "up next" for the playing video, from a small
  content-based ranker ported from the YouTube plugin. Nothing needs a key.
  What it learns is kept (`videos_youtube_signals`), and the YouTube
  plugin's watch history is imported once. Watched videos become rows, so
  history, favourites and lists take them; they play in YouTube's embed
  player.
- **Assistant.** Seven tools: play, control, what is playing, search the
  library, search Discover, lists, library folders and scans.
- **Desktop search.** Lists and shows appear in the launcher's search
  (`search = "titles"`); the files themselves are in the files index.

## Status

Published since LiteAura 0.4.5, which it needs (`min_host`). It replaces the
YouTube plugin: a server that installs Videos carries each user's activation
over and removes YouTube; its tables stay, so the YouTube history is read
once. New accounts get Videos by default.

## Documents

- [architecture.md](./architecture.md): modules, tables, the scan, formats
  and the conversion cache, Discover.
- [routes.md](./routes.md): every REST route.
- [tools.md](./tools.md): the agent tools.
- [window.md](./window.md): the window, the player and the AI wiring.
