# backspin specification

Targets Navidrome 0.66+ and Jellyfin 12.4+.

## 1. Parts

| Part | Job | Built with |
|---|---|---|
| `server/` | Stores history, matches tracks, serves the API and web page | TypeScript on Bun, SQLite |
| `plugins/navidrome/` | Sends plays and history, carries out playlist and queue requests | Go, compiled to Wasm (`.ndp`) |
| `plugins/jellyfin/` | Sends plays and queue state, carries out playlist and queue requests | C#, `net10.0` |

Plugins always call the service. Navidrome plugins cannot listen on a port, so
the service leaves work for them to collect.

## 2. People and sign-in

- A person signs in with their Navidrome or Jellyfin login. Jellyfin Quick
  Connect is offered when the server allows it.
- The password is checked once against that server and never stored or logged.
  The service then issues its own session cookie.
- A signed-in person can connect their account on the other server by signing in
  to it from the "Connect" form. A plain sign-in never links accounts.
- An account belongs to one person, and a person has at most one account per
  server. Disconnecting an account gives its plays back their own history.
- A session belongs to the account that signed in. When accounts are
  disconnected, each session keeps access only to its own account's history.
- Accounts are keyed by server and user ID, never by username alone.
- Navidrome gives plugins usernames but no user IDs, and a name can later belong
  to someone else. Its plugin therefore makes a lasting key for each user,
  recognised by that user's own scrobble history.
- A key joins an account by proof, never by name. Signing in leaves a random
  secret in that person's own Navidrome account, as the comment of a bookmark at
  the start of a song. The plugin finds it, reports it with the user's key and
  removes it. Until then the plays are kept, but nobody can see them.
- People see only their own history. There is no shared view.
- Plugins use a separate secret token, which cannot read history.

## 3. History

Two layers, so matching can be improved later without losing evidence:

- **Observations** are what a source reported. They are never edited, and
  sending the same one twice has no effect.
- **Listens** are what a person actually played, built from observations. They
  can be rebuilt at any time.

### Time

All times are stored as UTC milliseconds. Sources disagree on what a timestamp
means, so each is converted on arrival:

| Source | Timestamp means | Played time |
|---|---|---|
| Navidrome history | Start or stop, not stated | Unknown |
| Navidrome live | Playback reports with state and position | Measured |
| Jellyfin live | Start, progress and stop events | Measured, pauses excluded |
| Jellyfin Playback Reporting | About 20 s after start, in server-local time | Wall clock, may include pauses, may be negative |
| Spotify extended history | End, UTC | `ms_played` |

Playback Reporting imports need the server's timezone. Times that daylight
saving makes ambiguous or impossible are resolved predictably and counted in the
import report.

### What counts as a listen

- At least 30 seconds played, or at least half of a track shorter than 60
  seconds.
- When the played time is unknown, the play counts, its minutes are estimated
  from the track length, and the total is labelled as partly estimated.
- Shorter plays are kept as skips. They never count towards totals.
- Jellyfin's `PlayedToCompletion` is not used: by default it can be true after
  5% of a short track.

### Removing duplicates

Two observations become one listen only when all of these hold:

1. They belong to the same person and the same track.
2. They come from different feeds. One feed reporting two plays means two plays.
3. Their possible time ranges overlap, allowing for each source's uncertainty.

Each listen takes at most one observation from each feed, and every observation
in it must agree with all the others. Feeds are added one at a time, most precise
first. Each is paired in time order, making as many pairs as possible and then
choosing the closest, so a track on repeat pairs up correctly. A time that may be
the start or the stop fits anywhere within a measured play, pauses included.
Pairs never cross in time, so two devices playing one track at once may leave a
report unpaired. The most precise source supplies the time and
played duration. The result must not depend on the order in which data arrived.

## 4. Matching tracks

First match wins:

1. The same server and item ID seen before.
2. The same file on both servers, going by the longest shared path ending:
   - the whole library-relative path, if it has at least three parts and the
     lengths do not differ;
   - at least three parts, with equal lengths and artists that do not differ;
   - at least two parts, with tags and lengths that do not differ.

   Endings shared by very many files are ignored.
3. MusicBrainz recording ID.
4. ISRC.
5. Same normalised title and artist, with durations within 3 seconds.
6. For Spotify, which gives no duration: same title, artist and album, or title
   and artist if only one track fits.

No step joins tracks that carry different MusicBrainz recording IDs, not even
through a third track that matches both.
Steps 5 and 6 need a known artist, and never join live, remix, acoustic or
similar versions with the original, whether the title or the album says so.

Two IDs for one path on one server are the same track only if their tags are
equal.

If several tracks fit equally well, none is chosen and the track is counted as
uncertain. Tracks that match nothing are kept, so they still count.

A track is described by its newest report, judged by when that description was
true and not by when it arrived. A corrected tag can therefore regroup earlier
listens, and sending an old play again changes nothing.

## 5. Imports

- **Spotify:** upload the ZIP or JSON files. Podcasts, audiobooks and videos are
  skipped and counted. IP address, country and platform are discarded.
- **Playback Reporting:** upload `playback_reporting.db`, opened read-only. Only
  `Audio` rows are used.
- **Navidrome history:** the plugin sends it in pages and resumes after an
  interruption.
- Every import can be repeated safely, and reports what was added, already
  present, skipped and unreadable.

## 6. Rewind

- Any start and end date, in the viewer's timezone, plus shortcuts.
- Always: listens, minutes, top artists, albums and tracks.
- When there is enough data: comparison with the previous period of equal
  length, discoveries, comebacks, obsessions, listening clock and eras.
- A card with too little data is left out, not padded.
- "Discovery" means first play in the known history. The page shows where known
  history begins, so early dates are not misread.

## 7. Playlists

- Save the top tracks of any period to Navidrome or Jellyfin, private by default.
- Tracks missing on that server are left out and listed.
- Saving the same rewind again updates its playlist instead of adding another.

## 8. Continue here

- The service keeps the latest queue per device: tracks, position in the queue,
  time within the track, and when it changed.
- Moving a queue is always the person's choice. A device that is playing is
  never interrupted without confirmation.
- The target's previous queue is saved first, so the move can be undone.
- Missing tracks are skipped and named. If the current track is missing, the
  next available one starts from the beginning.
- Navidrome targets receive the queue through its saved play queue. Jellyfin
  targets receive a remote play command if they are connected and support it.
  Otherwise the queue is offered as a playlist.
- A queue the service wrote itself is not treated as a new change.
- Jellyfin 12.4 does not keep its session queue current during playback, so the
  plugin must work from what clients report and show how old a queue is.

## 9. Safety

- Playback on either server must keep working when the service is down.
- Navidrome plays wait in its persistent queue. The Jellyfin plugin keeps its
  own queue on disk.
- Gaps are filled from native history once the service returns, where the source
  records it.
- Nothing is sent outside the owner's network.

## 10. Delivery

Each step is one pull request on top of the previous one:

1. History core: storage, sign-in, matching, duplicates, plugin API
2. Imports
3. Navidrome and Jellyfin plugins
4. Rewind page
5. Playlists
6. Continue here

Each is exercised against real, disposable Navidrome and Jellyfin servers with
generated music and made-up history.
