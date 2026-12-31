package main

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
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

// resolveUser returns the key of whoever has this username right now.
func resolveUser(name string) (string, error) {
	if name == "" {
		return "", errors.New("no username")
	}
	stored, err := host.KVStoreList(userPrefix)
	if err != nil {
		return "", err
	}
	users := map[string]knownUser{}
	for _, k := range stored {
		var u knownUser
		if found, err := load(k, &u); err != nil {
			return "", err
		} else if found {
			users[strings.TrimPrefix(k, userPrefix)] = u
		}
	}

	// The key that last had this name is by far the likeliest, so it goes first.
	order := make([]string, 0, len(users))
	for key, u := range users {
		if strings.EqualFold(u.Name, name) {
			order = append([]string{key}, order...)
		} else {
			order = append(order, key)
		}
	}
	match := ""
	for _, key := range order {
		u := users[key]
		if len(u.Witnesses) == 0 {
			// Nothing to check yet: this user had not scrobbled when last seen.
			if strings.EqualFold(u.Name, name) && match == "" {
				match = key
			}
			continue
		}
		ok, err := owns(name, u.Witnesses)
		if err != nil {
			return "", err
		}
		if ok {
			match = key
			break
		}
	}
	if match == "" {
		if match, err = newKey(); err != nil {
			return "", err
		}
	}

	witnesses, err := currentWitnesses(name)
	if err != nil {
		return "", err
	}
	next := knownUser{Name: name, Witnesses: witnesses}
	if !sameUser(users[match], next) {
		if err := save(userPrefix+match, next); err != nil {
			return "", err
		}
	}
	for key, u := range users {
		if key != match && strings.EqualFold(u.Name, name) {
			u.Name = ""
			if err := save(userPrefix+key, u); err != nil {
				return "", err
			}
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

// syncUsers tells backspin which name each key has now. It returns name to key.
func syncUsers() (map[string]string, error) {
	users, err := host.UsersGetUsers()
	if err != nil {
		return nil, err
	}
	type entry struct {
		Key  string `json:"key"`
		Name string `json:"name"`
	}
	keys := map[string]string{}
	list := []entry{}
	for _, u := range users {
		key, err := resolveUser(u.UserName)
		if err != nil {
			return nil, err
		}
		keys[u.UserName] = key
		list = append(list, entry{key, u.UserName})
	}
	return keys, post("users", map[string]any{"users": list}, nil)
}
