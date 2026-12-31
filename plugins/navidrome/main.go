// The backspin plugin for Navidrome. It sends two feeds: measured plays from
// playback reports, and every scrobble in Navidrome's own history.
package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/navidrome/navidrome/plugins/pdk/go/host"
	"github.com/navidrome/navidrome/plugins/pdk/go/lifecycle"
	"github.com/navidrome/navidrome/plugins/pdk/go/pdk"
	"github.com/navidrome/navidrome/plugins/pdk/go/scheduler"
	"github.com/navidrome/navidrome/plugins/pdk/go/scrobbler"
)

type plugin struct{}

func init() {
	lifecycle.Register(&plugin{})
	scheduler.Register(&plugin{})
	scrobbler.Register(&plugin{})
}

func main() {}

func (*plugin) OnInit() error {
	if _, err := host.SchedulerScheduleRecurring("@every 1m", "", "sync"); err != nil {
		return err
	}
	if _, err := host.SchedulerScheduleRecurring("@every 20s", "", workSchedule); err != nil {
		return err
	}
	// Start right away instead of after the first minute.
	_, err := host.SchedulerScheduleOneTime(2, "", "first-sync")
	return err
}

// Navidrome stops a callback after 30 seconds, so each run ends well before that.
const runBudget = 18 * time.Second

// A deadline in Unix milliseconds. Inside a plugin only the time of day can be
// relied on: the steady clock that time.Until uses does not move while waiting.
type deadline int64

func after(d time.Duration) deadline { return deadline(time.Now().Add(d).UnixMilli()) }

func (d deadline) left() time.Duration {
	return max(0, time.Duration(int64(d)-time.Now().UnixMilli())*time.Millisecond)
}

func (*plugin) OnCallback(r scheduler.SchedulerCallbackRequest) error {
	if r.ScheduleID == workSchedule {
		if err := doWork(after(runBudget)); err != nil {
			warn("could not ask for work: %v", err)
		}
		return nil
	}
	limit := after(runBudget)
	keys, err := syncUsers()
	if err != nil {
		warn("could not send users: %v", err)
		return nil
	}
	closeStaleSessions()
	if err := flush(); err != nil {
		warn("plays are waiting: %v", err)
		return nil
	}
	for name, key := range keys {
		if err := syncHistory(name, key, limit); err != nil {
			warn("could not send scrobble history: %v", err)
			return nil
		}
	}
	return nil
}

func (*plugin) IsAuthorized(scrobbler.IsAuthorizedRequest) (bool, error) { return true, nil }
func (*plugin) NowPlaying(scrobbler.NowPlayingRequest) error             { return nil }

// Scrobble only notes where history changed. The next sync reads it from
// Navidrome's own records, which also hold scrobbles made while backspin was down.
func (*plugin) Scrobble(r scrobbler.ScrobbleRequest) error {
	key, err := resolveUser(r.Username)
	if errors.Is(err, errNoHistory) {
		return nil
	}
	if err != nil {
		return scrobbler.ScrobblerErrorRetryLater
	}
	if err := reopenHistory(key, r.Timestamp); err != nil {
		return scrobbler.ScrobblerErrorRetryLater
	}
	return nil
}

func (*plugin) PlaybackReport(r scrobbler.PlaybackReportRequest) error {
	if err := trackSession(r); err != nil {
		warn("could not record a playback report: %v", err)
	}
	return nil
}

func warn(format string, args ...any) {
	pdk.Log(pdk.LogWarn, "backspin: "+fmt.Sprintf(format, args...))
}

func load(key string, into any) (bool, error) {
	data, found, err := host.KVStoreGet(key)
	if err != nil || !found {
		return false, err
	}
	return true, json.Unmarshal(data, into)
}

func save(key string, value any) error {
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return host.KVStoreSet(key, data)
}

// post sends JSON to backspin and decodes the answer into result, if given.
func post(path string, body, result any) error { return postWithin(10*time.Second, path, body, result) }

func postWithin(limit time.Duration, path string, body, result any) error {
	address, _ := host.ConfigGet("url")
	token, _ := host.ConfigGet("token")
	if address == "" || token == "" {
		return errors.New("set the backspin address and token in the plugin settings")
	}
	data, err := json.Marshal(body)
	if err != nil {
		return err
	}
	response, err := host.HTTPSend(host.HTTPRequest{
		Method:            "POST",
		URL:               strings.TrimRight(address, "/") + "/api/plugin/" + path,
		Headers:           map[string]string{"Content-Type": "application/json", "Authorization": "Bearer " + token},
		Body:              data,
		NoFollowRedirects: true,
		TimeoutMs:         int32(limit.Milliseconds()),
	})
	if err != nil {
		return err
	}
	if response.StatusCode == 401 {
		return errors.New("backspin does not accept this token")
	}
	if response.StatusCode != 200 {
		return fmt.Errorf("backspin answered %d", response.StatusCode)
	}
	if result == nil {
		return nil
	}
	return json.Unmarshal(response.Body, result)
}
