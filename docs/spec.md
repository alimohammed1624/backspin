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
- Every change names the account whose page it came from. An old tab cannot act
  for whoever signed in later.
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
| Navidrome live | Start and end | Measured, pauses excluded |
| Jellyfin live | Start and end | Measured, pauses excluded |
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
Two measured plays are one only if they overlap for at least half of the shorter
one. Other times from the two servers may be 10 seconds off, and imported ones a
minute. Pairs never cross in
time, so two devices playing one track at once may leave a
report unpaired. The most precise source supplies the time and
played duration. The result must not depend on the order in which data arrived.

## 4. Matching tracks

Two items are the same track when one of these holds, tried in this order:

1. **Same server and item ID.**
2. **Same file on both servers**, going by the longest shared path ending of at
   least three parts. The lengths must be equal, allowing for rounding, and one
   of these must hold:
   - title and artist agree;
   - the tags are missing, wrong or not read yet, but the whole library-relative
     path or at least four parts agree. Artists that are both known must agree.

   Two IDs for one path on one server are the same track only if their tags are
   equal. Endings shared by very many files are ignored.
3. **Same MusicBrainz recording ID.**
4. **Same ISRC.**
5. **Same tags:** title, main artist and version, with lengths within 3 seconds.
6. **Same tags without a length**, as in a Spotify export: the same album, or the
   only track that fits. Spotify names the album artist, so its tracks are also
   looked up by that.

Rules that hold throughout:

- Titles and artists are compared without case, accents, punctuation, guest
  credits or remaster labels. An unknown artist never matches by tags.
- **Versions stay apart.** Words such as "live" or "remix" stay part of a title.
  This holds even when the file path agrees. An album named as live, acoustic, remixed or similar is a version of its own,
  so two concerts are two recordings.
- **Performers stay apart.** If two tracks each credit someone the other does
  not, as artist, album artist or guest, they are different. Two pianists playing
  one composer are an example.
- **Generic titles** such as "Intro" match by tags only within the same album,
  and never when an album is not known.
- **IDs come first.** One MusicBrainz recording ID means one recording, even if
  its album or performers are described differently. A shared ISRC outranks the
  album, but not the performers.
- **Missing or wrong tags never cost a play.** It is kept and matched by whatever
  is known.
- **No bridging.** Tracks that contradict each other are never joined through a
  third one. Tracks with different MusicBrainz recording IDs are never joined.
- If several tracks fit equally well, none is chosen and the track is counted as
  uncertain. Two such tracks are not joined with each other either, unless they
  name the same album. Tracks that match nothing are kept, so they still count.
- The result never depends on the order in which data arrived.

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

- Any first and last day, in the viewer's timezone, plus shortcuts. The address
  keeps the period, so it can be bookmarked.
- Always: listens, playing time, skips, top artists, albums and tracks. A track by
  "Band; Guest" counts for the band.
- **The record** shows when you listened. It plays from the edge inwards, one
  groove per day, week, month or year depending on the length, and the angle is
  the hour of the day. The same numbers are in a table.
- Shown only when there is enough to go on, never padded:

| Story | Needs |
|---|---|
| Compared with before | The equally long period just before is fully known, and both have 10 listens |
| Never played before | 30 days of history before the period |
| Back after a long time | An artist with 5 earlier listens, away for 180 days, then 3 listens |
| On repeat | One track 7 times within 7 days |
| Months that belonged to someone | 180 days and 100 listens. An artist needs 8 listens and a fifth of a month |
| Busiest day | A week or longer, with 5 listens on that day |

- The page says where known history begins, so early dates are not misread.

## 7. Playlists

- The 50 most played tracks of a period can be saved to Navidrome or Jellyfin,
  most played first, as a private playlist.
- The plugin finds each track on its server, and backspin decides which one it is
  by the rules in section 4. Tracks that are not there are left out and listed.
- Saving the same period again updates its playlist. One that was deleted on the
  server is made anew.

## 8. Continue here

- The page asks both plugins what is on this person's devices: the queue Navidrome
  keeps for its apps, and the Jellyfin devices that are connected.
- Moving a queue is always the person's choice. If the target is playing, they
  are asked first. A Jellyfin device that was playing is paused once its queue has
  moved.
- The queue keeps its order, current track and position. Missing tracks are left
  out and named. If the current track is missing, the next available one starts
  from its beginning.
- A queue that was replaced can be put back.
- A Navidrome app has to restore the saved queue itself.
- Jellyfin 12.4 passes on a device's queue only when playback stops. If the queue
  it has does not contain the current track, only that track moves, and the page
  says so.
- Plugins collect this and other work by asking, because Navidrome's cannot be
  called. backspin holds the question open until there is something to do.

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
