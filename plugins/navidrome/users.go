package main

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"net/url"
	"strings"

	"github.com/navidrome/navidrome/plugins/pdk/go/host"
)

// Navidrome tells plugins usernames but not user IDs, and a name can pass to
// someone else. So each user gets a key of our own, recognised by scrobbles only
// they can have: scrobble IDs are never reused and stay with a renamed user.

const userPrefix = "user:"

type witness struct {
	ID   int64 `json:"id"`
	Time int64 `json:"t"`
}

type knownUser struct {
	Name      string    `json:"name"`
	Witnesses []witness `json:"w"`
}

func newKey() (string, error) {
	data := make([]byte, 16)
	if _, err := rand.Read(data); err != nil {
		return "", err
	}
	return hex.EncodeToString(data), nil
}

// currentWitnesses returns the oldest and newest few scrobbles of a user.
func currentWitnesses(name string) ([]witness, error) {
	var result []witness
	seen := map[int64]bool{}
	for _, descending := range []bool{false, true} {
		refs, _, err := host.ScrobbleRetrieverGetScrobbles(name, host.ScrobbleOptions{Descending: descending, MaxItems: 3})
		if err != nil {
			return nil, err
		}
		for _, r := range refs {
			if !seen[r.ID] {
				seen[r.ID] = true
				result = append(result, witness{r.ID, r.SubmissionTime})
			}
		}
	}
	return result, nil
}

// owns reports whether the user now called name has any of these scrobbles.
func owns(name string, witnesses []witness) (bool, error) {
	for _, w := range witnesses {
		at := w.Time
		for options := (&host.ScrobbleOptions{FromTimestamp: &at, ToTimestamp: &at}); options != nil; {
			refs, next, err := host.ScrobbleRetrieverGetScrobbles(name, *options)
			if err != nil {
				return false, err
			}
			for _, r := range refs {
				if r.ID == w.ID {
					return true, nil
				}
			}
			options = next
		}
	}
	return false, nil
}

// errNoHistory means there is nothing yet to recognise this user by. Going by the
// name could hand one person's key to the next owner of that name.
var errNoHistory = errors.New("this user has no scrobbles yet")

// resolveUser returns the key of whoever has this username right now.
func resolveUser(name string) (string, error) {
	current, err := currentWitnesses(name)
	if err != nil {
		return "", err
	}
	if len(current) == 0 {
		return "", errNoHistory
	}
	stored, err := host.KVStoreList(userPrefix)
	if err != nil {
		return "", err
	}
	match := ""
	var known knownUser
	for _, likely := range []bool{true, false} {
		for _, k := range stored {
			var u knownUser
			found, err := load(k, &u)
			if err != nil {
				return "", err
			}
			// Whoever last had this name is checked first. That is almost always enough.
			if !found || match != "" || strings.EqualFold(u.Name, name) != likely {
				continue
			}
			ok, err := owns(name, u.Witnesses)
			if err != nil {
				return "", err
			}
			if ok {
				match, known = strings.TrimPrefix(k, userPrefix), u
			}
		}
	}
	if match == "" {
		if match, err = newKey(); err != nil {
			return "", err
		}
	}
	if next := (knownUser{Name: name, Witnesses: current}); !sameUser(known, next) {
		if err := save(userPrefix+match, next); err != nil {
			return "", err
		}
	}
	return match, nil
}

func sameUser(a, b knownUser) bool {
	if a.Name != b.Name || len(a.Witnesses) != len(b.Witnesses) {
		return false
	}
	for i := range a.Witnesses {
		if a.Witnesses[i] != b.Witnesses[i] {
			return false
		}
	}
	return true
}

// Signing in to backspin leaves a secret in the comment of a bookmark, which only
// that user can see. Reporting it with the user's key proves whose key it is.
const markerPrefix = "backspin:"

// findMarkers returns each secret in this user's bookmarks with the song it is on.
func findMarkers(name string) (map[string]string, error) {
	var bookmarks struct {
		Bookmarks struct {
			Bookmark []struct {
				Comment string `json:"comment"`
				Entry   struct {
					ID string `json:"id"`
				} `json:"entry"`
			} `json:"bookmark"`
		} `json:"bookmarks"`
	}
	if err := subsonic("getBookmarks", name, nil, &bookmarks); err != nil {
		return nil, err
	}
	found := map[string]string{}
	for _, b := range bookmarks.Bookmarks.Bookmark {
		if marker, ok := strings.CutPrefix(b.Comment, markerPrefix); ok {
			found[marker] = b.Entry.ID
		}
	}
	return found, nil
}

// syncUsers tells backspin who each key belongs to now. It returns name to key.
func syncUsers() (map[string]string, error) {
	users, err := host.UsersGetUsers()
	if err != nil {
		return nil, err
	}
	type entry struct {
		Key     string   `json:"key"`
		Name    string   `json:"name"`
		Markers []string `json:"markers"`
	}
	type place struct{ user, song string }
	keys := map[string]string{}
	places := map[string]place{}
	list := []entry{}
	for _, u := range users {
		// Read the markers first. If the name changes hands right after, the key no longer fits them.
		markers, err := findMarkers(u.UserName)
		if err != nil {
			return nil, err
		}
		key, err := resolveUser(u.UserName)
		if errors.Is(err, errNoHistory) {
			continue
		}
		if err != nil {
			return nil, err
		}
		again, err := findMarkers(u.UserName)
		if err != nil {
			return nil, err
		}
		e := entry{Key: key, Name: u.UserName, Markers: []string{}}
		for marker, song := range markers {
			// Seen both before and after: the same user had this name all along.
			if again[marker] == song {
				e.Markers = append(e.Markers, marker)
				places[marker] = place{u.UserName, song}
			}
		}
		keys[u.UserName] = key
		list = append(list, e)
	}
	var answer struct {
		Done    []string         `json:"done"`
		History map[string]int64 `json:"history"`
	}
	if err := post("users", map[string]any{"users": list}, &answer); err != nil {
		return nil, err
	}
	for _, marker := range answer.Done {
		if p, ok := places[marker]; ok {
			if err := subsonic("deleteBookmark", p.user, url.Values{"id": {p.song}}, nil); err != nil {
				warn("could not remove a sign-in bookmark: %v", err)
			}
		}
	}
	for key, arrived := range answer.History {
		if err := checkArrived(key, arrived); err != nil {
			return nil, err
		}
	}
	return keys, nil
}
