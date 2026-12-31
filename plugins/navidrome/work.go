package main

import (
	"errors"
	"fmt"
	"net/url"
	"strconv"
	"time"
)

// backspin cannot call this plugin, so the plugin keeps asking whether there is
// something to do. backspin holds each question until there is, or time is up.
const workSchedule = "work"

type wantedTrack struct {
	ID    string `json:"id"`
	Title string `json:"title"`
}

type job struct {
	ID   int64   `json:"id"`
	Kind string  `json:"kind"`
	User userRef `json:"user"`
	// playlist-find
	Tracks []wantedTrack `json:"tracks"`
	// playlist-save
	PlaylistID string   `json:"playlistId"`
	Name       string   `json:"name"`
	Songs      []string `json:"songs"`
	// queue-load
	Index      int   `json:"index"`
	PositionMs int64 `json:"positionMs"`
}

type doneJob struct {
	ID     int64  `json:"id"`
	Error  string `json:"error,omitempty"`
	Result any    `json:"result,omitempty"`
}

func doWork(limit deadline) error {
	done := []doneJob{}
	for {
		wait := int(limit.left().Seconds())
		var answer struct {
			Work []job `json:"work"`
		}
		request := map[string]any{"done": done, "waitSeconds": wait}
		if err := postWithin(time.Duration(wait+8)*time.Second, "work", request, &answer); err != nil {
			return err
		}
		done = done[:0]
		for _, j := range answer.Work {
			result, err := perform(j)
			if err != nil {
				warn("%s failed: %v", j.Kind, err)
				done = append(done, doneJob{ID: j.ID, Error: "Navidrome could not do this: " + err.Error()})
			} else {
				done = append(done, doneJob{ID: j.ID, Result: result})
			}
		}
		if len(done) == 0 && wait == 0 {
			return nil
		}
	}
}

func perform(j job) (any, error) {
	username, err := nameOf(j.User.Key)
	if err != nil {
		return nil, err
	}
	switch j.Kind {
	case "playlist-find", "queue-find":
		found := make([][]item, len(j.Tracks))
		for i, t := range j.Tracks {
			if found[i], err = find(username, t); err != nil {
				return nil, err
			}
		}
		return map[string]any{"found": found}, nil
	case "playlist-save":
		return savePlaylist(username, j)
	case "queue-read":
		return readQueue(username)
	case "queue-load":
		before, err := savedQueue(username)
		if err != nil {
			return nil, err
		}
		query := url.Values{"id": j.Songs, "currentIndex": {strconv.Itoa(j.Index)}, "position": {strconv.FormatInt(j.PositionMs, 10)}}
		return map[string]any{"before": before.ids()}, subsonic("savePlayQueueByIndex", username, query, nil)
	}
	return nil, fmt.Errorf("this plugin is too old for %q", j.Kind)
}

// nameOf returns the current username of a key, after checking it is still theirs.
func nameOf(key string) (string, error) {
	var u knownUser
	found, err := load(userPrefix+key, &u)
	if err != nil {
		return "", err
	}
	if found {
		if current, err := resolveUser(u.Name); err != nil {
			return "", err
		} else if current == key {
			return u.Name, nil
		}
	}
	return "", errors.New("this user was renamed or removed, try again in a minute")
}

// find looks a track up by its ID, or else returns everything with that title.
// backspin decides which one it is.
func find(username string, t wantedTrack) ([]item, error) {
	if t.ID != "" {
		details, err := lookUp(username, t.ID)
		if err == nil {
			return []item{details}, nil
		}
		if !errors.Is(err, errNotFound) {
			return nil, err
		}
	}
	var answer struct {
		Result struct {
			Song []song `json:"song"`
		} `json:"searchResult3"`
	}
	query := url.Values{"query": {t.Title}, "songCount": {"40"}, "artistCount": {"0"}, "albumCount": {"0"}}
	if err := subsonic("search3", username, query, &answer); err != nil {
		return nil, err
	}
	items := []item{}
	for _, s := range answer.Result.Song {
		items = append(items, s.item())
	}
	return items, nil
}

// savePlaylist returns the playlist's ID and the songs that really are in it.
// Navidrome still describes songs whose file is gone, but leaves them out.
func savePlaylist(username string, j job) (any, error) {
	type playlist struct {
		ID    string `json:"id"`
		Entry []song `json:"entry"`
	}
	var answer struct {
		Playlist playlist `json:"playlist"`
	}
	err := errNotFound
	if j.PlaylistID != "" {
		// Replaces the songs of a playlist that is still there.
		err = subsonic("createPlaylist", username, url.Values{"playlistId": {j.PlaylistID}, "songId": j.Songs}, &answer)
	}
	if err != nil {
		answer.Playlist = playlist{}
		if err := subsonic("createPlaylist", username, url.Values{"name": {j.Name}, "songId": j.Songs}, &answer); err != nil {
			return nil, err
		}
	}
	id := answer.Playlist.ID
	if id == "" {
		return nil, errors.New("no playlist came back")
	}
	if err := subsonic("updatePlaylist", username, url.Values{"playlistId": {id}, "name": {j.Name}, "public": {"false"}}, nil); err != nil {
		return nil, err
	}
	if err := subsonic("getPlaylist", username, url.Values{"id": {id}}, &answer); err != nil {
		return nil, err
	}
	songs := []string{}
	for _, s := range answer.Playlist.Entry {
		songs = append(songs, s.ID)
	}
	return map[string]any{"playlistId": id, "songs": songs}, nil
}

type playQueue struct {
	Entry     []song    `json:"entry"`
	Index     int       `json:"currentIndex"`
	Position  int64     `json:"position"`
	Changed   time.Time `json:"changed"`
	ChangedBy string    `json:"changedBy"`
}

// savedQueue returns the one queue Navidrome keeps per user, which its apps save and restore.
func savedQueue(username string) (playQueue, error) {
	var answer struct {
		Queue playQueue `json:"playQueueByIndex"`
	}
	err := subsonic("getPlayQueueByIndex", username, nil, &answer)
	return answer.Queue, err
}

// ids is what it takes to put this queue back, however long it is.
func (q playQueue) ids() map[string]any {
	songs := []string{}
	for _, s := range q.Entry {
		songs = append(songs, s.ID)
	}
	return map[string]any{"songs": songs, "index": q.Index, "positionMs": q.Position}
}

func readQueue(username string) (any, error) {
	q, err := savedQueue(username)
	if err != nil {
		return nil, err
	}
	first, last := window(len(q.Entry), q.Index)
	items := []item{}
	for _, s := range q.Entry[first:last] {
		items = append(items, s.item())
	}
	name := "Navidrome's saved queue"
	if q.ChangedBy != "" && q.ChangedBy != "backspin" {
		name = q.ChangedBy + ", through Navidrome"
	}
	place := map[string]any{
		"id": "saved", "name": name, "receives": true, "items": items,
		"index": q.Index - first, "positionMs": q.Position, "skipped": first, "total": len(q.Entry),
	}
	if len(items) > 0 {
		place["changedAt"] = q.Changed.UnixMilli()
	}
	return map[string]any{"places": []any{place}}, nil
}

// window picks the part of a very long queue that can move: a little before the current track, and what follows.
func window(length, index int) (int, int) {
	const most, before = 500, 50
	first := max(0, min(index-before, length-most))
	return first, min(length, first+most)
}
