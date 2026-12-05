const L = window.L;
const TILE_STYLE = 'https://tiles.openfreemap.org/styles/liberty';

import { createElement, useEffect, useId, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { useNavigate } from 'react-router-dom';
import { lastPosition, useSession } from '../session.jsx';

// Only used before /api/meta answers: BSD City, the launch city.
const FALLBACK_CENTER = [-6.302, 106.6528];

// Markers with an `icon` (a Lucide component) render as a round badge in the
// app's icon family; the rest are plain coloured dots. `roots` collects the
// React roots so they can be unmounted with the markers.
function markerIcon(m, roots) {
  if (m.icon) {
    const el = document.createElement('div');
    el.className = 'map-icon';
    if (m.color) el.style.color = m.color;
    const root = createRoot(el);
    root.render(createElement(m.icon, { size: 16, strokeWidth: 2.2, 'aria-hidden': true }));
    roots.push(root);
    // The pin is 30px but its touch target is 44pt, per the iOS guidelines.
    const hit = document.createElement('div');
    hit.className = 'map-hit';
    hit.appendChild(el);
    return L.divIcon({ className: '', html: hit, iconSize: [44, 44], iconAnchor: [22, 22] });
  }
  return L.divIcon({
    className: '',
    html: `<div class="map-pin" style="background:${m.color ?? '#1f7a4d'}"></div>`,
    iconSize: [14, 14],
    iconAnchor: [7, 7],
  });
}

/**
 * Leaflet map with OpenFreeMap vector tiles.
 * - geometry: [[lat, lng, ele], ...] drawn as the route polyline
 * - markers: [{ lat, lng, icon?, color?, title, subtitle?, link? }]
 * - summary: text alternative for the map (defaults to the marker titles)
 * - onPick: when set, clicking the map calls onPick({ lat, lng })
 */
export function MapView({ geometry, markers = [], center, zoom = 12, tall = false, onPick, label = 'Map', summary }) {
  const el = useRef(null);
  const map = useRef(null);
  const layer = useRef(null);
  const roots = useRef([]);
  const navigate = useNavigate();
  const { meta } = useSession() ?? {};
  // With nothing to fit, open where the viewer is, else where the riders are.
  const known = lastPosition() ?? meta?.defaultCenter;
  const fallback = known ? [known.lat, known.lng] : FALLBACK_CENTER;
  const pickRef = useRef(onPick);
  pickRef.current = onPick;

  useEffect(() => {
    const m = L.map(el.current, { scrollWheelZoom: false, zoomControl: true, minZoom: 1, maxZoom: 18, maxBounds: [[180, -Infinity], [-180, Infinity]], maxBoundsViscosity: 1 });
    L.maplibreGL({ style: TILE_STYLE }).addTo(m);
    layer.current = L.layerGroup().addTo(m);
    m.on('click', (e) => pickRef.current?.({ lat: e.latlng.lat, lng: e.latlng.lng }));
    // Enable scroll zoom only after the user interacts, so the page scrolls normally.
    m.once('focus click', () => m.scrollWheelZoom.enable());
    map.current = m;
    return () => {
      const stale = roots.current;
      roots.current = [];
      setTimeout(() => stale.forEach((r) => r.unmount()), 0);
      m.stop();
      m.off();
      m.remove();
    };
  }, []);

  useEffect(() => {
    const m = map.current;
    const group = layer.current;
    if (!m || !group) return;
    group.clearLayers();
    // Unmount after this render pass; React forbids unmounting a root
    // synchronously while it is rendering another one.
    const stale = roots.current;
    roots.current = [];
    setTimeout(() => stale.forEach((r) => r.unmount()), 0);
    const bounds = [];

    if (geometry?.length) {
      const latlngs = geometry.map(([lat, lng]) => [lat, lng]);
      L.polyline(latlngs, { color: '#ffffff', weight: 8, opacity: 0.9 }).addTo(group);
      L.polyline(latlngs, { color: '#1f7a4d', weight: 4 }).addTo(group);
      bounds.push(...latlngs);
    }

    for (const mk of markers) {
      const marker = L.marker([mk.lat, mk.lng], { icon: markerIcon(mk, roots.current), title: mk.title, keyboard: true }).addTo(group);
      if (mk.title) {
        const box = document.createElement('div');
        const strong = document.createElement('strong');
        strong.textContent = mk.title;
        box.appendChild(strong);
        if (mk.subtitle) {
          const sub = document.createElement('div');
          sub.textContent = mk.subtitle;
          sub.style.fontSize = '12px';
          box.appendChild(sub);
        }
        if (mk.link) {
          const btn = document.createElement('a');
          btn.href = mk.link;
          btn.textContent = 'Open';
          btn.style.display = 'inline-block';
          btn.style.marginTop = '4px';
          btn.addEventListener('click', (e) => {
            e.preventDefault();
            navigate(mk.link);
          });
          box.appendChild(btn);
        }
        marker.bindPopup(box);
      }
      bounds.push([mk.lat, mk.lng]);
    }

    // No animation: a zoom animation still running when the component
    // unmounts makes Leaflet throw (`_leaflet_pos` of undefined).
    const opts = { animate: false };
    if (bounds.length > 1) m.fitBounds(bounds, { padding: [24, 24], maxZoom: 15, ...opts });
    else if (bounds.length === 1) m.setView(bounds[0], Math.max(zoom, 13), opts);
    else if (center) m.setView(center, zoom, opts);
    else m.setView(fallback, 11, opts);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [geometry, markers, center, zoom, navigate, fallback[0], fallback[1]]);

  // `summary` says in words what the map shows, for people who can't see or
  // use it. Markers without a summary are listed by title.
  const text = summary ?? (markers.length ? `${markers.length} ${markers.length === 1 ? 'place' : 'places'} on the map: ${markers.map((m) => [m.title, m.subtitle].filter(Boolean).join(', ')).join('; ')}.` : '');
  const id = useId();
  return (
    <>
      <div ref={el} className={`map${tall ? ' tall' : ''}`} role="region" aria-label={label} aria-describedby={text ? id : undefined} />
      {text && (
        <p id={id} className="sr-only">
          {text}
        </p>
      )}
    </>
  );
}
