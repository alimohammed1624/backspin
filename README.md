# backspin

Your listening history from Jellyfin and Navidrome in one place, turned into a
rewind for any dates you choose. Later, your queue will follow you between
devices too.

> **Status: planning.** There is nothing to install yet.

## What it will do

### 1. Rewind (first release)

- Pick any range: last week, one summer, a whole decade.
- See top music, a comparison with the previous period, and discoveries and
  comebacks. Short or quiet periods get a shorter story.
- Save any period as a playlist.
- Import past listening from Spotify's extended streaming history, Jellyfin's
  Playback Reporting plugin and Navidrome's own history.
- Count each listen once, even when it is reported twice.

### 2. Continue here (second release)

- Open another device and get an offer to continue: same queue, track and
  position.
- It always asks. It never takes over a device that is already playing.
- Works across Jellyfin and Navidrome when both have the track.

This depends on player apps being able to save and restore a queue, so support
will vary by app.

## How it will fit together

```
Jellyfin  -- thin plugin --\
                            >-- backspin service -- web page
Navidrome -- thin plugin --/    (history, matching, queues)
```

A small self-hosted container holds the history and serves the web page. The
plugins only pass on what is playing. A separate service is needed because
[Navidrome plugins](https://github.com/navidrome/navidrome/blob/master/plugins/README.md)
cannot serve web pages, and two separate plugins would split the history.

Tracks are matched by file path when both servers read the same files, then by
MusicBrainz ID, ISRC, and tags with duration.

## Not planned for now

- Automatic takeover between devices
- Live remote control
- Films and TV in rewinds

## Privacy

Your history stays on your own server, and each listener's history is kept
separate.

## Licence

[GPL-3.0](LICENSE)

backspin is an independent project, not affiliated with Jellyfin, Navidrome or
Spotify.
