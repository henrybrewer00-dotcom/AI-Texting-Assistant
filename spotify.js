// Direct Spotify Web API client — bypasses Composio's broken endpoints.
// Uses the new Feb 2026 endpoints (e.g. /playlists/{id}/items not /tracks).

const https = require('https');

const SPOTIFY_CLIENT_ID = process.env.SPOTIFY_CLIENT_ID;
const SPOTIFY_CLIENT_SECRET = process.env.SPOTIFY_CLIENT_SECRET;
const SPOTIFY_REDIRECT_URI = process.env.SPOTIFY_REDIRECT_URI;

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;

const SCOPES = [
  'user-read-private',
  'user-read-email',
  'app-remote-control',
  'streaming',
  'user-modify-playback-state',
  'user-read-playback-state',
  'user-read-currently-playing',
  'playlist-modify-public',
  'playlist-modify-private',
  'playlist-read-private',
  'playlist-read-collaborative',
  'user-library-read',
  'user-library-modify',
  'user-top-read',
  'user-read-recently-played',
  'user-follow-read',
  'user-follow-modify',
].join(' ');

// ---- Supabase token storage ----

async function loadTokens() {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/prism_spotify_tokens?id=eq.1&select=*`, {
    headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` },
  });
  if (!res.ok) return null;
  const rows = await res.json();
  return rows?.[0] || null;
}

async function saveTokens({ access_token, refresh_token, expires_in, scope, spotify_user_id }) {
  const expires_at = new Date(Date.now() + expires_in * 1000).toISOString();
  const body = { id: 1, access_token, refresh_token, expires_at, scope, spotify_user_id, updated_at: new Date().toISOString() };
  await fetch(`${SUPABASE_URL}/rest/v1/prism_spotify_tokens`, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`,
      'Content-Type': 'application/json',
      'Prefer': 'resolution=merge-duplicates,return=minimal',
    },
    body: JSON.stringify(body),
  });
}

async function updateAccessToken(access_token, expires_in) {
  const expires_at = new Date(Date.now() + expires_in * 1000).toISOString();
  await fetch(`${SUPABASE_URL}/rest/v1/prism_spotify_tokens?id=eq.1`, {
    method: 'PATCH',
    headers: {
      apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`,
      'Content-Type': 'application/json', 'Prefer': 'return=minimal',
    },
    body: JSON.stringify({ access_token, expires_at, updated_at: new Date().toISOString() }),
  });
}

// ---- OAuth flow ----

function getAuthorizeUrl(state = 'prism') {
  const params = new URLSearchParams({
    client_id: SPOTIFY_CLIENT_ID,
    response_type: 'code',
    redirect_uri: SPOTIFY_REDIRECT_URI,
    scope: SCOPES,
    state,
    show_dialog: 'true',
  });
  return `https://accounts.spotify.com/authorize?${params}`;
}

async function exchangeCode(code) {
  const auth = Buffer.from(`${SPOTIFY_CLIENT_ID}:${SPOTIFY_CLIENT_SECRET}`).toString('base64');
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: SPOTIFY_REDIRECT_URI,
  });
  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { 'Authorization': `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  if (!res.ok) throw new Error(`Token exchange failed: ${res.status} ${await res.text()}`);
  const data = await res.json();
  // Get spotify_user_id while we're here
  const me = await spotifyApi('GET', '/me', null, data.access_token);
  await saveTokens({ ...data, spotify_user_id: me.id });
  return data;
}

async function refreshAccessToken(refresh_token) {
  const auth = Buffer.from(`${SPOTIFY_CLIENT_ID}:${SPOTIFY_CLIENT_SECRET}`).toString('base64');
  const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token });
  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { 'Authorization': `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  if (!res.ok) throw new Error(`Refresh failed: ${res.status} ${await res.text()}`);
  const data = await res.json();
  await updateAccessToken(data.access_token, data.expires_in);
  return data.access_token;
}

// Get a valid (auto-refreshed) access token
async function getValidToken() {
  const tokens = await loadTokens();
  if (!tokens) throw new Error('Spotify not connected. Run /spotify auth flow first.');
  const expiresAt = new Date(tokens.expires_at).getTime();
  // Refresh if within 60 seconds of expiry
  if (Date.now() > expiresAt - 60000) {
    return await refreshAccessToken(tokens.refresh_token);
  }
  return tokens.access_token;
}

// ---- Spotify Web API caller ----

async function spotifyApi(method, path, body, token) {
  if (!token) token = await getValidToken();
  const url = `https://api.spotify.com/v1${path}`;
  const opts = {
    method,
    headers: { 'Authorization': `Bearer ${token}` },
  };
  if (body !== null && body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(url, opts);
  if (res.status === 204) return { ok: true };
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) {
    const msg = data.error?.message || data.error || text;
    const err = new Error(`Spotify ${res.status}: ${msg}`);
    err.status = res.status;
    err.body = data;
    throw err;
  }
  return data;
}

// ---- High-level operations (using new Feb 2026 endpoints) ----

async function me() {
  return await spotifyApi('GET', '/me');
}

async function search(q, type = 'track', limit = 10) {
  const params = new URLSearchParams({ q, type, limit: String(Math.min(10, limit)) });
  return await spotifyApi('GET', `/search?${params}`);
}

// Feb 2026 endpoint: POST /me/playlists (the old /users/{id}/playlists returns 403 in dev mode)
async function createPlaylist({ name, description = '', public: isPublic = false }) {
  return await spotifyApi('POST', `/me/playlists`, { name, description, public: isPublic });
}

// New Feb 2026 endpoint: /playlists/{id}/items
async function addItemsToPlaylist(playlistId, uris) {
  const arr = Array.isArray(uris) ? uris : [uris];
  return await spotifyApi('POST', `/playlists/${playlistId}/items`, { uris: arr });
}

// DELETE /playlists/{id}/items — Feb 2026 uses "items" field (not "tracks" or "uris")
async function removeItemsFromPlaylist(playlistId, uris) {
  const arr = Array.isArray(uris) ? uris : [uris];
  const items = arr.map(u => ({ uri: u }));
  return await spotifyApi('DELETE', `/playlists/${playlistId}/items`, { items });
}

// Unfollow (effectively delete) a playlist — Spotify's actual "delete playlist"
async function deletePlaylist(playlistId) {
  return await spotifyApi('DELETE', `/playlists/${playlistId}/followers`, null);
}

// Clear all items from a playlist (fetch + remove all)
async function clearPlaylist(playlistId) {
  const pl = await spotifyApi('GET', `/playlists/${playlistId}`);
  const items = pl.items?.items || pl.tracks?.items || [];
  const uris = items.map(i => i.item?.uri || i.track?.uri).filter(Boolean);
  if (uris.length === 0) return { ok: true, removed: 0 };
  await removeItemsFromPlaylist(playlistId, uris);
  return { ok: true, removed: uris.length };
}

async function getMyPlaylists(limit = 20) {
  return await spotifyApi('GET', `/me/playlists?limit=${limit}`);
}

async function getCurrentlyPlaying() {
  try {
    return await spotifyApi('GET', '/me/player/currently-playing');
  } catch (e) {
    if (e.status === 204) return null;
    throw e;
  }
}

async function getPlaybackState() {
  return await spotifyApi('GET', '/me/player');
}

async function getDevices() {
  return await spotifyApi('GET', '/me/player/devices');
}

async function startPlayback({ context_uri, uris, device_id, position_ms } = {}) {
  let path = '/me/player/play';
  if (device_id) path += `?device_id=${device_id}`;
  const body = {};
  if (context_uri) body.context_uri = context_uri;
  if (uris) body.uris = Array.isArray(uris) ? uris : [uris];
  if (position_ms != null) body.position_ms = position_ms;
  return await spotifyApi('PUT', path, Object.keys(body).length ? body : null);
}

async function pausePlayback(device_id) {
  let path = '/me/player/pause';
  if (device_id) path += `?device_id=${device_id}`;
  return await spotifyApi('PUT', path, null);
}

async function skipNext(device_id) {
  let path = '/me/player/next';
  if (device_id) path += `?device_id=${device_id}`;
  return await spotifyApi('POST', path, null);
}

async function skipPrev(device_id) {
  let path = '/me/player/previous';
  if (device_id) path += `?device_id=${device_id}`;
  return await spotifyApi('POST', path, null);
}

async function setVolume(volume_percent, device_id) {
  let path = `/me/player/volume?volume_percent=${volume_percent}`;
  if (device_id) path += `&device_id=${device_id}`;
  return await spotifyApi('PUT', path, null);
}

async function transferPlayback(device_id, play = true) {
  return await spotifyApi('PUT', '/me/player', { device_ids: [device_id], play });
}

async function addToQueue(uri, device_id) {
  let path = `/me/player/queue?uri=${encodeURIComponent(uri)}`;
  if (device_id) path += `&device_id=${device_id}`;
  return await spotifyApi('POST', path, null);
}

async function getRecentlyPlayed(limit = 10) {
  return await spotifyApi('GET', `/me/player/recently-played?limit=${limit}`);
}

async function getTopTracks(time_range = 'medium_term', limit = 10) {
  return await spotifyApi('GET', `/me/top/tracks?time_range=${time_range}&limit=${limit}`);
}

async function getTopArtists(time_range = 'medium_term', limit = 10) {
  return await spotifyApi('GET', `/me/top/artists?time_range=${time_range}&limit=${limit}`);
}

// New Feb 2026 unified library endpoints (POST/DELETE on /me/library)
async function saveToLibrary(uris) {
  const arr = Array.isArray(uris) ? uris : [uris];
  return await spotifyApi('POST', '/me/library', { uris: arr });
}

async function removeFromLibrary(uris) {
  const arr = Array.isArray(uris) ? uris : [uris];
  return await spotifyApi('DELETE', '/me/library', { uris: arr });
}

module.exports = {
  getAuthorizeUrl, exchangeCode, refreshAccessToken, getValidToken, loadTokens,
  spotifyApi, me, search,
  createPlaylist, addItemsToPlaylist, removeItemsFromPlaylist, deletePlaylist, clearPlaylist, getMyPlaylists,
  getCurrentlyPlaying, getPlaybackState, getDevices,
  startPlayback, pausePlayback, skipNext, skipPrev, setVolume, transferPlayback, addToQueue,
  getRecentlyPlayed, getTopTracks, getTopArtists,
  saveToLibrary, removeFromLibrary,
};
