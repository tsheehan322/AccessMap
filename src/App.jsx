import { useEffect, useRef, useState, useCallback } from "react";
import mapboxgl from "mapbox-gl";
import "mapbox-gl/dist/mapbox-gl.css";
import { supabase } from "./lib/supabase";

mapboxgl.accessToken = import.meta.env.VITE_MAPBOX_TOKEN;
const TOKEN = import.meta.env.VITE_MAPBOX_TOKEN;

// TODO: remove before production
localStorage.removeItem("accessmap_onboarded");

const HAZARD_TYPES = [
  { value: "rocky_sidewalk", label: "Rocky Sidewalk", icon: "\u{1FAA8}" },
  { value: "construction_blockage", label: "Construction Blockage", icon: "\u{1F6A7}" },
  { value: "blocked_ramp", label: "Blocked Ramp", icon: "\u26D4" },
  { value: "overgrown_tree", label: "Overgrown Tree", icon: "\u{1F333}" },
  { value: "other", label: "Other", icon: "\u26A0\uFE0F" },
];

const SEVERITY_COLORS = {
  1: "#FF9999",
  2: "#FF4444",
  3: "#CC0000",
};

const SEVERITY_LABELS = {
  1: { label: "Minor", desc: "Affects wheelchair users (e.g. overgrown tree)" },
  2: { label: "Moderate", desc: "Affects most mobility aid users" },
  3: { label: "Severe", desc: "Blocks all mobility aid users (e.g. construction blockage)" },
};

const DEFAULT_SEVERITY = {
  overgrown_tree: 1,
  rocky_sidewalk: 1,
  blocked_ramp: 2,
  construction_blockage: 3,
  other: 2,
};

const USER_TYPES = [
  "Wheelchair User",
  "Courier",
  "Parent with Stroller",
  "Cyclist",
  "Other",
];

// ── Relative time formatter ──

function relativeTime(dateStr) {
  const now = Date.now();
  const then = new Date(dateStr).getTime();
  const diffSec = Math.round((now - then) / 1000);
  if (diffSec < 60) return "just now";
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin} minute${diffMin === 1 ? "" : "s"} ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr} hour${diffHr === 1 ? "" : "s"} ago`;
  const diffDay = Math.round(diffHr / 24);
  if (diffDay === 1) return "yesterday";
  if (diffDay < 30) return `${diffDay} days ago`;
  const diffMo = Math.round(diffDay / 30);
  if (diffMo < 12) return `${diffMo} month${diffMo === 1 ? "" : "s"} ago`;
  const diffYr = Math.round(diffMo / 12);
  return `${diffYr} year${diffYr === 1 ? "" : "s"} ago`;
}

// ── Overpass helpers ──

const OVERPASS_URL = "https://overpass-api.de/api/interpreter";
const BBOX_MOVE_THRESHOLD = 0.01;

function buildSubwayOverpassQuery(bounds) {
  const { _sw, _ne } = bounds;
  const bbox = `${_sw.lat},${_sw.lng},${_ne.lat},${_ne.lng}`;
  return `[out:json][timeout:15];(node["railway"="station"]["station"="subway"]["wheelchair"="no"](${bbox});node["railway"="station"]["station"="subway"]["wheelchair"="limited"](${bbox}););out body;`;
}

async function fetchInaccessibleSubways(bounds) {
  const query = buildSubwayOverpassQuery(bounds);
  const res = await fetch(OVERPASS_URL, {
    method: "POST",
    body: `data=${encodeURIComponent(query)}`,
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
  });
  if (!res.ok) return [];
  const json = await res.json();
  return json.elements || [];
}

function bboxMovedEnough(prev, curr) {
  if (!prev) return true;
  return (
    Math.abs(prev._sw.lat - curr._sw.lat) > BBOX_MOVE_THRESHOLD ||
    Math.abs(prev._sw.lng - curr._sw.lng) > BBOX_MOVE_THRESHOLD ||
    Math.abs(prev._ne.lat - curr._ne.lat) > BBOX_MOVE_THRESHOLD ||
    Math.abs(prev._ne.lng - curr._ne.lng) > BBOX_MOVE_THRESHOLD
  );
}

// ── Directions & geocoding helpers ──

async function geocode(query) {
  const url = `https://api.mapbox.com/geocoding/v5/mapbox.places/${encodeURIComponent(query)}.json?access_token=${TOKEN}&limit=5`;
  const res = await fetch(url);
  if (!res.ok) return [];
  const json = await res.json();
  return json.features || [];
}

async function fetchDirections(origin, destination, alternatives = true) {
  const coords = `${origin[0]},${origin[1]};${destination[0]},${destination[1]}`;
  const url = `https://api.mapbox.com/directions/v5/mapbox/walking/${coords}?geometries=geojson&alternatives=${alternatives}&overview=full&steps=true&access_token=${TOKEN}`;
  const res = await fetch(url);
  if (!res.ok) return [];
  const json = await res.json();
  return json.routes || [];
}

// ── Geo math ──

function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function routePassesNearHazard(routeCoords, hazards, thresholdMeters = 50) {
  for (const hazard of hazards) {
    for (const [lng, lat] of routeCoords) {
      if (haversineMeters(lat, lng, hazard.lat, hazard.lng) <= thresholdMeters) {
        return true;
      }
    }
  }
  return false;
}

// ── Photo upload helper ──

async function uploadHazardPhoto(file) {
  const ext = file.name.split(".").pop();
  const path = `${crypto.randomUUID()}.${ext}`;
  const { error } = await supabase.storage
    .from("hazard-photos")
    .upload(path, file, { contentType: file.type });
  if (error) {
    console.error("Photo upload error:", error);
    return null;
  }
  const { data } = supabase.storage.from("hazard-photos").getPublicUrl(path);
  return data.publicUrl;
}

// ── Marker factories ──

function createSubwayMarkerEl() {
  const el = document.createElement("div");
  el.style.width = "22px";
  el.style.height = "22px";
  el.style.borderRadius = "50%";
  el.style.border = "2px solid white";
  el.style.backgroundColor = "#facc15";
  el.style.boxShadow = "0 1px 4px rgba(0,0,0,0.25)";
  el.style.cursor = "pointer";
  el.style.display = "flex";
  el.style.alignItems = "center";
  el.style.justifyContent = "center";
  el.style.fontSize = "11px";
  el.style.fontWeight = "700";
  el.style.color = "#92400e";
  el.textContent = "M";
  return el;
}

function createHazardMarkerEl(severity = 2) {
  const el = document.createElement("div");
  el.className = "hazard-marker";
  el.style.width = "28px";
  el.style.height = "28px";
  el.style.borderRadius = "50%";
  el.style.border = "3px solid white";
  el.style.backgroundColor = SEVERITY_COLORS[severity] || SEVERITY_COLORS[2];
  el.style.boxShadow = "0 2px 6px rgba(0,0,0,0.3)";
  el.style.cursor = "pointer";
  return el;
}

function createWaypointMarkerEl(label) {
  const el = document.createElement("div");
  el.style.width = "32px";
  el.style.height = "32px";
  el.style.borderRadius = "50%";
  el.style.border = "3px solid white";
  el.style.backgroundColor = label === "A" ? "#16a34a" : "#dc2626";
  el.style.boxShadow = "0 2px 8px rgba(0,0,0,0.35)";
  el.style.display = "flex";
  el.style.alignItems = "center";
  el.style.justifyContent = "center";
  el.style.color = "white";
  el.style.fontWeight = "700";
  el.style.fontSize = "14px";
  el.style.fontFamily = "system-ui, sans-serif";
  el.textContent = label;
  return el;
}

// ── Search input with suggestions ──

function SearchInput({ placeholder, value, onChange, onSelect, onClickSet, clickActive }) {
  const [suggestions, setSuggestions] = useState([]);
  const [open, setOpen] = useState(false);
  const debounceRef = useRef(null);

  function handleChange(e) {
    const v = e.target.value;
    onChange(v);
    clearTimeout(debounceRef.current);
    if (v.length < 3) {
      setSuggestions([]);
      setOpen(false);
      return;
    }
    debounceRef.current = setTimeout(async () => {
      const results = await geocode(v);
      setSuggestions(results);
      setOpen(results.length > 0);
    }, 350);
  }

  function pick(feature) {
    onChange(feature.place_name);
    onSelect(feature.center);
    setSuggestions([]);
    setOpen(false);
  }

  return (
    <div className="relative">
      <div className="flex gap-1">
        <input
          type="text"
          value={value}
          onChange={handleChange}
          onFocus={() => suggestions.length && setOpen(true)}
          onBlur={() => setTimeout(() => setOpen(false), 200)}
          placeholder={placeholder}
          className="min-w-0 flex-1 rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-900 placeholder:text-gray-400 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
        />
        {onClickSet && (
          <button
            type="button"
            onClick={onClickSet}
            title="Click on map to set"
            className={`shrink-0 rounded-lg border px-2 py-2 text-xs font-medium transition ${
              clickActive
                ? "border-blue-600 bg-blue-600 text-white"
                : "border-gray-300 bg-white text-gray-600 hover:bg-gray-50"
            }`}
          >
            {"\u{1F4CD}"}
          </button>
        )}
      </div>
      {open && (
        <ul className="absolute left-0 right-0 top-full z-50 mt-1 max-h-48 overflow-y-auto rounded-lg border border-gray-200 bg-white shadow-lg">
          {suggestions.map((f) => (
            <li key={f.id}>
              <button
                type="button"
                onMouseDown={() => pick(f)}
                className="w-full px-3 py-2 text-left text-sm text-gray-700 hover:bg-blue-50"
              >
                {f.place_name}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ── Global location search bar ──

function LocationSearchBar({ onFlyTo }) {
  const [query, setQuery] = useState("");
  const [suggestions, setSuggestions] = useState([]);
  const [open, setOpen] = useState(false);
  const debounceRef = useRef(null);

  function handleChange(e) {
    const v = e.target.value;
    setQuery(v);
    clearTimeout(debounceRef.current);
    if (v.length < 3) {
      setSuggestions([]);
      setOpen(false);
      return;
    }
    debounceRef.current = setTimeout(async () => {
      const results = await geocode(v);
      setSuggestions(results);
      setOpen(results.length > 0);
    }, 350);
  }

  function pick(feature) {
    setQuery(feature.place_name);
    onFlyTo(feature.center, feature.bbox);
    setSuggestions([]);
    setOpen(false);
  }

  return (
    <div className="fixed left-1/2 top-4 z-30 w-[calc(100%-2rem)] sm:w-80 md:w-96 max-w-[calc(100%-2rem)] -translate-x-1/2">
      <div className="relative">
        <input
          type="text"
          value={query}
          onChange={handleChange}
          onFocus={() => suggestions.length && setOpen(true)}
          onBlur={() => setTimeout(() => setOpen(false), 200)}
          placeholder="Search a location..."
          className="w-full rounded-full border border-gray-200 bg-white px-5 py-2.5 text-sm text-gray-900 shadow-lg placeholder:text-gray-400 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
        />
        {open && (
          <ul className="absolute left-0 right-0 top-full z-50 mt-1 max-h-56 overflow-y-auto rounded-xl border border-gray-200 bg-white shadow-lg">
            {suggestions.map((f) => (
              <li key={f.id}>
                <button
                  type="button"
                  onMouseDown={() => pick(f)}
                  className="w-full px-4 py-2.5 text-left text-sm text-gray-700 hover:bg-blue-50"
                >
                  {f.place_name}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

// ── Onboarding modal ──

function OnboardingModal({ onComplete }) {
  const [userType, setUserType] = useState("");
  const [shareData, setShareData] = useState(false);

  function handleGetStarted() {
    const prefs = { userType, shareData, onboardedAt: new Date().toISOString() };
    localStorage.setItem("accessmap_onboarded", "true");
    localStorage.setItem("accessmap_prefs", JSON.stringify(prefs));
    onComplete();
  }

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 p-4">
      <div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-2xl">
        <div className="mb-4 text-center">
          <div className="mx-auto mb-2 flex h-14 w-14 items-center justify-center rounded-full bg-blue-100">
            <span className="text-2xl">{"\u267F"}</span>
          </div>
          <h1 className="text-2xl font-bold text-gray-900">AccessMap</h1>
          <p className="mt-1 text-sm text-gray-500">
            Community-powered accessibility navigation. Report hazards, find
            accessible routes, and help make streets safer for everyone.
          </p>
        </div>

        <fieldset className="mb-4">
          <legend className="mb-2 text-sm font-medium text-gray-700">
            I am a:
          </legend>
          <div className="flex flex-wrap gap-2">
            {USER_TYPES.map((type) => (
              <button
                key={type}
                type="button"
                onClick={() => setUserType(type)}
                className={`rounded-full px-3 py-1.5 text-sm font-medium transition ${
                  userType === type
                    ? "bg-blue-600 text-white"
                    : "bg-gray-100 text-gray-700 hover:bg-gray-200"
                }`}
              >
                {type}
              </button>
            ))}
          </div>
        </fieldset>

        <div className="mb-5 rounded-lg bg-gray-50 p-3">
          <label className="flex cursor-pointer items-start gap-3">
            <input
              type="checkbox"
              checked={shareData}
              onChange={(e) => setShareData(e.target.checked)}
              className="mt-0.5 h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
            />
            <div>
              <span className="text-sm font-medium text-gray-800">
                Share anonymous movement data
              </span>
              <p className="mt-0.5 text-xs text-gray-500">
                Help improve routes for everyone. We collect only anonymized
                route preferences and general area usage — never your precise
                location history or personal information.
              </p>
            </div>
          </label>
        </div>

        <button
          onClick={handleGetStarted}
          className="w-full rounded-xl bg-blue-600 px-4 py-3 text-sm font-semibold text-white shadow hover:bg-blue-700 transition"
        >
          Get Started
        </button>
      </div>
    </div>
  );
}

// ── Data dashboard panel ──

function DataDashboard({ onClose }) {
  const [stats, setStats] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    async function load() {
      setLoading(true);
      const { data: allReports, error } = await supabase
        .from("hazard_reports")
        .select("hazard_type, created_at");

      if (error || !allReports) {
        setLoading(false);
        return;
      }

      const total = allReports.length;
      const byCategory = {};
      HAZARD_TYPES.forEach((h) => (byCategory[h.value] = 0));
      const oneDayAgo = Date.now() - 24 * 60 * 60 * 1000;
      let last24h = 0;

      allReports.forEach((r) => {
        byCategory[r.hazard_type] = (byCategory[r.hazard_type] || 0) + 1;
        if (new Date(r.created_at).getTime() > oneDayAgo) last24h++;
      });

      setStats({ total, byCategory, last24h });
      setLoading(false);
    }
    load();
  }, []);

  return (
    <div className="fixed bottom-20 left-4 z-40 w-72 rounded-2xl bg-white p-4 shadow-xl">
      <div className="mb-3 flex items-center justify-between">
        <h2 className="text-sm font-bold text-gray-900">Data Dashboard</h2>
        <button
          onClick={onClose}
          className="text-lg text-gray-400 hover:text-gray-600"
        >
          &#10005;
        </button>
      </div>

      {loading ? (
        <p className="text-center text-sm text-gray-500">Loading stats...</p>
      ) : stats ? (
        <>
          <div className="mb-3 grid grid-cols-2 gap-2">
            <div className="rounded-lg bg-blue-50 p-2 text-center">
              <p className="text-xl font-bold text-blue-700">{stats.total}</p>
              <p className="text-xs text-blue-600">Total Hazards</p>
            </div>
            <div className="rounded-lg bg-amber-50 p-2 text-center">
              <p className="text-xl font-bold text-amber-700">{stats.last24h}</p>
              <p className="text-xs text-amber-600">Last 24h</p>
            </div>
          </div>

          <div className="mb-3 space-y-1.5">
            {HAZARD_TYPES.map((h) => (
              <div key={h.value} className="flex items-center justify-between text-xs">
                <span className="text-gray-600">
                  {h.icon} {h.label}
                </span>
                <span className="font-semibold text-gray-800">
                  {stats.byCategory[h.value] || 0}
                </span>
              </div>
            ))}
          </div>

          <p className="text-center text-[10px] font-medium uppercase tracking-wide text-gray-400">
            Data powering safer routes
          </p>
        </>
      ) : (
        <p className="text-center text-sm text-gray-500">Unable to load data.</p>
      )}
    </div>
  );
}

// ── Map legend ──

function MapLegend() {
  const [open, setOpen] = useState(false);

  return (
    <div className="fixed bottom-[4.5rem] right-4 z-40 sm:bottom-24 sm:right-8">
      <button
        onClick={() => setOpen((o) => !o)}
        className="rounded-full bg-white px-4 py-2 text-xs font-semibold text-gray-700 shadow-lg hover:bg-gray-50 transition"
      >
        {open ? "Hide Legend" : "Legend"}
      </button>

      {open && (
        <div className="absolute bottom-10 right-0 mt-2 w-56 rounded-xl bg-white p-3 shadow-xl">
          <h3 className="mb-2 text-xs font-bold uppercase tracking-wide text-gray-500">
            Map Key
          </h3>
          <div className="space-y-2">
            <LegendItem color="#facc15" label="Inaccessible Subway Station" border />
            <LegendItem color="#FF9999" label="Minor Hazard (Severity 1)" />
            <LegendItem color="#FF4444" label="Moderate Hazard (Severity 2)" />
            <LegendItem color="#CC0000" label="Severe Hazard (Severity 3)" />
          </div>
        </div>
      )}
    </div>
  );
}

function LegendItem({ color, label, border }) {
  return (
    <div className="flex items-center gap-2">
      <span
        className="inline-block h-3.5 w-3.5 shrink-0 rounded-full"
        style={{
          backgroundColor: color,
          border: border ? "2px solid #92400e" : "2px solid white",
          boxShadow: "0 0 0 1px rgba(0,0,0,0.1)",
        }}
      />
      <span className="text-xs text-gray-600">{label}</span>
    </div>
  );
}

// ── Report modal ──

function ReportModal({ lngLat, onClose, onSubmit }) {
  const [hazardType, setHazardType] = useState("");
  const [severity, setSeverity] = useState(2);
  const [description, setDescription] = useState("");
  const [otherLabel, setOtherLabel] = useState("");
  const [photoFile, setPhotoFile] = useState(null);
  const [photoPreview, setPhotoPreview] = useState(null);
  const [submitting, setSubmitting] = useState(false);

  function handleHazardTypeChange(value) {
    setHazardType(value);
    setSeverity(DEFAULT_SEVERITY[value] || 2);
  }

  function handlePhotoChange(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    setPhotoFile(file);
    const reader = new FileReader();
    reader.onload = (ev) => setPhotoPreview(ev.target.result);
    reader.readAsDataURL(file);
  }

  function clearPhoto() {
    setPhotoFile(null);
    setPhotoPreview(null);
  }

  async function handleSubmit(e) {
    e.preventDefault();
    if (!hazardType) return;
    if (hazardType === "other" && !otherLabel.trim()) return;
    setSubmitting(true);

    let photoUrl = null;
    if (photoFile) {
      photoUrl = await uploadHazardPhoto(photoFile);
    }

    const desc =
      hazardType === "other"
        ? [otherLabel.trim(), description].filter(Boolean).join(" \u2014 ")
        : description;

    await onSubmit({ hazardType, severity, description: desc, lngLat, photoUrl });
    setSubmitting(false);
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end md:items-center justify-center bg-black/50 p-0 md:p-4">
      <form
        onSubmit={handleSubmit}
        className="h-full w-full rounded-none bg-white p-5 shadow-xl overflow-y-auto md:max-h-[90vh] md:max-w-lg md:rounded-2xl md:p-8 md:h-auto"
      >
        <h2 className="mb-1 text-xl font-bold text-gray-900">
          Report a Hazard
        </h2>
        <p className="mb-4 text-sm text-gray-500">
          Tap location: {lngLat.lat.toFixed(5)}, {lngLat.lng.toFixed(5)}
        </p>

        <fieldset className="mb-4">
          <legend className="mb-2 text-sm font-medium text-gray-700">
            Hazard type
          </legend>
          <div className="grid grid-cols-2 gap-2">
            {HAZARD_TYPES.map((h) => (
              <button
                key={h.value}
                type="button"
                onClick={() => handleHazardTypeChange(h.value)}
                className={`flex items-center gap-2 rounded-lg border-2 px-3 py-2 text-left text-sm font-medium transition ${
                  hazardType === h.value
                    ? "border-blue-600 bg-blue-50 text-blue-700"
                    : "border-gray-200 bg-white text-gray-700 hover:border-gray-300"
                }`}
              >
                <span className="text-lg">{h.icon}</span>
                {h.label}
              </button>
            ))}
          </div>
        </fieldset>

        {hazardType === "other" && (
          <label className="mb-4 block">
            <span className="mb-1 block text-sm font-medium text-gray-700">
              What kind of hazard? <span className="text-red-500">*</span>
            </span>
            <input
              type="text"
              value={otherLabel}
              onChange={(e) => setOtherLabel(e.target.value)}
              placeholder="e.g. Broken traffic signal, flooding..."
              className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-900 placeholder:text-gray-400 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
            />
          </label>
        )}

        {/* Severity selector */}
        {hazardType && (
          <fieldset className="mb-4">
            <legend className="mb-2 text-sm font-medium text-gray-700">
              Severity
            </legend>
            <div className="space-y-1.5">
              {[1, 2, 3].map((level) => (
                <button
                  key={level}
                  type="button"
                  onClick={() => setSeverity(level)}
                  className={`flex w-full items-center gap-3 rounded-lg border-2 px-3 py-2 text-left text-sm transition ${
                    severity === level
                      ? "border-blue-600 bg-blue-50"
                      : "border-gray-200 bg-white hover:border-gray-300"
                  }`}
                >
                  <span
                    className="inline-block h-4 w-4 shrink-0 rounded-full"
                    style={{ backgroundColor: SEVERITY_COLORS[level] }}
                  />
                  <div>
                    <span className={`font-medium ${severity === level ? "text-blue-700" : "text-gray-800"}`}>
                      {level} &mdash; {SEVERITY_LABELS[level].label}
                    </span>
                    <p className="text-xs text-gray-500">
                      {SEVERITY_LABELS[level].desc}
                    </p>
                  </div>
                </button>
              ))}
            </div>
          </fieldset>
        )}

        {/* Photo upload */}
        <div className="mb-4">
          <span className="mb-1 block text-sm font-medium text-gray-700">
            Photo (optional)
          </span>
          {photoPreview ? (
            <div className="relative inline-block">
              <img
                src={photoPreview}
                alt="Preview"
                className="h-28 w-auto rounded-lg border border-gray-200 object-cover"
              />
              <button
                type="button"
                onClick={clearPhoto}
                className="absolute -right-2 -top-2 flex h-6 w-6 items-center justify-center rounded-full bg-red-500 text-xs text-white shadow hover:bg-red-600"
              >
                &#10005;
              </button>
            </div>
          ) : (
            <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-dashed border-gray-300 px-4 py-3 text-sm text-gray-500 hover:border-gray-400 hover:text-gray-600">
              <span>{"\u{1F4F7}"}</span> Add a photo
              <input
                type="file"
                accept="image/jpeg,image/png,image/heic"
                onChange={handlePhotoChange}
                className="hidden"
              />
            </label>
          )}
        </div>

        <label className="mb-4 block">
          <span className="mb-1 block text-sm font-medium text-gray-700">
            Comments (optional)
          </span>
          <textarea
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            rows={3}
            placeholder="Any extra details about the hazard..."
            className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-900 placeholder:text-gray-400 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
          />
        </label>

        <div className="flex gap-3">
          <button
            type="button"
            onClick={onClose}
            className="flex-1 rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={!hazardType || (hazardType === "other" && !otherLabel.trim()) || submitting}
            className="flex-1 rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
          >
            {submitting ? "Submitting..." : "Submit Report"}
          </button>
        </div>
      </form>
    </div>
  );
}

// ── Main app ──

export default function App() {
  const mapContainer = useRef(null);
  const mapRef = useRef(null);
  const markersRef = useRef([]);
  const subwayMarkersRef = useRef([]);
  const waypointMarkersRef = useRef([]);
  const lastSubwayBboxRef = useRef(null);

  // Onboarding
  const [showOnboarding, setShowOnboarding] = useState(
    () => !localStorage.getItem("accessmap_onboarded")
  );

  // Dashboard
  const [dashboardOpen, setDashboardOpen] = useState(false);

  // Mobile preview
  const [mobilePreview, setMobilePreview] = useState(false);

  // Hazard reporting
  const [reporting, setReporting] = useState(false);
  const [reportLngLat, setReportLngLat] = useState(null);
  const [reports, setReports] = useState([]);
  const [subwayStations, setSubwayStations] = useState([]);

  // Route planning
  const [routePanelOpen, setRoutePanelOpen] = useState(false);
  const [originText, setOriginText] = useState("");
  const [destText, setDestText] = useState("");
  const [originCoord, setOriginCoord] = useState(null);
  const [destCoord, setDestCoord] = useState(null);
  const [routeClickMode, setRouteClickMode] = useState(null);
  const [routeInfo, setRouteInfo] = useState(null);
  const [routeLoading, setRouteLoading] = useState(false);
  const [hazardWarning, setHazardWarning] = useState(false);

  // Fetch existing reports
  const fetchReports = useCallback(async () => {
    const { data, error } = await supabase
      .from("hazard_reports")
      .select("*")
      .order("created_at", { ascending: false });
    if (!error && data) setReports(data);
  }, []);

  // ── Fly to from global search ──

  const handleFlyTo = useCallback((center, bbox) => {
    const map = mapRef.current;
    if (!map) return;
    if (bbox) {
      map.fitBounds(
        [
          [bbox[0], bbox[1]],
          [bbox[2], bbox[3]],
        ],
        { padding: 60, maxZoom: 16 }
      );
    } else {
      map.flyTo({ center, zoom: 15 });
    }
  }, []);

  // ── Draw / clear route on map ──

  const drawRoute = useCallback((map, geometry) => {
    if (map.getSource("route")) {
      map.getSource("route").setData(geometry);
    } else {
      map.addSource("route", { type: "geojson", data: geometry });
      map.addLayer({
        id: "route-line",
        type: "line",
        source: "route",
        layout: { "line-join": "round", "line-cap": "round" },
        paint: {
          "line-color": "#2563eb",
          "line-width": 5,
          "line-opacity": 0.85,
        },
      });
    }
  }, []);

  const clearRoute = useCallback((map) => {
    if (map.getLayer("route-line")) map.removeLayer("route-line");
    if (map.getSource("route")) map.removeSource("route");
  }, []);

  // ── Waypoint markers ──

  const syncWaypointMarkers = useCallback((map, origin, dest) => {
    waypointMarkersRef.current.forEach((m) => m.remove());
    waypointMarkersRef.current = [];
    if (origin) {
      const m = new mapboxgl.Marker({ element: createWaypointMarkerEl("A") })
        .setLngLat(origin)
        .addTo(map);
      waypointMarkersRef.current.push(m);
    }
    if (dest) {
      const m = new mapboxgl.Marker({ element: createWaypointMarkerEl("B") })
        .setLngLat(dest)
        .addTo(map);
      waypointMarkersRef.current.push(m);
    }
  }, []);

  // ── Compute route — safety-first ──

  const computeRoute = useCallback(
    async (origin, destination) => {
      const map = mapRef.current;
      if (!map || !origin || !destination) return;

      setRouteLoading(true);
      setHazardWarning(false);
      setRouteInfo(null);

      const routes = await fetchDirections(origin, destination, true);
      if (routes.length === 0) {
        setRouteLoading(false);
        return;
      }

      let chosen = routes[0];
      const primaryHasHazard = routePassesNearHazard(
        chosen.geometry.coordinates,
        reports
      );

      if (primaryHasHazard) {
        const safeAlt = routes
          .slice(1)
          .find(
            (r) => !routePassesNearHazard(r.geometry.coordinates, reports)
          );
        if (safeAlt) {
          chosen = safeAlt;
        }
        setHazardWarning(true);
      }

      const geojson = {
        type: "Feature",
        geometry: chosen.geometry,
      };

      drawRoute(map, geojson);
      setRouteInfo({
        distance: (chosen.distance / 1000).toFixed(1),
        duration: Math.round(chosen.duration / 60),
        rerouted: primaryHasHazard,
      });

      const coords = chosen.geometry.coordinates;
      const routeBounds = coords.reduce(
        (b, c) => b.extend(c),
        new mapboxgl.LngLatBounds(coords[0], coords[0])
      );
      map.fitBounds(routeBounds, { padding: 80 });

      setRouteLoading(false);
    },
    [reports, drawRoute]
  );

  useEffect(() => {
    if (originCoord && destCoord) {
      computeRoute(originCoord, destCoord);
    }
  }, [originCoord, destCoord, computeRoute]);

  useEffect(() => {
    const map = mapRef.current;
    if (map) syncWaypointMarkers(map, originCoord, destCoord);
  }, [originCoord, destCoord, syncWaypointMarkers]);

  // ── Initialize map — default NYC ──

  useEffect(() => {
    const map = new mapboxgl.Map({
      container: mapContainer.current,
      style: "mapbox://styles/mapbox/streets-v12",
      center: [-74.006, 40.7128],
      zoom: 13,
    });

    map.on("error", (e) => console.error("Mapbox error:", e.error || e));

    map.addControl(new mapboxgl.NavigationControl(), "top-left");
    map.addControl(
      new mapboxgl.GeolocateControl({
        positionOptions: { enableHighAccuracy: true },
        trackUserLocation: true,
      }),
      "top-left"
    );

    mapRef.current = map;
    fetchReports();

    return () => {
      mapRef.current = null;
      map.remove();
    };
  }, [fetchReports]);

  // ── Sync hazard markers with severity colors ──

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    markersRef.current.forEach((m) => m.remove());
    markersRef.current = [];

    reports.forEach((report) => {
      const el = createHazardMarkerEl(report.severity ?? 2);
      const hazard = HAZARD_TYPES.find((h) => h.value === report.hazard_type);
      const timeAgo = relativeTime(report.created_at);
      const sevLabel = SEVERITY_LABELS[report.severity ?? 2];

      const popup = new mapboxgl.Popup({ offset: 18, maxWidth: "260px" }).setHTML(
        `<div style="font-family:system-ui;max-width:240px">
          <strong style="font-size:14px">${hazard?.icon || ""} ${hazard?.label || report.hazard_type}</strong>
          <span style="display:inline-block;margin-left:6px;font-size:11px;padding:1px 6px;border-radius:8px;background:${SEVERITY_COLORS[report.severity ?? 2]};color:white">${sevLabel?.label || "Moderate"}</span>
          ${report.description ? `<p style="margin:4px 0 0;font-size:13px;color:#555">${report.description}</p>` : ""}
          ${report.photo_url ? `<img src="${report.photo_url}" style="margin:6px 0 0;width:100%;max-height:140px;object-fit:cover;border-radius:6px" />` : ""}
          <p style="margin:4px 0 0;font-size:11px;color:#999">${timeAgo}</p>
          <button data-delete-report="${report.id}" style="margin:8px 0 0;width:100%;padding:5px 0;font-size:12px;font-weight:600;color:#dc2626;background:none;border:1px solid #fca5a5;border-radius:6px;cursor:pointer">Delete Report</button>
        </div>`
      );

      popup.on("open", () => {
        const btn = document.querySelector(`[data-delete-report="${report.id}"]`);
        if (btn) {
          btn.onclick = async () => {
            if (!confirm("Are you sure you want to delete this report?")) return;
            const { error } = await supabase.from("hazard_reports").delete().eq("id", report.id);
            if (error) {
              console.error("[AccessMap] Delete error:", error);
              alert("Failed to delete report: " + (error.message || "Unknown error"));
              return;
            }
            marker.remove();
            fetchReports();
          };
        }
      });

      const marker = new mapboxgl.Marker({ element: el })
        .setLngLat([report.lng, report.lat])
        .setPopup(popup)
        .addTo(map);

      markersRef.current.push(marker);
    });
  }, [reports, fetchReports]);

  // ── Map click handler ──

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    function handleClick(e) {
      if (reporting) {
        setReportLngLat(e.lngLat);
        setReporting(false);
        return;
      }
      if (routeClickMode === "origin") {
        setOriginCoord([e.lngLat.lng, e.lngLat.lat]);
        setOriginText(`${e.lngLat.lat.toFixed(5)}, ${e.lngLat.lng.toFixed(5)}`);
        setRouteClickMode(null);
        return;
      }
      if (routeClickMode === "destination") {
        setDestCoord([e.lngLat.lng, e.lngLat.lat]);
        setDestText(`${e.lngLat.lat.toFixed(5)}, ${e.lngLat.lng.toFixed(5)}`);
        setRouteClickMode(null);
        return;
      }
    }

    map.on("click", handleClick);
    return () => map.off("click", handleClick);
  }, [reporting, routeClickMode]);

  // ── Cursor style ──

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const canvas = map.getCanvas?.();
    if (!canvas) return;
    canvas.style.cursor = reporting || routeClickMode ? "crosshair" : "";
  }, [reporting, routeClickMode]);

  // ── Fetch inaccessible subway stations on map move ──

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    let aborted = false;

    async function onMoveEnd() {
      const bounds = map.getBounds();
      if (!bboxMovedEnough(lastSubwayBboxRef.current, bounds)) return;
      lastSubwayBboxRef.current = bounds;
      const stations = await fetchInaccessibleSubways(bounds);
      if (!aborted) setSubwayStations(stations);
    }

    map.on("moveend", onMoveEnd);
    if (map.loaded()) {
      onMoveEnd();
    } else {
      map.once("load", onMoveEnd);
    }

    return () => {
      aborted = true;
      map.off("moveend", onMoveEnd);
    };
  }, []);

  // ── Sync subway station markers ──

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    subwayMarkersRef.current.forEach((m) => m.remove());
    subwayMarkersRef.current = [];

    subwayStations.forEach((station) => {
      const el = createSubwayMarkerEl();
      const name = station.tags?.name || "Subway Station";
      const wheelchair = station.tags?.wheelchair || "no";

      const popup = new mapboxgl.Popup({ offset: 14 }).setHTML(
        `<div style="font-family:system-ui;max-width:200px">
          <strong style="font-size:14px">\u{1F687} ${name}</strong>
          <p style="margin:4px 0 0;font-size:12px;color:#ca8a04">
            Wheelchair: ${wheelchair}
          </p>
          <p style="margin:4px 0 0;font-size:11px;color:#999">Inaccessible station</p>
        </div>`
      );

      const marker = new mapboxgl.Marker({ element: el })
        .setLngLat([station.lon, station.lat])
        .setPopup(popup)
        .addTo(map);

      subwayMarkersRef.current.push(marker);
    });
  }, [subwayStations]);

  // ── Hazard report submit (with severity) ──

  async function handleReportSubmit({ hazardType, severity, description, lngLat, photoUrl }) {
    console.log("[AccessMap] handleReportSubmit called", { hazardType, severity, description, lngLat, photoUrl });
    console.log("[AccessMap] Supabase URL:", import.meta.env.VITE_SUPABASE_URL);
    console.log("[AccessMap] Supabase key present:", !!import.meta.env.VITE_SUPABASE_ANON_KEY);

    const payload = {
      hazard_type: hazardType,
      severity: severity,
      description: description || null,
      photo_url: photoUrl || null,
      lat: lngLat.lat,
      lng: lngLat.lng,
    };
    console.log("[AccessMap] Inserting payload:", payload);

    const { data, error } = await supabase.from("hazard_reports").insert(payload).select();

    if (error) {
      console.error("[AccessMap] Supabase insert error:", JSON.stringify(error, null, 2));
      console.error("[AccessMap] Error code:", error.code, "Message:", error.message, "Details:", error.details, "Hint:", error.hint);
      alert("Failed to submit report: " + (error.message || "Unknown error"));
      return;
    }

    console.log("[AccessMap] Insert successful, returned data:", data);
    setReportLngLat(null);
    fetchReports();
  }

  // ── Clear route ──

  function handleClearRoute() {
    const map = mapRef.current;
    if (map) clearRoute(map);
    setOriginCoord(null);
    setDestCoord(null);
    setOriginText("");
    setDestText("");
    setRouteInfo(null);
    setHazardWarning(false);
    setRouteClickMode(null);
    waypointMarkersRef.current.forEach((m) => m.remove());
    waypointMarkersRef.current = [];
  }

  const appContent = (
    <div className="relative w-full" style={{ height: "100vh" }}>
      <div ref={mapContainer} className="w-full" style={{ height: "100vh" }} />

      {/* ── Onboarding modal ── */}
      {showOnboarding && (
        <OnboardingModal onComplete={() => setShowOnboarding(false)} />
      )}

      {/* ── Global location search ── */}
      <LocationSearchBar onFlyTo={handleFlyTo} />

      {/* ── Data dashboard button ── */}
      {!dashboardOpen && (
        <button
          onClick={() => setDashboardOpen(true)}
          className="fixed bottom-20 left-4 z-30 rounded-full bg-white px-4 py-2 text-xs font-semibold text-gray-700 shadow-lg hover:bg-gray-50 transition sm:bottom-4"
        >
          {"\u{1F4CA}"} Stats
        </button>
      )}

      {/* ── Data dashboard panel ── */}
      {dashboardOpen && (
        <DataDashboard onClose={() => setDashboardOpen(false)} />
      )}

      {/* ── Route panel ── */}
      {routePanelOpen && (
        <div className="fixed left-2 right-2 top-14 z-40 rounded-xl bg-white p-3 shadow-xl sm:left-4 sm:right-auto sm:top-16 sm:w-72 sm:rounded-2xl sm:p-4 md:w-80">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-base font-bold text-gray-900">Route</h2>
            <button
              onClick={() => {
                setRoutePanelOpen(false);
                handleClearRoute();
              }}
              className="text-lg text-gray-400 hover:text-gray-600"
            >
              &#10005;
            </button>
          </div>

          <p className="mb-3 flex items-center gap-1.5 rounded-lg bg-emerald-50 px-3 py-1.5 text-xs font-medium text-emerald-700">
            <span>{"\u{1F6E1}\uFE0F"}</span> Safety-first routing enabled
          </p>

          <div className="mb-2 flex flex-col gap-2">
            <SearchInput
              placeholder="Origin \u2014 search or click map"
              value={originText}
              onChange={setOriginText}
              onSelect={(coord) => setOriginCoord(coord)}
              onClickSet={() =>
                setRouteClickMode((m) => (m === "origin" ? null : "origin"))
              }
              clickActive={routeClickMode === "origin"}
            />
            <SearchInput
              placeholder="Destination \u2014 search or click map"
              value={destText}
              onChange={setDestText}
              onSelect={(coord) => setDestCoord(coord)}
              onClickSet={() =>
                setRouteClickMode((m) =>
                  m === "destination" ? null : "destination"
                )
              }
              clickActive={routeClickMode === "destination"}
            />
          </div>

          {routeLoading && (
            <p className="mt-2 text-center text-sm text-gray-500">
              Finding safest route...
            </p>
          )}

          {routeInfo && (
            <div className="mt-3 flex items-center justify-between rounded-lg bg-blue-50 px-3 py-2 text-sm">
              <span className="font-medium text-blue-800">
                {routeInfo.distance} km
              </span>
              <span className="text-blue-600">
                ~{routeInfo.duration} min walk
              </span>
            </div>
          )}

          {routeInfo && (
            <button
              onClick={handleClearRoute}
              className="mt-2 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm font-medium text-gray-600 hover:bg-gray-50"
            >
              Clear route
            </button>
          )}
        </div>
      )}

      {/* ── Hazard warning banner ── */}
      {hazardWarning && (
        <div className="fixed left-1/2 top-16 z-50 flex -translate-x-1/2 items-center gap-2 rounded-full bg-amber-500 px-5 py-2 text-sm font-semibold text-white shadow-lg">
          <span>{"\u26A0\uFE0F"}</span>
          Hazard detected on route — showing safer alternative.
        </div>
      )}

      {/* ── Route click mode banner ── */}
      {routeClickMode && !hazardWarning && (
        <div className="fixed left-1/2 top-16 z-40 -translate-x-1/2 rounded-full bg-gray-900/80 px-5 py-2 text-sm font-medium text-white shadow-lg backdrop-blur">
          Click the map to set your{" "}
          {routeClickMode === "origin" ? "origin" : "destination"}
        </div>
      )}

      {/* ── Map legend ── */}
      <MapLegend />

      {/* ── Floating buttons ── */}
      <div className="fixed bottom-4 right-4 z-40 flex flex-col items-end gap-2 sm:bottom-8 sm:right-8 sm:gap-3">
        {!routePanelOpen && (
          <button
            onClick={() => {
              setRoutePanelOpen(true);
              setReporting(false);
            }}
            className="flex items-center gap-2 rounded-full bg-white px-4 py-2.5 text-xs font-semibold text-gray-800 shadow-lg hover:bg-gray-50 sm:px-6 sm:py-3 sm:text-sm"
          >
            <span className="text-base">{"\u{1F9ED}"}</span> Route
          </button>
        )}
        <button
          onClick={() => {
            setReporting((r) => !r);
            setRouteClickMode(null);
          }}
          className={`flex items-center gap-2 rounded-full px-4 py-2.5 text-xs font-semibold shadow-lg transition sm:px-6 sm:py-3 sm:text-sm ${
            reporting
              ? "bg-red-500 text-white hover:bg-red-600"
              : "bg-blue-600 text-white hover:bg-blue-700"
          }`}
        >
          {reporting ? (
            <>
              <span className="text-base">&#10005;</span> Cancel
            </>
          ) : (
            <>
              <span className="text-base">&#9872;</span> Report Hazard
            </>
          )}
        </button>
      </div>

      {/* ── Tap prompt for reporting ── */}
      {reporting && (
        <div className="fixed left-1/2 top-16 z-40 -translate-x-1/2 rounded-full bg-gray-900/80 px-5 py-2 text-sm font-medium text-white shadow-lg backdrop-blur">
          Tap the map where the hazard is located
        </div>
      )}

      {/* ── Report modal ── */}
      {reportLngLat && (
        <ReportModal
          lngLat={reportLngLat}
          onClose={() => setReportLngLat(null)}
          onSubmit={handleReportSubmit}
        />
      )}
    </div>
  );

  return (
    <>
      {/* ── Mobile preview toggle ── */}
      <button
        onClick={() => setMobilePreview((v) => !v)}
        className="fixed right-4 top-4 z-[200] flex h-10 w-10 items-center justify-center rounded-full bg-white shadow-lg hover:bg-gray-50 transition"
        title={mobilePreview ? "Exit mobile preview" : "Mobile preview"}
      >
        <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-gray-700">
          <rect x="5" y="2" width="14" height="20" rx="2" ry="2" />
          <line x1="12" y1="18" x2="12" y2="18" />
        </svg>
      </button>

      {mobilePreview ? (
        <div className="flex h-screen w-screen items-center justify-center bg-gray-200">
          <div className="relative" style={{ width: 390, height: 844 }}>
            <div
              className="h-full w-full overflow-hidden rounded-3xl border-4 border-gray-800 shadow-2xl"
            >
              <div className="h-full w-full overflow-hidden" style={{ position: "relative" }}>
                {appContent}
              </div>
            </div>
            <button
              onClick={() => setMobilePreview(false)}
              className="absolute -bottom-10 left-1/2 -translate-x-1/2 rounded-full bg-gray-800 px-4 py-1.5 text-xs font-semibold text-white shadow hover:bg-gray-700 transition"
            >
              Exit Mobile View
            </button>
          </div>
        </div>
      ) : (
        appContent
      )}
    </>
  );
}
