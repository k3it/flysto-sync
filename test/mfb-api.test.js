import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { MfbClient, authorizeUrl, codeFromCallback, REDIRECT_URI } from '../src/mfb-api.js';

const day = {
  date: '2026-10-12', total: 1.7, pic: 1.7, night: 0.3, xc: 0, landings: 3, fsDay: 1, fsNight: 1, route: 'KPAO KHAF',
  comments: 'bumpy <ok> | FlySto: https://x/logs/a1 https://x/logs/a2',
  legs: [{ id: 'a1', url: 'https://x/logs/a1' }, { id: 'a2', url: 'https://x/logs/a2' }],
};

/** Stand-in for MyFlightBook. */
async function fake(t, { goodToken = 'good', keep = true } = {}) {
  const seen = { flights: [], refreshes: 0, forms: [] };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; }).on('end', () => {
      const form = new URLSearchParams(body);
      seen.forms.push(form);
      if (req.url === '/public-api/log-files/f1/download') {
        if (!seen.zip) { res.statusCode = 401; return res.end(); }
        return res.end(seen.zip);
      }
      const send = (code, o) => { res.statusCode = code; res.end(JSON.stringify(o)); };
      if (req.url.endsWith('/OAuthToken')) {
        if (form.get('grant_type') === 'refresh_token') {
          seen.refreshes++;
          if (form.get('refresh_token') !== 'r1') return send(400, { error: 'invalid_grant' });
          return send(200, { access_token: goodToken, expires_in: 1000 });
        }
        return send(200, { access_token: goodToken, refresh_token: 'r1', expires_in: 1000 });
      }
      if (req.headers.authorization !== `Bearer ${goodToken}`) return send(401, {});
      if (req.url.endsWith('/AircraftForUser')) return send(200, [{ AircraftID: 7, TailNumber: 'N123AB' }]);
      if (req.url.endsWith('/CreatePendingFlight') && keep) seen.flights.push({ ...JSON.parse(form.get('le')), raw: form.get('le') });
      return send(200, seen.flights);
    });
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  t.after(() => server.close());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mfb-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const tokenFile = path.join(dir, 'token.json');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const setToken = (o) => fs.writeFileSync(tokenFile, JSON.stringify(o));
  return { seen, dir, tokenFile, baseUrl, setToken, client: new MfbClient({ clientId: 'c', clientSecret: 's', tokenFile, baseUrl }) };
}

test('callback address: accepts the matching state only', () => {
  const { url, state } = authorizeUrl({ clientId: 'c' });
  assert.equal(new URL(url).searchParams.get('redirect_uri'), REDIRECT_URI);
  assert.equal(codeFromCallback(`${REDIRECT_URI}?code=abc&state=${state}`, state), 'abc');
  assert.throws(() => codeFromCallback(`${REDIRECT_URI}?code=abc&state=nope`, state), /different sign-in/);
  assert.throws(() => codeFromCallback(`${REDIRECT_URI}?error=access_denied&state=${state}`, state), /refused/);
});

test('login stores the token privately', async (t) => {
  const f = await fake(t);
  await f.client.login('code');
  assert.equal(fs.statSync(f.tokenFile).mode & 0o777, 0o600);
  assert.equal(f.seen.forms[0].get('redirect_uri'), REDIRECT_URI);
});

test('pending flight carries the CSV values and escapes markup', async (t) => {
  const f = await fake(t);
  f.setToken({ access_token: 'good' });
  await f.client.createPending(day, await f.client.findAircraft('n123-ab'));
  const { raw, ...sent } = f.seen.flights[0];
  assert.deepEqual(sent, {
    Date: '2026-10-12T00:00:00', AircraftID: 7, TailNumDisplay: 'N123AB', Landings: 3, NightLandings: 1,
    FullStopLandings: 1, CrossCountry: 0, Nighttime: 0.3, PIC: 1.7, TotalFlightTime: 1.7, Route: 'KPAO KHAF',
    Comment: day.comments,
  });
  assert.doesNotMatch(raw, /[<>]/);
});

test('refreshes a rejected token once and keeps the refresh token', async (t) => {
  const f = await fake(t);
  f.setToken({ access_token: 'old', refresh_token: 'r1' });
  await f.client.pendingFlights();
  assert.equal(f.seen.refreshes, 1);
  assert.equal(JSON.parse(fs.readFileSync(f.tokenFile)).refresh_token, 'r1');
  f.setToken({ access_token: 'old', refresh_token: 'revoked' });
  await assert.rejects(f.client.pendingFlights(), /--login/);
});

test('fails when the flight does not show up as pending', async (t) => {
  const f = await fake(t, { keep: false });
  f.setToken({ access_token: 'good' });
  await assert.rejects(f.client.createPending(day, { AircraftID: 7, TailNumber: 'N123AB' }), /not in the pending list/);
});

test('--upload sends once, even if the local record is lost', async (t) => {
  const f = await fake(t);
  f.setToken({ access_token: 'good' });
  const input = path.join(f.dir, 'logs.json');
  const stateFile = path.join(f.dir, 'state.json');
  const P = (name, value) => ({ name, value });
  fs.writeFileSync(input, JSON.stringify([{
    id: 'a1', url: 'https://www.flysto.net/logs/a1', aircraft: 'N123AB', from: 'KPAO', to: 'KHAF',
    files: [{ id: 'f1', name: 'log.csv', format: 'Dynon SkyView' }],
    parameters: [P('Brakes off', '2026-10-12T17:00:00Z'), P('Takeoff time', '2026-10-12T17:10:00Z'),
      P('Landing time', '2026-10-12T17:40:00Z'), P('Brakes on', '2026-10-12T17:45:00Z')],
  }]));
  const env = { ...process.env, TAIL_NUMBER: 'N123AB', STATE_FILE: stateFile, MFB_TOKEN_FILE: f.tokenFile,
    MFB_BASE_URL: f.baseUrl, MFB_CLIENT_ID: 'c', MFB_CLIENT_SECRET: 's',
    FLYSTO_BASE_URL: f.baseUrl, FLYSTO_API_TOKEN: 't' };
  const run = (...args) => new Promise((resolve) => {
    execFile(process.execPath, [path.resolve(import.meta.dirname, '../src/cli.js'), '--upload', '--input', input, ...args],
      { env }, (err, out, errOut) => resolve({ code: err ? err.code : 0, text: out + errOut }));
  });
  const from = ['--from', '2026-10-12'];
  assert.match((await run()).text, /add --from/);
  env.TAIL_NUMBER = ' ';
  assert.match((await run(...from)).text, /TAIL_NUMBER is not set/);
  env.TAIL_NUMBER = 'N123AB';
  // Without the download permission nothing may be sent.
  const refused = await run(...from);
  assert.equal(refused.code, 1);
  assert.match(refused.text, /Download source log files/);
  assert.equal(f.seen.flights.length, 0);
  fs.writeFileSync(path.join(f.dir, 'log.csv'),
    'Session Time,GPS Fix Quality,GPS Date & Time,Latitude (deg),Longitude (deg),GPS Altitude (feet),Ground Speed (knots)\n' +
    '1,2,2026-10-12 16:59:59,37.1,-122.1,100,0\n' + // before brakes off
    '2,0,2026-10-12 17:20:00,37.2,-122.2,100,0\n' + // no fix
    '3,2,2026-10-12 17:20:01,37.3,-122.3,1000,100\n' +
    '4,2,2026-10-12 17:20:01,37.3,-122.3,1000,100\n' + // repeated second
    '5,2,2026-10-12 17:46:00,37.4,-122.4,100,0\n'); // after brakes on
  execFileSync('python3', ['-c', 'import zipfile,sys; zipfile.ZipFile(sys.argv[1],"w",zipfile.ZIP_DEFLATED).write(sys.argv[2],"log.csv")',
    path.join(f.dir, 'log.zip'), path.join(f.dir, 'log.csv')]);
  f.seen.zip = fs.readFileSync(path.join(f.dir, 'log.zip'));
  await run(...from, '--dry-run');
  assert.equal(f.seen.flights.length, 0);
  assert.ok(!fs.existsSync(stateFile));
  const first = await run(...from);
  assert.equal(first.code, 0, first.text);
  assert.equal(f.seen.flights.length, 1);
  assert.deepEqual(f.seen.flights[0].FlightData.match(/<trkpt.*<\/trkpt>/g), [
    '<trkpt lat="37.3" lon="-122.3"><ele>304.8</ele><time>2026-10-12T17:20:01Z</time><extensions><speed>51.44</speed></extensions></trkpt>',
  ]);
  assert.match((await run()).text, /already exported/); // --from now comes from the state file
  fs.rmSync(stateFile);
  assert.match((await run(...from)).text, /already pending/);
  assert.equal(f.seen.flights.length, 1);
});

test('addTrack keeps every other field and stops if one changes', async (t) => {
  const saved = { FlightID: 5, Route: 'KPAO KSNS', Date: '2026-10-12T00:00:00', PIC: 1.7, Comment: 'a <b>', CustomProperties: [{ PropID: 1 }], SocialMediaLink: 'x' };
  const make = (tamper) => {
    let row = { ...saved };
    let track = null;
    const calls = [];
    const c = new MfbClient({ clientId: 'c', clientSecret: 's', tokenFile: '/nonexistent' });
    c.call = async (service, p) => {
      calls.push(service);
      if (service === 'FlightsWithQueryAndOffset') return [structuredClone(row)];
      if (service === 'FlightPathForFlight') return track && [{}, {}];
      const { FlightData, ...le } = JSON.parse(p.le);
      track = FlightData;
      row = { ...le, SocialMediaLink: 'y', ...tamper };
      return row;
    };
    return { c, calls, row: () => row };
  };
  const ok = make({});
  await ok.c.addTrack(saved, '<gpx/>');
  assert.deepEqual({ ...ok.row(), SocialMediaLink: 'x' }, saved);
  await assert.rejects(make({ PIC: 0 }).c.addTrack(saved, '<gpx/>'), /also changed PIC/);
  const signed = make({});
  signed.row().CFISignatureState = 1;
  await assert.rejects(signed.c.addTrack(saved, '<gpx/>'), /signed/);
  assert.ok(!signed.calls.includes('CommitFlightWithOptions'));
});
