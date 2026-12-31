package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"

	"github.com/navidrome/navidrome/plugins/pdk/go/host"
	"github.com/navidrome/navidrome/plugins/pdk/go/scrobbler"
)

const (
	sessionPrefix = "session:"
	outboxPrefix  = "out:"
	historyPrefix = "history:"
	batchSize     = 200
	staleAfterMs  = 2 * 60 * 60 * 1000
)

type item struct {
	ID          string `json:"id"`
	Title       string `json:"title"`
	Artist      string `json:"artist,omitempty"`
	AlbumArtist string `json:"albumArtist,omitempty"`
	Album       string `json:"album,omitempty"`
	DurationMs  int64  `json:"durationMs,omitempty"`
	Path        string `json:"path,omitempty"`
	MBID        string `json:"mbid,omitempty"`
	ISRC        string `json:"isrc,omitempty"`
}

type userRef struct {
	Key string `json:"key"`
}

type play struct {
	Feed        string  `json:"feed"`
	ID          string  `json:"id"`
	User        userRef `json:"user"`
	Item        item    `json:"item"`
	StartedAt   int64   `json:"startedAt,omitempty"`
	EndedAt     int64   `json:"endedAt,omitempty"`
	ReportedAt  int64   `json:"reportedAt,omitempty"`
	DescribedAt int64   `json:"describedAt,omitempty"`
	PlayedMs    *int64  `json:"playedMs,omitempty"`
	Client      string  `json:"client,omitempty"`
}

// --- Song details

type song struct {
	ID                 string   `json:"id"`
	Title              string   `json:"title"`
	Artist             string   `json:"artist"`
	DisplayAlbumArtist string   `json:"displayAlbumArtist"`
	Album              string   `json:"album"`
	Duration           int64    `json:"duration"`
	Path               string   `json:"path"`
	MusicBrainzID      string   `json:"musicBrainzId"`
	ISRC               []string `json:"isrc"`
}

var errNotFound = errors.New("not found")

// subsonic makes a request as this user and decodes the answer into result, if given.
func subsonic(method, username string, params url.Values, result any) error {
	query := url.Values{"u": {username}}
	for k, v := range params {
		query[k] = v
	}
	raw, err := host.SubsonicAPICall(method + "?" + query.Encode())
	if err != nil {
		return err
	}
	var answer struct {
		Response json.RawMessage `json:"subsonic-response"`
	}
	if err := json.Unmarshal([]byte(raw), &answer); err != nil {
		return err
	}
	var status struct {
		Status string `json:"status"`
		Error  struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(answer.Response, &status); err != nil {
		return err
	}
	if status.Error.Code == 70 {
		return errNotFound
	}
	if status.Status != "ok" {
		return fmt.Errorf("%s failed: %s", method, status.Error.Message)
	}
	if result == nil {
		return nil
	}
	return json.Unmarshal(answer.Response, result)
}

func lookUp(username, id string) (item, error) {
	var answer struct {
		Song song `json:"song"`
	}
	if err := subsonic("getSong", username, url.Values{"id": {id}}, &answer); err != nil {
		return item{}, err
	}
	s := answer.Song
	result := item{
		ID: s.ID, Title: s.Title, Artist: s.Artist, AlbumArtist: s.DisplayAlbumArtist, Album: s.Album,
		DurationMs: s.Duration * 1000, MBID: s.MusicBrainzID,
	}
	// Navidrome makes up a relative path unless "Report Real Path" is on for the player named backspin.
	if strings.HasPrefix(s.Path, "/") {
		result.Path = s.Path
	}
	if len(s.ISRC) == 1 {
		result.ISRC = s.ISRC[0]
	}
	return result, nil
}

// --- Measured plays

// session is one track playing on one player. Times are Unix milliseconds.
type session struct {
	UserKey   string `json:"user"`
	Item      item   `json:"item"`
	Client    string `json:"client"`
	Playing   bool   `json:"playing"`
	StartedAt int64  `json:"start"`
	LastAt    int64  `json:"last"`
	Position  int64  `json:"pos"`
	PlayedMs  int64  `json:"played"`
}

// advance adds the time that passed since the last report, if it was playing.
func (s *session) advance(now, position int64, rate float64) {
	if s.Playing && now > s.LastAt {
		elapsed := now - s.LastAt
		if rate <= 0 {
			rate = 1
		}
		// Less progress than time means it stalled. More, or going back, means a seek.
		if moved := int64(float64(position-s.Position) / rate); position >= 0 && moved >= 0 && moved < elapsed {
			elapsed = moved
		}
		if s.Item.DurationMs > 0 {
			elapsed = min(elapsed, max(0, int64(float64(s.Item.DurationMs-s.Position)/rate)))
		}
		s.PlayedMs += elapsed
	}
	s.LastAt = max(s.LastAt, now)
	if position >= 0 {
		s.Position = position
	}
}

func trackSession(r scrobbler.PlaybackReportRequest) error {
	userKey, err := resolveUser(r.Username)
	if errors.Is(err, errNoHistory) {
		// The first scrobble still arrives through Navidrome's own history.
		return nil
	}
	if err != nil {
		return err
	}
	at := sessionPrefix + userKey + ":" + r.PlayerId
	now := r.Timestamp * 1000
	var s session
	active, err := load(at, &s)
	if err != nil {
		return err
	}

	restarted := active && r.State == "starting" && s.PlayedMs > 0 && r.PositionMs < s.Position
	if active && (s.Item.ID != r.Track.ID || restarted) {
		// The player moved on without saying it stopped.
		s.advance(now, -1, 1)
		if err := finish(at, s); err != nil {
			return err
		}
		active = false
	}
	ended := r.State == "stopped" || r.State == "expired"
	if ended && r.PositionMs == 0 {
		// Some players report 0 when they stop, wherever they were.
		r.PositionMs = -1
	}
	if !active {
		if ended {
			return nil
		}
		details, err := lookUp(r.Username, r.Track.ID)
		if err != nil {
			t := r.Track
			details = item{
				ID: t.ID, Title: t.Title, Artist: t.Artist, AlbumArtist: t.AlbumArtist, Album: t.Album,
				DurationMs: int64(t.Duration * 1000), MBID: t.MBZRecordingID,
			}
		}
		s = session{UserKey: userKey, Item: details, Client: r.PlayerName, StartedAt: now, LastAt: now, Position: r.PositionMs}
	} else {
		s.advance(now, r.PositionMs, r.PlaybackRate)
	}
	s.Playing = r.State == "playing" || r.State == "starting"
	if ended {
		return finish(at, s)
	}
	return save(at, s)
}

// finish puts the play in the outbox before trying to send it.
func finish(at string, s session) error {
	id, err := newKey()
	if err != nil {
		return err
	}
	played := s.PlayedMs
	err = save(outboxPrefix+id, play{
		Feed: "live", ID: id, User: userRef{s.UserKey}, Item: s.Item,
		StartedAt: s.StartedAt, EndedAt: s.LastAt, PlayedMs: &played, Client: s.Client,
	})
	if err != nil {
		return err
	}
	if err := host.KVStoreDelete(at); err != nil {
		return err
	}
	if err := flush(); err != nil {
		warn("plays are waiting: %v", err)
	}
	return nil
}

// closeStaleSessions ends plays whose player vanished, for example when Navidrome restarted.
func closeStaleSessions() {
	keys, err := host.KVStoreList(sessionPrefix)
	if err != nil {
		return
	}
	for _, at := range keys {
		var s session
		if found, err := load(at, &s); err == nil && found && time.Now().UnixMilli()-s.LastAt > staleAfterMs {
			if err := finish(at, s); err != nil {
				warn("could not close an old play: %v", err)
			}
		}
	}
}

func send(plays []play) error {
	var answer struct {
		Rejected []struct {
			Index int    `json:"index"`
			Error string `json:"error"`
		} `json:"rejected"`
	}
	if err := post("plays", map[string]any{"plays": plays}, &answer); err != nil {
		return err
	}
	for _, r := range answer.Rejected {
		warn("a play was refused: %s", r.Error)
	}
	return nil
}

// flush sends every play in the outbox. Sending one twice does no harm.
func flush() error {
	keys, err := host.KVStoreList(outboxPrefix)
	if err != nil {
		return err
	}
	for len(keys) > 0 {
		n := min(batchSize, len(keys))
		var batch []play
		for _, k := range keys[:n] {
			var p play
			if found, err := load(k, &p); err == nil && found {
				batch = append(batch, p)
			}
		}
		if len(batch) > 0 {
			if err := send(batch); err != nil {
				return err
			}
		}
		for _, k := range keys[:n] {
			if err := host.KVStoreDelete(k); err != nil {
				return err
			}
		}
		keys = keys[n:]
	}
	return nil
}

// --- Navidrome's own scrobble history

type history struct {
	// Everything before From has been sent, and so have the IDs in Sent.
	From int64   `json:"from"`
	Sent []int64 `json:"sent"`
	// Count of scrobbles up to From when last complete. A change means some were added late.
	Count     int64 `json:"count"`
	CheckedAt int64 `json:"checked"`
}

const recheckAfterMs = 24 * 60 * 60 * 1000

// reopenHistory makes the next sync start no later than this scrobble. Offline
// players submit old scrobbles, which would otherwise be behind the sync point.
func reopenHistory(userKey string, timestamp int64) error {
	var h history
	found, err := load(historyPrefix+userKey, &h)
	if err != nil || !found || timestamp > h.From {
		return err
	}
	h.From, h.Sent = timestamp, nil
	return save(historyPrefix+userKey, h)
}

func syncHistory(name, userKey string, deadline time.Time) error {
	at := historyPrefix + userKey
	var h history
	if _, err := load(at, &h); err != nil {
		return err
	}
	now := time.Now().UnixMilli()
	if h.CheckedAt > 0 && now-h.CheckedAt > recheckAfterMs {
		to := h.From
		count, err := host.ScrobbleRetrieverGetScrobbleCount(name, host.ScrobbleCountOptions{ToTimestamp: &to})
		if err != nil {
			return err
		}
		if count != h.Count {
			h = history{}
		}
		h.CheckedAt = now
	}

	songs := map[string]item{}
	from := h.From
	for options := (&host.ScrobbleOptions{FromTimestamp: &from, MaxItems: batchSize}); options != nil && time.Now().Before(deadline); {
		refs, next, err := host.ScrobbleRetrieverGetScrobbles(name, *options)
		if err != nil {
			return err
		}
		sent := map[int64]bool{}
		for _, id := range h.Sent {
			sent[id] = true
		}
		var batch []play
		for _, r := range refs {
			if r.SubmissionTime == h.From && sent[r.ID] {
				continue
			}
			details, known := songs[r.MediaFileID]
			if !known {
				if details, err = lookUp(name, r.MediaFileID); err != nil && !errors.Is(err, errNotFound) {
					return err
				}
				songs[r.MediaFileID] = details
			}
			// A song this user can no longer open has no details to send.
			if details.ID == "" {
				continue
			}
			batch = append(batch, play{
				Feed: "history", ID: fmt.Sprint(r.ID), User: userRef{userKey}, Item: details,
				ReportedAt: r.SubmissionTime * 1000, DescribedAt: now,
			})
		}
		if len(batch) > 0 {
			if err := send(batch); err != nil {
				return err
			}
		}
		if len(refs) > 0 {
			last := refs[len(refs)-1].SubmissionTime
			if last != h.From {
				h.From, h.Sent = last, nil
			}
			for _, r := range refs {
				if r.SubmissionTime == last && !sent[r.ID] {
					h.Sent = append(h.Sent, r.ID)
				}
			}
		}
		if next == nil && len(batch) > 0 || h.CheckedAt == 0 {
			to := h.From
			if h.Count, err = host.ScrobbleRetrieverGetScrobbleCount(name, host.ScrobbleCountOptions{ToTimestamp: &to}); err != nil {
				return err
			}
			h.CheckedAt = now
		}
		if len(batch) > 0 || next == nil {
			if err := save(at, h); err != nil {
				return err
			}
		}
		options = next
	}
	return nil
}
