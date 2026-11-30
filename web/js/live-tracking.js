(async function () {
  'use strict';
  const status = document.getElementById('trackingStatus');
  const list = document.getElementById('guardList'), search = document.getElementById('guardSearch');
  const refreshButton = document.getElementById('refreshTracking');
  const entries = new Map();
  const siteEntries = new Map();
  const guardHistoryMap = new Map();
  const HISTORY_STORAGE_KEY = 'sams_guard_location_history_v1';
  let historyLayer = null, activeHistoryGuardId = null;
  try {
    const rawHist = localStorage.getItem(HISTORY_STORAGE_KEY);
    if (rawHist) {
      const parsedHist = JSON.parse(rawHist);
      if (parsedHist && typeof parsedHist === 'object') {
        Object.entries(parsedHist).forEach(([k, v]) => { if (Array.isArray(v)) guardHistoryMap.set(k, v.slice(0, 100)); });
      }
    }
  } catch (_) { }
  const serverClock = window.LiveTrackingModel.createServerClock();
  const reconcileMs = 30000, realtimeBatchMs = 1000, retryMs = 500, requestTimeoutMs = 10000;
  const AVATAR_PALETTE = ['#b91c1c', '#9f1239', '#0f766e', '#1d4ed8', '#6d28d9', '#b45309', '#15803d', '#334155'];
  const RING_HEX = { green: '#16a34a', amber: '#f59e0b', gray: '#6b7280' };
  let rows = [], siteLocations = [], assignedGuards = [], siteSchedules = [], selectedSiteKey = null, map, layer, siteLayer, channel, timer, ageTimer, refreshTimer, client, authSubscription, stopped = false, loading = false, refreshAgain = false, connected = false, hasFit = false;
  let requestController, retryTimer, retryResolve, requestGeneration = 0;
  let interrupted = false, lastAuthorizedAt = 0, accessExpiryTimer;
  const empty = document.createElement('p'); empty.className = 'tracking-empty';
  empty.textContent = 'No matching guards are currently on duty.';

  function formatShiftWindow(startIso, endIso) {
    if (!startIso || !endIso) return '';
    try {
      const s = new Date(startIso);
      const e = new Date(endIso);
      if (isNaN(s.getTime()) || isNaN(e.getTime())) return '';
      const fmt = (d) => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', hour12: true });
      return `${fmt(s)} – ${fmt(e)}`;
    } catch (_) {
      return '';
    }
  }

  function setText(element, value) { if (element.textContent !== value) element.textContent = value; }

  function avatarColor(seed) {
    const text = String(seed || '').trim().toLowerCase();
    if (!text) return AVATAR_PALETTE[0];
    let hash = 0;
    for (let i = 0; i < text.length; i++)hash = ((hash * 31) + text.charCodeAt(i)) & 0x7fffffff;
    return AVATAR_PALETTE[hash % AVATAR_PALETTE.length];
  }

  function guardInitials(row) {
    const first = String(row?.first_name || '').trim();
    const last = String(row?.last_name || '').trim();
    if (first || last) {
      const a = first ? first[0] : '';
      const b = last ? last[0] : (first.length > 1 ? first[1] : '');
      const pair = (a + b).replace(/[^A-Za-z0-9]/g, '').toUpperCase();
      if (pair) return pair;
    }
    const words = String(row?.guard_name || '').trim().split(/\s+/)
      .map(w => w.replace(/[^A-Za-z0-9]/g, '')).filter(Boolean);
    if (words.length >= 2) return (words[0][0] + words[words.length - 1][0]).toUpperCase();
    if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
    return 'SG';
  }

  function safePhotoUrl(raw) {
    const value = String(raw || '').trim();
    if (!value) return '';
    if (/^data:image\/(?:jpeg|jpg|png);base64,[A-Za-z0-9+/=]+$/i.test(value)) return value;
    try {
      const parsed = new URL(value, window.location.href);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.href;
    } catch (_) { }
    return '';
  }

  function createAvatarDom(extraClass = '') {
    const root = document.createElement('span');
    root.className = 'tracking-avatar' + (extraClass ? ' ' + extraClass : '') + ' ring-green';
    const initials = document.createElement('span');
    initials.className = 'tracking-avatar-initials';
    const img = document.createElement('img');
    img.className = 'tracking-avatar-img';
    img.alt = '';
    img.hidden = true;
    img.addEventListener('error', () => { img.hidden = true; });
    img.addEventListener('load', () => { if (img.getAttribute('src')) img.hidden = false; });
    root.append(initials, img);
    return { root, initials, img, extraClass, photoUrl: '' };
  }

  function syncAvatarDom(avatarObj, row, ring) {
    if (!avatarObj) return;
    const nextClass = 'tracking-avatar' + (avatarObj.extraClass ? ' ' + avatarObj.extraClass : '') + ' ring-' + ring;
    if (avatarObj.root.className !== nextClass) avatarObj.root.className = nextClass;
    avatarObj.root.dataset.ring = ring;
    const bg = avatarColor(row.user_id || row.guard_name);
    if (avatarObj.bg !== bg) { avatarObj.bg = bg; avatarObj.root.style.backgroundColor = bg; }
    setText(avatarObj.initials, guardInitials(row));
    const url = safePhotoUrl(row.profile_photo_url || row.profilePhotoUrl);
    if (avatarObj.photoUrl !== url) {
      avatarObj.photoUrl = url;
      if (url) {
        avatarObj.img.src = url;
        avatarObj.img.hidden = false;
      } else {
        avatarObj.img.removeAttribute('src');
        avatarObj.img.hidden = true;
      }
    }
  }

  function parseGuardLocation(row) {
    let client = (row.client_name || '').trim();
    let address = (row.location_address || '').trim();
    const rawLabel = (row.location_label || '').trim();

    if (!client && rawLabel) {
      if (rawLabel.includes(' · ')) {
        const idx = rawLabel.indexOf(' · ');
        client = rawLabel.slice(0, idx).trim();
        address = address || rawLabel.slice(idx + 3).trim();
      } else {
        client = rawLabel;
        address = address || rawLabel;
      }
    }
    return {
      client: client || rawLabel || '—',
      location: address || rawLabel || '—'
    };
  }

  function createInfoRow(labelText, extraClass = '') {
    const row = document.createElement('div');
    row.className = 'tracking-info-item' + (extraClass ? ' ' + extraClass : '');
    const label = document.createElement('span');
    label.className = 'tracking-info-label';
    label.textContent = labelText.endsWith(' ') ? labelText : (labelText + ' ');
    const val = document.createElement('span');
    val.className = 'tracking-info-val';
    row.append(label, val);
    return { row, label, val };
  }

  function removeObsoleteUi() {
    const chips = document.getElementById('trackingSiteChips');
    if (chips) chips.remove();
    const panel = document.getElementById('locationGuardsPanel');
    if (panel) panel.remove();
    const dir = document.getElementById('trackingCompanyDirectory');
    if (dir) dir.remove();
    if (siteLayer && typeof siteLayer.clearLayers === 'function') {
      siteLayer.clearLayers();
    }
    siteEntries.clear();
  }

  function haversineMeters(lat1, lng1, lat2, lng2) {
    const toRad = d => (d * Math.PI) / 180;
    const R = 6371000;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  const NOMINATIM_REVERSE_URL = 'https://nominatim.openstreetmap.org/reverse';
  const reverseGeocodeCache = new Map();
  const reverseGeocodeInFlight = new Map();
  let reverseGeocodeQueue = Promise.resolve();
  let nextReverseGeocodeAt = 0;

  function formatReverseGeocodeAddress(data) {
    if (!data || typeof data !== 'object') return null;
    const address = data.address && typeof data.address === 'object' ? data.address : {};
    const house = String(address.house_number || '').trim();
    const road = String(
      address.road || address.pedestrian || address.footway || address.residential ||
      address.street || address.avenue || address.highway || address.path || address.track || ''
    ).trim();
    const street = [house, road].filter(Boolean).join(' ').trim();
    const place = String(data.name || address.amenity || address.building || address.shop || address.office || '').trim();
    const neighbourhood = String(address.neighbourhood || '').trim();
    const barangay = String(
      address.quarter || address.suburb || address.village ||
      address.hamlet || address.city_district || ''
    ).trim();
    const city = String(
      address.city || address.town || address.municipality ||
      address.county || address.state_district || ''
    ).trim();
    const province = String(address.province || address.state || '').trim();

    const parts = [];
    const seen = new Set();
    for (const part of [place, street, neighbourhood, barangay, city, province]) {
      if (!part) continue;
      const norm = part.toLowerCase();
      if (seen.has(norm)) continue;
      seen.add(norm);
      parts.push(part);
    }

    if (parts.length < 3 && typeof data.display_name === 'string' && data.display_name.trim()) {
      const displayParts = data.display_name
        .split(',')
        .map(s => s.trim())
        .filter(s => s && !/^philippines$/i.test(s) && !/^\d{4}$/.test(s));
      if (displayParts.length > parts.length) {
        return displayParts.join(', ');
      }
    }

    return parts.length ? parts.join(', ') : null;
  }

  async function reverseGeocodeCoords(lat, lng) {
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    const key = `${lat.toFixed(5)},${lng.toFixed(5)}`;
    if (reverseGeocodeCache.has(key)) return reverseGeocodeCache.get(key);
    if (reverseGeocodeInFlight.has(key)) return reverseGeocodeInFlight.get(key);

    const req = (async () => {
      const task = reverseGeocodeQueue.then(async () => {
        if (typeof navigator !== 'undefined' && !navigator.webdriver) {
          const waitMs = nextReverseGeocodeAt - Date.now();
          if (waitMs > 0) {
            await new Promise(resolve => setTimeout(resolve, waitMs));
          }
          nextReverseGeocodeAt = Date.now() + 1050;
        }
        try {
          const url = `${NOMINATIM_REVERSE_URL}?format=jsonv2&lat=${encodeURIComponent(lat.toFixed(6))}&lon=${encodeURIComponent(lng.toFixed(6))}&addressdetails=1&zoom=18&accept-language=en,fil`;
          const res = await fetch(url, { headers: { Accept: 'application/json' } });
          if (!res.ok) return null;
          const data = await res.json();
          const formatted = formatReverseGeocodeAddress(data);
          reverseGeocodeCache.set(key, formatted);
          return formatted;
        } catch (_) {
          return null;
        }
      });
      reverseGeocodeQueue = task.catch(() => null);
      try {
        return await task;
      } finally {
        reverseGeocodeInFlight.delete(key);
      }
    })();

    reverseGeocodeInFlight.set(key, req);
    return req;
  }

  function recordGuardHistoryPoint(row) {
    if (!row || !row.user_id || row.state === 'waiting') return;
    const lat = Number(row.latitude), lng = Number(row.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
    const uid = String(row.user_id);
    const capturedAt = row.captured_at || new Date().toISOString();
    const listPts = guardHistoryMap.get(uid) || [];
    if (listPts.length) {
      const latest = listPts[0];
      if (latest.captured_at === capturedAt) return;
      const dist = haversineMeters(latest.latitude, latest.longitude, lat, lng);
      const timeDiff = Math.abs(Date.parse(capturedAt) - Date.parse(latest.captured_at || 0));
      if (dist < 2 && timeDiff < 15000) return;
    }
    listPts.unshift({
      user_id: uid,
      guard_name: row.guard_name || 'Guard',
      location_label: row.location_label || '',
      latitude: lat,
      longitude: lng,
      accuracy_meters: Number(row.accuracy_meters) || 25,
      captured_at: capturedAt
    });
    if (listPts.length > 100) listPts.length = 100;
    guardHistoryMap.set(uid, listPts);
    try {
      const serial = {};
      for (const [k, v] of guardHistoryMap.entries()) serial[k] = v.slice(0, 50);
      localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(serial));
    } catch (_) { }
  }

  async function openGuardLocationHistory(userId, fallbackGuard) {
    const uid = String(userId || '');
    if (!uid) return;
    activeHistoryGuardId = uid;
    const mapWrap = document.getElementById('trackingMap')?.parentElement;
    if (!mapWrap) return;
    let histPanel = document.getElementById('guardHistoryPanel');
    if (!histPanel) {
      histPanel = document.createElement('section');
      histPanel.id = 'guardHistoryPanel';
      histPanel.className = 'tracking-location-panel tracking-history-panel';
      histPanel.setAttribute('aria-label', 'Guard location history');
      mapWrap.appendChild(histPanel);
    }
    histPanel.hidden = false;
    histPanel.innerHTML = `
      <div class="tracking-location-panel-head">
        <div>
          <h3 class="tracking-location-panel-title">Loading Guard History Location…</h3>
          <p class="tracking-location-panel-sub">Retrieving daily time in / time out records...</p>
        </div>
        <button type="button" class="tracking-location-panel-close" id="closeHistLoadingBtn">Close History</button>
      </div>`;
    const closeLoadingBtn = document.getElementById('closeHistLoadingBtn');
    if (closeLoadingBtn) {
      closeLoadingBtn.onclick = () => {
        activeHistoryGuardId = null;
        histPanel.hidden = true;
        if (historyLayer && typeof historyLayer.clearLayers === 'function') historyLayer.clearLayers();
      };
    }

    function validCoordPair(obj) {
      if (!obj || obj.latitude == null || obj.longitude == null || obj.latitude === '' || obj.longitude === '') return null;
      const lat = Number(obj.latitude);
      const lng = Number(obj.longitude);
      return Number.isFinite(lat) && Number.isFinite(lng) ? [lat, lng] : null;
    }

    function resolveAssignedPost(punch, locationId) {
      if (punch?.assigned_post && Number.isFinite(Number(punch.assigned_post.lat)) && Number.isFinite(Number(punch.assigned_post.lng))) {
        return {
          lat: Number(punch.assigned_post.lat),
          lng: Number(punch.assigned_post.lng),
          radius: Number(punch.assigned_post.radius) || 100,
          label: punch.assigned_post.label || ''
        };
      }
      if (!Array.isArray(siteLocations) || !siteLocations.length) return null;

      const guardProfile = assignedGuards.find(g => g && String(g.id) === uid);
      const effectiveLocId = locationId || punch?.location_id || fallbackGuard?.assigned_location_id || guardProfile?.assigned_location_id || null;
      const punchLabel = String(punch?.location_label || fallbackGuard?.location_label || '').trim().toLowerCase();
      const punchSiteName = punchLabel.split(' · ')[0].trim();

      let matchedSite = null;
      if (effectiveLocId) {
        matchedSite = siteLocations.find(s => s && String(s.id || '') === String(effectiveLocId));
      }
      if (!matchedSite && punchSiteName) {
        matchedSite = siteLocations.find(s => {
          if (!s) return false;
          const siteLabel = String(s.label || s.name || '').trim().toLowerCase();
          const siteName = siteLabel.split(' · ')[0].trim();
          return siteLabel === punchLabel || (siteName && siteName === punchSiteName);
        });
      }
      if (!matchedSite && Array.isArray(siteSchedules) && siteSchedules.length) {
        const sched = siteSchedules.find(sc => sc && String(sc.user_id || '') === uid);
        if (sched) {
          if (sched.location_id) {
            matchedSite = siteLocations.find(s => s && String(s.id || '') === String(sched.location_id));
          }
          if (!matchedSite && sched.location_label) {
            const schedLabel = String(sched.location_label).trim().toLowerCase();
            const schedSiteName = schedLabel.split(' · ')[0].trim();
            matchedSite = siteLocations.find(s => {
              if (!s) return false;
              const siteLabel = String(s.label || s.name || '').trim().toLowerCase();
              const siteName = siteLabel.split(' · ')[0].trim();
              return siteLabel === schedLabel || (siteName && siteName === schedSiteName);
            });
          }
        }
      }
      if (!matchedSite) return null;

      const sLat = Number(matchedSite.latitude ?? matchedSite.lat);
      const sLng = Number(matchedSite.longitude ?? matchedSite.lng);
      if (!Number.isFinite(sLat) || !Number.isFinite(sLng)) return null;
      return {
        lat: sLat,
        lng: sLng,
        radius: Number(matchedSite.radius ?? matchedSite.radius_meters) || 100,
        label: matchedSite.label || matchedSite.name || ''
      };
    }

    function resolveExactSiteLocation(punch, locationId) {
      if (!punch) return punch;
      const rawCoords = validCoordPair(punch);
      const assignedPost = resolveAssignedPost(punch, locationId);
      const isVerified = punch.within_geofence !== false;

      if (rawCoords) {
        return {
          ...punch,
          location_label: punch.location_label || assignedPost?.label || 'Assigned Post',
          assigned_post: assignedPost
        };
      }

      if (isVerified && assignedPost) {
        return {
          ...punch,
          latitude: assignedPost.lat,
          longitude: assignedPost.lng,
          location_label: assignedPost.label || punch.location_label,
          assigned_post: assignedPost
        };
      }

      return assignedPost ? { ...punch, assigned_post: assignedPost } : punch;
    }

    let dbPoints = [];
    let sessionRows = [];
    let punchRows = [];
    if (client && /^[0-9a-f-]{32,36}$/i.test(uid)) {
      await Promise.all([
        (async () => {
          if (typeof client.from !== 'function') return;
          try {
            const { data } = await client.from('attendance_sessions')
              .select('id, user_id, location_id, location_label, duty_date, clock_in_at, clock_in_latitude, clock_in_longitude, clock_in_location_status, clock_out_at, clock_out_latitude, clock_out_longitude, clock_out_location_status, status, force_attendance_requested, force_attendance_status')
              .eq('user_id', uid)
              .order('clock_in_at', { ascending: false })
              .limit(100);
            if (Array.isArray(data) && data.length) sessionRows = data;
          } catch (_) { }
        })(),
        (async () => {
          if (typeof client.rpc !== 'function') return;
          try {
            const res = await client.rpc('get_guard_location_history', { p_user_id: uid, p_limit: 100 });
            if (Array.isArray(res?.data)) dbPoints = res.data;
          } catch (_) { }
        })(),
        (async () => {
          if (typeof client.from !== 'function') return;
          try {
            const { data } = await client.from('attendance_punches')
              .select('*')
              .eq('user_id', uid)
              .order('punched_at', { ascending: false })
              .limit(100);
            if (Array.isArray(data) && data.length) punchRows = data;
          } catch (_) { }
        })()
      ]);
    }

    // Guard changed or panel closed while waiting for network
    if (activeHistoryGuardId !== uid) return;

    const localPoints = guardHistoryMap.get(uid) || [];
    const mergedMap = new Map();
    [...dbPoints, ...localPoints].forEach(pt => {
      const coords = validCoordPair(pt);
      if (!coords) return;
      const [lat, lng] = coords;
      const key = `${pt.captured_at || ''}_${lat.toFixed(5)}_${lng.toFixed(5)}`;
      if (!mergedMap.has(key)) {
        mergedMap.set(key, {
          latitude: lat,
          longitude: lng,
          accuracy_meters: Number(pt.accuracy_meters) || 25,
          captured_at: pt.captured_at || new Date().toISOString(),
          location_label: pt.location_label || fallbackGuard?.location_label || 'Assigned Post'
        });
      }
    });
    const points = [...mergedMap.values()].sort((a, b) => Date.parse(b.captured_at) - Date.parse(a.captured_at));

    // Group authoritative attendance sessions (or legacy punches / live GPS fallback) by Date (YYYY-MM-DD)
    const todayDateStr = new Date().toLocaleDateString('en-CA');
    const dateGroupsMap = new Map();

    function getGroup(dateKey) {
      if (!dateGroupsMap.has(dateKey)) {
        dateGroupsMap.set(dateKey, { dateKey, sessions: [], punches: [], points: [] });
      }
      return dateGroupsMap.get(dateKey);
    }

    if (sessionRows.length > 0) {
      sessionRows.forEach(s => {
        let dateKey = s.duty_date ? String(s.duty_date).slice(0, 10) : '';
        if (!dateKey && s.clock_in_at) {
          const d = new Date(s.clock_in_at);
          if (!Number.isNaN(d.getTime())) dateKey = d.toLocaleDateString('en-CA');
        }
        if (!dateKey) dateKey = 'Unknown Date';
        getGroup(dateKey).sessions.push(s);
      });
    } else if (punchRows.length > 0) {
      punchRows.forEach(p => {
        let dateKey = p.punch_date;
        if (!dateKey && p.punched_at) {
          const d = new Date(p.punched_at);
          if (!Number.isNaN(d.getTime())) {
            dateKey = d.toLocaleDateString('en-CA');
          }
        }
        if (!dateKey) dateKey = 'Unknown Date';
        getGroup(dateKey).punches.push(p);
      });
    } else if (points.length > 0) {
      points.forEach(pt => {
        const d = new Date(pt.captured_at);
        const dateKey = !Number.isNaN(d.getTime()) ? d.toLocaleDateString('en-CA') : 'Unknown Date';
        getGroup(dateKey).points.push(pt);
      });
    }

    // Sort dates descending (latest date first)
    const sortedDateKeys = [...dateGroupsMap.keys()].sort((a, b) => {
      if (a === 'Unknown Date') return 1;
      if (b === 'Unknown Date') return -1;
      return b.localeCompare(a);
    });

    const dailyCards = [];
    const markerMap = new Map();
    let markerIdCounter = 0;

    if (map && window.L) {
      if (!historyLayer && typeof L.layerGroup === 'function') historyLayer = L.layerGroup().addTo(map);
      if (historyLayer && typeof historyLayer.clearLayers === 'function') historyLayer.clearLayers();
    }

    sortedDateKeys.forEach(dateKey => {
      const grp = dateGroupsMap.get(dateKey);
      const isToday = dateKey === todayDateStr;
      const sessions = [];

      if (grp.sessions.length > 0) {
        const daySessions = [...grp.sessions].sort((a, b) => Date.parse(a.clock_in_at) - Date.parse(b.clock_in_at));
        daySessions.forEach(s => {
          const inCoords = validCoordPair({ latitude: s.clock_in_latitude, longitude: s.clock_in_longitude });
          const hasOut = Boolean(s.clock_out_at);
          const outCoords = validCoordPair({ latitude: s.clock_out_latitude, longitude: s.clock_out_longitude });

          const inPunch = s.clock_in_at ? resolveExactSiteLocation({
            punched_at: s.clock_in_at,
            punch_type: s.force_attendance_requested ? 'Force Clock-In' : 'Clock-In',
            latitude: inCoords ? inCoords[0] : null,
            longitude: inCoords ? inCoords[1] : null,
            location_label: s.location_label || fallbackGuard?.location_label || 'Assigned Post',
            within_geofence: s.clock_in_location_status ? s.clock_in_location_status === 'verified' : !s.force_attendance_requested
          }, s.location_id) : null;

          const outPunch = hasOut ? resolveExactSiteLocation({
            punched_at: s.clock_out_at,
            punch_type: 'Clock-Out',
            latitude: outCoords ? outCoords[0] : null,
            longitude: outCoords ? outCoords[1] : null,
            location_label: s.location_label || fallbackGuard?.location_label || 'Assigned Post',
            within_geofence: s.clock_out_location_status ? s.clock_out_location_status === 'verified' : false
          }, s.location_id) : null;

          let durationLabel = '';
          if (s.clock_in_at && s.clock_out_at) {
            const tIn = Date.parse(s.clock_in_at);
            const tOut = Date.parse(s.clock_out_at);
            if (!Number.isNaN(tIn) && !Number.isNaN(tOut) && tOut >= tIn) {
              const diffMin = Math.round((tOut - tIn) / (1000 * 60));
              const hrs = Math.floor(diffMin / 60);
              const mins = diffMin % 60;
              durationLabel = `${hrs}h ${mins}m`;
            }
          }

          let status = 'completed';
          let statusLabel = 'Completed Shift';
          if (!hasOut || s.status === 'open') {
            if (isToday) {
              status = 'active';
              statusLabel = 'Active Shift (On Duty)';
            } else {
              status = 'missing';
              statusLabel = 'No Clock-Out Recorded';
            }
          }

          sessions.push({
            inPunch,
            outPunch,
            durationLabel,
            status,
            statusLabel
          });
        });
      } else if (grp.punches.length > 0) {
        const dayPunches = [...grp.punches].sort((a, b) => Date.parse(a.punched_at) - Date.parse(b.punched_at));
        const inPunches = dayPunches.filter(p => /in/i.test(p.punch_type || ''));
        const outPunches = dayPunches.filter(p => /out/i.test(p.punch_type || ''));
        const sessionCount = Math.max(inPunches.length, outPunches.length, 1);

        for (let i = 0; i < sessionCount; i++) {
          const inP = inPunches[i] || null;
          const outP = outPunches[i] || null;
          if (!inP && !outP) continue;

          let durationLabel = '';
          if (inP?.punched_at && outP?.punched_at) {
            const tIn = Date.parse(inP.punched_at);
            const tOut = Date.parse(outP.punched_at);
            if (!Number.isNaN(tIn) && !Number.isNaN(tOut) && tOut >= tIn) {
              const diffMin = Math.round((tOut - tIn) / (1000 * 60));
              const hrs = Math.floor(diffMin / 60);
              const mins = diffMin % 60;
              durationLabel = `${hrs}h ${mins}m`;
            }
          }

          let status = 'completed';
          let statusLabel = 'Completed Shift';
          if (inP && !outP) {
            if (isToday) {
              status = 'active';
              statusLabel = 'Active Shift (On Duty)';
            } else {
              status = 'missing';
              statusLabel = 'No Clock-Out Recorded';
            }
          } else if (!inP && outP) {
            status = 'missing';
            statusLabel = 'No Clock-In Recorded';
          }

          sessions.push({
            inPunch: inP ? resolveExactSiteLocation(inP, inP.location_id) : null,
            outPunch: outP ? resolveExactSiteLocation(outP, outP.location_id) : null,
            durationLabel,
            status,
            statusLabel
          });
        }
      } else if (grp.points.length > 0) {
        const dayPoints = [...grp.points].sort((a, b) => Date.parse(a.captured_at) - Date.parse(b.captured_at));
        const startPt = dayPoints[0];
        const endPt = dayPoints.length > 1 ? dayPoints[dayPoints.length - 1] : null;

        let durationLabel = '';
        if (startPt && endPt) {
          const diffMin = Math.round((Date.parse(endPt.captured_at) - Date.parse(startPt.captured_at)) / (1000 * 60));
          if (diffMin > 0) {
            const hrs = Math.floor(diffMin / 60);
            const mins = diffMin % 60;
            durationLabel = `${hrs}h ${mins}m`;
          }
        }

        sessions.push({
          inPunch: resolveExactSiteLocation({
            punched_at: startPt.captured_at,
            punch_type: '',
            latitude: startPt.latitude,
            longitude: startPt.longitude,
            location_label: startPt.location_label,
            within_geofence: null
          }),
          outPunch: endPt ? resolveExactSiteLocation({
            punched_at: endPt.captured_at,
            punch_type: '',
            latitude: endPt.latitude,
            longitude: endPt.longitude,
            location_label: endPt.location_label,
            within_geofence: null
          }) : null,
          durationLabel,
          status: isToday ? 'active' : 'missing',
          statusLabel: isToday ? 'Active Shift (Live GPS Trail)' : 'Live GPS Trail (No Clock-Out Record)'
        });
      }

      if (sessions.length > 0) {
        dailyCards.push({
          dateKey,
          isToday,
          sessions
        });
      }
    });

    function formatDateTitle(dateStr) {
      if (!dateStr || dateStr === 'Unknown Date') return 'Unspecified Date';
      const parts = dateStr.split('-').map(Number);
      if (parts.length === 3 && parts.every(n => !Number.isNaN(n))) {
        const d = new Date(parts[0], parts[1] - 1, parts[2]);
        const weekday = d.toLocaleDateString('en-PH', { weekday: 'short' });
        const monthDay = d.toLocaleDateString('en-PH', { month: 'short', day: 'numeric', year: 'numeric' });
        const isToday = dateStr === todayDateStr;
        return isToday ? `Today · ${weekday}, ${monthDay}` : `${weekday}, ${monthDay}`;
      }
      return dateStr;
    }

    function formatTime(isoStr) {
      if (!isoStr) return '--:--';
      const d = new Date(isoStr);
      if (Number.isNaN(d.getTime())) return String(isoStr);
      return d.toLocaleTimeString('en-PH', { hour: 'numeric', minute: '2-digit', second: '2-digit' });
    }

    function geofenceMeta(punch) {
      if (punch.within_geofence === null) {
        return { text: '', cls: '', badge: '' };
      }
      if (punch.within_geofence !== false) {
        return { text: 'Verified Geofence', cls: 'geo-valid', badge: '✅ Verified Geofence' };
      }
      return { text: 'Outside Geofence', cls: 'geo-outside', badge: '⚠️ Outside Geofence' };
    }

    // Clear any legacy history dots from the map (checkpoints are viewed via pan/zoom)
    if (historyLayer && typeof historyLayer.clearLayers === 'function') {
      historyLayer.clearLayers();
    }

    // Fit map bounds to the most recent day's coordinates if available
    if (map && window.L && dailyCards.length > 0) {
      const latestDayCoords = [];
      dailyCards[0].sessions.forEach(sess => {
        const inCoords = validCoordPair(sess.inPunch);
        const outCoords = validCoordPair(sess.outPunch);
        if (inCoords) latestDayCoords.push(inCoords);
        if (outCoords) latestDayCoords.push(outCoords);
      });

      if (latestDayCoords.length >= 2 && typeof L.latLngBounds === 'function' && typeof map.fitBounds === 'function') {
        map.fitBounds(L.latLngBounds(latestDayCoords), { maxZoom: 18, padding: [50, 50] });
      } else if (latestDayCoords.length === 1 && typeof map.setView === 'function') {
        map.setView(latestDayCoords[0], 18);
      }
    }

    const guardName = fallbackGuard?.guard_name || entries.get(uid)?.row?.guard_name || 'Guard';
    histPanel.replaceChildren();

    // Panel Header
    const head = document.createElement('div');
    head.className = 'tracking-location-panel-head';
    const titleWrap = document.createElement('div');
    const title = document.createElement('h3');
    title.className = 'tracking-location-panel-title';
    title.textContent = `${guardName} — Guard History Location`;
    const sub = document.createElement('p');
    sub.className = 'tracking-location-panel-sub';
    sub.textContent = dailyCards.length
      ? `Shift Verification: Daily Time In & Time Out Checkpoints (${dailyCards.length} ${dailyCards.length === 1 ? 'day' : 'days'} recorded)`
      : 'No recorded attendance checkpoints for this guard yet';
    titleWrap.append(title, sub);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'tracking-location-panel-close';
    closeBtn.textContent = 'Close History';
    closeBtn.onclick = () => {
      activeHistoryGuardId = null;
      histPanel.hidden = true;
      if (historyLayer && typeof historyLayer.clearLayers === 'function') historyLayer.clearLayers();
    };
    head.append(titleWrap, closeBtn);
    histPanel.appendChild(head);

    if (!dailyCards.length) {
      const emptyEl = document.createElement('p');
      emptyEl.className = 'tracking-location-empty';
      emptyEl.textContent = 'No attendance clock-in or clock-out locations recorded for this guard yet.';
      histPanel.appendChild(emptyEl);
      return;
    }

    // Filter Bar: All Dates, Last 7 Days, Last 30 Days
    const filterBar = document.createElement('div');
    filterBar.className = 'tracking-history-filter-bar';
    filterBar.innerHTML = `
      <span style="font-size:12px; font-weight:700; color:var(--ax-muted, #64748b); margin-right:4px;">Filter:</span>
      <button type="button" class="tracking-history-filter-pill is-active" data-filter="all">All Dates (${dailyCards.length})</button>
      <button type="button" class="tracking-history-filter-pill" data-filter="7">Last 7 Days</button>
      <button type="button" class="tracking-history-filter-pill" data-filter="30">Last 30 Days</button>
    `;
    histPanel.appendChild(filterBar);

    const listWrap = document.createElement('div');
    listWrap.className = 'tracking-history-list';

    // Render Daily Cards
    dailyCards.forEach(day => {
      const dateTitle = formatDateTitle(day.dateKey);
      const dayCard = document.createElement('div');
      dayCard.className = 'tracking-history-date-card';
      dayCard.setAttribute('data-date', day.dateKey);

      // Collect coordinates for this day
      const dayCoords = [];
      day.sessions.forEach(s => {
        const inCoords = validCoordPair(s.inPunch);
        const outCoords = validCoordPair(s.outPunch);
        if (inCoords) dayCoords.push(inCoords);
        if (outCoords) dayCoords.push(outCoords);
      });

      // Daily Card Header
      const primarySession = day.sessions[0];
      const dateHead = document.createElement('div');
      dateHead.className = 'tracking-history-date-head';

      const leftWrap = document.createElement('div');
      leftWrap.className = 'tracking-history-date-left';

      const dateLabelEl = document.createElement('span');
      dateLabelEl.className = 'tracking-history-date-title';
      dateLabelEl.textContent = `📅 ${dateTitle}`;
      leftWrap.appendChild(dateLabelEl);

      const statusBadge = document.createElement('span');
      statusBadge.className = `tracking-history-badge badge-${primarySession.status}`;
      statusBadge.textContent = primarySession.statusLabel;
      leftWrap.appendChild(statusBadge);

      if (primarySession.durationLabel) {
        const durBadge = document.createElement('span');
        durBadge.className = 'tracking-history-badge badge-duration';
        durBadge.textContent = `⏱️ ${primarySession.durationLabel}`;
        leftWrap.appendChild(durBadge);
      }
      dateHead.appendChild(leftWrap);

      if (dayCoords.length > 0) {
        const actionsWrap = document.createElement('div');
        actionsWrap.className = 'tracking-history-date-actions';
        const showDayBtn = document.createElement('button');
        showDayBtn.type = 'button';
        showDayBtn.className = 'tracking-history-pin-btn';
        showDayBtn.textContent = '🗺️ Show Day on Map';
        showDayBtn.onclick = () => {
          if (map && window.L) {
            if (dayCoords.length >= 2 && typeof L.latLngBounds === 'function' && typeof map.fitBounds === 'function') {
              map.fitBounds(L.latLngBounds(dayCoords), { maxZoom: 18, padding: [60, 60] });
            } else if (dayCoords.length === 1 && typeof map.setView === 'function') {
              map.setView(dayCoords[0], 18);
            }
            if (primarySession.inPunch?._markerId && markerMap.has(primarySession.inPunch._markerId)) {
              markerMap.get(primarySession.inPunch._markerId).openPopup();
            } else if (primarySession.outPunch?._markerId && markerMap.has(primarySession.outPunch._markerId)) {
              markerMap.get(primarySession.outPunch._markerId).openPopup();
            }
          }
        };
        actionsWrap.appendChild(showDayBtn);
        dateHead.appendChild(actionsWrap);
      }

      dayCard.appendChild(dateHead);

      // Sessions & Punches Body
      const bodyEl = document.createElement('div');
      bodyEl.className = 'tracking-history-date-body';

      day.sessions.forEach((sess, sIdx) => {
        // Multi-session indicator if guard worked multiple shifts in one date
        if (day.sessions.length > 1) {
          const sessDivider = document.createElement('div');
          sessDivider.style.fontSize = '11px';
          sessDivider.style.fontWeight = '700';
          sessDivider.style.color = 'var(--ax-muted, #64748b)';
          sessDivider.style.marginTop = sIdx > 0 ? '6px' : '0';
          sessDivider.textContent = `Shift #${sIdx + 1}${sess.durationLabel ? ` (${sess.durationLabel})` : ''}`;
          bodyEl.appendChild(sessDivider);
        }

        function formatDistanceOffsetBadge(punch) {
          const coords = validCoordPair(punch);
          const post = punch?.assigned_post;
          if (!coords || !post || !Number.isFinite(post.lat) || !Number.isFinite(post.lng)) return null;
          const distMeters = Math.round(haversineMeters(coords[0], coords[1], post.lat, post.lng));
          const radius = Number.isFinite(post.radius) && post.radius > 0 ? post.radius : 100;
          if (distMeters <= radius) {
            return { isOnSite: true, text: `On-Site • ${distMeters}m offset` };
          }
          const distText = distMeters >= 1000 ? `${(distMeters / 1000).toFixed(1)}km` : `${distMeters}m`;
          return { isOnSite: false, text: `${distText} away from Assigned Post` };
        }

        function renderCheckpointRow(punch, isTimeIn) {
          const row = document.createElement('div');
          row.className = `tracking-history-row ${!punch ? 'row-missing' : ''}`;
          if (!punch) {
            const isCurrentToday = !isTimeIn && day.dateKey === todayDateStr;
            const missingMsg = isTimeIn
              ? 'No Clock-In record'
              : (isCurrentToday ? 'Shift in progress (On duty)' : 'No Clock-Out recorded');
            const info = document.createElement('div');
            info.className = 'tracking-history-row-info';
            const titleDiv = document.createElement('div');
            titleDiv.className = 'tracking-history-time-title';
            titleDiv.style.color = 'var(--ax-muted, #94a3b8)';
            const iconSpan = document.createElement('span');
            iconSpan.textContent = '⚪';
            const labelStrong = document.createElement('strong');
            labelStrong.textContent = isTimeIn ? 'Time In' : 'Time Out';
            const noteSpan = document.createElement('span');
            noteSpan.style.fontSize = '11.5px';
            noteSpan.style.fontWeight = '600';
            noteSpan.style.fontStyle = 'italic';
            noteSpan.textContent = missingMsg;
            titleDiv.append(iconSpan, ' ', labelStrong, ' ', noteSpan);
            info.appendChild(titleDiv);
            row.appendChild(info);
            return row;
          }

          const info = document.createElement('div');
          info.className = 'tracking-history-row-info';

          const titleDiv = document.createElement('div');
          titleDiv.className = 'tracking-history-time-title';
          const dotSpan = document.createElement('span');
          dotSpan.textContent = isTimeIn ? '🟢' : '🔴';
          const titleStrong = document.createElement('strong');
          const rawPunchType = String(punch.punch_type || '').trim();
          const hidePunchType = !rawPunchType || /first live ping|last live ping/i.test(rawPunchType);
          titleStrong.textContent = isTimeIn
            ? (hidePunchType ? 'Time In' : `Time In (${rawPunchType})`)
            : (hidePunchType ? 'Time Out' : `Time Out (${rawPunchType})`);
          const timeBadge = document.createElement('span');
          timeBadge.className = 'tracking-history-time-badge';
          timeBadge.textContent = formatTime(punch.punched_at);
          titleDiv.append(dotSpan, ' ', titleStrong, ' ', timeBadge);

          const metaDiv = document.createElement('div');
          metaDiv.className = 'tracking-history-meta';
          const locName = punch.location_label || fallbackGuard?.location_label || 'Assigned Post';
          const locSpan = document.createElement('span');
          locSpan.className = 'tracking-history-loc-name';
          locSpan.textContent = `📍 ${locName}`;
          metaDiv.appendChild(locSpan);

          const offsetInfo = formatDistanceOffsetBadge(punch);
          if (offsetInfo) {
            const offsetBadge = document.createElement('span');
            offsetBadge.className = `tracking-history-offset-badge ${offsetInfo.isOnSite ? 'is-onsite' : 'is-away'}`;
            offsetBadge.textContent = offsetInfo.text;
            metaDiv.appendChild(offsetBadge);
          }

          const geo = geofenceMeta(punch);
          if (geo.badge) {
            const geoSpan = document.createElement('span');
            geoSpan.className = `tracking-history-geo-tag ${geo.cls}`;
            geoSpan.textContent = geo.badge;
            metaDiv.appendChild(geoSpan);
          }

          info.append(titleDiv, metaDiv);

          const coords = validCoordPair(punch);
          if (coords) {
            const addrDiv = document.createElement('div');
            addrDiv.className = 'tracking-history-address-row';

            const addrSpan = document.createElement('span');
            addrSpan.className = 'tracking-history-address-text';
            addrSpan.hidden = true;

            const sepSpan = document.createElement('span');
            sepSpan.className = 'tracking-history-address-sep';
            sepSpan.textContent = '•';
            sepSpan.hidden = true;

            const coordsSpan = document.createElement('span');
            coordsSpan.className = 'tracking-history-coords';
            coordsSpan.textContent = `(${coords[0].toFixed(5)}, ${coords[1].toFixed(5)})`;

            addrDiv.append(addrSpan, sepSpan, coordsSpan);
            info.appendChild(addrDiv);

            reverseGeocodeCoords(coords[0], coords[1]).then(formattedAddr => {
              if (!formattedAddr || activeHistoryGuardId !== uid || !addrDiv.isConnected) return;
              addrSpan.textContent = formattedAddr;
              addrSpan.hidden = false;
              sepSpan.hidden = false;
            });
          }

          row.appendChild(info);

          if (coords && map && window.L) {
            const pinBtn = document.createElement('button');
            pinBtn.type = 'button';
            pinBtn.className = 'tracking-focus-guard-btn';
            pinBtn.style.marginTop = '0';
            pinBtn.textContent = 'Pin on Map';
            pinBtn.onclick = () => {
              map.setView([coords[0], coords[1]], 18);
            };
            row.appendChild(pinBtn);
          }

          return row;
        }

        bodyEl.appendChild(renderCheckpointRow(sess.inPunch, true));
        bodyEl.appendChild(renderCheckpointRow(sess.outPunch, false));
      });

      dayCard.appendChild(bodyEl);
      listWrap.appendChild(dayCard);
    });

    histPanel.appendChild(listWrap);

    // Filter pill interactivity
    const filterPills = filterBar.querySelectorAll('.tracking-history-filter-pill');
    filterPills.forEach(pill => {
      pill.onclick = () => {
        filterPills.forEach(p => p.classList.remove('is-active'));
        pill.classList.add('is-active');
        const filterVal = pill.getAttribute('data-filter');

        const now = new Date();
        const cutoffDate = new Date();
        if (filterVal === '7') cutoffDate.setDate(now.getDate() - 7);
        else if (filterVal === '30') cutoffDate.setDate(now.getDate() - 30);
        const cutoffStr = cutoffDate.toLocaleDateString('en-CA');

        const cards = listWrap.querySelectorAll('.tracking-history-date-card');
        let visibleCount = 0;
        cards.forEach(card => {
          const cardDate = card.getAttribute('data-date');
          if (filterVal === 'all' || (cardDate && cardDate >= cutoffStr)) {
            card.style.display = '';
            visibleCount++;
          } else {
            card.style.display = 'none';
          }
        });

        let filterEmptyEl = listWrap.querySelector('.tracking-history-filter-empty');
        if (visibleCount === 0) {
          if (!filterEmptyEl) {
            filterEmptyEl = document.createElement('p');
            filterEmptyEl.className = 'tracking-history-filter-empty tracking-location-empty';
            filterEmptyEl.textContent = `No attendance records found for the selected ${filterVal}-day filter.`;
            listWrap.appendChild(filterEmptyEl);
          }
          filterEmptyEl.style.display = '';
        } else if (filterEmptyEl) {
          filterEmptyEl.style.display = 'none';
        }
      };
    });
  }

  function fullGuardName(g) {
    if (!g) return 'Guard';
    if (g.guard_name) return String(g.guard_name).trim();
    const parts = [g.first_name, g.middle_initial ? `${g.middle_initial}.` : '', g.last_name].filter(Boolean);
    return parts.join(' ').trim() || g.username || 'Guard';
  }

  function buildLocationGroups(onDutyRows) {
    const groups = new Map();
    const profileById = new Map();
    for (const g of assignedGuards) {
      if (g && g.id) profileById.set(String(g.id), g);
    }
    for (const loc of siteLocations) {
      if (!loc || loc.active === false) continue;
      const key = String(loc.id || loc.label || '').trim();
      if (!key) continue;
      const lat = Number(loc.latitude ?? loc.lat);
      const lng = Number(loc.longitude ?? loc.lng);
      groups.set(key, {
        key,
        id: loc.id || null,
        label: String(loc.label || 'Deployment Site').trim(),
        address: String(loc.address || '').trim(),
        lat,
        lng,
        radius: Number(loc.radius) || 100,
        guards: new Map()
      });
    }

    // Include stationed personnel from profile records
    for (const prof of assignedGuards) {
      if (!prof || prof.active === false) continue;
      if (prof.role && !['guard', 'user'].includes(prof.role)) continue;
      const assignedLocId = prof.assigned_location_id ? String(prof.assigned_location_id) : null;
      let targetGroup = null;
      if (assignedLocId && groups.has(assignedLocId)) {
        targetGroup = groups.get(assignedLocId);
      }
      if (targetGroup) {
        const uid = String(prof.id);
        targetGroup.guards.set(uid, {
          user_id: uid,
          guard_name: fullGuardName(prof) || prof.username || 'Guard',
          first_name: prof.first_name || '',
          last_name: prof.last_name || '',
          personnel_id: prof.personnel_id || '',
          employment_category: prof.employment_category || 'regular',
          contract_start_date: prof.contract_start_date || '',
          contract_end_date: prof.contract_end_date || '',
          mobile_number: prof.mobile_number || prof.contact_number || '',
          complete_address: prof.complete_address || '',
          emergency_contact: prof.emergency_contact || '',
          profile_photo_url: prof.profile_photo_url || '',
          location_label: targetGroup.label,
          location_address: targetGroup.address,
          shiftTime: '',
          dutyDate: '',
          onDuty: false,
          state: 'offline'
        });
      }
    }

    // Include guards assigned via shift schedules across different times
    for (const sched of (siteSchedules || [])) {
      if (!sched || !sched.user_id) continue;
      const uid = String(sched.user_id);
      const prof = profileById.get(uid);
      if (prof && prof.active === false) continue;
      if (prof && prof.role && !['guard', 'user'].includes(prof.role)) continue;

      let targetGroup = null;
      if (sched.location_id && groups.has(String(sched.location_id))) {
        targetGroup = groups.get(String(sched.location_id));
      }
      if (!targetGroup && sched.location_label) {
        for (const grp of groups.values()) {
          if (grp.label.toLowerCase() === String(sched.location_label).toLowerCase() ||
            String(sched.location_label).toLowerCase().includes(grp.label.toLowerCase())) {
            targetGroup = grp;
            break;
          }
        }
      }
      if (targetGroup) {
        const shiftWin = formatShiftWindow(sched.start_at, sched.end_at);
        const dutyDate = sched.duty_date || (sched.start_at ? String(sched.start_at).slice(0, 10) : '');
        const existing = targetGroup.guards.get(uid);
        if (existing) {
          if (shiftWin && (!existing.shiftTime || !existing.shiftTime.includes('–'))) {
            existing.shiftTime = shiftWin;
            existing.dutyDate = dutyDate;
          }
        } else {
          targetGroup.guards.set(uid, {
            user_id: uid,
            guard_name: fullGuardName(prof) || prof?.username || sched.guard_name || 'Guard',
            first_name: prof?.first_name || '',
            last_name: prof?.last_name || '',
            personnel_id: prof?.personnel_id || '',
            employment_category: prof?.employment_category || 'regular',
            contract_start_date: prof?.contract_start_date || '',
            contract_end_date: prof?.contract_end_date || '',
            mobile_number: prof?.mobile_number || prof?.contact_number || '',
            complete_address: prof?.complete_address || '',
            emergency_contact: prof?.emergency_contact || '',
            profile_photo_url: prof?.profile_photo_url || '',
            location_label: targetGroup.label,
            location_address: targetGroup.address,
            shiftTime: shiftWin,
            dutyDate,
            onDuty: false,
            state: 'offline'
          });
        }
      }
    }

    // Merge in real-time on-duty records
    for (const row of (onDutyRows || [])) {
      const parsed = parseGuardLocation(row);
      const clientName = parsed.client;
      const prof = profileById.get(String(row.user_id)) || {};
      let targetGroup = null;
      if (row.location_id && groups.has(String(row.location_id))) {
        targetGroup = groups.get(String(row.location_id));
      }
      if (!targetGroup) {
        for (const grp of groups.values()) {
          if (grp.label.toLowerCase() === clientName.toLowerCase() ||
            String(row.location_label || '').toLowerCase().includes(grp.label.toLowerCase())) {
            targetGroup = grp;
            break;
          }
        }
      }
      if (!targetGroup && prof.assigned_location_id && groups.has(String(prof.assigned_location_id))) {
        targetGroup = groups.get(String(prof.assigned_location_id));
      }
      if (!targetGroup && clientName && clientName !== '—') {
        const syntheticKey = 'loc:' + clientName.toLowerCase();
        targetGroup = groups.get(syntheticKey);
        if (!targetGroup) {
          targetGroup = {
            key: syntheticKey,
            id: null,
            label: clientName,
            address: parsed.location !== clientName ? parsed.location : '',
            lat: Number(row.latitude),
            lng: Number(row.longitude),
            radius: Number(row.accuracy_meters) || 100,
            guards: new Map()
          };
          groups.set(syntheticKey, targetGroup);
        }
      }
      if (targetGroup) {
        if (!Number.isFinite(targetGroup.lat) && Number.isFinite(Number(row.latitude))) {
          targetGroup.lat = Number(row.latitude);
          targetGroup.lng = Number(row.longitude);
        }
        const existing = targetGroup.guards.get(String(row.user_id)) || {};
        const shiftWin = row.shiftTime || existing.shiftTime || formatShiftWindow(row.start_at, row.duty_end_at || row.end_at);
        targetGroup.guards.set(String(row.user_id), {
          ...existing,
          user_id: String(row.user_id),
          guard_name: row.guard_name || existing.guard_name || fullGuardName(prof) || 'Guard',
          first_name: row.first_name || existing.first_name || prof.first_name || '',
          last_name: row.last_name || existing.last_name || prof.last_name || '',
          personnel_id: row.personnel_id || existing.personnel_id || prof.personnel_id || '',
          employment_category: row.employment_category || existing.employment_category || prof.employment_category || 'regular',
          mobile_number: row.mobile_number || row.contact_number || existing.mobile_number || prof.mobile_number || '',
          complete_address: row.complete_address || existing.complete_address || prof.complete_address || '',
          emergency_contact: row.emergency_contact || existing.emergency_contact || prof.emergency_contact || '',
          profile_photo_url: row.profile_photo_url || existing.profile_photo_url || prof.profile_photo_url || '',
          location_label: row.location_label || targetGroup.label,
          location_address: row.location_address || targetGroup.address,
          shiftTime: shiftWin || existing.shiftTime || '',
          ...row,
          onDuty: true,
          state: row.state || 'live'
        });
      }
    }
    return groups;
  }

  function allOnDutyRows() {
    return window.LiveTrackingModel.visible(rows, '', serverClock.now())
      .map(row => interrupted && row.state !== 'waiting' ? { ...row, state: 'stale' } : row);
  }

  function groupMatchesQuery(grp, rawQuery) {
    const q = String(rawQuery || '').trim().toLowerCase();
    if (!q) return true;
    if (grp.label.toLowerCase().includes(q) || grp.address.toLowerCase().includes(q)) return true;
    for (const g of grp.guards.values()) {
      if (String(g.guard_name || '').toLowerCase().includes(q)) return true;
      if (String(g.mobile_number || '').includes(q)) return true;
      if (String(g.personnel_id || '').toLowerCase().includes(q)) return true;
    }
    return false;
  }

  function selectClient(groupKey, zoomOnMap = true) {
    selectedSiteKey = groupKey;
    const groups = buildLocationGroups(allOnDutyRows());
    const group = groups.get(groupKey);
    if (zoomOnMap && map && group && Number.isFinite(group.lat) && Number.isFinite(group.lng)) {
      if (typeof map.flyTo === 'function') map.flyTo([group.lat, group.lng], 16, { duration: 0.5 });
      else map.setView([group.lat, group.lng], 16);
    }
    render();
  }

  function clearSelectedClient() {
    selectedSiteKey = null;
    render();
    fit();
  }

  function openLocationGuardsProfile(groupKey, zoomOnMap = true) {
    selectClient(groupKey, zoomOnMap);
  }

  function renderSidebar(visible, groups) {
    if (!list) return;

    // Fallback for tests or when no siteLocations exist
    if (!siteLocations.length) {
      if (visible.length) empty.remove();
      else if (!empty.parentNode) list.append(empty);
      visible.forEach((row, index) => {
        const entry = entries.get(row.user_id);
        if (entry && list.children[index] !== entry.item) {
          list.insertBefore(entry.item, list.children[index] || null);
        }
      });
      return;
    }

    const query = String(search?.value || '').trim().toLowerCase();

    // 1. ALL CLIENTS VIEW (when no client is selected)
    if (!selectedSiteKey) {
      list.replaceChildren();
      const matchingGroups = [...groups.entries()].filter(([, grp]) => groupMatchesQuery(grp, query));

      const waiting = visible.filter(r => r.state === 'waiting').length;
      setText(document.getElementById('guardCount'), `${groups.size} clients · ${visible.length} on duty · ${visible.filter(r => r.state === 'live').length} live${waiting ? ` · ${waiting} waiting for GPS` : ''}`);

      if (!matchingGroups.length) {
        const noSite = document.createElement('p');
        noSite.className = 'tracking-empty';
        noSite.textContent = query ? 'No deployment sites match your search.' : 'No deployment sites configured.';
        list.appendChild(noSite);
        return;
      }

      // Sort: sites with online guards first, then alphabetical
      matchingGroups.sort((a, b) => {
        const aOnline = [...a[1].guards.values()].filter(g => g.onDuty && g.state !== 'offline').length;
        const bOnline = [...b[1].guards.values()].filter(g => g.onDuty && g.state !== 'offline').length;
        if (bOnline !== aOnline) return bOnline - aOnline;
        return a[1].label.localeCompare(b[1].label);
      });

      for (const [key, grp] of matchingGroups) {
        const guardsArr = [...grp.guards.values()];
        const onlineCount = guardsArr.filter(g => g.onDuty && g.state !== 'offline').length;
        const totalCount = guardsArr.length;

        const card = document.createElement('div');
        card.className = 'tracking-client-card';
        card.setAttribute('role', 'button');
        card.tabIndex = 0;
        card.dataset.siteKey = key;

        const mainWrap = document.createElement('div');
        mainWrap.className = 'tracking-client-main';

        const icon = document.createElement('span');
        icon.className = 'tracking-client-icon material-symbols-rounded';
        icon.setAttribute('aria-hidden', 'true');
        icon.textContent = 'business';

        const meta = document.createElement('div');
        meta.className = 'tracking-client-meta';

        const nameEl = document.createElement('strong');
        nameEl.className = 'tracking-client-name';
        nameEl.textContent = grp.label;

        const addrEl = document.createElement('span');
        addrEl.className = 'tracking-client-addr';
        addrEl.textContent = grp.address || 'Deployment location';

        const statsEl = document.createElement('div');
        statsEl.className = 'tracking-client-stats';
        statsEl.textContent = `${totalCount} assigned guard${totalCount === 1 ? '' : 's'}${onlineCount > 0 ? ` · ${onlineCount} on duty` : ''}`;

        meta.append(nameEl, addrEl, statsEl);
        mainWrap.append(icon, meta);

        const badge = document.createElement('span');
        badge.className = 'tracking-client-badge' + (onlineCount > 0 ? ' is-live' : '');
        if (onlineCount > 0) {
          const dot = document.createElement('span');
          dot.className = 'tracking-live-dot';
          badge.append(dot, document.createTextNode(` ${onlineCount} Online`));
        } else {
          badge.textContent = `${totalCount} Guard${totalCount === 1 ? '' : 's'}`;
        }

        const arrow = document.createElement('span');
        arrow.className = 'tracking-client-arrow material-symbols-rounded';
        arrow.setAttribute('aria-hidden', 'true');
        arrow.textContent = 'chevron_right';

        card.append(mainWrap, badge, arrow);

        const triggerSelect = (ev) => {
          if (ev.type === 'keydown' && ev.key !== 'Enter' && ev.key !== ' ') return;
          if (ev.type === 'keydown') ev.preventDefault();
          selectClient(key, true);
        };
        card.addEventListener('click', triggerSelect);
        card.addEventListener('keydown', triggerSelect);

        list.appendChild(card);
      }
      return;
    }

    // 2. SELECTED CLIENT VIEW (showing assigned guards for this client)
    const selectedGroup = groups.get(selectedSiteKey);
    if (!selectedGroup) {
      selectedSiteKey = null;
      renderSidebar(visible, groups);
      return;
    }

    list.replaceChildren();

    const allGuards = [...selectedGroup.guards.values()];
    const onlineGuards = allGuards.filter(g => g.onDuty && g.state !== 'offline');

    setText(document.getElementById('guardCount'), `${selectedGroup.label} · ${onlineGuards.length} online · ${allGuards.length} assigned`);

    // Back button
    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.className = 'tracking-back-btn';
    backBtn.id = 'trackingBackBtn';
    backBtn.setAttribute('aria-label', 'Back to all clients');
    const backIcon = document.createElement('span');
    backIcon.className = 'material-symbols-rounded';
    backIcon.setAttribute('aria-hidden', 'true');
    backIcon.textContent = 'arrow_back';
    const backText = document.createElement('span');
    backText.textContent = 'Back to all clients';
    backBtn.append(backIcon, backText);
    backBtn.onclick = clearSelectedClient;
    list.appendChild(backBtn);

    // Selected client banner
    const banner = document.createElement('div');
    banner.className = 'tracking-selected-client-card';
    const bHead = document.createElement('div');
    bHead.className = 'tracking-selected-client-head';
    const bIcon = document.createElement('span');
    bIcon.className = 'material-symbols-rounded tracking-selected-client-icon';
    bIcon.setAttribute('aria-hidden', 'true');
    bIcon.textContent = 'business';
    const bMeta = document.createElement('div');
    bMeta.className = 'tracking-selected-client-meta';
    const bTitle = document.createElement('h3');
    bTitle.className = 'tracking-selected-client-title';
    bTitle.textContent = selectedGroup.label;
    const bAddr = document.createElement('p');
    bAddr.className = 'tracking-selected-client-addr';
    bAddr.textContent = selectedGroup.address || 'Deployment location';
    bMeta.append(bTitle, bAddr);
    bHead.append(bIcon, bMeta);

    const bPills = document.createElement('div');
    bPills.className = 'tracking-selected-client-pills';

    const livePill = document.createElement('span');
    livePill.className = 'tracking-pill ' + (onlineGuards.length > 0 ? 'is-live' : 'is-muted');
    if (onlineGuards.length > 0) {
      const dot = document.createElement('span');
      dot.className = 'tracking-live-dot';
      livePill.append(dot, document.createTextNode(` ${onlineGuards.length} Online in Real Time`));
    } else {
      livePill.textContent = '0 Online';
    }

    const assignedPill = document.createElement('span');
    assignedPill.className = 'tracking-pill is-neutral';
    assignedPill.textContent = `${allGuards.length} Assigned Guard${allGuards.length === 1 ? '' : 's'}`;

    bPills.append(livePill, assignedPill);
    banner.append(bHead, bPills);
    list.appendChild(banner);

    // Filter guards by search if provided
    let displayGuards = allGuards;
    if (query) {
      displayGuards = displayGuards.filter(g =>
        String(g.guard_name || '').toLowerCase().includes(query) ||
        String(g.mobile_number || '').includes(query) ||
        String(g.personnel_id || '').toLowerCase().includes(query) ||
        String(g.shiftTime || '').toLowerCase().includes(query)
      );
    }

    if (!displayGuards.length) {
      const emptyMsg = document.createElement('p');
      emptyMsg.className = 'tracking-empty';
      emptyMsg.textContent = query
        ? 'No guards match your search at this client.'
        : `No guards assigned to ${selectedGroup.label} yet.`;
      list.appendChild(emptyMsg);
      return;
    }

    // Separate Online / On-Duty Guards from Other Assigned Guards (Different Shift Times)
    const displayOnline = displayGuards.filter(g => g.onDuty && g.state !== 'offline');
    const displayOther = displayGuards.filter(g => !(g.onDuty && g.state !== 'offline'));

    // Sort Online guards by activity
    displayOnline.sort((a, b) => {
      const aScore = a.state === 'live' ? 2 : 1;
      const bScore = b.state === 'live' ? 2 : 1;
      if (bScore !== aScore) return bScore - aScore;
      return String(a.guard_name || '').localeCompare(String(b.guard_name || ''));
    });

    // Sort Other guards: those with scheduled shift times first, then alphabetically
    displayOther.sort((a, b) => {
      if (a.shiftTime && !b.shiftTime) return -1;
      if (!a.shiftTime && b.shiftTime) return 1;
      return String(a.guard_name || '').localeCompare(String(b.guard_name || ''));
    });

    // --- SECTION 1: CURRENTLY ONLINE GUARDS ---
    const onlineSecHead = document.createElement('div');
    onlineSecHead.className = 'tracking-roster-section-head';
    const onlineTitle = document.createElement('h4');
    onlineTitle.className = 'tracking-roster-section-title';
    onlineTitle.textContent = `Currently Online (${displayOnline.length})`;
    const liveTag = document.createElement('span');
    liveTag.className = 'tracking-roster-live-tag';
    liveTag.textContent = 'Live on Map';
    onlineSecHead.append(onlineTitle, liveTag);
    list.appendChild(onlineSecHead);

    if (!displayOnline.length) {
      const noOnline = document.createElement('div');
      noOnline.className = 'tracking-roster-empty-notice';
      noOnline.textContent = 'No guards are currently online or transmitting GPS at this client.';
      list.appendChild(noOnline);
    } else {
      displayOnline.forEach(g => {
        const entry = entries.get(g.user_id);
        if (entry && entry.item) {
          list.appendChild(entry.item);
        }
      });
    }

    // --- SECTION 2: OTHER ASSIGNED GUARDS (DIFFERENT SHIFT TIMES) ---
    const otherSecHead = document.createElement('div');
    otherSecHead.className = 'tracking-roster-section-head is-other';
    const otherTitle = document.createElement('h4');
    otherTitle.className = 'tracking-roster-section-title';
    otherTitle.textContent = `Other Assigned Guards · Different Shift Times (${displayOther.length})`;
    const schedTag = document.createElement('span');
    schedTag.className = 'tracking-roster-sched-tag';
    schedTag.textContent = 'Off Duty / Scheduled';
    otherSecHead.append(otherTitle, schedTag);
    list.appendChild(otherSecHead);

    if (!displayOther.length) {
      const noOther = document.createElement('div');
      noOther.className = 'tracking-roster-empty-notice';
      noOther.textContent = 'No other guards assigned to different shift times for this client.';
      list.appendChild(noOther);
    } else {
      displayOther.forEach(g => {
        const card = document.createElement('div');
        card.className = 'tracking-guard is-offduty';

        const head = document.createElement('div');
        head.className = 'tracking-guard-head';
        const av = createAvatarDom('tracking-list-avatar');
        syncAvatarDom(av, g, 'gray');
        const name = document.createElement('strong');
        name.className = 'tracking-guard-name';
        name.textContent = g.guard_name || 'Guard';
        head.append(av.root, name);

        const clientRow = createInfoRow('Client (Name of the Company):');
        setText(clientRow.val, selectedGroup.label);

        const locRow = createInfoRow('Location:');
        setText(locRow.val, selectedGroup.address || '—');

        const shiftRow = createInfoRow('Assigned Shift / Time:');
        const shiftDisplay = g.shiftTime
          ? `${g.shiftTime}${g.dutyDate ? ` · ${g.dutyDate}` : ''}`
          : 'Stationed Post Assignment';
        setText(shiftRow.val, shiftDisplay);

        const contactRow = createInfoRow('Contact Number:');
        setText(contactRow.val, (g.mobile_number || g.contact_number || '').trim() || '—');

        const statusRow = createInfoRow('Status:', 'tracking-status-row');
        statusRow.val.className = 'tracking-info-val tracking-offline';
        statusRow.val.textContent = g.shiftTime ? `Off duty · Shift: ${g.shiftTime}` : 'Off duty · Assigned to this client';

        card.append(head, clientRow.row, locRow.row, shiftRow.row, contactRow.row, statusRow.row);

        const histBtn = document.createElement('button');
        histBtn.type = 'button';
        histBtn.className = 'tracking-focus-guard-btn';
        histBtn.textContent = 'Location History';
        histBtn.onclick = (ev) => {
          ev.stopPropagation();
          openGuardLocationHistory(g.user_id, g);
        };
        card.appendChild(histBtn);

        list.appendChild(card);
      });
    }
  }



  function clear(message) { clearTimeout(accessExpiryTimer); rows = []; render(); status.textContent = message; }

  function render() {
    const visible = window.LiveTrackingModel.visible(rows, search.value, serverClock.now())
      .map(row => interrupted && row.state !== 'waiting' ? { ...row, state: 'stale' } : row);
    const keys = new Set(visible.map(row => row.user_id));
    for (const [key, entry] of entries) {
      if (keys.has(key)) continue;
      entry.motion?.stop();
      entry.item.remove();
      if (entry.marker) { layer.removeLayer(entry.marker); layer.removeLayer(entry.circle); }
      entries.delete(key);
    }

    const groups = buildLocationGroups(allOnDutyRows());

    const waiting = visible.filter(r => r.state === 'waiting').length;
    if (!siteLocations.length) {
      setText(document.getElementById('guardCount'), `${visible.length} on duty · ${visible.filter(r => r.state === 'live').length} live${waiting ? ` · ${waiting} waiting for GPS` : ''}`);
      if (visible.length) empty.remove();
      else if (!empty.parentNode) list.append(empty);
    }
    visible.forEach((row, index) => {
      recordGuardHistoryPoint(row);
      const ring = window.LiveTrackingModel.markerRing
        ? window.LiveTrackingModel.markerRing(row, { offline: row.offline === true || row.state === 'offline' || row.state === 'waiting' })
        : (row.state === 'waiting' ? 'gray' : (row.ageSeconds > 300 ? 'amber' : 'green'));
      const color = row.state === 'live' && !row.approximate ? '#137c52' : (ring === 'gray' ? '#6b7280' : '#a66210');
      const ringHex = RING_HEX[ring] || RING_HEX.green;
      let entry = entries.get(row.user_id);
      if (!entry) {
        const item = document.createElement('button'); item.type = 'button'; item.className = 'tracking-guard';
        const itemHead = document.createElement('div'); itemHead.className = 'tracking-guard-head';
        const listAvatar = createAvatarDom('tracking-list-avatar');
        const name = document.createElement('strong'); name.className = 'tracking-guard-name';
        itemHead.append(listAvatar.root, name);
        const clientRow = createInfoRow('Client (Name of the Company):');
        const locRow = createInfoRow('Location:');
        const shiftRow = createInfoRow('Assigned Shift / Time:');
        shiftRow.row.hidden = true;
        const contactRow = createInfoRow('Contact Number:');
        const statusRow = createInfoRow('Status:', 'tracking-status-row');
        const detail = statusRow.val;
        const waitingNote = document.createElement('span'); waitingNote.className = 'tracking-waiting-note';
        const listHistBtn = document.createElement('span');
        listHistBtn.setAttribute('role', 'button');
        listHistBtn.tabIndex = 0;
        listHistBtn.className = 'tracking-focus-guard-btn';
        listHistBtn.textContent = 'Location History';
        const onHistClick = (ev) => {
          ev.stopPropagation();
          ev.preventDefault();
          const gData = entry.row || row;
          openGuardLocationHistory(gData.user_id || row.user_id, gData);
        };
        listHistBtn.onclick = onHistClick;
        listHistBtn.onkeydown = (ev) => {
          if (ev.key === 'Enter' || ev.key === ' ') {
            onHistClick(ev);
          }
        };
        item.append(itemHead, clientRow.row, locRow.row, shiftRow.row, contactRow.row, statusRow.row, waitingNote, listHistBtn);

        const popup = document.createElement('div'); popup.className = 'tracking-popup-card';
        const popupHead = document.createElement('div'); popupHead.className = 'tracking-popup-head';
        const popupAvatar = createAvatarDom('tracking-popup-avatar');
        const title = document.createElement('strong'); title.className = 'tracking-popup-title';
        popupHead.append(popupAvatar.root, title);
        const popupClientRow = createInfoRow('Client (Name of the Company):');
        const popupLocRow = createInfoRow('Location:');
        const popupShiftRow = createInfoRow('Assigned Shift / Time:');
        popupShiftRow.row.hidden = true;
        const popupContactRow = createInfoRow('Contact Number:');
        const popupStatusRow = createInfoRow('Status:', 'tracking-status-row');
        const popupDetail = popupStatusRow.val;
        const popupWaitingNote = document.createElement('span'); popupWaitingNote.className = 'tracking-waiting-note';
        const popupHistBtn = document.createElement('button'); popupHistBtn.type = 'button'; popupHistBtn.className = 'tracking-focus-guard-btn'; popupHistBtn.textContent = 'Location History';
        popupHistBtn.onclick = (ev) => { ev.stopPropagation(); openGuardLocationHistory(row.user_id, entry.row || row); };
        popup.append(popupHead, popupClientRow.row, popupLocRow.row, popupShiftRow.row, popupContactRow.row, popupStatusRow.row, popupWaitingNote, popupHistBtn);

        entry = {
          item, listAvatar, name, clientRow, locRow, shiftRow, contactRow, statusRow, detail, waitingNote,
          popup, popupAvatar, title, popupClientRow, popupLocRow, popupShiftRow, popupContactRow, popupStatusRow, popupDetail, popupWaitingNote,
          markerAvatar: null, onMap: false
        };
        entries.set(row.user_id, entry);
      }
      if (map && row.state !== 'waiting' && !entry.marker) {
        entry.circle = L.circle([row.latitude, row.longitude], { radius: row.accuracy_meters, color, weight: 1, fillOpacity: 0.08 }).addTo(layer);
        // Circular photo / colored-initials marker replacing the plain dot, keeping open popups mounted on update.
        if (typeof L.marker === 'function' && typeof L.divIcon === 'function') {
          entry.markerAvatar = createAvatarDom('tracking-map-marker-avatar');
          syncAvatarDom(entry.markerAvatar, row, ring);
          const icon = L.divIcon({
            className: 'tracking-avatar-marker-shell',
            html: entry.markerAvatar.root,
            iconSize: [42, 42],
            iconAnchor: [21, 21],
            popupAnchor: [0, -22]
          });
          entry.marker = L.marker([row.latitude, row.longitude], { icon, color, ringColor: ringHex }).addTo(layer).bindPopup(entry.popup, { autoPan: false });
        } else {
          entry.marker = L.circleMarker([row.latitude, row.longitude], { radius: 8, color, fillColor: color, fillOpacity: 0.85 }).addTo(layer).bindPopup(entry.popup, { autoPan: false });
        }
        entry.onMap = true;
        entry.motion = window.LiveMarkerMotion?.create({ marker: entry.marker, circle: entry.circle });
        entry.item.onclick = () => {
          if (entry.row.state === 'waiting' || entry.row.state === 'offline') return;
          map.setView([entry.row.latitude, entry.row.longitude], 16);
          entry.marker.openPopup();
        };
        if (typeof entry.marker?.on === 'function') {
          entry.marker.on('click', () => {
            map.setView([entry.row.latitude, entry.row.longitude], 17);
            const parsed = parseGuardLocation(entry.row);
            const curGroups = buildLocationGroups(window.LiveTrackingModel.visible(rows, search.value, serverClock.now()));
            for (const [k, grp] of curGroups) {
              if (grp.label.toLowerCase() === parsed.client.toLowerCase() || grp.guards.has(String(entry.row.user_id))) {
                selectClient(k, false);
                break;
              }
            }
          });
        }
      }
      if (row.state === 'waiting' && entry.marker) {
        entry.motion?.stop(); layer.removeLayer(entry.marker); layer.removeLayer(entry.circle);
        entry.marker = null; entry.circle = null; entry.markerAvatar = null; entry.motion = null; entry.item.onclick = null;
        entry.onMap = false;
      }
      entry.item.disabled = row.state === 'waiting';
      const previous = entry.row;
      if (previous && previous.state !== 'waiting' && row.state !== 'waiting' && (previous.latitude !== row.latitude || previous.longitude !== row.longitude)) {
        const duration = row.state === 'live'
          ? Math.min(4500, Math.max(500, Date.parse(row.captured_at) - Date.parse(previous.captured_at))) : 0;
        if (entry.motion) entry.motion.moveTo([row.latitude, row.longitude], { duration });
        else {
          entry.marker?.setLatLng([row.latitude, row.longitude]);
          entry.circle?.setLatLng([row.latitude, row.longitude]);
        }
      }
      if (previous && previous.accuracy_meters !== row.accuracy_meters) entry.circle?.setRadius(row.accuracy_meters);
      if (previous && (entry.color !== color || entry.ring !== ring)) {
        if (entry.marker?.options) { entry.marker.options.color = color; entry.marker.options.ringColor = ringHex; }
        if (typeof entry.marker?.setStyle === 'function') entry.marker.setStyle({ color, fillColor: color });
        entry.circle?.setStyle({ color });
      }
      entry.row = row; entry.color = color; entry.ring = ring;

      syncAvatarDom(entry.listAvatar, row, ring);
      syncAvatarDom(entry.popupAvatar, row, ring);
      if (entry.markerAvatar) syncAvatarDom(entry.markerAvatar, row, ring);

      const parsedLoc = parseGuardLocation(row);
      const contactNumber = (row.mobile_number || row.contact_number || '').trim() || '—';

      setText(entry.name, row.guard_name || 'Guard');
      setText(entry.clientRow.val, parsedLoc.client);
      setText(entry.locRow.val, parsedLoc.location);
      const guardShiftTime = row.shiftTime || groups.get(selectedSiteKey || '')?.guards?.get(String(row.user_id))?.shiftTime || formatShiftWindow(row.start_at, row.duty_end_at || row.end_at);
      if (entry.shiftRow) {
        if (guardShiftTime) {
          entry.shiftRow.row.hidden = false;
          setText(entry.shiftRow.val, guardShiftTime);
        } else {
          entry.shiftRow.row.hidden = true;
        }
      }
      setText(entry.contactRow.val, contactNumber);

      const detailClass = row.state === 'offline' ? 'tracking-offline' : `tracking-${row.state}`;
      const statusText = row.state === 'waiting'
        ? 'On duty · Waiting for GPS'
        : row.state === 'offline'
          ? 'Offline'
          : `${row.state === 'live' ? 'Live' : 'Last known location'}${row.approximate ? ' · Approximate' : ''} · ${row.ageSeconds}s ago · ±${Math.round(row.accuracy_meters)} m`;

      if (entry.detail.className !== `tracking-info-val ${detailClass}`) entry.detail.className = `tracking-info-val ${detailClass}`;
      setText(entry.detail, statusText);
      entry.waitingNote.hidden = row.state !== 'waiting';
      setText(entry.waitingNote, row.state === 'waiting' ? 'No location received from the guard app yet.' : '');

      setText(entry.title, entry.name.textContent);
      setText(entry.popupClientRow.val, parsedLoc.client);
      setText(entry.popupLocRow.val, parsedLoc.location);
      if (entry.popupShiftRow) {
        if (guardShiftTime) {
          entry.popupShiftRow.row.hidden = false;
          setText(entry.popupShiftRow.val, guardShiftTime);
        } else {
          entry.popupShiftRow.row.hidden = true;
        }
      }
      setText(entry.popupContactRow.val, contactNumber);
      if (entry.popupDetail.className !== `tracking-info-val ${detailClass}`) entry.popupDetail.className = `tracking-info-val ${detailClass}`;
      setText(entry.popupDetail, statusText);
      entry.popupWaitingNote.hidden = row.state !== 'waiting';
      setText(entry.popupWaitingNote, entry.waitingNote.textContent);

      // --- FILTER MARKER VISIBILITY ON MAP ---
      // If a client is selected, show ONLY online guards for that client on the map.
      // If no client is selected, show ALL online guards across all clients on the map.
      const guardMatchesSelectedClient = !selectedSiteKey || (() => {
        const grp = groups.get(selectedSiteKey);
        if (!grp) return false;
        if (grp.guards.has(String(row.user_id))) return true;
        if (row.location_id && String(row.location_id) === String(selectedSiteKey)) return true;
        if (grp.id && String(row.location_id) === String(grp.id)) return true;
        const parsed = parseGuardLocation(row);
        if (parsed.client && parsed.client.toLowerCase() === grp.label.toLowerCase()) return true;
        return false;
      })();

      if (entry.marker) {
        const currentlyOnMap = entry.onMap !== false && (typeof layer.hasLayer === 'function' ? layer.hasLayer(entry.marker) : true);
        if (guardMatchesSelectedClient && !currentlyOnMap) {
          if (typeof layer.addLayer === 'function') layer.addLayer(entry.marker);
          if (entry.circle && typeof layer.addLayer === 'function') layer.addLayer(entry.circle);
          entry.onMap = true;
        } else if (!guardMatchesSelectedClient && currentlyOnMap) {
          if (typeof layer.removeLayer === 'function') layer.removeLayer(entry.marker);
          if (entry.circle && typeof layer.removeLayer === 'function') layer.removeLayer(entry.circle);
          entry.onMap = false;
        }
      }
    });

    renderSidebar(visible, groups);
    removeObsoleteUi();

    if (map && !hasFit && (visible.some(r => r.state !== 'waiting') || siteLocations.some(l => l.active !== false && Number.isFinite(Number(l.latitude ?? l.lat)) && Number.isFinite(Number(l.longitude ?? l.lng))))) { fit(); hasFit = true; }
  }
  function fit() {
    let points = [];
    if (selectedSiteKey) {
      const groups = buildLocationGroups(allOnDutyRows());
      const grp = groups.get(selectedSiteKey);
      if (grp) {
        if (Number.isFinite(grp.lat) && Number.isFinite(grp.lng)) points.push([grp.lat, grp.lng]);
        for (const g of grp.guards.values()) {
          if (g.onDuty && g.state !== 'waiting' && Number.isFinite(Number(g.latitude)) && Number.isFinite(Number(g.longitude))) {
            points.push([Number(g.latitude), Number(g.longitude)]);
          }
        }
      }
    } else {
      points = window.LiveTrackingModel.visible(rows, search.value, serverClock.now()).filter(r => r.state !== 'waiting').map(r => [r.latitude, r.longitude]);
      if (!points.length && siteLocations.length) {
        siteLocations.forEach(loc => {
          if (loc.active === false) return;
          const lat = Number(loc.latitude ?? loc.lat), lng = Number(loc.longitude ?? loc.lng);
          if (Number.isFinite(lat) && Number.isFinite(lng)) points.push([lat, lng]);
        });
      }
    }
    if (map && points.length) map.fitBounds(points, { padding: [35, 35], maxZoom: 16 });
  }
  function schedulePoll() {
    clearTimeout(timer);
    // Recheck visibility and access even when no location broadcasts arrive.
    if (!stopped && !document.hidden) timer = setTimeout(refresh, interrupted ? 5000 : reconcileMs);
  }
  function scheduleRefresh() {
    if (stopped || document.hidden || refreshTimer) return;
    refreshTimer = setTimeout(() => { refreshTimer = null; refresh(); }, realtimeBatchMs);
  }
  function transientError(error) {
    if ([401, 403].includes(error?.status) || ['42501', 'PGRST301', 'PGRST302', 'PGRST303'].includes(error?.code)) return false;
    return error?.status === 408 || (error?.status >= 500 && error.status <= 599) || error?.name === 'TimeoutError' ||
      (error?.name === 'TypeError' && /fetch|network|load failed/i.test(error.message || '')) ||
      /^(?:TypeError:\s*)?(?:Failed to fetch|NetworkError\b|Network request failed|Load failed|fetch failed)/i.test(error?.message || '');
  }
  function cancelPendingRequests() {
    requestGeneration++;
    requestController?.abort();
    clearTimeout(retryTimer); retryTimer = null;
    retryResolve?.(false); retryResolve = null;
  }
  function waitForRetry() {
    return new Promise(resolve => {
      retryResolve = resolve;
      retryTimer = setTimeout(() => { retryTimer = null; retryResolve = null; resolve(true); }, retryMs);
    });
  }
  async function fetchLocations() {
    const controller = new AbortController(); requestController = controller;
    let timeout;
    try {
      const interrupted = new Promise((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(controller.signal.reason || new DOMException('Request cancelled.', 'AbortError')), { once: true });
        timeout = setTimeout(() => controller.abort(new DOMException('Location request timed out.', 'TimeoutError')), requestTimeoutMs);
      });
      let request = client.rpc('live_guard_map_snapshot');
      if (typeof request.abortSignal === 'function') request = request.abortSignal(controller.signal);
      const result = await Promise.race([request, interrupted]);
      if (result.error) throw { ...result.error, status: result.status ?? result.error.status };
      if (!result.data || !Array.isArray(result.data.locations) || !Number.isFinite(Date.parse(result.data.server_now))) {
        throw new Error('Invalid live map snapshot. Reload the page.');
      }
      return result.data;
    } finally {
      clearTimeout(timeout);
      if (requestController === controller) requestController = null;
    }
  }
  async function refresh() {
    if (stopped || document.hidden) return;
    if (loading) { refreshAgain = true; return; }
    clearTimeout(timer);
    loading = true; refreshButton.disabled = true;
    const generation = requestGeneration;
    try {
      let nextRows;
      try { nextRows = await fetchLocations(); }
      catch (error) {
        if (stopped || document.hidden || generation !== requestGeneration) return;
        if (!transientError(error)) throw error;
        status.textContent = 'Connection interrupted. Retrying locations…';
        interrupted = true; render();
        // Keep the same markers through one brief transport retry. Access failures
        // and a confirmed empty server response still clear protected locations.
        if (!await waitForRetry() || stopped || document.hidden || generation !== requestGeneration) return;
        nextRows = await fetchLocations();
      }
      if (stopped || document.hidden || generation !== requestGeneration) return;
      clearTimeout(accessExpiryTimer); interrupted = false; lastAuthorizedAt = performance.now();
      serverClock.sync(nextRows.server_now);
      rows = nextRows.locations; render();
      status.textContent = connected ? 'Live updates connected. Locations update in place.' : 'Realtime reconnecting. Checking locations every 30 seconds…';
    } catch (error) {
      if (!stopped && !document.hidden && generation === requestGeneration) {
        const remaining = lastAuthorizedAt + 60000 - performance.now();
        if (transientError(error) && rows.length && remaining > 0) {
          interrupted = true; render();
          status.textContent = 'Connection interrupted. Showing last known locations; retrying…';
          clearTimeout(accessExpiryTimer);
          accessExpiryTimer = setTimeout(() => clear('Location data unavailable. Reconnect to verify access and locations.'), remaining);
        } else clear('Location data unavailable. Check your connection and access, then retry.');
      }
    }
    finally {
      loading = false; refreshButton.disabled = false;
      schedulePoll();
      if (refreshAgain && !stopped) { refreshAgain = false; scheduleRefresh(); }
    }
  }
  async function stop() {
    stopped = true; cancelPendingRequests(); clearTimeout(timer); clearTimeout(refreshTimer); clearInterval(ageTimer); clear('Location view closed.');
    authSubscription?.unsubscribe();
    if (channel) await client.removeChannel(channel);
  }
  const urlParam = new URLSearchParams(window.location.search).get('guard') || new URLSearchParams(window.location.search).get('q');
  if (urlParam && search) search.value = urlParam;
  search.addEventListener('input', render);
  document.getElementById('fitGuards').onclick = clearSelectedClient;
  window.addEventListener('pagehide', stop, { once: true });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      for (const entry of entries.values()) entry.motion?.stop({ finish: true });
      cancelPendingRequests(); clearTimeout(timer); clearTimeout(refreshTimer); refreshTimer = null;
    }
    else if (client && !stopped) { render(); refresh(); }
  });
  if (!window.SENTINEL_LIVE_TRACKING_ENABLED) {
    clear('Live tracking is unavailable. Reload the page.'); return;
  }
  ageTimer = setInterval(() => { if (!stopped && !document.hidden) render(); }, 10000);
  if (window.L) {
    map = L.map('trackingMap').setView([14.5995, 120.9842], 12);
    map.attributionControl?.setPrefix(false);

    const googleHybrid = L.tileLayer('https://{s}.google.com/vt/lyrs=y&x={x}&y={y}&z={z}', {
      minZoom: 5,
      maxZoom: 20,
      subdomains: ['mt0', 'mt1', 'mt2', 'mt3'],
      detectRetina: true,
      keepBuffer: 4,
      attribution: '© Google Maps'
    });
    const googleStreets = L.tileLayer('https://{s}.google.com/vt/lyrs=m&x={x}&y={y}&z={z}', {
      minZoom: 5,
      maxZoom: 20,
      subdomains: ['mt0', 'mt1', 'mt2', 'mt3'],
      detectRetina: true,
      keepBuffer: 4,
      attribution: '© Google Maps'
    });
    const osm = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      minZoom: 5,
      maxZoom: 19,
      detectRetina: true,
      keepBuffer: 4,
      attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
    });

    const baseLayers = { hybrid: googleHybrid, streets: googleStreets, osm };
    const MAP_LAYER_STORAGE_KEY = 'sentinel_tracking_map_layer';
    let activeBaseLayerKey = 'hybrid';
    try {
      const savedLayer = localStorage.getItem(MAP_LAYER_STORAGE_KEY);
      if (savedLayer && baseLayers[savedLayer]) activeBaseLayerKey = savedLayer;
    } catch (_) { }

    const mapEl = document.getElementById('trackingMap');
    const mapContainer = mapEl?.parentElement;
    let layerButtons = {};

    function syncLayerButtons(key) {
      Object.entries(layerButtons).forEach(([k, btn]) => {
        if (!btn) return;
        const isActive = k === key;
        btn.classList.toggle('is-active', isActive);
        btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
      });
    }

    function setMapBaseLayer(layerKey, persist = true) {
      if (!map || !baseLayers[layerKey]) return;
      Object.values(baseLayers).forEach(lyr => {
        if (typeof map.removeLayer === 'function' && typeof map.hasLayer === 'function') {
          if (map.hasLayer(lyr)) map.removeLayer(lyr);
        } else if (typeof lyr?.remove === 'function') {
          lyr.remove();
        }
      });
      if (typeof baseLayers[layerKey]?.addTo === 'function') {
        baseLayers[layerKey].addTo(map);
      }
      activeBaseLayerKey = layerKey;
      syncLayerButtons(layerKey);
      if (persist) {
        try { localStorage.setItem(MAP_LAYER_STORAGE_KEY, layerKey); } catch (_) { }
      }
    }

    if (mapContainer && mapEl && !document.getElementById('trackingMapLayerBar')) {
      const bar = document.createElement('div');
      bar.id = 'trackingMapLayerBar';
      bar.className = 'tracking-map-layer-bar';
      bar.setAttribute('role', 'group');
      bar.setAttribute('aria-label', 'Map style');

      const defs = [
        { key: 'hybrid', label: '🛰️ Satellite & Places', title: 'Satellite imagery with establishment names and landmarks' },
        { key: 'streets', label: '🗺️ Streets', title: 'Google Streets roadmap with commercial establishments' },
        { key: 'osm', label: 'OSM', title: 'OpenStreetMap default view' }
      ];
      defs.forEach(def => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'tracking-map-layer-btn';
        btn.dataset.layer = def.key;
        btn.title = def.title;
        btn.textContent = def.label;
        btn.onclick = () => setMapBaseLayer(def.key, true);
        layerButtons[def.key] = btn;
        bar.appendChild(btn);
      });
      mapContainer.insertBefore(bar, mapEl);
    }

    let googleTileLoadedCount = 0;
    let googleTileErrorCount = 0;
    const handleGoogleTileLoad = () => { googleTileLoadedCount++; };
    const handleGoogleTileError = () => {
      googleTileErrorCount++;
      if (googleTileLoadedCount === 0 && googleTileErrorCount >= 6 && activeBaseLayerKey !== 'osm') {
        setMapBaseLayer('osm', false);
      }
    };
    if (typeof googleHybrid.on === 'function') {
      googleHybrid.on('tileload', handleGoogleTileLoad);
      googleHybrid.on('tileerror', handleGoogleTileError);
    }
    if (typeof googleStreets.on === 'function') {
      googleStreets.on('tileload', handleGoogleTileLoad);
      googleStreets.on('tileerror', handleGoogleTileError);
    }
    if (typeof osm.on === 'function') {
      osm.on('tileerror', () => {
        if (activeBaseLayerKey === 'osm') {
          document.getElementById('mapNotice').textContent = 'Map tiles unavailable. Please try again shortly.';
        }
      });
    }

    setMapBaseLayer(activeBaseLayerKey, false);

    if (typeof L.control?.layers === 'function') {
      L.control.layers({
        '🛰️ Satellite & Places': googleHybrid,
        '🗺️ Streets': googleStreets,
        '🗺️ OpenStreetMap': osm
      }, null, { position: 'topright' }).addTo(map);
    }
    if (typeof map.on === 'function') {
      map.on('baselayerchange', e => {
        let key = 'hybrid';
        if (e.layer === googleStreets) key = 'streets';
        else if (e.layer === osm) key = 'osm';
        activeBaseLayerKey = key;
        syncLayerButtons(key);
        try { localStorage.setItem(MAP_LAYER_STORAGE_KEY, key); } catch (_) { }
      });
    }

    layer = L.layerGroup().addTo(map);
    siteLayer = L.layerGroup().addTo(map);
  } else document.getElementById('mapNotice').textContent = 'Map library unavailable. Check your internet connection.';
  if (window.SENTINEL_LIVE_TRACKING_DEMO && ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) {
    document.getElementById('demoNotice').hidden = false;
    let tick = 0;
    const update = () => {
      tick++;
      serverClock.sync(new Date().toISOString());
      rows = [
        { guard_name: 'Demo guard A', location_label: 'Balboa · Eroreco - Queen of Mercy Hospital Turning Point, Camia Street, Bacolod', mobile_number: '09171234561', ageMs: 0 },
        { guard_name: 'Demo guard B', location_label: 'Jollibee Main · Lacson Street, Bacolod, Negros Occidental', mobile_number: '09181234562', ageMs: 45000 },
        { guard_name: 'Demo guard C', location_label: 'SM City Bacolod · Reclamation Area, Bacolod, Negros Occidental', mobile_number: '09191234563', ageMs: 360000 }
      ].map((demo, i) => ({
        user_id: String(i), guard_name: demo.guard_name, location_label: demo.location_label, mobile_number: demo.mobile_number,
        latitude: 14.5995 + i * 0.007 + Math.sin(tick / 4 + i) * 0.001, longitude: 120.9842 + i * 0.009,
        accuracy_meters: 100, captured_at: new Date(Date.now() - demo.ageMs).toISOString(),
        received_at: new Date(Date.now() - demo.ageMs).toISOString(), duty_end_at: new Date(Date.now() + 3600000).toISOString()
      }));
      render(); status.textContent = 'Local simulation running · no real GPS or database connection.';
    };
    client = { rpc: async () => ({ data: { server_now: new Date().toISOString(), locations: rows } }) }; refreshButton.onclick = update; update(); timer = setInterval(update, 5000); return;
  }
  client = window.appSupabase;
  if (!client || !['localhost', '127.0.0.1', '[::1]', 'syyofdcynuzgergqlaqj.supabase.co'].includes(new URL(client.supabaseUrl).hostname)) {
    clear('Live tracking is unavailable for this connection.'); return;
  }
  try {
    const { data, error } = await client.auth.getUser();
    if (error || !data.user) { location.href = '../staff/login.html'; return; }
    const profile = await client.from('profiles').select('role,active').eq('id', data.user.id).single();
    if (profile.error || !profile.data.active || !['admin', 'inspector'].includes(profile.data.role)) {
      clear('Only active Operations Heads and assigned Inspectors can view live locations.'); return;
    }
    authSubscription = client.auth.onAuthStateChange(event => { if (event === 'SIGNED_OUT') stop(); }).data?.subscription;
    async function loadSiteAndProfileCatalog() {
      try {
        const locQuery = client.from('locations')?.select('id,label,address,latitude,longitude,radius_meters,active');
        const guardQuery = client.from('profiles')?.select('id,first_name,middle_initial,last_name,username,personnel_id,employment_category,contract_start_date,contract_end_date,mobile_number,complete_address,emergency_contact,profile_photo_url,assigned_location_id,role,active');
        const schedQuery = client.from('schedules')?.select('id,user_id,location_id,location_label,location_address,guard_name,start_at,end_at,duty_date').order('start_at', { ascending: false }).limit(200);
        if (typeof locQuery?.then === 'function' && typeof guardQuery?.then === 'function') {
          const promises = [locQuery, guardQuery];
          if (schedQuery && typeof schedQuery.then === 'function') promises.push(schedQuery);
          const results = await Promise.all(promises);
          const locRes = results[0];
          const guardRes = results[1];
          const schedRes = results[2];
          if (Array.isArray(locRes?.data)) {
            siteLocations = locRes.data.map(l => ({ ...l, radius: Number(l.radius_meters ?? l.radius) || 100 }));
          }
          if (Array.isArray(guardRes?.data)) assignedGuards = guardRes.data;
          if (Array.isArray(schedRes?.data)) siteSchedules = schedRes.data;
          if (!stopped) render();
        }
      } catch (_) { }
    }
    refreshButton.onclick = () => { loadSiteAndProfileCatalog(); refresh(); };
    await loadSiteAndProfileCatalog();
    channel = client.channel('live-guards:' + data.user.id, { config: { private: true } }).on('broadcast', {
      event: 'location_changed'
    }, scheduleRefresh).subscribe(state => {
      if (stopped) return;
      connected = state === 'SUBSCRIBED';
      schedulePoll();
      if (connected) scheduleRefresh();
      else status.textContent = 'Realtime disconnected. Checking locations every 30 seconds.';
    });
    await refresh();
  } catch (_) { clear('Could not open live tracking. Check your connection and sign in again.'); }
})();
