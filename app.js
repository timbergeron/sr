// State, saved setups, undo history and share links.
//
// Mirrors the native app's model so a setup behaves the same in the browser, on an
// iPhone and on an iPad. Nothing here touches the DOM: the page subscribes with
// onStateChange and draws whatever the state says.

const SHARE_HASH_PREFIX = 'sr=';
const SHARE_VERSION = 1;
const PLAYER_IDS = ['S', 'S1', 'S2', 'O1', 'O2', 'M1', 'M2', 'OP', 'L'];
const POSITION_ZONES = [1, 2, 3, 4, 5, 6];
const SETUP_STYLES = ['smart', 'courtPosition'];
// The order the system pickers show.
const SYSTEMS = ['4-2', '5-1', '6-2'];
// Links from other devices may carry names this long; typing is capped far shorter.
const MAX_LABEL_LENGTH = 64;
const MAX_NAME_ENTRY_LENGTH = 5;
const LIBRARY_KEY = 'serve-receive.setups.v1';
const UNDO_LIMIT = 30;
// Wider than a share link's three-decimal rounding, far below anything a finger does.
const PLACEMENT_EPSILON = 0.005;
const SETUP_STYLE_TITLES = { smart: 'Smart Arrange', courtPosition: 'Court Position' };
// Replacing a document or its system invalidates gestures, even after switching back.
let dragContext = {};

const state = {
  system: '5-1',
  passerCount: 3,
  // The shared default selection. Older web clients read only this.
  passers: new Set(['L', 'O1', 'O2']),
  // Rotation index -> ids. Missing entries use `passers`; an empty list selects nobody.
  rotationPassers: {},
  // null keeps the original auto-placement of existing setups and links.
  setupStyle: null,
  rotationSetupStyles: {},
  playerLabels: {},
  playerNumbers: {},
  images: { players: {}, playerSources: {}, playerCrops: {}, teamLogo: null, watermarkOpacity: 0.16 },
  showHints: true,
  showBackrowMAsL: true,
  showSpotNumbers: false,
  showPositionBadges: false,
  showPlayerNamesAndNumbers: true,
  showPhotoLabels: true,
  rotations: []
};

const stateListeners = [];

function onStateChange(listener) {
  stateListeners.push(listener);
}

function notifyStateChange() {
  for (const listener of stateListeners) listener();
}

function uid() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function graphemes(value) {
  const text = String(value);
  if (typeof Intl !== 'undefined' && Intl.Segmenter) {
    return Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text), part => part.segment);
  }
  return Array.from(text);
}

function rosterName(value) {
  return graphemes(value).slice(0, MAX_LABEL_LENGTH).join('');
}

function normalizedNumber(value) {
  return String(value || '').replace(/[^0-9]/g, '').slice(0, 2);
}

function roundCoord(value) {
  return Math.round(value * 1000) / 1000;
}

// ---- Share payload ----

function cleanedPlayerLabels(labels = state.playerLabels) {
  const cleaned = {};
  for (const id of PLAYER_IDS) {
    const label = String(labels[id] || '').trim();
    if (label) cleaned[id] = label;
  }
  return cleaned;
}

function cleanedPlayerNumbers(numbers = state.playerNumbers) {
  const cleaned = {};
  for (const id of PLAYER_IDS) {
    if (/^[0-9]{1,2}$/.test(numbers[id] || '')) cleaned[id] = numbers[id];
  }
  return cleaned;
}

function currentPositionPayload(round = true) {
  return state.rotations.map(rot => POSITION_ZONES.map(zone => {
    const p = rot.positions[zone];
    if (!p) return null;
    return round ? [roundCoord(p.x), roundCoord(p.y)] : [p.x, p.y];
  }));
}

// The same fields, in the same order, as the native app's link JSON.
function statePayload(round) {
  const payload = {
    v: SHARE_VERSION,
    system: state.system,
    passerCount: state.passerCount,
    passers: [...state.passers],
    labels: cleanedPlayerLabels(),
    display: {
      hints: state.showHints,
      backrowMAsL: state.showBackrowMAsL,
      spotNumbers: state.showSpotNumbers
    },
    positions: currentPositionPayload(round)
  };
  // Additive v1 fields: omit defaults to preserve legacy links byte for byte.
  if (state.showPositionBadges) payload.display.positionBadges = true;
  if (!state.showPlayerNamesAndNumbers) payload.display.playerNamesAndNumbers = false;
  if (!state.showPhotoLabels) payload.display.photoLabels = false;
  const numbers = cleanedPlayerNumbers();
  if (Object.keys(numbers).length) payload.numbers = numbers;
  const rotationKeys = Object.keys(state.rotationPassers).sort();
  if (rotationKeys.length) {
    payload.rotationPassers = Object.fromEntries(rotationKeys.map(k => [k, [...state.rotationPassers[k]]]));
  }
  if (state.setupStyle) payload.setupStyle = state.setupStyle;
  const styleKeys = Object.keys(state.rotationSetupStyles).sort();
  if (styleKeys.length) {
    payload.rotationSetupStyles = Object.fromEntries(styleKeys.map(k => [k, state.rotationSetupStyles[k]]));
  }
  return payload;
}

function buildSharePayload() {
  return statePayload(true);
}

// Unrounded, so undo puts players back exactly where they were.
function stateSnapshot() {
  return statePayload(false);
}

function payloadJSON(payload) {
  return JSON.stringify(roundedPayload(payload));
}

function roundedPayload(payload) {
  return {
    ...payload,
    positions: payload.positions.map(rotation => rotation.map(p => (p ? [roundCoord(p[0]), roundCoord(p[1])] : null)))
  };
}

function encodeSharePayload(payload) {
  const json = JSON.stringify(payload);
  const bytes = new TextEncoder().encode(json);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function decodeSharePayload(encoded) {
  const normalized = encoded.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - normalized.length % 4) % 4);
  const binary = atob(padded);
  const bytes = Uint8Array.from(binary, ch => ch.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}

function shareHash() {
  return SHARE_HASH_PREFIX + encodeSharePayload(buildSharePayload());
}

function currentShareHref() {
  const url = new URL(window.location.href);
  url.hash = shareHash();
  return url.href;
}

// Links arrive pasted, edited by hand or truncated in transit, so nothing in one
// is trusted. Returns null when the payload can't describe a formation.
function normalizePayload(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.v !== SHARE_VERSION) return null;
  if (!SYSTEMS.includes(raw.system)) return null;
  const system = raw.system;
  const valid = new Set(availablePassers(system));
  const selection = list => {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    return list.filter(id => valid.has(id) && !seen.has(id) && seen.add(id)).slice(0, 6);
  };

  const passers = selection(raw.passers);
  const rotationPassers = {};
  for (const [key, value] of Object.entries(raw.rotationPassers || {})) {
    const index = Number(key);
    if (Number.isInteger(index) && index >= 0 && index < 6 && Array.isArray(value)) {
      rotationPassers[index] = selection(value);
    }
  }
  const rotationSetupStyles = {};
  for (const [key, value] of Object.entries(raw.rotationSetupStyles || {})) {
    const index = Number(key);
    if (Number.isInteger(index) && index >= 0 && index < 6 && SETUP_STYLES.includes(value)) {
      rotationSetupStyles[index] = value;
    }
  }

  const labels = {};
  for (const [id, value] of Object.entries(raw.labels || {})) {
    if (!SR.ROLES[id] || typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (trimmed) labels[id] = rosterName(trimmed);
  }
  const numbers = {};
  for (const [id, value] of Object.entries(raw.numbers || {})) {
    if (!SR.ROLES[id] || typeof value !== 'string') continue;
    const number = normalizedNumber(value);
    if (number) numbers[id] = number;
  }

  const rawCount = Number.isInteger(raw.passerCount) ? raw.passerCount : passers.length;
  const display = raw.display && typeof raw.display === 'object' ? raw.display : {};
  const positions = (Array.isArray(raw.positions) ? raw.positions : []).slice(0, 6).map(rotation => {
    const zones = (Array.isArray(rotation) ? rotation : []).slice(0, 6).map(pair => {
      if (!Array.isArray(pair) || pair.length !== 2) return null;
      const [x, y] = pair.map(Number);
      if (typeof pair[0] !== 'number' || typeof pair[1] !== 'number') return null;
      if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
      return [Math.min(Math.max(x, 0), SR.COURT_W), Math.min(Math.max(y, 0), SR.COURT_D)];
    });
    while (zones.length < 6) zones.push(null);
    return zones;
  });

  const payload = {
    v: SHARE_VERSION,
    system,
    passerCount: Math.min(5, Math.max(2, rawCount)),
    passers,
    labels,
    display: {
      hints: display.hints !== false,
      backrowMAsL: display.backrowMAsL !== false,
      spotNumbers: display.spotNumbers === true
    },
    positions
  };
  if (display.positionBadges === true) payload.display.positionBadges = true;
  if (display.playerNamesAndNumbers === false) payload.display.playerNamesAndNumbers = false;
  if (display.photoLabels === false) payload.display.photoLabels = false;
  if (Object.keys(numbers).length) payload.numbers = numbers;
  if (Object.keys(rotationPassers).length) payload.rotationPassers = rotationPassers;
  if (SETUP_STYLES.includes(raw.setupStyle)) payload.setupStyle = raw.setupStyle;
  if (Object.keys(rotationSetupStyles).length) payload.rotationSetupStyles = rotationSetupStyles;
  return payload;
}

function payloadFromEncoded(encoded) {
  try {
    return normalizePayload(decodeSharePayload(encoded));
  } catch (_) {
    return null;
  }
}

// Accepts a full link, a bare fragment, just the sr= part, or a message with any
// of them inside it, so copying a whole text from another coach works.
function payloadFromText(text) {
  for (const match of String(text || '').matchAll(/(?:^|[^A-Za-z0-9])sr=([A-Za-z0-9+/_-]+)/g)) {
    const payload = payloadFromEncoded(match[1]);
    if (payload) return payload;
  }
  return null;
}

function hasShareHash(text) {
  const hashIndex = String(text || '').indexOf('#');
  return hashIndex >= 0 && String(text).slice(hashIndex + 1).startsWith(SHARE_HASH_PREFIX);
}

// Reads the address bar's link into the state's fields. The page opens links
// through stageImport instead; codec tests adopt links through this entry point.
function loadSharedStateFromUrl() {
  const hash = window.location.hash || '';
  if (!hasShareHash(hash)) return { loaded: false, positions: null };
  const payload = payloadFromText(hash);
  if (!payload) return { loaded: false, positions: null, invalid: true };
  adoptPayloadFields(payload);
  return { loaded: true, positions: payload.positions, payload };
}

function adoptPayloadFields(payload) {
  state.system = payload.system;
  state.passerCount = payload.passerCount;
  state.passers = new Set(payload.passers.filter(id => availablePassers(payload.system).includes(id)));
  state.rotationPassers = Object.fromEntries(Object.entries(payload.rotationPassers || {}).map(([k, v]) => [k, [...v]]));
  state.setupStyle = payload.setupStyle || null;
  state.rotationSetupStyles = { ...(payload.rotationSetupStyles || {}) };
  state.playerLabels = { ...payload.labels };
  state.playerNumbers = { ...(payload.numbers || {}) };
  state.showHints = payload.display.hints;
  state.showBackrowMAsL = payload.display.backrowMAsL;
  state.showSpotNumbers = payload.display.spotNumbers;
  state.showPositionBadges = payload.display.positionBadges === true;
  state.showPlayerNamesAndNumbers = payload.display.playerNamesAndNumbers !== false;
  state.showPhotoLabels = payload.display.photoLabels !== false;
}

// Overlays hand-placed positions carried by a link or a saved setup.
function applySharedPositions(positionPayload) {
  if (!Array.isArray(positionPayload)) return;
  for (let i = 0; i < state.rotations.length; i++) {
    const rotationPositions = positionPayload[i];
    if (!Array.isArray(rotationPositions)) continue;
    const positions = state.rotations[i].positions;
    POSITION_ZONES.forEach((zone, idx) => {
      const pair = rotationPositions[idx];
      if (!Array.isArray(pair) || pair.length !== 2) return;
      const x = Number(pair[0]);
      const y = Number(pair[1]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      positions[zone] = { x, y };
    });
    // Three-decimal rounding can collapse a legal gap onto a tie.
    SR.separateTies(positions);
  }
}

function applyState(payload) {
  dragContext = {};
  adoptPayloadFields(payload);
  state.rotations = buildRotations();
  applySharedPositions(payload.positions);
}

// ---- Rotations ----

function availablePassers(system = state.system) {
  return system === '5-1'
    ? ['S', 'O1', 'O2', 'M1', 'M2', 'OP', 'L']
    : ['S1', 'S2', 'O1', 'O2', 'M1', 'M2', 'L'];
}

function defaultPassers(system, count) {
  const n = Math.min(5, Math.max(2, count));
  if (system === '5-1' && n === 5) return ['L', 'O1', 'O2', 'OP', 'M1', 'M2'];
  return passerPriority(system).slice(0, n);
}

function passerPriority(system = state.system) {
  return system === '5-1'
    ? ['L', 'O1', 'O2', 'OP', 'M1', 'M2', 'S']
    : ['L', 'O1', 'O2', 'M1', 'M2', 'S1', 'S2'];
}

function passersFor(index) {
  return state.rotationPassers[index] ? [...state.rotationPassers[index]] : [...state.passers];
}

function passerSetFor(index) {
  return new Set(passersFor(index));
}

function setupStyleFor(index) {
  return state.rotationSetupStyles[index] || state.setupStyle || undefined;
}

function buildRotationAt(index, passers = passerSetFor(index), style = setupStyleFor(index)) {
  return SR.buildRotation(state.system, index, passers, {
    showBackrowMAsL: state.showBackrowMAsL,
    setupStyle: style
  });
}

function buildRotations() {
  return [0, 1, 2, 3, 4, 5].map(index => buildRotationAt(index));
}

function occupantAt(rotation, zone) {
  return SR.occupantInfo(rotation.lineupL[zone]);
}

function isRotationLegal(index) {
  const rotation = state.rotations[index];
  return !rotation || SR.validateOverlap(rotation.positions).length === 0;
}

function rotationsNeedingAttention() {
  return state.rotations.map((_, i) => i).filter(i => !isRotationLegal(i));
}

// The first player breaking an overlap rule in this rotation, if any.
function problemZone(index) {
  const rotation = state.rotations[index];
  if (!rotation) return null;
  return POSITION_ZONES.find(zone => SR.constraintsFor(zone, rotation.positions).some(c => !c.satisfied)) || null;
}

// ---- Receivers ----

// The receivers actually on this court, using L even when its chip shows a middle.
function availablePassersIn(index) {
  const rotation = state.rotations[index];
  if (!rotation) return [];
  const onCourt = new Set(SR.onCourtIds(rotation.lineupL));
  return availablePassers().filter(id => onCourt.has(id));
}

// One choice per on-court player. A covered middle is never a second libero choice.
function passerOptions(index, includeSetter = true) {
  const rotation = state.rotations[index];
  if (!rotation) return [];
  const liberoSlot = POSITION_ZONES.map(z => occupantAt(rotation, z)).find(occ => occ.liberoSlot);
  const liberoLabel = liberoSlot ? liberoSlot.id : 'L';
  const selected = passerSetFor(index);
  return availablePassersIn(index)
    .filter(id => includeSetter || state.system !== '5-1' || id !== 'S' || selected.has(id))
    .map(id => ({ id, displayId: id === 'L' ? liberoLabel : id }));
}

function onCourtPasserCount(index) {
  const rotation = state.rotations[index];
  if (!rotation) return 0;
  const selected = passerSetFor(index);
  return POSITION_ZONES.filter(zone => SR.isSelectedPasser(occupantAt(rotation, zone), selected)).length;
}

function receiversPerRotation() {
  return state.rotations.map((_, i) => onCourtPasserCount(i));
}

function receiverCountsSummary() {
  return receiversPerRotation().map((count, i) => `R${i + 1}: ${count}`).join(' · ');
}

function rotationNames(indices) {
  const names = [...indices].sort((a, b) => a - b).map(i => `R${i + 1}`);
  if (names.length <= 1) return names[0] || '';
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  if (names.length === 3) return `${names[0]}, ${names[1]} and ${names[2]}`;
  return `${names.slice(0, 3).join(', ')} and ${names.length - 3} more`;
}

// Chosen middles who are off court because the libero came in for them.
function selectedButCovered(index) {
  const rotation = state.rotations[index];
  if (!rotation) return [];
  const selected = passerSetFor(index);
  return POSITION_ZONES.map(zone => occupantAt(rotation, zone))
    .filter(occ => occ.liberoSlot)
    .map(occ => occ.replacedRole || occ.id)
    .filter(middle => middle !== 'L' && selected.has(middle));
}

// One statement about who receives, written for the rotation on screen.
function receivingSummary(index) {
  const counts = receiversPerRotation();
  if (index < 0 || index >= counts.length) return { here: 0, count: '', detail: null, tone: 'plain' };
  const here = counts[index];
  const count = `${here} receiving`;

  const short = counts.map((c, i) => i).filter(i => counts[i] < 2);
  if (short.length) {
    const detail = short.length === 1 && short[0] === index
      ? 'Fewer than two can receive here'
      : `Fewer than two can receive in ${rotationNames(short)}`;
    return { here, count, detail, tone: 'problem' };
  }

  const differing = counts.map((c, i) => i).filter(i => counts[i] !== here);
  if (differing.length) {
    const others = new Set(differing.map(i => counts[i]));
    const detail = others.size === 1
      ? `${[...others][0]} in ${rotationNames(differing)}`
      : `Differs in ${rotationNames(differing)}`;
    return { here, count, detail, tone: 'caution' };
  }

  const covered = selectedButCovered(index);
  if (here !== passersFor(index).length && covered.length) {
    const names = covered.map(id => label(id));
    const detail = names.length === 1
      ? `${names[0]} is covered by the libero`
      : `${names.join(' and ')} are covered by the libero`;
    return { here, count, detail, tone: 'caution' };
  }
  return { here, count, detail: null, tone: 'plain' };
}

// ---- Names ----

function hasCustomLabel(id) {
  return Boolean(String(state.playerLabels[id] || '').trim());
}

function label(id) {
  const custom = String(state.playerLabels[id] || '').trim().toUpperCase();
  if (custom) return custom;
  return state.playerNumbers[id] ? `#${state.playerNumbers[id]}` : SR.ROLES[id].label;
}

function rosterLabel(id) {
  const name = label(id);
  const number = state.playerNumbers[id];
  return number && hasCustomLabel(id) ? `${name} · #${number}` : name;
}

function setPlayerLabel(id, value) {
  const next = rosterName(value);
  if ((state.playerLabels[id] || '') === next) return;
  if (next) state.playerLabels[id] = next;
  else delete state.playerLabels[id];
  bumpShare();
}

function setPlayerNumber(id, value) {
  const next = normalizedNumber(value);
  if ((state.playerNumbers[id] || '') === next) return;
  if (next) state.playerNumbers[id] = next;
  else delete state.playerNumbers[id];
  bumpShare();
}

// ---- Display ----

function setShowHints(value) {
  state.showHints = Boolean(value);
  bumpShare();
}

function setShowSpotNumbers(value) {
  state.showSpotNumbers = Boolean(value);
  bumpShare();
}

function setShowPositionBadges(value) {
  state.showPositionBadges = Boolean(value);
  bumpShare();
}

function setShowPlayerNamesAndNumbers(value) {
  state.showPlayerNamesAndNumbers = Boolean(value);
  bumpShare();
}

function setShowPhotoLabels(value) {
  state.showPhotoLabels = Boolean(value);
  bumpShare();
}

// Purely a display change: refresh the drawn names, keep every position.
function setShowBackrowMAsL(value) {
  if (state.showBackrowMAsL === Boolean(value)) return;
  state.showBackrowMAsL = Boolean(value);
  state.rotations = state.rotations.map((rotation, index) => {
    const fresh = buildRotationAt(index);
    fresh.positions = rotation.positions;
    return fresh;
  });
  bumpShare();
}

// ---- Placement ----

function clonePositions(positions) {
  const clone = {};
  for (const zone of POSITION_ZONES) {
    if (positions[zone]) clone[zone] = { x: positions[zone].x, y: positions[zone].y };
  }
  return clone;
}

function isHandPlaced(p, auto) {
  return Math.abs(p.x - auto.x) > PLACEMENT_EPSILON || Math.abs(p.y - auto.y) > PLACEMENT_EPSILON;
}

// Zones the coach has moved, per rotation, against auto-placement for these receivers.
function handPlacedZones(sharedPassers = new Set(state.passers)) {
  const result = {};
  state.rotations.forEach((rotation, index) => {
    const passers = state.rotationPassers[index] ? new Set(state.rotationPassers[index]) : sharedPassers;
    const auto = buildRotationAt(index, passers);
    const moved = new Set(POSITION_ZONES.filter(zone => rotation.positions[zone] && auto.positions[zone]
      && isHandPlaced(rotation.positions[zone], auto.positions[zone])));
    if (moved.size) result[index] = moved;
  });
  return result;
}

function handPlacedCount() {
  return Object.values(handPlacedZones()).reduce((sum, zones) => sum + zones.size, 0);
}

function passerZonesIn(index) {
  const rotation = state.rotations[index];
  const selected = passerSetFor(index);
  return new Set(POSITION_ZONES.filter(zone => SR.isSelectedPasser(occupantAt(rotation, zone), selected)));
}

// Dragging a passer holds their lane and lets everyone else resolve around them;
// dragging anyone else keeps the receive formation intact.
function setPosition(index, zone, point) {
  const rotation = state.rotations[index];
  if (!rotation) return;
  const positions = clonePositions(rotation.positions);
  const bounds = SR.draggableBounds(zone);
  positions[zone] = {
    x: Math.min(Math.max(point.x, bounds.minX), bounds.maxX),
    y: Math.min(Math.max(point.y, bounds.minY), bounds.maxY)
  };
  const passerZones = passerZonesIn(index);
  SR.enforceOverlap(positions, passerZones.has(zone) ? new Set([zone]) : passerZones);
  rotation.positions = positions;
}

// Moves a player by a fixed step, for keyboards and assistive technology.
function nudgePlayer(index, zone, dx, dy) {
  const rotation = state.rotations[index];
  if (!rotation || !rotation.positions[zone]) return;
  const current = rotation.positions[zone];
  const snapshot = stateSnapshot();
  const before = clonePositions(rotation.positions);
  setPosition(index, zone, { x: current.x + dx * 0.25, y: current.y + dy * 0.25 });
  // Against a boundary a step can leave everyone in place; keep the last useful Undo.
  if (!positionsDiffer(before, rotation.positions)) return;
  pushUndo(`Move ${label(occupantAt(rotation, zone).id)}`, snapshot, { rotation: index });
  bumpShare();
}

function positionsDiffer(before, after) {
  return POSITION_ZONES.some(zone => before[zone] && after[zone]
    && (before[zone].x !== after[zone].x || before[zone].y !== after[zone].y));
}

function beginPlayerDrag(index, zone) {
  if (!Number.isInteger(index) || !POSITION_ZONES.includes(zone) || !state.rotations[index]) return null;
  return { context: dragContext, index, zone, snapshot: stateSnapshot(),
    before: clonePositions(state.rotations[index].positions) };
}

function isCurrentPlayerDrag(drag) {
  return Boolean(drag && drag.context === dragContext);
}

function updatePlayerDrag(drag, point) {
  if (!isCurrentPlayerDrag(drag)) return false;
  setPosition(drag.index, drag.zone, point);
  return true;
}

function finishPlayerDrag(drag) {
  if (!isCurrentPlayerDrag(drag)) return false;
  const rotation = state.rotations[drag.index];
  if (!rotation || !positionsDiffer(drag.before, rotation.positions)) return false;
  pushUndo(`Move ${label(occupantAt(rotation, drag.zone).id)}`, drag.snapshot, { rotation: drag.index });
  bumpShare();
  return true;
}

// ---- Edits ----

function setSystem(system) {
  if (system === state.system || !SYSTEMS.includes(system)) return;
  pushUndo('System');
  dragContext = {};
  state.system = system;
  const valid = new Set(availablePassers(system));
  const filtered = [...state.passers].filter(id => valid.has(id));
  state.passers = new Set(filtered.length === state.passerCount || state.passers.size < 2
    ? filtered
    : defaultPassers(system, state.passerCount));
  for (const key of Object.keys(state.rotationPassers)) {
    state.rotationPassers[key] = state.rotationPassers[key].filter(id => valid.has(id));
  }
  state.rotations = buildRotations();
  noteRearrangement(`Switched to ${system} · all six rearranged`);
  bumpShare();
}

function canTogglePasser(id, index) {
  if (!state.rotations[index]) return false;
  return passersFor(index).includes(id)
    || (availablePassersIn(index).includes(id) && onCourtPasserCount(index) < 6);
}

// Receiver edits on a court change only that rotation.
function togglePasser(id, index) {
  if (!canTogglePasser(id, index)) return;
  let selection = passersFor(index);
  if (selection.includes(id)) {
    selection = selection.filter(p => p !== id);
  } else {
    // Older shared selections can include a covered middle; drop off-court entries.
    const eligible = availablePassersIn(index);
    selection = selection.filter(p => eligible.includes(p));
    selection.push(id);
  }
  setPassersInRotation(selection, index);
}

// Count presets keep the coach's choices and fill from the libero/outside-first order.
function setPasserCount(count, index) {
  if (!state.rotations[index]) return;
  const n = Math.min(6, Math.max(0, count));
  if (onCourtPasserCount(index) === n) return;
  const eligible = availablePassersIn(index);
  const current = passersFor(index).filter(id => eligible.includes(id));
  const additions = passerPriority().filter(id => eligible.includes(id) && !current.includes(id));
  setPassersInRotation([...current, ...additions].slice(0, n), index);
}

function setPassersInRotation(selection, index) {
  const existing = passersFor(index);
  if (selection.length === existing.length && selection.every((id, i) => id === existing[i])) return;
  pushUndo('Passers', stateSnapshot(), { rotation: index, restoresPassers: true });
  // Hand-placed players stay exactly where they are; everyone else re-places around them.
  const manual = handPlacedZones()[index] || new Set();
  state.rotationPassers[index] = selection;
  const fresh = buildRotationAt(index, new Set(selection));
  for (const zone of manual) fresh.positions[zone] = { ...state.rotations[index].positions[zone] };
  SR.enforceOverlap(fresh.positions, manual);
  state.rotations[index] = fresh;
  noteRearrangement(`Receivers updated in R${index + 1}`);
  bumpShare();
}

// Whether applying this style would leave the court exactly as it is.
function isArranged(index, style) {
  if (setupStyleFor(index) !== style) return false;
  const current = state.rotations[index].positions;
  const fresh = buildRotationAt(index, passerSetFor(index), style).positions;
  return POSITION_ZONES.every(zone => current[zone] && !isHandPlaced(current[zone], fresh[zone]));
}

function arrangeRotation(index, style, undoLabel) {
  if (!state.rotations[index]) return;
  if (isArranged(index, style)) {
    noteWithoutUndo(style === 'smart' ? `R${index + 1} is already smart arranged` : `R${index + 1} is already in court positions`);
    notifyStateChange();
    return;
  }
  pushUndo(undoLabel, stateSnapshot(), { rotation: index, restoresSetupStyle: true });
  state.rotationSetupStyles[index] = style;
  state.rotations[index] = buildRotationAt(index, passerSetFor(index), style);
  noteRearrangement(style === 'smart' ? `Smart arranged R${index + 1}` : `Reset R${index + 1} to court positions`);
  bumpShare();
}

function resetCourt(index) {
  arrangeRotation(index, 'courtPosition', 'Reset rotation');
}

function smartArrange(index) {
  arrangeRotation(index, 'smart', 'Smart Arrange');
}

function arrangeAll(style, undoLabel) {
  if (state.rotations.every((_, index) => isArranged(index, style))) {
    noteWithoutUndo(style === 'smart' ? 'All six rotations are already smart arranged'
      : 'All six rotations are already in court positions');
    notifyStateChange();
    return;
  }
  pushUndo(undoLabel);
  state.setupStyle = style;
  state.rotationSetupStyles = {};
  state.rotations = buildRotations();
  noteRearrangement(style === 'smart' ? 'Smart arranged all six rotations' : 'Reset all six rotations to court positions');
  bumpShare();
}

function resetAllCourts() {
  arrangeAll('courtPosition', 'Reset all rotations');
}

function smartArrangeAll() {
  arrangeAll('smart', 'Smart Arrange all rotations');
}

// Puts the suggested formation back for one court, keeping its placement style.
function autoArrange(index) {
  if (!state.rotations[index]) return;
  pushUndo('Reset rotation', stateSnapshot(), { rotation: index });
  state.rotations[index].positions = buildRotationAt(index).positions;
  bumpShare();
}

function autoArrangeAll() {
  pushUndo('Reset');
  state.rotations = buildRotations();
  noteRearrangement('All six rotations reset');
  bumpShare();
}

// ---- Undo ----

const undoStack = [];
// A change that rearranged courts the coach may not be looking at.
let lastRearrangement = null;
let lastUndo = null;

function canUndo() {
  return undoStack.length > 0;
}

function undoActionLabel() {
  const entry = undoStack[undoStack.length - 1];
  if (!entry) return 'Undo';
  return `Undo ${entry.label}${entry.rotation !== null ? ` in R${entry.rotation + 1}` : ''}`;
}

function pushUndo(undoLabel, snapshot = stateSnapshot(), opts = {}) {
  lastUndo = null;
  undoStack.push({
    id: uid(),
    label: undoLabel,
    state: snapshot,
    rotation: Number.isInteger(opts.rotation) ? opts.rotation : null,
    replacesWholeSetup: Boolean(opts.replacesWholeSetup),
    restoresPassers: Boolean(opts.restoresPassers),
    restoresSetupStyle: Boolean(opts.restoresSetupStyle)
  });
  if (undoStack.length > UNDO_LIMIT) undoStack.shift();
  invalidateRearrangementIfStale();
}

function noteRearrangement(what) {
  const top = undoStack[undoStack.length - 1];
  lastRearrangement = { id: uid(), what, undoId: top ? top.id : null };
}

// For news that isn't an edit, such as a tap that had nothing to change. It must
// not offer to undo whatever edit happened to come before it. It replaces an older
// Undo message: two stacked notices would cover players on a phone.
function noteWithoutUndo(what) {
  lastUndo = null;
  lastRearrangement = { id: uid(), what, undoId: null };
}

function canUndoRearrangement() {
  const top = undoStack[undoStack.length - 1];
  return Boolean(lastRearrangement && top && lastRearrangement.undoId === top.id);
}

function invalidateRearrangementIfStale() {
  const top = undoStack[undoStack.length - 1];
  if (lastRearrangement && lastRearrangement.undoId !== (top ? top.id : null)) lastRearrangement = null;
}

function clearRearrangement() {
  lastRearrangement = null;
  notifyStateChange();
}

function clearUndoNotice() {
  lastUndo = null;
  notifyStateChange();
}

function forgetHistory() {
  dragContext = {};
  undoStack.length = 0;
  lastRearrangement = null;
  lastUndo = null;
}

function undo() {
  const entry = undoStack.pop();
  if (!entry) return;
  const r = entry.rotation;
  if (r !== null && state.rotations[r] && Array.isArray(entry.state.positions[r])) {
    // Scoped: put back only the court this edit touched.
    if (entry.restoresPassers) {
      const saved = (entry.state.rotationPassers || {})[r];
      if (saved) state.rotationPassers[r] = [...saved];
      else delete state.rotationPassers[r];
      state.rotations[r] = buildRotationAt(r);
    }
    if (entry.restoresSetupStyle) {
      const saved = (entry.state.rotationSetupStyles || {})[r];
      if (saved) state.rotationSetupStyles[r] = saved;
      else delete state.rotationSetupStyles[r];
    }
    POSITION_ZONES.forEach((zone, i) => {
      const p = entry.state.positions[r][i];
      if (p) state.rotations[r].positions[zone] = { x: p[0], y: p[1] };
    });
  } else if (entry.replacesWholeSetup) {
    applyState(entry.state);
  } else {
    // A formation change never edited the roster or view preferences.
    const current = stateSnapshot();
    applyState({ ...entry.state, labels: current.labels, numbers: current.numbers, display: current.display });
  }
  invalidateRearrangementIfStale();

  const actions = {
    'Passers': 'Undid receiver change',
    'System': 'Undid system change',
    'Reset rotation': 'Restored positions',
    'Smart Arrange': 'Undid Smart Arrange',
    'Reset': 'Restored positions in all six rotations',
    'Reset all rotations': 'Restored positions in all six rotations',
    'Smart Arrange all rotations': 'Undid Smart Arrange in all six rotations'
  };
  const action = entry.label.startsWith('Move ')
    ? `Undid moving ${entry.label.slice(5)}`
    : actions[entry.label] || `Undid ${entry.label}`;
  const notice = { id: uid(), text: action + (r !== null ? ` in R${r + 1}` : ''), rotation: r };
  bumpShare();
  lastUndo = notice;
  notifyStateChange();
}

// ---- Saved setups ----

let library = { setups: [], currentID: null };
// null | 'unreadableLibrary' | 'saveFailed'
let persistenceIssue = null;
let persistenceEnabled = false;
let unreadableLibraryText = null;
// The library holds every setup's photos, so writing it on each keystroke can be
// felt. The page turns this on; edits then share one write per interval.
let coalescesSaves = false;
let pendingSave = 0;
const SAVE_INTERVAL = 500;
// A shared link on screen before the coach decides whether to keep it.
let pendingImport = null;

function storage() {
  try {
    return window.localStorage || null;
  } catch (_) {
    return null;
  }
}

function currentSetup() {
  return library.setups.find(s => s.id === library.currentID) || library.setups[0] || null;
}

function currentSetupName() {
  const setup = currentSetup();
  return setup ? setup.name : 'My formation';
}

function setupPayload(setup) {
  try {
    return normalizePayload(JSON.parse(setup.json));
  } catch (_) {
    return null;
  }
}

// Artwork lives beside the link JSON, so links and formation undo stay compact.
function applySetup(setup) {
  state.images = normalizedSetupImages(setup.images);
  applyState(setupPayload(setup));
}

function isValidLibrary(setups) {
  return setups.length > 0 && new Set(setups.map(s => s && s.id)).size === setups.length && setups.every(s => s
    && typeof s.id === 'string' && typeof s.name === 'string' && typeof s.json === 'string' && setupPayload(s));
}

// Only an absent library is a first visit. Unreadable saved work is never replaced.
function readLibrary() {
  const store = storage();
  if (!store) return { library: null };
  let text;
  try {
    text = store.getItem(LIBRARY_KEY);
  } catch (_) {
    return { library: null };
  }
  if (text === null) return { library: null };
  try {
    const parsed = JSON.parse(text);
    const setups = Array.isArray(parsed.setups) ? parsed.setups : [];
    if (!isValidLibrary(setups)) return { unreadable: true, text };
    return { library: { setups, currentID: typeof parsed.currentID === 'string' ? parsed.currentID : setups[0].id } };
  } catch (_) {
    return { unreadable: true, text };
  }
}

function libraryText(contents, indent) {
  return JSON.stringify({ version: 1, currentID: contents.currentID, setups: contents.setups }, null, indent);
}

// Writes now, taking any scheduled edits with it.
function saveLibrary() {
  if (!persistenceEnabled || persistenceIssue === 'unreadableLibrary') return;
  if (pendingSave) clearTimeout(pendingSave);
  pendingSave = 0;
  try {
    const store = storage();
    if (!store) throw new Error('Storage unavailable');
    store.setItem(LIBRARY_KEY, libraryText(library));
    persistenceIssue = null;
  } catch (_) {
    persistenceIssue = 'saveFailed';
  }
}

// Later edits join the write already scheduled rather than pushing it back.
function scheduleSave() {
  if (pendingSave) return;
  pendingSave = setTimeout(() => {
    const issue = persistenceIssue;
    saveLibrary();
    if (issue !== persistenceIssue) notifyStateChange();
  }, SAVE_INTERVAL);
}

// Call before the page can go away: every edit is stored when this returns.
function finishSaving() {
  if (pendingSave) saveLibrary();
}

// Every change goes straight into the setup that is open.
function persist(immediately = false) {
  if (!persistenceEnabled || persistenceIssue === 'unreadableLibrary' || pendingImport) return;
  const setup = currentSetup();
  if (!setup) return;
  const json = payloadJSON(buildSharePayload());
  // Image setters replace the artwork value; player drags need not revalidate
  // or compare megabytes of unchanged photo data.
  const changed = setup.json !== json || setup.images !== state.images;
  if (changed) {
    setup.json = json;
    setup.images = state.images;
    setup.modified = new Date().toISOString();
  }
  if (!changed && !immediately && !persistenceIssue) return;
  if (coalescesSaves && !immediately) scheduleSave();
  else saveLibrary();
}

function bumpShare() {
  persist();
  notifyStateChange();
}

function retryPersistence() {
  if (persistenceIssue === 'unreadableLibrary') {
    const read = readLibrary();
    if (read.library) {
      library = read.library;
      persistenceIssue = null;
      persistenceEnabled = true;
      unreadableLibraryText = null;
      applySetup(currentSetup());
      forgetHistory();
    }
  } else {
    persist(true);
  }
  notifyStateChange();
}

// Every setup, including edits that couldn't be saved. During recovery, the
// original text exactly as it was stored.
function backupText() {
  if (persistenceIssue === 'unreadableLibrary' && unreadableLibraryText !== null) return unreadableLibraryText;
  return libraryText(library, 2);
}

// The iPhone and iPad app writes photos as bare base64 and dates as seconds since 2001.
function backupImage(value) {
  if (typeof value !== 'string' || value.startsWith('data:')) return value;
  const type = value.startsWith('/9j/') ? 'jpeg' : value.startsWith('iVBOR') ? 'png' : value.startsWith('UklGR') ? 'webp' : null;
  return type && `data:image/${type};base64,${value}`;
}

function backupImages(raw) {
  const each = images => Object.fromEntries(Object.entries(images || {}).map(([id, value]) => [id, backupImage(value)]));
  return normalizedSetupImages({ ...raw, players: each(raw?.players), playerSources: each(raw?.playerSources),
    teamLogo: backupImage(raw?.teamLogo) });
}

function backupDate(value) {
  const date = new Date(typeof value === 'number' ? (value + 978307200) * 1000 : value);
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

// Reads a backup from this app or the iPhone and iPad app. All or nothing: quietly
// leaving out a damaged setup would look like success.
function decodeBackup(text) {
  try {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed.setups) || !isValidLibrary(parsed.setups)) return null;
    const setups = parsed.setups.map(({ id, name, json, images, modified }) =>
      ({ id, name, json, images: backupImages(images), modified: backupDate(modified) }));
    const open = setups.find(s => s.id === parsed.currentID) || setups[0];
    return { setups, currentID: open.id };
  } catch (_) {
    return null;
  }
}

function setupContents(setup) {
  return payloadJSON(setupPayload(setup)) + JSON.stringify(normalizedSetupImages(setup.images));
}

// What restoring would add. Setups already here, unchanged, are left out so restoring
// twice is harmless. One that has changed since the backup comes back as a separate
// copy, and nothing here is replaced.
function setupsToRestore(backup) {
  const existing = library.setups.map(s => ({ id: s.id, name: s.name, contents: setupContents(s) }));
  const added = [];
  const taken = key => value => [...library.setups, ...added].some(s => s[key] === value);
  for (const saved of backup.setups) {
    const copyName = `${saved.name} (backup)`;
    const contents = setupContents(saved);
    if (existing.some(s => (s.id === saved.id || s.name === saved.name || s.name.startsWith(copyName))
      && s.contents === contents)) continue;
    const setup = { ...saved };
    if (taken('id')(setup.id)) setup.id = uid();
    if (taken('name')(setup.name)) {
      setup.name = copyName;
      for (let n = 2; taken('name')(setup.name); n++) setup.name = `${copyName} ${n}`;
    }
    added.push(setup);
  }
  return added;
}

// Adds a backup's setups beside the ones already here; the open setup stays open.
// Returns false, with everything as it was, when the browser can't store them.
function restoreBackup(backup) {
  if (persistenceIssue === 'unreadableLibrary') retryPersistence();
  if (persistenceIssue === 'unreadableLibrary') return replaceUnreadableLibrary(backup);
  persist();
  const added = setupsToRestore(backup);
  if (!added.length) return true;
  const before = library.setups;
  library.setups = [...before, ...added];
  saveLibrary();
  if (persistenceIssue) {
    library.setups = before;
    saveLibrary();
    notifyStateChange();
    return false;
  }
  // The open setup looks the same, so say that something happened.
  noteWithoutUndo(`Restored ${added.length} setup${added.length === 1 ? '' : 's'}`);
  notifyStateChange();
  return true;
}

// There is nothing to add to, so the backup becomes the library. The unreadable text
// is copied aside first, and stays where it was if either write fails.
function replaceUnreadableLibrary(backup) {
  const store = storage();
  const aside = `${LIBRARY_KEY}.unreadable-${uid()}`;
  try {
    store.setItem(aside, store.getItem(LIBRARY_KEY));
    store.setItem(LIBRARY_KEY, libraryText(backup));
  } catch (_) {
    try { store.removeItem(aside); } catch (_) { /* Nothing was set aside. */ }
    return false;
  }
  library = backup;
  persistenceIssue = null;
  persistenceEnabled = true;
  unreadableLibraryText = null;
  applySetup(currentSetup());
  forgetHistory();
  notifyStateChange();
  return true;
}

function uniqueSetupName(wanted, excludingID = null) {
  const base = String(wanted || '').trim() || 'Untitled';
  const others = library.setups.filter(s => s.id !== excludingID);
  if (!others.some(s => s.name === base)) return base;
  let n = 2;
  while (others.some(s => s.name === `${base} ${n}`)) n++;
  return `${base} ${n}`;
}

function addSetup(name, json, images) {
  const setup = { id: uid(), name: uniqueSetupName(name), json, images: normalizedSetupImages(images), modified: new Date().toISOString() };
  library.setups.push(setup);
  library.currentID = setup.id;
  return setup;
}

function startApp() {
  const read = readLibrary();
  if (read.unreadable) {
    persistenceIssue = 'unreadableLibrary';
    unreadableLibraryText = read.text;
    state.rotations = buildRotations();
    return;
  }
  persistenceEnabled = true;
  if (read.library) {
    library = read.library;
    applySetup(currentSetup());
  } else {
    state.rotations = buildRotations();
    addSetup('My formation', payloadJSON(buildSharePayload()));
    saveLibrary();
  }
}

function switchToSetup(id) {
  const target = library.setups.find(s => s.id === id);
  if (!target || target.id === (currentSetup() || {}).id) return;
  persist();
  library.currentID = id;
  saveLibrary();
  applySetup(target);
  forgetHistory();
  bumpShare();
}

function freshPayload(system, style) {
  return {
    v: SHARE_VERSION,
    system,
    passerCount: 3,
    passers: ['L', 'O1', 'O2'],
    labels: {},
    display: { hints: true, backrowMAsL: true, spotNumbers: false },
    positions: [0, 1, 2, 3, 4, 5].map(index => {
      const rotation = SR.buildRotation(system, index, new Set(['L', 'O1', 'O2']), { setupStyle: style });
      return POSITION_ZONES.map(zone => [rotation.positions[zone].x, rotation.positions[zone].y]);
    }),
    setupStyle: style
  };
}

function newSetup(name, system, style) {
  persist();
  const fresh = freshPayload(system, style);
  addSetup(String(name || '').trim() || 'New formation', payloadJSON(fresh));
  saveLibrary();
  state.images = normalizedSetupImages();
  applyState(fresh);
  forgetHistory();
  bumpShare();
}

// The copy opens straight away, so the next edit lands on it and the original is safe.
function duplicateCurrentSetup() {
  persist();
  const current = currentSetup();
  if (!current) return;
  addSetup(`${current.name} copy`, current.json, state.images);
  saveLibrary();
  forgetHistory();
  bumpShare();
}

function renameCurrentSetup(name) {
  const current = currentSetup();
  if (!current || !String(name || '').trim()) return;
  const resolved = uniqueSetupName(name, current.id);
  if (resolved === current.name) return;
  current.name = resolved;
  current.modified = new Date().toISOString();
  saveLibrary();
  notifyStateChange();
}

// Deleting never leaves the library empty.
function deleteCurrentSetup() {
  const current = currentSetup();
  if (!current || library.setups.length < 2) return;
  const index = library.setups.indexOf(current);
  library.setups.splice(index, 1);
  library.currentID = library.setups[Math.min(index, library.setups.length - 1)].id;
  saveLibrary();
  applySetup(currentSetup());
  forgetHistory();
  bumpShare();
}

// ---- Incoming links ----

function importName(payload) {
  const names = PLAYER_IDS.map(id => String(payload.labels[id] || '').trim()).filter(Boolean);
  if (!names.length) return 'Shared formation';
  return names.length > 1 ? `${names[0]} + ${names.length - 1} more` : names[0];
}

// Someone else's formation arrives as something to look at. It never lands on
// top of the setup in progress; saving it is the only way in.
function stageImport(payload) {
  if (persistenceIssue === 'unreadableLibrary') return false;
  persist();
  pendingImport = { payload, suggestedName: importName(payload) };
  state.images = normalizedSetupImages();
  applyState(payload);
  forgetHistory();
  notifyStateChange();
  return true;
}

function saveImportAsNewSetup(name) {
  if (!pendingImport) return;
  const { payload, suggestedName } = pendingImport;
  pendingImport = null;
  addSetup(String(name || '').trim() || suggestedName, payloadJSON(payload));
  saveLibrary();
  state.images = normalizedSetupImages();
  applyState(payload);
  forgetHistory();
  bumpShare();
}

function discardImport() {
  if (!pendingImport) return;
  pendingImport = null;
  const setup = currentSetup();
  if (setup) applySetup(setup);
  forgetHistory();
  notifyStateChange();
}

// The page itself lives in ui.js, which loads after this file.
function init() {
  initPage();
}

document.addEventListener('DOMContentLoaded', init);
