# Animal Movie Bot

Listens for motion start/stop messages on MQTT and, each morning, downloads the
matching footage from UniFi Protect and joins it into one summary video per night:
`output/animals_YYYY-MM-DD.mp4` (the date is the evening the night started).

## How it works

1. Every `1` / `0` on `MQTT_TOPIC` is saved to `data/events/<day>.jsonl` with the
   time it arrived. Retained messages are ignored.
2. `BUILD_DELAY_MIN` after the night window ends, motions are paired into intervals,
   motions less than `MERGE_GAP_SEC` apart are merged, anything shorter than
   `MIN_MOTION_SEC` is dropped, and `PRE_ROLL_SEC` / `POST_ROLL_SEC` are added.
3. Each clip is exported from Protect, re-encoded to a common format with a running
   date/time overlay, and all clips are joined into the final MP4 (audio kept, real speed).

4. If `PUSHOVER_USER` / `PUSHOVER_TOKEN` are set, the service sends a Pushover message
   when rendering starts and another when the video is ready. Manual `build` runs and
   nights with no motion don't send anything.

5. If `YOUTUBE_CLIENT_SECRET` is set, the service uploads each finished video to YouTube
   as public, titled e.g. "Critter Cam - Dec 20, 2026 through Dec 21, 2026", and the
   "ready" message carries the link instead. Manual `build` runs don't upload.

All settings live in `.env`; see `.env.example` for what each one does.

## Setup (Ubuntu)

```bash
sudo apt install -y ffmpeg fonts-dejavu-core
npm install
cp .env.example .env     # then fill in MQTT_URL, MQTT_*, PROTECT_HOST, PROTECT_USERNAME/PASSWORD
npm test
node src/index.js check  # confirms the Protect login and camera
```

Run as a service:

```bash
# edit User/WorkingDirectory/ExecStart in the unit file first
sudo cp deploy/animal-movie-bot.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now animal-movie-bot
journalctl -u animal-movie-bot -f
```

## YouTube upload (optional)

1. In Google Cloud, enable **YouTube Data API v3**, set the OAuth consent screen to
   **In production** (logins expire after about a week in "Testing"), and create an
   OAuth client of type **Desktop app**.
2. Copy the downloaded `client_secret_*.json` to the project folder on the machine that
   runs the service, and set `YOUTUBE_CLIENT_SECRET` to its filename.
3. Run `node src/index.js youtube-auth` there and follow the prompts. Any computer's
   browser will do. The login is saved in `data/youtube-token.json`.
4. Try it with `node src/index.js upload`, then restart the service.

Videos over 15 minutes need a phone-verified channel. Google's docs disagree on whether
uploads from a project that hasn't passed its API audit are locked to private, so try one
night as `unlisted` before relying on public uploads.

A failed upload is retried every 15 minutes for up to two days without re-rendering, and
continues where it stopped. After that, use the `upload` command.

## Commands

```bash
node src/index.js                         # the service
node src/index.js preview [YYYY-MM-DD]    # list the clips a night would contain
node src/index.js build [YYYY-MM-DD]      # build/rebuild a night now (default: last night)
node src/index.js build 2026-12-17 --fresh   # ...re-downloading every clip
node src/index.js upload [YYYY-MM-DD]     # upload a built night to YouTube
```

Settings can be overridden for a single run to try different values:

```bash
MERGE_GAP_SEC=60 POST_ROLL_SEC=20 node src/index.js preview 2026-12-17
```

Downloaded clips are cached in `data/raw/<night>/` for `RAW_RETENTION_DAYS`, so a
rebuild only downloads clips whose times changed. Rebuilding older nights works as
long as the event log still exists and Protect still has the footage.

## Notes

- Timing is taken from when each MQTT message arrives, so the VM clock must be synced
  (`timedatectl` should show `System clock synchronized: yes`).
- If a stop message never arrives, the motion ends after `MOTION_STUCK_TIMEOUT_SEC`.
- If a clip fails to download after 3 tries it is skipped and the rest of the night is
  still built. If the whole build fails, the service retries every 15 minutes for up
  to two days.
