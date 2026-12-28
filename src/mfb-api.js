// MyFlightBook API client: OAuth2 sign-in plus the calls needed to queue flights as "pending".
import crypto from 'node:crypto';
import fs from 'node:fs';

export const DEFAULT_MFB_URL = 'https://myflightbook.com';
// Nothing listens here. After approval the browser fails to load this page, and the user pastes its address into the CLI.
export const REDIRECT_URI = 'https://localhost:8765/callback';
export const SCOPES = 'addflight readflight readaircraft';
const TIMEOUT_MS = 60e3;

const normTail = (t) => String(t || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/** Build the approval URL and the state value that must come back with it. */
export function authorizeUrl({ clientId, baseUrl = DEFAULT_MFB_URL }) {
  const state = crypto.randomBytes(16).toString('hex');
  const url = new URL('/logbook/mvc/oAuth/Authorize', baseUrl);
  url.search = new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: REDIRECT_URI, scope: SCOPES, state,
  });
  return { url: url.toString(), state };
}

/** Extract the one-time code from the pasted callback address. */
export function codeFromCallback(pasted, state) {
  let params;
  try { params = new URL(pasted.trim()).searchParams; } catch { throw new Error('That is not a full address (it should start with https://localhost:8765/callback)'); }
  if (params.get('error')) throw new Error(`MyFlightBook refused access: ${params.get('error_description') || params.get('error')}`);
  if (params.get('state') !== state) throw new Error('This address belongs to a different sign-in attempt; run --login again');
  if (!params.get('code')) throw new Error('The address has no code in it; run --login again');
  return params.get('code');
}

/** One logbook day -> MyFlightBook LogbookEntry (same values as the CSV row, plus the GPS track). */
export function toEntry(day, aircraft) {
  return {
    Date: `${day.date}T00:00:00`,
    AircraftID: aircraft.AircraftID,
    TailNumDisplay: aircraft.TailNumber,
    Landings: day.landings,
    NightLandings: day.fsNight,
    FullStopLandings: day.fsDay, // MyFlightBook uses this field for full-stop DAY landings
    CrossCountry: day.xc,
    Nighttime: day.night,
    PIC: day.pic,
    TotalFlightTime: day.total,
    Route: day.route,
    Comment: day.comments,
    ...(day.gpx ? { FlightData: day.gpx } : {}),
  };
}

/** JSON with < and > escaped, so ASP.NET's HTML-injection filter never rejects a remark. */
const formJson = (o) => JSON.stringify(o).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');

/** Names of the fields that differ between two reads of a flight, ignoring generated links and the whitespace MyFlightBook tidies on save. */
export function changedFields(a, b) {
  const generated = ['SendFlightLink', 'SocialMediaLink'];
  const value = {
    Route: (v) => (v ?? '').trim(),
    Comment: (v) => (v ?? '').replace(/\r+\n?/g, '\n'),
    // Saving gives each property a new record number (PropID); its type and value must stay the same.
    CustomProperties: (v) => (v ?? []).map(({ PropID, ...p }) => JSON.stringify(p, Object.keys(p).sort())).sort(),
  };
  const norm = (f, k) => JSON.stringify(value[k] ? value[k](f[k]) : f[k]);
  return [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .filter((k) => !generated.includes(k) && norm(a, k) !== norm(b, k));
}

/** FlySto log IDs linked in a flight's comment. */
export const linkedLogIds = (flight) =>
  [...String(flight.Comment || '').matchAll(/https:\/\/www\.flysto\.net\/logs\/(\w+)/g)].map((m) => m[1]);

/** Which of the day's FlySto logs already appear in a pending flight (matched by the log links in the comment)? */
export function logsAlreadyPending(day, pending) {
  const tokens = new Set(pending.flatMap((p) => String(p.Comment || '').split(/\s+/)));
  return day.legs.filter((l) => l.url && tokens.has(l.url)).map((l) => l.id);
}

export class MfbClient {
  constructor({ clientId, clientSecret, tokenFile, baseUrl = DEFAULT_MFB_URL }) {
    if (!clientId || !clientSecret) throw new Error('MFB_CLIENT_ID and MFB_CLIENT_SECRET are not set (put them in .env)');
    const u = new URL(baseUrl);
    if (u.protocol !== 'https:' && u.hostname !== '127.0.0.1') throw new Error('MFB_BASE_URL must be https');
    Object.assign(this, { clientId, clientSecret, tokenFile, baseUrl });
  }

  async #tokenRequest(fields) {
    const res = await fetch(new URL('/logbook/mvc/oAuth/OAuthToken', this.baseUrl), {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      body: new URLSearchParams({ ...fields, client_id: this.clientId, client_secret: this.clientSecret }),
    });
    const text = await res.text();
    let data = {};
    try { data = JSON.parse(text); } catch { /* reported below */ }
    if (!res.ok || !data.access_token) {
      const err = new Error(`MyFlightBook sign-in failed (${res.status}): ${data.error_description || data.error || 'unexpected response'}`);
      err.code = data.error;
      throw err;
    }
    return data;
  }

  #save(data, previous = {}) {
    const token = {
      access_token: data.access_token,
      refresh_token: data.refresh_token || previous.refresh_token,
      expires_at: data.expires_in ? Date.now() + data.expires_in * 1000 : null,
    };
    const tmp = `${this.tokenFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(token, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, this.tokenFile);
    return token;
  }

  async login(code) {
    this.#save(await this.#tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI }));
  }

  #load() {
    try {
      return JSON.parse(fs.readFileSync(this.tokenFile, 'utf8'));
    } catch (e) {
      if (e.code === 'ENOENT') throw new Error('Not connected to MyFlightBook yet; run: node src/cli.js --login');
      throw new Error(`Cannot read ${this.tokenFile}: ${e.message}`);
    }
  }

  async #refresh(token) {
    if (!token.refresh_token) throw new Error('MyFlightBook access expired; run: node src/cli.js --login');
    try {
      return this.#save(await this.#tokenRequest({ grant_type: 'refresh_token', refresh_token: token.refresh_token }), token);
    } catch (e) {
      if (e.code === 'invalid_grant') throw new Error('MyFlightBook access expired or was revoked; run: node src/cli.js --login');
      throw e;
    }
  }

  async call(service, params = {}) {
    let token = this.#load();
    let refreshed = false;
    if (token.expires_at && token.expires_at < Date.now() + 60e3) { token = await this.#refresh(token); refreshed = true; }
    for (;;) {
      const res = await fetch(new URL(`/logbook/mvc/oAuth/OAuthResource/${service}`, this.baseUrl), {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { Authorization: `Bearer ${token.access_token}` },
        body: new URLSearchParams({ json: '1', ...params }),
      });
      const text = await res.text();
      // 401 means the call was rejected before doing anything, so repeating it is safe.
      if (res.status === 401 && !refreshed) { token = await this.#refresh(token); refreshed = true; continue; }
      if (!res.ok) throw new Error(`MyFlightBook ${service} failed (${res.status}): ${text.trim().slice(0, 300)}`);
      if (!text.trim()) return null; // how MyFlightBook writes "no result"
      try { return JSON.parse(text); } catch { throw new Error(`MyFlightBook ${service} returned an unexpected response`); }
    }
  }

  async findAircraft(tail) {
    const list = await this.call('AircraftForUser');
    const found = list.find((a) => normTail(a.TailNumber) === normTail(tail));
    if (!found) throw new Error(`${tail} is not in your MyFlightBook aircraft list; add it there first`);
    return found;
  }

  pendingFlights() { return this.call('PendingFlightsForUser'); }

  /** Every flight in the logbook (telemetry is never included). */
  async allFlights() {
    const flights = [];
    for (;;) {
      const page = await this.call('FlightsWithQueryAndOffset', { fq: '{"DateRange":"AllTime"}', offset: String(flights.length), maxCount: '200' }) || [];
      flights.push(...page);
      if (page.length < 200) return flights;
    }
  }

  async flight({ Date: date, FlightID }) {
    const fq = JSON.stringify({ DateRange: 'Custom', DateMin: date, DateMax: date });
    const found = (await this.call('FlightsWithQueryAndOffset', { fq, offset: '0', maxCount: '200' }) || []).find((f) => f.FlightID === FlightID);
    if (!found) throw new Error(`MyFlightBook flight ${FlightID} (${date.slice(0, 10)}) not found`);
    return found;
  }

  async trackPoints(flightId) {
    return (await this.call('FlightPathForFlight', { idFlight: String(flightId) }))?.length || 0;
  }

  /**
   * Attach a track to a saved flight. The API can only save a whole flight, so this sends back the current
   * entry plus the track, then re-reads it and throws if anything else changed.
   */
  async addTrack(flight, gpx) {
    const before = await this.flight(flight);
    if (!(before.FlightID > 0)) throw new Error('Refusing to save a flight without an ID');
    if (before.CFISignatureState) throw new Error('Refusing to change a signed flight');
    const { SendFlightLink, SocialMediaLink, FlightImages, Videos, ...entry } = before;
    await this.call('CommitFlightWithOptions', { le: formJson({ Comment: '', Route: '', ...entry, FlightData: gpx }) });
    const after = await this.flight(flight);
    const changed = changedFields(before, after);
    if (changed.length) throw new Error(`MyFlightBook also changed ${changed.join(', ')} on ${before.Date.slice(0, 10)} (flight ${before.FlightID})`);
    if (!await this.trackPoints(before.FlightID)) throw new Error(`MyFlightBook saved ${before.Date.slice(0, 10)} but shows no track for it`);
  }

  /** Queue one day for review. Returns the updated pending list. */
  async createPending(day, aircraft) {
    const pending = await this.call('CreatePendingFlight', { le: formJson(toEntry(day, aircraft)) });
    if (logsAlreadyPending(day, pending).length !== day.legs.length) {
      throw new Error(`MyFlightBook accepted ${day.date} but it is not in the pending list; check the site before retrying`);
    }
    return pending;
  }
}
