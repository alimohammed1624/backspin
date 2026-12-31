# backspin

Your listening history from Jellyfin and Navidrome in one place, turned into a
rewind for any dates you choose. Later, your queue will follow you between
devices too.

## What it does

**Rewind.** Pick any dates: last week, one summer, a whole decade. You get your
top music, a record that shows when you listened, how it compares with the time
before, what was new, what came back and what you had on repeat. Quiet periods get
a shorter story.

**Playlists.** Save any period to Navidrome or Jellyfin.

**Continue here.** Move what is queued on one device to another, with the same
track and position, even from Navidrome to Jellyfin and back. It always asks
before it replaces something that is playing. Apps differ in how well they share
their queue.

**One history.** Plays come from both servers through small plugins, and past ones
from Spotify's extended streaming history and Jellyfin's Playback Reporting. A
listen counts once, even when it is reported twice.

## How it fits together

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
bun dev/plugins.ts                # real playback through Navidrome, about 6 minutes
bun dev/playlists.ts              # playlists on both servers, on a fresh stack
bun dev/continue.ts               # moving a queue to the Jellyfin web player, on a fresh stack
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
