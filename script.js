'use strict';

// Configurazione dell'evento. Gli orari sono espliciti in CET (UTC+1).
// La chiave anon è pubblica per definizione: le autorizzazioni vanno impostate in Supabase.
const CONFIG = Object.freeze({
  start: Date.parse('2026-12-24T02:30:00+01:00'),
  end: Date.parse('2026-12-24T05:30:00+01:00'),
  timezone: 'Europe/Rome',
  center: [41.0121, 16.7079],
  supabaseUrl: 'https://dvefdzuxnmlrbywdxrwm.supabase.co',
  supabaseKey: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImR2ZWZkenV4bm1scmJ5d2R4cndtIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTc4NTgzNTQsImV4cCI6MjExMzQzNDM1NH0.HkVH7hiW8BI33TU5YEBbNgFkaGHa5zsIAqK4DUxS9w8',
  pollMs: 5000,
  timeoutMs: 8000,
  staleMs: 30000,
  maxRetryMs: 30000,
  weatherRefreshMs: 30 * 60 * 1000,
  weatherRetryMs: 60 * 1000
});

const $ = id => document.getElementById(id);
const timeFormat = new Intl.DateTimeFormat('it-IT', {
  timeZone: CONFIG.timezone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
});
const dateFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: CONFIG.timezone, year: 'numeric', month: '2-digit', day: '2-digit'
});
function localDate(ms) {
  const p = Object.fromEntries(dateFormat.formatToParts(ms).map(({ type, value }) => [type, value]));
  return `${p.year}-${p.month}-${p.day}`;
}
const state = {
  phase: null,
  position: null,
  gpsError: false,
  failures: 0,
  pollTimer: null,
  gpsController: null,
  map: null,
  mapLoading: false,
  mapTilesFailed: false,
  mapRetryAt: 0,
  marker: null,
  markerStale: null,
  follow: true,
  weatherController: null,
  weatherNextAt: 0,
  weatherUpdatedAt: 0,
  tickTimer: null
};

function phaseAt(now = Date.now()) {
  if (now < CONFIG.start) return 'waiting';
  if (now >= CONFIG.end) return 'ended';
  return 'live';
}
function isLive() { return state.phase === 'live' && phaseAt() === 'live'; }
function canPoll() { return isLive() && !document.hidden && navigator.onLine !== false; }
function setText(element, value) { if (element.textContent !== value) element.textContent = value; }
function show(element, visible) { element.hidden = !visible; }

// Non dipende da Leaflet né dalle API esterne.
function tick() {
  const now = Date.now();
  const phase = phaseAt(now);
  if (phase !== state.phase) changePhase(phase);
  if (phase === 'waiting') {
    const seconds = Math.max(0, Math.ceil((CONFIG.start - now) / 1000));
    const values = [Math.floor(seconds / 86400), Math.floor(seconds / 3600) % 24,
      Math.floor(seconds / 60) % 60, seconds % 60];
    ['giorni', 'ore', 'minuti', 'secondi'].forEach((unit, i) =>
      setText($(`cd-${unit}`), String(values[i]).padStart(2, '0')));
  } else if (phase === 'live') {
    renderStatus(now);
    if (!document.hidden && navigator.onLine !== false && !state.map && !state.mapLoading && now >= state.mapRetryAt) initMap();
  }
  if (phase !== 'ended' && !document.hidden && navigator.onLine !== false && now >= state.weatherNextAt) loadWeather();
}

function changePhase(phase) {
  state.phase = phase;
  show($('countdown-screen'), phase === 'waiting');
  show($('live-screen'), phase === 'live');
  show($('end-screen'), phase === 'ended');
  document.body.classList.toggle('live', phase === 'live');
  const weather = $('meteo-box');
  show(weather, phase !== 'ended');
  if (phase === 'waiting') $('meteo-home').append(weather);
  if (phase === 'live') {
    $('meteo-live').append(weather);
    state.gpsError = false;
    state.failures = 0;
    renderStatus();
    if (canPoll()) { initMap(); schedulePoll(0); }
  } else {
    stopPolling();
    if (state.map) { state.map.remove(); state.map = null; state.marker = null; }
    state.position = null;
    $('map-fallback').removeAttribute('href');
    show($('map-fallback'), false);
    updateFollow(true);
    if (phase === 'ended') {
      state.weatherController?.abort();
      // Nessuna richiesta GPS o meteo dopo le 05:30, anche al rientro da una scheda sospesa.
      clearInterval(state.tickTimer);
    }
  }
}

// Timeout che copre sia gli header sia la lettura del corpo JSON.
async function fetchJSON(url, options, controller) {
  const timeout = setTimeout(() => controller.abort(), CONFIG.timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } finally { clearTimeout(timeout); }
}

function stopPolling() {
  clearTimeout(state.pollTimer);
  state.pollTimer = null;
  state.gpsController?.abort();
}
function schedulePoll(delay = CONFIG.pollMs) {
  clearTimeout(state.pollTimer);
  state.pollTimer = null;
  if (canPoll() && !state.gpsController) {
    state.pollTimer = setTimeout(() => { state.pollTimer = null; pollPosition(); }, delay);
  }
}

function validatePosition(row, now = Date.now()) {
  if (!row || row.lat == null || row.lon == null || row.aggiornato == null) return null;
  const numeric = v => typeof v === 'number' || (typeof v === 'string' && v.trim() !== '');
  if (!numeric(row.lat) || !numeric(row.lon)) return null;
  const lat = Number(row.lat), lon = Number(row.lon);
  const timestamp = Date.parse(row.aggiornato);
  if (!Number.isFinite(lat) || Math.abs(lat) > 90 || !Number.isFinite(lon) || Math.abs(lon) > 180 || !Number.isFinite(timestamp)) return null;
  if (timestamp < CONFIG.start || timestamp >= CONFIG.end || timestamp > now + 5000) return null;
  return { lat, lon, timestamp };
}

async function pollPosition() {
  if (!canPoll() || state.gpsController) return;
  const controller = new AbortController();
  state.gpsController = controller;
  try {
    const query = new URLSearchParams({ select: 'lat,lon,aggiornato', order: 'aggiornato.desc', limit: '1' });
    const rows = await fetchJSON(`${CONFIG.supabaseUrl}/rest/v1/posizione?${query}`, {
      headers: { apikey: CONFIG.supabaseKey, Authorization: `Bearer ${CONFIG.supabaseKey}` },
      cache: 'no-store'
    }, controller);
    if (!canPoll() || controller.signal.aborted) return;
    if (!Array.isArray(rows)) throw new Error('Risposta GPS non valida');
    const row = rows[0];
    const position = validatePosition(row);
    if (row && !position && !(Date.parse(row.aggiornato) < CONFIG.start)) throw new Error('Posizione GPS non valida');
    state.gpsError = false;
    state.failures = 0;
    if (position && (!state.position || position.timestamp >= state.position.timestamp)) {
      const previous = state.position;
      state.position = position;
      if (!previous || previous.lat !== position.lat || previous.lon !== position.lon || !state.marker) renderMarker();
    }
  } catch (error) {
    // La sospensione volontaria del polling non equivale a un errore del servizio.
    if (canPoll()) {
      state.gpsError = true;
      state.failures++;
      console.warn('Aggiornamento GPS non riuscito:', error.message);
    }
  } finally {
    if (state.gpsController === controller) state.gpsController = null;
    if (isLive()) {
      renderStatus();
      const retry = Math.min(CONFIG.maxRetryMs, CONFIG.pollMs * 2 ** Math.min(state.failures, 3));
      schedulePoll(state.failures ? retry : CONFIG.pollMs);
    }
  }
}

function renderStatus(now = Date.now()) {
  if (!isLive()) return;
  const p = state.position;
  const age = p ? Math.max(0, Math.floor((now - p.timestamp) / 1000)) : null;
  const stale = p ? now - p.timestamp >= CONFIG.staleMs : true;
  let status, kind;
  if (navigator.onLine === false) { status = 'Connessione assente'; kind = 'error'; }
  else if (state.gpsError) { status = 'Aggiornamento GPS non riuscito'; kind = 'error'; }
  else if (!p) { status = 'In attesa di posizione…'; kind = 'waiting'; }
  else if (stale) { status = 'Segnale GPS non aggiornato'; kind = 'stale'; }
  else { status = 'Posizione in diretta'; kind = 'live'; }
  setText($('status-text'), status);
  $('dot').className = `dot ${kind}`;
  let detail = '';
  if (p) {
    const ageText = age < 60 ? `${age} s fa` : `${Math.floor(age / 60)} min ${age % 60} s fa`;
    detail = `Ultima posizione: ${timeFormat.format(p.timestamp)} · ${ageText}`;
  } else if (kind === 'error') detail = 'Riconnessione automatica quando possibile.';
  setText($('ora'), detail);
  if (p && (!state.map || state.mapTilesFailed)) {
    const link = $('map-fallback');
    link.href = `https://www.openstreetmap.org/?mlat=${p.lat}&mlon=${p.lon}#map=17/${p.lat}/${p.lon}`;
    show(link, true);
  } else show($('map-fallback'), false);
  if (state.marker) setMarkerStale(stale || kind === 'error');
}

// Leaflet 1.9.4 caricato soltanto durante la diretta, con SRI ufficiale.
function loadAsset(tag, url, integrity) {
  return new Promise((resolve, reject) => {
    const element = document.createElement(tag);
    const timer = setTimeout(() => finish(false), CONFIG.timeoutMs);
    function finish(ok) {
      clearTimeout(timer);
      element.onload = element.onerror = null;
      if (ok) resolve(element);
      else { element.remove(); reject(new Error('Risorsa cartografica non disponibile')); }
    }
    element.crossOrigin = 'anonymous';
    element.integrity = integrity;
    element.onload = () => finish(true);
    element.onerror = () => finish(false);
    if (tag === 'link') { element.rel = 'stylesheet'; element.href = url; }
    else { element.src = url; }
    document.head.append(element);
  });
}
let leafletCssReady = false;
async function initMap() {
  if (!isLive() || state.map || state.mapLoading || navigator.onLine === false) return;
  state.mapLoading = true;
  const message = $('map-message');
  setText(message, 'Caricamento mappa…');
  show(message, true);
  try {
    const base = 'https://unpkg.com/leaflet@1.9.4/dist/';
    // allSettled evita di riavviare un caricamento mentre l'altro è ancora in corso.
    const results = await Promise.allSettled([
      leafletCssReady ? Promise.resolve() : loadAsset('link', `${base}leaflet.css`, 'sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=').then(() => { leafletCssReady = true; }),
      window.L ? Promise.resolve() : loadAsset('script', `${base}leaflet.js`, 'sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=')
    ]);
    if (results.some(r => r.status === 'rejected') || !window.L) throw new Error('Leaflet non disponibile');
    if (!isLive()) return;
    state.map = L.map('map', { zoomControl: false }).setView(CONFIG.center, 16);
    L.control.zoom({ position: 'bottomleft', zoomInTitle: 'Ingrandisci', zoomOutTitle: 'Riduci' }).addTo(state.map);
    const tiles = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
    });
    tiles.on('tileerror', () => {
      state.mapTilesFailed = true;
      setText(message, 'Cartografia parzialmente non disponibile.'); show(message, true);
      renderStatus();
    });
    tiles.on('load', () => {
      const images = $('map').querySelectorAll('img.leaflet-tile');
      if (images.length && Array.from(images).some(img => !img.naturalWidth)) return;
      state.mapTilesFailed = false;
      show(message, false);
      renderStatus();
    });
    state.mapTilesFailed = false;
    tiles.addTo(state.map);
    state.map.on('dragstart', () => updateFollow(false));
    updateFollow(state.follow);
    if (!state.mapTilesFailed) show(message, false);
    renderMarker();
    renderStatus();
  } catch (error) {
    if (state.map) { state.map.remove(); state.map = null; state.marker = null; }
    state.mapRetryAt = Date.now() + CONFIG.maxRetryMs;
    if (isLive()) {
      setText(message, 'Mappa non disponibile. Nuovo tentativo automatico…');
      show(message, true);
      renderStatus();
    }
  } finally { state.mapLoading = false; }
}

function updateFollow(enabled) {
  state.follow = enabled;
  $('follow').setAttribute('aria-pressed', String(enabled));
  $('follow').disabled = !(state.map && state.position);
  setText($('follow-label'), enabled ? 'Inseguimento attivo' : 'Ricentra e segui');
}
function setMarkerStale(stale) {
  if (!state.marker || state.markerStale === stale) return;
  state.markerStale = stale;
  state.marker.getElement()?.querySelector('.marker-glow')?.classList.toggle('stale', stale);
}
function renderMarker() {
  if (!isLive() || !state.map || !state.position) return;
  const p = state.position, coords = [p.lat, p.lon];
  if (!state.marker) {
    const icon = L.divIcon({ className: 'event-marker', html: '<div class="marker-glow" aria-hidden="true"></div>', iconSize: [22,22], iconAnchor: [11,11] });
    state.marker = L.marker(coords, { icon, keyboard: false, alt: 'Posizione della sfilata', title: 'Posizione della sfilata' }).addTo(state.map);
    state.markerStale = null;
    if (state.follow) state.map.setView(coords, 17);
  } else {
    state.marker.setLatLng(coords);
    if (state.follow) state.map.panTo(coords, { animate: false });
  }
  updateFollow(state.follow);
  setMarkerStale(Date.now() - p.timestamp >= CONFIG.staleMs || state.gpsError || navigator.onLine === false);
}
$('follow').addEventListener('click', () => {
  if (!state.map || !state.position) return;
  // Il pulsante riattiva l'inseguimento; un secondo clic lo disattiva.
  const enabled = !state.follow;
  updateFollow(enabled);
  if (enabled) state.map.panTo([state.position.lat, state.position.lon], { animate: false });
});

// Meteo. Le fasce orarie si ricavano dalla data di inizio, evitando date duplicate.
const weatherDay = localDate(CONFIG.start);
const previousDay = localDate(CONFIG.start - 6 * 3600000);
const weatherSlots = [
  { iso: `${previousDay}T22:00`, label: '22:00' },
  ...['00:00', '02:00', '04:00', '06:00'].map(label => ({ iso: `${weatherDay}T${label}`, label, highlight: label === '02:00' }))
];
function weatherInfo(code) {
  const icons = {
    clear: ['Sereno', '<path d="M20.5 14.5A8.5 8.5 0 0 1 9.5 3.5a7 7 0 1 0 11 11z"/>'],
    part: ['Poco nuvoloso', '<path d="M18 9a3 3 0 0 1-3-5 4 4 0 1 0 5 5zM7 19h8.5a3.5 3.5 0 0 0 .4-7 4.8 4.8 0 0 0-9.1-1A3.5 3.5 0 0 0 7 19z"/>'],
    cloud: ['Nuvoloso', '<path d="M6.5 18h10a4 4 0 0 0 .6-7.95A5.5 5.5 0 0 0 6.4 9.2 4 4 0 0 0 6.5 18z"/>'],
    fog: ['Nebbia', '<path d="M4 8h16M6 12h12M4 16h16"/>'],
    snow: ['Neve', '<path d="M6.5 14.5h10a3.5 3.5 0 0 0 .5-6.95 5 5 0 0 0-9.7-.85A3.5 3.5 0 0 0 6.5 14.5z"/><circle cx="9" cy="18.5" r=".8"/><circle cx="14" cy="18.5" r=".8"/>'],
    rain: ['Pioggia', '<path d="M6.5 14.5h10a3.5 3.5 0 0 0 .5-6.95 5 5 0 0 0-9.7-.85A3.5 3.5 0 0 0 6.5 14.5zM9 17l-1 4m6-4-1 4"/>'],
    storm: ['Temporale', '<path d="M6.5 14.5h10a3.5 3.5 0 0 0 .5-6.95 5 5 0 0 0-9.7-.85A3.5 3.5 0 0 0 6.5 14.5zM12.5 14.5l-2 4H14l-2.5 4"/>']
  };
  if (code === 0) return icons.clear;
  if (code === 1 || code === 2) return icons.part;
  if (code === 3) return icons.cloud;
  if (code === 45 || code === 48) return icons.fog;
  if ([71,73,75,77,85,86].includes(code)) return icons.snow;
  if ([51,53,55,56,57,61,63,65,66,67,80,81,82].includes(code)) return icons.rain;
  if ([95,96,99].includes(code)) return icons.storm;
  return ['Non disponibile', ''];
}
function weatherValue(hourly, name, i, suffix = '') {
  const n = hourly[name]?.[i];
  return typeof n === 'number' && Number.isFinite(n) ? `${Math.round(n)}${suffix}` : '—';
}
function weatherCard(hourly, slot, i) {
  const card = document.createElement('div');
  card.className = `meteo-item${slot.highlight ? ' highlight' : ''}`;
  const [label, path] = weatherInfo(hourly.weather_code?.[i]);
  function span(cls, text) { const el = document.createElement('span'); el.className = cls; el.textContent = text; card.append(el); }
  span('meteo-ora', slot.label);
  const icon = document.createElement('span');
  // Il markup SVG è composto esclusivamente da costanti definite in weatherInfo.
  icon.innerHTML = `<svg class="meteo-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
  card.append(icon);
  span('meteo-temp', weatherValue(hourly, 'temperature_2m', i, '°'));
  span('meteo-label', label);
  span('meteo-extra', `Perc. ${weatherValue(hourly, 'apparent_temperature', i, '°')}`);
  span('meteo-extra', `Pioggia ${weatherValue(hourly, 'precipitation_probability', i, '%')}`);
  span('meteo-extra', `Raff. ${weatherValue(hourly, 'wind_gusts_10m', i)} km/h`);
  return card;
}
async function loadWeather() {
  if (state.weatherController || phaseAt() === 'ended' || document.hidden || navigator.onLine === false) return;
  const controller = new AbortController();
  state.weatherController = controller;
  state.weatherNextAt = Date.now() + CONFIG.weatherRetryMs;
  try {
    const query = new URLSearchParams({ latitude: CONFIG.center[0], longitude: CONFIG.center[1],
      hourly: 'temperature_2m,weather_code,apparent_temperature,precipitation_probability,wind_gusts_10m',
      timezone: CONFIG.timezone, start_date: previousDay, end_date: weatherDay, wind_speed_unit: 'kmh' });
    const data = await fetchJSON(`https://api.open-meteo.com/v1/forecast?${query}`, {}, controller);
    if (phaseAt() === 'ended' || controller.signal.aborted) return;
    const hourly = data?.hourly;
    if (!Array.isArray(hourly?.time) || !Array.isArray(hourly.temperature_2m)) throw new Error('Previsioni non disponibili');
    const cards = [];
    for (const slot of weatherSlots) {
      const i = hourly.time.indexOf(slot.iso);
      if (i !== -1 && typeof hourly.temperature_2m[i] === 'number' && Number.isFinite(hourly.temperature_2m[i])) cards.push(weatherCard(hourly, slot, i));
    }
    if (!cards.length) throw new Error('Nessuna previsione per la data richiesta');
    $('meteo-grid').replaceChildren(...cards);
    show($('meteo-grid'), true);
    show($('meteo-message'), false);
    state.weatherUpdatedAt = Date.now();
    setText($('meteo-updated'), ` · Caricate alle ${timeFormat.format(state.weatherUpdatedAt).slice(0,5)}`);
    state.weatherNextAt = Date.now() + CONFIG.weatherRefreshMs;
  } catch (error) {
    if (phaseAt() !== 'ended') {
      setText($('meteo-message'), state.weatherUpdatedAt ? 'Aggiornamento meteo non riuscito: ultime previsioni disponibili.' : 'Previsioni non disponibili al momento.');
      show($('meteo-message'), true);
    }
  } finally { if (state.weatherController === controller) state.weatherController = null; }
}

function resume() {
  tick();
  if (canPoll()) {
    state.failures = 0;
    schedulePoll(0);
    if (!state.map) { state.mapRetryAt = 0; initMap(); }
    else state.map.invalidateSize({ pan: false });
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopPolling();
  else resume();
});
window.addEventListener('offline', () => { stopPolling(); renderStatus(); });
window.addEventListener('online', resume);
window.addEventListener('pageshow', event => { if (event.persisted) resume(); });
// Il timer resta attivo nelle fasi attesa/diretta; Date.now evita deriva del countdown.
tick();
if (state.phase !== 'ended') state.tickTimer = setInterval(tick, 1000);
