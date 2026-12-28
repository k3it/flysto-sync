# flysto-sync

Sends an aircraft's flights from [FlySto](https://www.flysto.net) to your [MyFlightBook](https://myflightbook.com) logbook as pending flights, with GPS tracks, or exports them as a CSV file to import by hand.

This is an unofficial tool, not affiliated with either service. Check every entry before you rely on it.

## Setup

You need Node.js 20.12 or newer, a FlySto account and a MyFlightBook account.

```bash
git clone https://github.com/k3it/flysto-sync.git
cd flysto-sync
npm install
cp .env.example .env
```

Then fill in `.env`:

- `TAIL_NUMBER`: your aircraft's registration. It must also be in your MyFlightBook aircraft list.
- `FLYSTO_API_TOKEN`: your FlySto token (see below).
- `LOG_PIC`: set to `no` if you don't log all your time as PIC, for example as a student.

The other settings have defaults and are explained in the file. To sync a second aircraft, run with `TAIL_NUMBER=N456CD` in front of the command, and give `--from` yourself: the default start date is shared by all aircraft.

Create the FlySto token at https://www.flysto.net/account/api and give it the **Export flight list** and **Download source log files** permissions. The second is only needed for GPS tracks.

### Connect MyFlightBook

1. Create a client at https://myflightbook.com/logbook/mvc/oAuth with callback URL `https://localhost:8765/callback` and the scopes Add/Modify flights, Retrieve flights and Retrieve aircraft. Leave "public client" unticked.
2. Put its ID and secret in `.env` (`MFB_CLIENT_ID`, `MFB_CLIENT_SECRET`).
3. Run `node src/cli.js --login` and follow the prompts. The access token is saved in `.mfb-token.json` (not committed).

## Upload to MyFlightBook

```bash
node src/cli.js --upload --dry-run    # show what would be sent
node src/cli.js --upload              # send it
```

Flights arrive as **pending**. They are not in the logbook until you approve them at https://myflightbook.com/logbook/mvc/flightedit/pending.

- The GPS track is attached as telemetry, cut to the time between brakes off and brakes on. It comes from the original Dynon SkyView log in FlySto; other log formats are sent without a track. Use `--no-telemetry` to leave it out.
- Without `--from`, it starts 14 days before the last exported flight, to catch logs that reached FlySto late.
- Without `--to`, it stops at yesterday, so a day you are still flying isn't sent half finished. Add `--to` with today's date to include today.

### Add tracks to flights already in the logbook

```bash
node src/cli.js --add-tracks --dry-run
node src/cli.js --add-tracks --from 2026-12-19 --to 2026-12-19    # try one day first
node src/cli.js --add-tracks
```

- It only touches this aircraft's flights that have no track yet, so it is safe to re-run. Signed flights are skipped.
- Flights are matched to FlySto logs by the links in their comments, or else by date, route and time. Each log is used once, so of two identical entries only one gets a track.
- MyFlightBook can only save a whole flight, so each entry is sent back unchanged with the track added, then read again. The run stops if any other field changed.
- Your logbook entries are saved to `out/mfb-backup-<time>.json` first.

## CSV export

```bash
node src/cli.js --from 2026-10-01                 # from that date through today
node src/cli.js --from 2026-10-01 --to 2026-10-31 --dry-run
```

1. The CLI writes `out/myflightbook-<from>_<to>.csv`.
2. Upload that file at https://myflightbook.com/logbook/mvc/import?id=csv.
3. Check the preview before saving.

| Option | Meaning |
| --- | --- |
| `--login` | Connects to your MyFlightBook account (once) |
| `--upload` | Sends flights to MyFlightBook as pending instead of writing a CSV |
| `--add-tracks` | Adds GPS tracks to this aircraft's flights already in your logbook |
| `--no-telemetry` | With `--upload`, leaves out the GPS track |
| `--from` / `--to` | Date range, matched against the local date at the departure airport (`--to` defaults to today, or yesterday with `--upload`) |
| `--dry-run` | Prints the table; writes and sends nothing |
| `--force` | Exports days again even if they were exported before |
| `--time block\|air` | Flight time from brakes off to brakes on (default), or from takeoff to landing |
| `--dump FILE` / `--input FILE` | Saves the raw FlySto response, or replays a saved one without calling the API |

## How flights are mapped

- **One row per day.** All FlySto logs for the tail number on the same local date are merged into one row. The date is the local date at the departure airport.
- **Route.** Every airport in order, including touch-and-go stops, for example `KBFI KAWO KBLI KBFI`.
- **Total and PIC.** The summed block time for the day, in decimal hours. All of it is logged as PIC, unless `LOG_PIC=no`, which leaves PIC empty.
- **Cross-country.** If any landing that day is at least `XC_MIN_NM` (default 50) nm in a straight line from the first departure, the whole day's total counts as cross-country.
- **Night time.** Time with the sun below -6°, i.e. after the end of evening civil twilight (FAR 1.1). The aircraft's position is interpolated between airports.
- **Night landings.** Full-stop landings between 1 hour after sunset and 1 hour before sunrise (FAR 61.57) are counted as FS Night. Other full stops are FS Day.
- **Comments.** FlySto remarks plus links to each FlySto log.
- **Not filled in.** Approaches, hold, IMC, dual received, and SIC.

The night and cross-country rules follow the US FARs.

The CSV has no time-of-day columns, so the local-vs-UTC choice only affects which date a flight lands on.

## Re-runs and duplicates

MyFlightBook treats every imported row or uploaded flight as a new one. To avoid duplicates, exported FlySto log IDs are recorded in `.flysto-sync-state.json`, and later runs skip days that were already exported. `--upload` also skips flights that are still in your pending list.

If a new leg appears for a day you already imported, the run reports it and skips the day. To fix it:

1. Delete that day in MyFlightBook (from the logbook, or from pending).
2. Re-run with `--force`, and `--from` and `--to` both set to that date.

## Airport data

Airport coordinates come from the public [OurAirports](https://ourairports.com/data/) dataset. It is cached in `~/.cache/flysto-sync/` and refreshed every 90 days. The coordinates are used for distances, night calculations and timezones.

## Tests

```bash
npm test
```

## Paper logbook labels

`src/labels.js` prints a MyFlightBook CSV export as 6x4" landscape labels to paste into a paper logbook. Each label is one logbook page with all columns, plus page total, amount forward and total to date.

```bash
npm run labels -- --csv MyFlightbook-export.csv     # writes out/logbook-labels.html
```

- Copy `logbook-forward.example.json` to `logbook-forward.json` and fill in the totals and date from your last paper page.
- Same-day entries for one aircraft become one line. Identical duplicate entries are skipped.
- AATD sessions go in the AATD column, not in total time or landings.
- Print the HTML at 6x4 in with no margins, or print to PDF first.

## Your data

`.env`, `.mfb-token.json`, `.flysto-sync-state.json`, `logbook-forward.json`, `input/` and `out/` hold your credentials and flight data. Git ignores them; keep them out of commits and bug reports.

## License

[MIT](LICENSE)
