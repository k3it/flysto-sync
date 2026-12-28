// FlySto public API client: GET /public-api/logs with pagination via the `next` URL.

export const DEFAULT_BASE_URL = 'https://www.flysto.net';

export async function fetchLogs({ token, baseUrl = DEFAULT_BASE_URL, fromDate, toDate, log = () => {} }) {
  if (!token) throw new Error('FLYSTO_API_TOKEN is not set (put it in .env)');
  const origin = new URL(baseUrl).origin;
  const url = new URL('/public-api/logs', baseUrl);
  url.searchParams.set('type', 'flight');
  url.searchParams.set('limit', '250');
  if (fromDate) url.searchParams.set('from-date', fromDate);
  if (toDate) url.searchParams.set('to-date', toDate);

  const logs = [];
  let next = url.toString();
  for (let page = 1; next; page++) {
    // Never send the token anywhere but FlySto, even if a `next` URL points elsewhere.
    if (new URL(next).origin !== origin) throw new Error(`Refusing to follow next URL on another host: ${next}`);
    const res = await fetch(next, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
    if (!res.ok) {
      const body = (await res.text()).slice(0, 300);
      const hint = res.status === 401 ? ' (check the token and that it has the "Export flight list" permission)' : '';
      throw new Error(`FlySto API ${res.status}${hint}: ${body}`);
    }
    const data = await res.json();
    logs.push(...(data.logs || []));
    log(`  page ${page}: ${data.logs?.length ?? 0} logs`);
    next = data.next || null;
  }
  return logs;
}

/** Download an original log file (a ZIP archive holding one file). */
export async function downloadLogFile({ token, baseUrl = DEFAULT_BASE_URL, fileId }) {
  if (!token) throw new Error('FLYSTO_API_TOKEN is not set (put it in .env)');
  const res = await fetch(new URL(`/public-api/log-files/${encodeURIComponent(fileId)}/download`, baseUrl), {
    headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(120e3),
  });
  if (res.status === 401) {
    throw new Error('FlySto refused the log file download. Give your token the "Download source log files" permission at https://www.flysto.net/account/api, or add --no-telemetry');
  }
  if (!res.ok) throw new Error(`FlySto log file download failed (${res.status}); try again, or add --no-telemetry`);
  return Buffer.from(await res.arrayBuffer());
}
