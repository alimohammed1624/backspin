# backspin

Your listening history from Jellyfin and Navidrome in one place, turned into a
rewind for any dates you choose. Later, your queue will follow you between
devices too.

> **Status: early development.** There is no release to install yet.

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

## Install

See the [installation guide](docs/install.md).

## Development

Needs [Bun](https://bun.sh) 1.5+, Docker and ffmpeg.

```sh
cd server && bun install && bun run check && bun test   # types and tests
cd .. && bun dev/stack.ts up      # Navidrome, Jellyfin and backspin with generated music
bun dev/smoke.ts                  # end-to-end check against a fresh stack
bun server/e2e/ui.ts               # browser check, after the one above
bun server/e2e/imports.ts          # imports, after the ones above
bun dev/stack.ts down             # remove all of it

bun dev/demo.ts                   # the page with two years of made-up listening, no servers needed
bun dev/stack.ts up --plugins     # the same, with the real plugins built and installed
bun dev/plugin-jellyfin.ts        # real playback through Jellyfin
bun dev/plugins.ts                # real playback through Navidrome, about 4 minutes
```

`--name` and `--port` let several stacks run side by side. The
[specification](docs/spec.md) describes how everything is meant to behave.

To release, set the same version in `server/package.json`, both plugin manifests
and `Backspin.csproj`, then push a tag such as `v0.1.0`. GitHub builds the
container and the plugins, and publishes them.

### Settings

| Variable | Meaning |
|---|---|
| `BACKSPIN_NAVIDROME_URL`, `BACKSPIN_JELLYFIN_URL` | Where each server is. Set one or both |
| `BACKSPIN_NAVIDROME_TOKEN`, `BACKSPIN_JELLYFIN_TOKEN` | A different random text of 24 characters or more for each plugin |
| `BACKSPIN_PUBLIC_URL` | The address people open. With `https://`, cookies are sent only over HTTPS |
| `BACKSPIN_BEHIND_PROXY` | `true` when a reverse proxy sets `X-Forwarded-For`, so failed sign-ins are counted per person |
| `BACKSPIN_PORT`, `BACKSPIN_DATA_DIR` | Default to 4680 and `/data` in the container |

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
