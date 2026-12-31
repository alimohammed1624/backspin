# Installing backspin

You need Docker, and Navidrome 0.66 or later, Jellyfin 12.4 or later, or both.

## 1. The service

1. Copy [compose.example.yml](../compose.example.yml) to `compose.yml` and set
   the address of each server.
2. Make two tokens with `openssl rand -hex 24`, and put them in a file named
   `.env` in the same folder:

   ```
   BACKSPIN_NAVIDROME_TOKEN=first-token
   BACKSPIN_JELLYFIN_TOKEN=second-token
   ```
3. Run `docker compose up -d` and open `http://your-server:4680`.

Your history is in the `backspin` volume. Include it in your backups. After
restoring one, the Navidrome plugin fills in what is missing from Navidrome's own
history. Jellyfin keeps no such history, unless you use Playback Reporting.

If you open backspin through a reverse proxy, also set `BACKSPIN_PUBLIC_URL` to its
`https://` address, so sign-ins are only sent encrypted, and
`BACKSPIN_BEHIND_PROXY=true`, so one person's mistyped passwords do not lock out
everyone. Set the second only if the proxy adds `X-Forwarded-For`.

## 2. The Navidrome plugin

1. Set `ND_PLUGINS_ENABLED=true`. Leave `ND_ENABLESCROBBLEHISTORY` on, which is
   the default: the plugin cannot recognise anyone without it.
2. Download `backspin.ndp` from the
   [latest release](https://github.com/alimohammed1624/backspin/releases/latest)
   into the `plugins` folder inside Navidrome's data folder, and restart
   Navidrome.
3. In Navidrome, open the plugin's settings as an administrator. Enter the
   address of backspin **as Navidrome reaches it** and the first token, choose
   which users it may see, and enable it.

Past scrobbles are sent too, a page at a time.

If your music is poorly tagged, turn on **Report Real Path** for the player named
`backspin []` in Navidrome's player settings. Songs can then also be matched by file.

## 3. The Jellyfin plugin

1. In Jellyfin's dashboard, open **Plugins** and add this repository:

   ```
   https://github.com/alimohammed1624/backspin/releases/latest/download/jellyfin-manifest.json
   ```
2. Install **backspin** from the catalogue and restart Jellyfin.
3. Open its settings. Enter the address of backspin **as Jellyfin reaches it** and
   the second token.

## 4. Sign in

Open backspin and sign in with your Navidrome or Jellyfin login. If you use both,
connect the other one on the same page. Each person does this for themselves.

Signing in with Navidrome leaves a bookmark on one song. The plugin uses it to
recognise you and then removes it. That takes about a minute, once you have played
a song to the end in Navidrome.

## 5. Bring in the past

- **Spotify:** ask for the *Extended streaming history* on Spotify's privacy page.
  It can take up to 30 days to arrive.
- **Jellyfin Playback Reporting:** upload `playback_reporting.db` from Jellyfin's
  data folder. That plugin deletes plays after three months unless you change
  its setting, so do that first. Choose the timezone Jellyfin runs in. In Docker
  that is UTC, unless you set `TZ`. If the hours look wrong afterwards, import the
  file again with another timezone.

## If plays do not appear

- **"Waiting for the Navidrome plugin to recognise you":** play one song to the end
  in Navidrome and wait a minute. If that does not help, check that the plugin is
  enabled and may see your user. If you set it up again, sign out and back in.
- **Anything else:** both servers' logs say when backspin cannot be reached or
  refuses the token. Plays are kept until it works.
