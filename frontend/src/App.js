import { Component, useState, useEffect, useCallback, useRef, lazy, Suspense } from "react";
import "@/App.css";
import axios from "axios";
import { Toaster } from "@/components/ui/sonner";
import { toast } from "sonner";
import "leaflet/dist/leaflet.css";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { useDismiss } from "@/lib/useDismiss";
import { dueAlerts, isCancelled } from "@/lib/departures";
import {
  Search,
  Star,
  MapPin,
  Clock,
  ArrowRight,
  Bus,
  Train,
  TramFront,
  Ship,
  RefreshCw,
  Navigation,
  AlertTriangle,
  History,
  LocateFixed,
  Radio,
  X,
  Footprints,
  Bell,
  BellOff,
  Map as MapIcon,
  List,
  ChevronDown,
  Sun,
  Moon,
} from "lucide-react";

const BACKEND_URL = process.env.REACT_APP_BACKEND_URL;
const API = `${BACKEND_URL}/api`;
axios.defaults.timeout = 20000;

const TRANSPORT_MODES = [
  { key: "ALL", label: "Alla", icon: null },
  { key: "BUS", label: "Buss", icon: Bus, color: "text-transit-bus" },
  { key: "METRO", label: "Tunnelbana", icon: Train, color: "text-transit-metro" },
  { key: "TRAIN", label: "Pendeltåg", icon: Train, color: "text-transit-train" },
  { key: "TRAM", label: "Spårvagn", icon: TramFront, color: "text-transit-tram" },
  { key: "SHIP", label: "Båt", icon: Ship, color: "text-transit-ship" },
];

// Line badge component
const METRO_LINE_COLOR = { 10: "blue", 11: "blue", 13: "red", 14: "red", 17: "green", 18: "green", 19: "green" };

const LineBadge = ({ line, mode }) => {
  const metroColor = mode === "METRO" ? METRO_LINE_COLOR[line] : null;
  const modeClass = metroColor ? `line-badge-metro-${metroColor}` : `line-badge-${mode?.toLowerCase() || "bus"}`;
  return (
    <span className={`line-badge ${modeClass}`} data-testid="line-badge">
      {line}
    </span>
  );
};

// Live vehicle positions (Trafiklab realtime, via our backend). One request per entry of `requests`
// ({ at: [times], stop_point_id: [...] } or { at, platform_id }); null skips an entry. Polls while mounted and visible.
const useVehicles = (requests) => {
  const key = JSON.stringify(requests);
  const [state, setState] = useState({ key: "", vehicles: [], routes: [], paths: [], configured: true, failed: false });
  useEffect(() => {
    const reqs = JSON.parse(key);
    let stale = false;
    let timer;
    const load = async () => {
      if (!document.hidden) {
        const res = await Promise.all(reqs.map((params) =>
          params ? axios.get(`${API}/vehicle`, { params, paramsSerializer: { indexes: null } }).then((r) => r.data).catch(() => null) : null));
        if (stale) return;
        const asked = res.filter((_, i) => reqs[i]);
        if (asked.length && asked.every((r) => !r)) {
          // the backend did not answer: keep what we showed, and say so
          setState((prev) => ({ ...(prev.key === key ? prev : { key, vehicles: [], routes: [], paths: [], configured: true }), failed: true }));
        } else {
          setState({ key, vehicles: res.map((r) => r?.vehicle || null), routes: res.map((r) => r?.route || null), paths: res.map((r) => r?.path || null),
            configured: res.every((r) => r?.configured !== false), failed: false });
        }
        // the backend says how soon to ask again: slower while the vehicle is far off
        const polls = reqs.map((p, i) => p && (res[i]?.poll || 15)).filter(Boolean);
        timer = setTimeout(load, (polls.length ? Math.min(...polls) : 15) * 1000);
        return;
      }
      timer = setTimeout(load, 15000);
    };
    const onVisible = () => { if (!document.hidden) { clearTimeout(timer); load(); } };
    document.addEventListener("visibilitychange", onVisible);
    load();
    return () => { stale = true; clearTimeout(timer); document.removeEventListener("visibilitychange", onVisible); };
  }, [key]);
  return { ...state, loaded: state.key === key };
};

const VehicleNote = ({ children }) => <p className="text-xs text-muted-foreground py-2" role="status">{children}</p>;

// Where the vehicle of one departure is right now
const VehicleBox = ({ departure, stop }) => {
  const { vehicles, routes, paths, loaded, configured, failed } = useVehicles([
    { at: [departure.expected || departure.scheduled], stop_point_id: [departure.stop_point_id], line: departure.line, mode: departure.transport_mode },
  ]);
  const vehicle = vehicles[0];
  const route = routes[0]?.length > 1 ? routes[0] : null;
  if (!loaded) return <VehicleNote>Letar efter fordonet...</VehicleNote>;
  if (!configured) return <VehicleNote>Livepositioner är inte aktiverade.</VehicleNote>;
  if (!vehicle && !route && failed) return <VehicleNote>Kunde inte hämta fordonets position. Försöker igen.</VehicleNote>;
  if (!vehicle && !route) return <VehicleNote>Ingen live-position hittades för den här avgången. Fordonet kanske inte har startat ännu.</VehicleNote>;
  return (
    <div className="pt-2">
      <div className="h-56 rounded overflow-hidden">
        <MapBox label={`Karta över linje ${departure.line} mot ${departure.destination}`}>
          <VehicleMap vehicle={vehicle} route={route} path={paths[0]} mode={departure.transport_mode} stop={stop} />
        </MapBox>
      </div>
      {route && (
        <details className="text-xs text-muted-foreground">
          <summary className="min-h-11 flex items-center cursor-pointer">Visa hållplatser ({route.length})</summary>
          <ol className="list-decimal pl-6 pb-2 space-y-0.5">
            {route.map((p, k) => <li key={k}>{p.name}</li>)}
          </ol>
        </details>
      )}
      <VehicleNote>
        {vehicle ? "Gul pil: fordonet just nu. " : "Fordonets position hittades inte. "}
        {route && "Linjen visar återstående hållplatser. "}Uppdateras var 15:e sekund.
      </VehicleNote>
    </div>
  );
};

// The trip map with the live vehicle of each leg
const TripMapLive = ({ legs }) => {
  const { vehicles } = useVehicles(legs.map((leg) => {
    const all = (leg.stops || []).filter((s) => s.platform_id && s.time);
    const ended = all.length && new Date(all[all.length - 1].time) < Date.now(); // vehicle is past this leg
    const stops = all.slice(0, 8);
    return stops.length && !ended && leg.transport_mode !== "OTHER"
      ? { at: stops.map((s) => s.time), platform_id: stops.map((s) => s.platform_id) }
      : null;
  }));
  const live = vehicles.filter(Boolean).length;
  return (
    <>
      <MapBox label="Karta över resan">
        <TripMap legs={legs} vehicles={vehicles} />
      </MapBox>
      {live > 0 && <span className="sr-only" role="status">{live} fordon visas live på kartan</span>}
    </>
  );
};

// Departure row component
const DepartureRow = ({ departure, onToggleAlert, isAlerted, stop }) => {
  const [showVehicle, setShowVehicle] = useState(false);
  const hasDeviation = departure.deviations && departure.deviations.length > 0;
  const cancelled = isCancelled(departure);
  const alertLabel = `${isAlerted ? "Ta bort bevakning" : "Bevaka avgång"} för linje ${departure.line} mot ${departure.destination}`;
  return (
    <div
      className="departure-row flex flex-wrap items-center gap-2 sm:gap-4 p-[min(0.75rem,3vw)] sm:p-4 border-b border-border"
      data-testid="departure-board-row"
    >
      <LineBadge line={departure.line} mode={departure.transport_mode} />
      <div className="flex-1 min-w-[6rem]">
        <div className="flex items-center gap-2">
          <span className="min-w-0 text-foreground font-medium break-words">{departure.destination}</span>
          {hasDeviation && <AlertTriangle className="w-4 h-4 text-highlight flex-shrink-0" aria-hidden="true" />}
        </div>
        {cancelled && <p className="text-xs font-bold text-danger mt-0.5">Inställd</p>}
        {hasDeviation && !/^inställd\.?$/i.test(departure.deviations[0]) && (
          <p className="text-xs text-highlight line-clamp-2 mt-0.5">{departure.deviations[0]}</p>
        )}
      </div>
      <div className="ml-auto flex items-center gap-1 sm:gap-3">
        {departure.stop_point_id && !cancelled && (
          <button
            onClick={() => setShowVehicle((v) => !v)}
            className={`icon-btn ${showVehicle ? "text-highlight" : "text-muted-foreground hover:text-foreground"}`}
            title="Visa fordonet på karta"
            aria-label={`Visa fordonet för linje ${departure.line} mot ${departure.destination} på karta`}
            aria-expanded={showVehicle}
          >
            <Radio className="w-4 h-4" />
          </button>
        )}
        {onToggleAlert && !cancelled && (
          <button
            onClick={() => onToggleAlert(departure)}
            className={`icon-btn ${isAlerted ? "text-highlight" : "text-muted-foreground hover:text-foreground"}`}
            title={isAlerted ? "Ta bort bevakning" : "Bevaka avgång"}
            aria-label={alertLabel}
            aria-pressed={isAlerted}
            data-testid="departure-alert-toggle"
          >
            {isAlerted ? <Bell className="w-4 h-4" /> : <BellOff className="w-4 h-4" />}
          </button>
        )}
        <span className={`time-display text-2xl sm:text-3xl ${cancelled ? "line-through text-muted-foreground" : "text-foreground"}`}>
          {departure.display_time}
        </span>
      </div>
      {showVehicle && <div className="w-full basis-full"><VehicleBox departure={departure} stop={stop} /></div>}
    </div>
  );
};

// Skeleton loading
const DepartureSkeleton = () => (
  <div className="flex items-center gap-4 p-4 border-b border-border">
    <div className="skeleton w-12 h-8" />
    <div className="flex-1 space-y-2">
      <div className="skeleton w-3/4 h-4" />
      <div className="skeleton w-1/2 h-3" />
    </div>
    <div className="skeleton w-16 h-8" />
  </div>
);

// Stop name with locality display
const StopName = ({ name, locality, className = "" }) => (
  <span className={`min-w-0 break-words ${className}`}>
    {name}
    {locality && <span className="text-muted-foreground ml-1 text-xs">({locality})</span>}
  </span>
);

const SEARCH_FAILED = "Sökningen misslyckades. Kontrollera anslutningen och försök igen.";

// Arrow keys move between a search input and its results
const arrowKeys = (e) => {
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  const items = [...e.currentTarget.querySelectorAll("input, [data-result]")];
  const i = items.indexOf(e.target);
  if (i < 0) return;
  e.preventDefault();
  items[i + (e.key === "ArrowDown" ? 1 : -1)]?.focus();
};

// Tells screen readers what a search returned; stays mounted so changes are announced
const SearchStatus = ({ query, search }) => {
  const n = search.results.length;
  let message = "";
  if (query.length >= 2 && !search.searching) {
    if (search.error) message = SEARCH_FAILED;
    else message = n ? `${n} ${n === 1 ? "hållplats" : "hållplatser"} hittades` : "Inga hållplatser hittades";
  }
  return <p className="sr-only" role="status">{message}</p>;
};

// Trip planner origin / destination field with suggestions
const StopField = ({ id, label, placeholder, testId, stop, setStop, query, setQuery, search }) => {
  const [open, setOpen] = useState(false);
  const [mapId, setMapId] = useState(null);
  const ref = useDismiss(useCallback(() => setOpen(false), []));
  return (
  <div className="space-y-2 min-w-0">
    <label htmlFor={id} className="small-label">{label}</label>
    <div ref={ref} className="relative" onKeyDown={arrowKeys}>
      <Input
        id={id}
        autoComplete="off"
        value={stop ? `${stop.name}${stop.locality ? ` (${stop.locality})` : ""}` : query}
        onChange={(e) => { setQuery(e.target.value); setStop(null); setOpen(true); }}
        onFocus={() => setOpen(true)}
        onKeyDown={(e) => {
          if (e.key === "Escape") setQuery("");
          if (e.key === "Enter" && !stop && !search.searching && search.results[0]) { setStop(search.results[0]); setQuery(""); }
        }}
        placeholder={placeholder}
        className="bg-secondary border-border text-foreground text-base h-12 pr-12"
        data-testid={testId}
      />
      {(stop || query) && (
        <button type="button" onClick={() => { setStop(null); setQuery(""); }}
          aria-label={`Rensa ${label.toLowerCase()}`}
          className="icon-btn absolute right-0.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground">
          <X className="w-4 h-4" />
        </button>
      )}
      {open && !stop && search.results.length > 0 && (
        <div className="absolute top-full left-0 right-0 z-10 mt-1 bg-card border border-border rounded-lg max-h-48 overflow-y-auto">
          {search.results.map((s) => (
            <div key={s.id}>
              <div className="flex items-center">
                <button type="button" data-result
                  onClick={() => { setStop(s); setQuery(""); }}
                  className="flex-1 min-w-0 text-left min-h-11 px-4 py-3 hover:bg-secondary flex items-center gap-2">
                  <MapPin className="w-4 h-4 text-muted-foreground flex-shrink-0" aria-hidden="true" />
                  <StopName name={s.name} locality={s.locality} className="text-foreground text-sm" />
                </button>
                <ShowOnMap stop={s} open={mapId === s.id} onToggle={() => setMapId(mapId === s.id ? null : s.id)} />
              </div>
              {mapId === s.id && <StopMapBox stop={s} />}
            </div>
          ))}
        </div>
      )}
    </div>
    {!stop && !search.searching && query.length >= 2 && search.results.length === 0 && (
      <p className="text-sm text-muted-foreground" aria-hidden="true">{search.error ? SEARCH_FAILED : "Inga hållplatser hittades"}</p>
    )}
    <SearchStatus query={stop ? "" : query} search={search} />
  </div>
  );
};

// ── Hooks ──────────────────────────────────────────

// Favorites hook
const useFavorites = () => {
  const [favorites, setFavorites] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem("sl-favorites") || "[]");
    } catch { return []; }
  });

  const addFavorite = useCallback((stop) => {
    setFavorites((prev) => {
      if (prev.some((f) => f.id === stop.id)) return prev;
      const updated = [...prev, stop];
      localStorage.setItem("sl-favorites", JSON.stringify(updated));
      toast.success(`${stop.name} tillagd i favoriter`);
      return updated;
    });
  }, []);

  const removeFavorite = useCallback((stopId) => {
    setFavorites((prev) => {
      const updated = prev.filter((f) => f.id !== stopId);
      localStorage.setItem("sl-favorites", JSON.stringify(updated));
      toast.info("Borttagen från favoriter");
      return updated;
    });
  }, []);

  const isFavorite = useCallback((stopId) => favorites.some((f) => f.id === stopId), [favorites]);
  return { favorites, addFavorite, removeFavorite, isFavorite };
};

// Recent searches hook
const useRecentSearches = () => {
  const [recents, setRecents] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem("sl-recent-searches") || "[]");
    } catch { return []; }
  });

  const addRecent = useCallback((stop) => {
    setRecents((prev) => {
      const filtered = prev.filter((r) => r.id !== stop.id);
      const updated = [stop, ...filtered].slice(0, 8);
      localStorage.setItem("sl-recent-searches", JSON.stringify(updated));
      return updated;
    });
  }, []);

  const clearRecents = useCallback(() => {
    localStorage.removeItem("sl-recent-searches");
    setRecents([]);
  }, []);

  return { recents, addRecent, clearRecents };
};

// Leaflet (about 40 kB gzipped) loads only when a map is first shown
const NearbyMap = lazy(() => import("@/Maps").then((m) => ({ default: m.NearbyMap })));
const TripMap = lazy(() => import("@/Maps").then((m) => ({ default: m.TripMap })));
const VehicleMap = lazy(() => import("@/Maps").then((m) => ({ default: m.VehicleMap })));
const StopMap = lazy(() => import("@/Maps").then((m) => ({ default: m.StopMap })));

// Pin button + inline map: stops often share a name, the map shows which one is meant
const ShowOnMap = ({ stop, open, onToggle }) =>
  stop.lat && stop.lon ? (
    <button
      type="button"
      onClick={onToggle}
      className={`icon-btn hover:bg-secondary ${open ? "text-foreground" : "text-muted-foreground"}`}
      aria-label={`${open ? "Dölj" : "Visa"} ${stop.name} på karta`}
      aria-expanded={open}
    >
      <MapPin className="w-4 h-4" />
    </button>
  ) : null;
const StopMapBox = ({ stop }) => (
  <div className="h-40 rounded overflow-hidden mx-1 mb-1">
    <MapBox label={`Karta över ${stop.name}`}>
      <StopMap stop={stop} />
    </MapBox>
  </div>
);
const MapFallback = () => (
  <div className="h-full w-full flex items-center justify-center text-sm text-muted-foreground" role="status">Laddar karta...</div>
);

// A map chunk that fails to load (offline, new deploy) would unmount the whole app without this
class MapErrorBoundary extends Component {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="h-full w-full flex flex-col items-center justify-center gap-2 p-4 text-center text-sm text-muted-foreground" role="alert">
        Kartan kunde inte laddas.
        <button type="button" onClick={() => window.location.reload()} className="min-h-11 px-4 rounded border border-border text-foreground hover:bg-secondary">
          Ladda om sidan
        </button>
      </div>
    );
  }
}

// Every map: named for screen readers, a load failure stays inside its box
const MapBox = ({ label, children }) => (
  <div className="h-full w-full" role="region" aria-label={label}>
    <MapErrorBoundary>
      <Suspense fallback={<MapFallback />}>{children}</Suspense>
    </MapErrorBoundary>
  </div>
);

// Debounced, abortable stop search; stops the user picked before (`recents`, newest first) come first
const useStopSearch = (query, recents) => {
  const [state, setState] = useState({ query: "", results: [], error: false });

  useEffect(() => {
    if (query.length < 2) return;
    const abort = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const r = await axios.get(`${API}/stops/search`, { params: { q: query }, signal: abort.signal });
        if (!abort.signal.aborted) setState({ query, results: r.data, error: false });
      } catch (e) {
        if (!abort.signal.aborted) setState({ query, results: [], error: true });
      }
    }, 250);
    return () => { clearTimeout(timer); abort.abort(); };
  }, [query]);

  const active = query.length >= 2;
  const searching = active && state.query !== query;
  const rank = (stop) => {
    const i = recents.findIndex((r) => r.id === stop.id);
    return i < 0 ? recents.length : i;
  };
  const results = active ? [...state.results].sort((a, b) => rank(a) - rank(b)) : [];
  return { results, searching, error: active && !searching && state.error };
};

// Notification hook for departure alerts
const useNotifications = () => {
  const [permission, setPermission] = useState(
    typeof Notification !== "undefined" ? Notification.permission : "denied"
  );
  const [alerts, setAlerts] = useState(() => {
    try { return JSON.parse(localStorage.getItem("sl-alerts") || "[]"); }
    catch { return []; }
  });

  const requestPermission = useCallback(async () => {
    if (typeof Notification === "undefined") return "denied";
    const perm = await Notification.requestPermission();
    setPermission(perm);
    return perm;
  }, []);

  const addAlert = useCallback((stopId, stopName, line, destination, mode) => {
    setAlerts((prev) => {
      const key = `${stopId}-${line}-${destination}`;
      if (prev.some((a) => a.key === key)) return prev;
      const updated = [...prev, { key, stopId, stopName, line, destination, mode, createdAt: Date.now() }];
      localStorage.setItem("sl-alerts", JSON.stringify(updated));
      toast.success(`Bevakning på för linje ${line} → ${destination}`);
      return updated;
    });
  }, []);

  const removeAlert = useCallback((key) => {
    setAlerts((prev) => {
      const updated = prev.filter((a) => a.key !== key);
      localStorage.setItem("sl-alerts", JSON.stringify(updated));
      toast.info("Bevakning borttagen");
      return updated;
    });
  }, []);

  const hasAlert = useCallback((stopId, line, destination) => {
    const key = `${stopId}-${line}-${destination}`;
    return alerts.some((a) => a.key === key);
  }, [alerts]);

  const seen = useRef(new Set());

  // Poll every watched stop, not only the one on screen. Works while the app is open.
  useEffect(() => {
    if (permission !== "granted" || alerts.length === 0) return;
    const check = () => {
      [...new Set(alerts.map((a) => a.stopId))].forEach(async (stopId) => {
        try {
          const { data } = await axios.get(`${API}/departures/${stopId}`);
          dueAlerts(alerts, stopId, data.departures || [], seen.current).forEach((dep) => {
            const title = `Linje ${dep.line} → ${dep.destination}`;
            const body = `Avgår ${dep.display_time} från ${alerts.find((a) => a.stopId === stopId).stopName}`;
            try {
              new Notification(title, { body, icon: "/favicon.svg", tag: `${stopId}-${dep.line}-${dep.scheduled}` });
            } catch {
              // some mobile browsers only allow notifications from a service worker
              toast.info(title, { description: body });
            }
          });
        } catch (e) {
          console.error("Alert check failed:", e);
        }
      });
    };
    check();
    const interval = setInterval(check, 15000);
    return () => clearInterval(interval);
  }, [alerts, permission]);

  return { permission, alerts, requestPermission, addAlert, removeAlert, hasAlert };
};

// ── Main Component ──────────────────────────────────────────

function useTheme() {
  const [light, setLight] = useState(() => document.documentElement.classList.contains("light"));
  const toggle = () => {
    const next = !light;
    document.documentElement.classList.toggle("light", next);
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", next ? "#fafafa" : "#0a0a0a");
    try { localStorage.setItem("sl-theme", next ? "light" : "dark"); } catch { /* private mode */ }
    setLight(next);
  };
  return [light, toggle];
}

const Home = () => {
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedStop, setSelectedStop] = useState(null);
  const [board, setBoard] = useState({ stopId: null, departures: [], error: false, updatedAt: null });
  const [refreshKey, setRefreshKey] = useState(0);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [activeTab, setActiveTab] = useState("departures");
  const [modeFilter, setModeFilter] = useState("ALL");
  const [searchOpen, setSearchOpen] = useState(false);
  const [resultMapId, setResultMapId] = useState(null); // search result whose map is open
  const [boardMapOpen, setBoardMapOpen] = useState(false);
  const searchRef = useDismiss(useCallback(() => setSearchOpen(false), []));

  // Trip planner state
  const [tripFrom, setTripFrom] = useState(null);
  const [tripTo, setTripTo] = useState(null);
  const [tripFromQuery, setTripFromQuery] = useState("");
  const [tripToQuery, setTripToQuery] = useState("");
  const [trips, setTrips] = useState([]);
  const [isLoadingTrips, setIsLoadingTrips] = useState(false);
  const [tripDate, setTripDate] = useState("");
  const [tripTime, setTripTime] = useState("");
  const [tripTimeType, setTripTimeType] = useState("departure");
  const [tripTransportModes, setTripTransportModes] = useState([]);
  const [selectedTrip, setSelectedTrip] = useState(null);
  const [tripError, setTripError] = useState(false);

  // results belong to the stops they were searched for
  useEffect(() => { setTrips([]); setSelectedTrip(null); setTripError(false); }, [tripFrom, tripTo]);

  // Nearby stops state
  const [nearbyStops, setNearbyStops] = useState([]);
  const [isLoadingNearby, setIsLoadingNearby] = useState(false);
  const [locationError, setLocationError] = useState(null);
  const [userLocation, setUserLocation] = useState(null);
  const [nearbyView, setNearbyView] = useState("map"); // "map" or "list"

  const [light, toggleTheme] = useTheme();
  const { recents, addRecent, clearRecents } = useRecentSearches();
  const search = useStopSearch(searchQuery, recents);
  const fromSearch = useStopSearch(tripFrom ? "" : tripFromQuery, recents);
  const toSearch = useStopSearch(tripTo ? "" : tripToQuery, recents);

  const { favorites, addFavorite, removeFavorite, isFavorite } = useFavorites();
    const { permission: notifPerm, alerts, requestPermission, addAlert, removeAlert, hasAlert } = useNotifications();

  // Restore the last station, else T-Centralen
  useEffect(() => {
    let stop = null;
    try { stop = JSON.parse(localStorage.getItem("sl-last-station")); } catch { /* ignore */ }
    if (stop) { setSelectedStop(stop); return; }
    axios.get(`${API}/stops/search`, { params: { q: "T-Centralen" } })
      .then((r) => {
        const found = r.data?.find((s) => /t[- ]centralen/i.test(s.name));
        if (found) setSelectedStop((prev) => prev || found);
      })
      .catch((e) => console.error("Failed to get default station:", e));
  }, []);

  // The only place the board is loaded: on stop change, manual refresh and every 15 s
  useEffect(() => {
    const stopId = selectedStop?.id;
    if (!stopId) return;
    let mounted = true;
    const load = async () => {
      try {
        const { data } = await axios.get(`${API}/departures/${stopId}`);
        if (!mounted) return;
        const deps = data.departures || [];
        setBoard({ stopId, departures: deps, error: false, updatedAt: Date.now() });
        // an empty response only carries a placeholder name
        if (deps.length) setSelectedStop((prev) => (prev ? { ...prev, name: data.site_name } : prev));
      } catch (e) {
        console.error("Failed to fetch departures:", e);
        if (!mounted) return;
        setBoard((prev) => prev.stopId === stopId
          ? { ...prev, error: true }
          : { stopId, departures: [], error: true, updatedAt: null });
      } finally {
        if (mounted) setIsRefreshing(false);
      }
    };
    // a hidden tab does not poll; it refreshes when you come back
    const refreshIfVisible = () => { if (!document.hidden) load(); };
    load();
    const interval = setInterval(refreshIfVisible, 15000);
    document.addEventListener("visibilitychange", refreshIfVisible);
    return () => {
      mounted = false;
      clearInterval(interval);
      document.removeEventListener("visibilitychange", refreshIfVisible);
    };
  }, [selectedStop?.id, refreshKey]);

  const refreshBoard = () => { setIsRefreshing(true); setRefreshKey((k) => k + 1); };

  const isLoadingDepartures = Boolean(selectedStop) && board.stopId !== selectedStop.id;
  const departures = isLoadingDepartures ? [] : board.departures;
  const boardError = !isLoadingDepartures && board.error;
  const updatedAt = isLoadingDepartures ? null : board.updatedAt;
  const updatedTime = updatedAt && new Date(updatedAt).toLocaleTimeString("sv-SE", { hour: "2-digit", minute: "2-digit" });

  // Handle stop selection - always go to departures
  const handleSelectStop = (stop) => {
    setSelectedStop(stop);
    localStorage.setItem("sl-last-station", JSON.stringify(stop));
    addRecent(stop);
    setSearchQuery("");
    setSearchOpen(false);
    setModeFilter("ALL");
    setActiveTab("departures");
  };

  const toggleAlert = async (dep) => {
    const { line, destination, transport_mode } = dep;
    if (hasAlert(selectedStop.id, line, destination)) {
      removeAlert(`${selectedStop.id}-${line}-${destination}`);
      return;
    }
    if (notifPerm !== "granted" && (await requestPermission()) !== "granted") {
      toast.error("Tillåt notiser i webbläsaren för att bevaka avgångar");
      return;
    }
    addAlert(selectedStop.id, selectedStop.name, line, destination, transport_mode);
  };

  // Fetch nearby stops
  const handleFetchNearby = () => {
    if (!navigator.geolocation) {
      setLocationError("Geolokalisering stöds inte i din webbläsare");
      toast.error("Geolokalisering stöds inte i din webbläsare");
      return;
    }
    
    setIsLoadingNearby(true);
    setLocationError(null);
    
    try {
      navigator.geolocation.getCurrentPosition(
        async (position) => {
          try {
            const { latitude, longitude } = position.coords;
            setUserLocation({ lat: latitude, lon: longitude });
            
            const response = await axios.get(`${API}/nearby`, {
              params: { lat: latitude, lon: longitude, radius: 1000 },
            });
            
            setNearbyStops(response.data.stops || []);
            if (response.data.stops?.length === 0) {
              toast.info("Inga hållplatser hittades i närheten");
            } else {
              toast.success(`Hittade ${response.data.stops.length} hållplatser`);
              setNearbyView("list"); // Default to list view
            }
          } catch (error) {
            console.error('Nearby stops error:', error);
            toast.error("Kunde inte hämta hållplatser i närheten");
            setLocationError("Kunde inte hämta hållplatser");
          } finally {
            setIsLoadingNearby(false);
          }
        },
        (error) => {
          console.error('Geolocation error:', error);
          let errorMessage = "Kunde inte hämta din position.";
          
          switch(error.code) {
            case error.PERMISSION_DENIED:
              errorMessage = "Platsåtkomst nekades. Tillåt platsåtkomst i webbläsaren.";
              break;
            case error.POSITION_UNAVAILABLE:
              errorMessage = "Din position kan inte hämtas just nu. Försök igen.";
              break;
            case error.TIMEOUT:
              errorMessage = "Det tog för lång tid att hämta din position. Försök igen.";
              break;
            default:
              errorMessage = "Okänt fel vid hämtning av position.";
          }
          
          setLocationError(errorMessage);
          toast.error(errorMessage);
          setIsLoadingNearby(false);
        },
        { 
          enableHighAccuracy: false, // Changed to false for better compatibility
          timeout: 15000, // Increased timeout
          maximumAge: 60000 // Allow cached positions
        }
      );
    } catch (error) {
      console.error('Geolocation API error:', error);
      setLocationError("Geolokalisering misslyckades");
      toast.error("Geolokalisering misslyckades");
      setIsLoadingNearby(false);
    }
  };

  // Plan trip
  const handlePlanTrip = async () => {
    if (!tripFrom || !tripTo) { toast.error("Välj både start och mål"); return; }
    setIsLoadingTrips(true);
    setTrips([]);
    setSelectedTrip(null);
    setTripError(false);
    try {
      const originId = tripFrom.global_id || tripFrom.id;
      const destId = tripTo.global_id || tripTo.id;
      const params = { 
        origin_id: originId, 
        dest_id: destId,
      };
      
      if (tripDate) params.date = tripDate;
      if (tripTime) params.time = tripTime;
      if (tripTimeType) params.time_type = tripTimeType;
      if (tripTransportModes.length > 0) params.transport_modes = tripTransportModes.join(",");
      
      const response = await axios.get(`${API}/trips`, { params });
      setTrips(response.data.trips);
      if (response.data.trips.length === 0) toast.info("Inga resor hittades");
    } catch (e) {
      setTripError(true);
    } finally {
      setIsLoadingTrips(false);
    }
  };

  // Filtered departures
  const filteredDepartures = modeFilter === "ALL"
    ? departures
    : departures.filter((d) => d.transport_mode === modeFilter);

  // opening the nearby tab is the request for nearby stops
  const openTab = (tab) => {
    setActiveTab(tab);
    if (tab === "nearby" && nearbyStops.length === 0 && !isLoadingNearby) handleFetchNearby();
  };

  return (
    <div className="min-h-screen bg-background">
      {/* Header with Search */}
      <header className="glass-header px-[min(1rem,4vw)] py-2 sm:py-4">
        <div className="header-layout max-w-screen-xl mx-auto">
          <div className="header-title flex flex-wrap items-center gap-x-4 mb-2 sm:mb-4">
            <div className="flex items-center gap-2">
              <Bus className="w-6 h-6 text-foreground" aria-hidden="true" />
              <h1 className="whitespace-nowrap font-display text-xl sm:text-2xl font-black text-foreground tracking-tight">
                SL Sök
              </h1>
            </div>
            <div className="ml-auto flex items-center gap-4">
              {(updatedAt || boardError) && (
                <div className="flex items-center gap-2" role="status">
                  {/* keyed so the dot pulses once per successful update */}
                  <div key={updatedAt} className={boardError ? "w-2 h-2 rounded-full bg-muted-foreground" : "live-pulse"} />
                  <span className="small-label">{boardError ? "Ingen kontakt" : "Live"}</span>
                </div>
              )}
              <button
                type="button"
                onClick={toggleTheme}
                aria-label={light ? "Byt till mörkt läge" : "Byt till ljust läge"}
                className="icon-btn text-muted-foreground hover:text-foreground"
              >
                {light ? <Moon className="h-5 w-5" aria-hidden="true" /> : <Sun className="h-5 w-5" aria-hidden="true" />}
              </button>
            </div>
          </div>

          {/* Main Search */}
          <div
            ref={searchRef}
            className="header-search relative bg-card border border-border rounded-lg"
            onKeyDown={(e) => {
              arrowKeys(e);
              if (e.key === "Escape") {
                e.currentTarget.querySelector("input").focus();
                setSearchOpen(false);
              }
            }}
          >
            <div className="flex items-center gap-2 px-3">
              <Search className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <input
                type="text"
                autoComplete="off"
                enterKeyHint="search"
                aria-label="Sök station eller hållplats"
                placeholder="Sök hållplats"
                value={searchQuery}
                onChange={(e) => { setSearchQuery(e.target.value); setSearchOpen(true); }}
                onFocus={() => setSearchOpen(true)}
                onClick={() => setSearchOpen(true)}
                onKeyDown={(e) => {
                  if (e.key !== "Enter" || !searchOpen || search.searching) return;
                  const first = searchQuery.length >= 2 ? search.results[0] : recents[0];
                  if (first) handleSelectStop(first);
                }}
                className="h-12 w-full min-w-0 rounded-sm bg-transparent text-base text-foreground placeholder:text-muted-foreground"
                data-testid="global-search-input"
              />
            </div>
            <SearchStatus query={searchOpen ? searchQuery : ""} search={search} />
            <div className={searchOpen ? "header-results absolute top-full left-0 right-0 z-10 mt-1 bg-card border border-border rounded-lg shadow-lg max-h-[min(300px,60vh)] overflow-y-auto" : "hidden"}>
              {search.searching && (
                <div className="flex items-center justify-center gap-2 py-4 text-sm">
                  <RefreshCw className="w-4 h-4 animate-spin" />
                  <span>Söker...</span>
                </div>
              )}
              {!search.searching && searchQuery.length >= 2 && search.results.length === 0 && (
                <p className="py-4 px-3 text-center text-sm" aria-hidden="true">
                  {search.error ? SEARCH_FAILED : "Inga resultat hittades"}
                </p>
              )}
              {/* Search Results */}
              {!search.searching && search.results.length > 0 && (
                <ul className="border-t border-border p-1" aria-label="Hållplatser">
                  {search.results.map((stop) => (
                    <li key={stop.id}>
                     <div className="flex items-center">
                      <button
                        type="button"
                        data-result
                        onClick={() => handleSelectStop(stop)}
                        className="flex-1 min-w-0 min-h-11 flex items-center gap-3 p-3 text-left rounded hover:bg-secondary focus:bg-secondary"
                        data-testid="search-result-item"
                      >
                        <MapPin className="w-4 h-4 text-muted-foreground flex-shrink-0" aria-hidden="true" />
                        <StopName name={stop.name} locality={stop.locality} className="text-foreground text-sm" />
                      </button>
                      <ShowOnMap stop={stop} open={resultMapId === stop.id} onToggle={() => setResultMapId(resultMapId === stop.id ? null : stop.id)} />
                      <button
                        type="button"
                        onClick={() => (isFavorite(stop.id) ? removeFavorite(stop.id) : addFavorite(stop))}
                        className={`favorite-btn icon-btn ${isFavorite(stop.id) ? "active" : "text-muted-foreground"}`}
                        aria-label={isFavorite(stop.id) ? "Ta bort " + stop.name + " från favoriter" : "Lägg till " + stop.name + " i favoriter"}
                        data-testid="favorite-toggle-button"
                      >
                        <Star className="w-4 h-4" fill={isFavorite(stop.id) ? "currentColor" : "none"} />
                      </button>
                     </div>
                     {resultMapId === stop.id && <StopMapBox stop={stop} />}
                    </li>
                  ))}
                </ul>
              )}
              {/* Recent Searches - show when no active search query */}
              {searchQuery.length < 2 && recents.length > 0 && (
                <div className="border-t border-border p-1">
                  <div className="flex items-center justify-between pl-3 text-xs text-muted-foreground">
                    <span id="recents-label">Senaste sökningar</span>
                    <button
                      type="button"
                      onClick={clearRecents}
                      className="min-h-11 px-3 hover:text-foreground transition-colors"
                      aria-label="Rensa senaste sökningar"
                      data-testid="clear-recent-searches"
                    >
                      Rensa
                    </button>
                  </div>
                  <ul aria-labelledby="recents-label">
                    {recents.map((stop) => (
                      <li key={`recent-${stop.id}`}>
                        <button
                          type="button"
                          data-result
                          onClick={() => handleSelectStop(stop)}
                          className="w-full min-h-11 flex items-center gap-3 p-3 text-left rounded hover:bg-secondary focus:bg-secondary"
                          data-testid="recent-search-item"
                        >
                          <History className="w-4 h-4 text-muted-foreground flex-shrink-0" aria-hidden="true" />
                          <StopName name={stop.name} locality={stop.locality} className="text-foreground text-sm" />
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="app-main max-w-screen-xl mx-auto px-[min(1rem,4vw)] py-3 sm:py-6">
        <Tabs value={activeTab} onValueChange={openTab} className="w-full">
          <TabsList className="app-tabs flex flex-wrap w-full sm:inline-flex sm:w-auto h-auto bg-card border border-border p-1 mb-3 sm:mb-6">
            {[
              ["departures", "Avgångar", Clock],
              ["planner", "Reseplanerare", Navigation],
              ["nearby", "Nära mig", LocateFixed],
            ].map(([value, label, Icon]) => (
              <TabsTrigger key={value} value={value} className="flex-auto min-h-11 px-[min(0.5rem,2vw)] sm:px-3 data-[state=active]:bg-primary data-[state=active]:text-primary-foreground">
                <Icon className="hidden min-[400px]:block w-4 h-4 mr-2" aria-hidden="true" />
                {label}
              </TabsTrigger>
            ))}
          </TabsList>

          {/* ── Departures Tab ── */}
          <TabsContent value="departures" className="space-y-6">
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-3 lg:gap-6">
              {/* Favorites: a scrolling strip on phones so departures stay near the top */}
              <div className={`min-w-0 lg:bg-card lg:border lg:border-border lg:rounded-lg lg:p-6 ${favorites.every((f) => f.id === selectedStop?.id) ? "hidden lg:block" : ""}`}>
                <h2 className="sr-only lg:not-sr-only font-display text-lg font-bold text-foreground lg:mb-4 lg:flex items-center gap-2">
                  <Star className="hidden lg:block w-5 h-5 text-highlight" aria-hidden="true" />
                  Favoriter
                </h2>
                {favorites.length === 0 ? (
                  <p className="text-muted-foreground text-sm">Inga favoriter ännu. Sök och spara hållplatser.</p>
                ) : (
                  <div className="flex gap-2 overflow-x-auto p-1 lg:flex-col lg:overflow-visible lg:p-0">
                    {favorites.map((fav) => (
                      <button
                        key={fav.id}
                        onClick={() => handleSelectStop(fav)}
                        aria-current={selectedStop?.id === fav.id ? "true" : undefined}
                        className={`flex-shrink-0 max-w-[90%] lg:max-w-none lg:w-full text-left min-h-11 px-[min(0.75rem,3vw)] py-2 rounded border transition-colors flex items-center gap-2 ${
                          selectedStop?.id === fav.id
                            ? "bg-foreground/10 border-foreground/30"
                            : "bg-secondary border-border hover:border-foreground/20"
                        }`}
                      >
                        <MapPin className="w-4 h-4 text-muted-foreground flex-shrink-0" aria-hidden="true" />
                        <StopName name={fav.name} locality={fav.locality} className="text-foreground text-sm" />
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* Departures Board */}
              <div className="min-w-0 lg:col-span-2 tech-card">
                <div className="board-head p-[min(0.75rem,3vw)] sm:p-4 border-b border-border">
                  <div className="board-title flex flex-wrap items-center justify-between gap-2 mb-2">
                    <div className="flex-1 min-w-[min(10rem,100%)]">
                      <h2 className="font-display text-base sm:text-lg font-bold text-foreground break-words hyphens-auto">
                        {selectedStop ? selectedStop.name : "Välj en hållplats"}
                      </h2>
                      {/* the line keeps its height before the first update, so nothing jumps when data arrives */}
                      {selectedStop && (
                        <p className="text-xs text-muted-foreground min-h-4">{updatedTime ? `Uppdaterad ${updatedTime}` : "\u00a0"}</p>
                      )}
                    </div>
                    {selectedStop && (
                      <div className="ml-auto flex items-center gap-1">
                        <ShowOnMap stop={selectedStop} open={boardMapOpen} onToggle={() => setBoardMapOpen((o) => !o)} />
                        <button onClick={refreshBoard} className="icon-btn hover:bg-secondary" title="Uppdatera" aria-label="Uppdatera avgångar">
                          <RefreshCw className={`w-4 h-4 text-muted-foreground ${isRefreshing ? "animate-spin" : ""}`} />
                        </button>
                        <button
                          onClick={() => isFavorite(selectedStop.id) ? removeFavorite(selectedStop.id) : addFavorite(selectedStop)}
                          className={`favorite-btn icon-btn hover:bg-secondary ${isFavorite(selectedStop.id) ? "active" : "text-muted-foreground"}`}
                          aria-label={isFavorite(selectedStop.id) ? "Ta bort " + selectedStop.name + " från favoriter" : "Lägg till " + selectedStop.name + " i favoriter"}
                          data-testid="favorite-toggle-button"
                        >
                          <Star className="w-4 h-4" fill={isFavorite(selectedStop.id) ? "currentColor" : "none"} />
                        </button>
                      </div>
                    )}
                  </div>

                  {selectedStop && boardMapOpen && <StopMapBox stop={selectedStop} />}

                  {/* Transport Mode Filter */}
                  {isLoadingDepartures && (
                    <div className="flex gap-2" aria-hidden="true">
                      <div className="skeleton h-11 w-20 rounded-full" />
                      <div className="skeleton h-11 w-32 rounded-full" />
                    </div>
                  )}
                  {departures.length > 0 && (
                    <div className="flex flex-wrap gap-2" data-testid="transport-mode-filter">
                      {TRANSPORT_MODES.map((mode) => {
                        const isActive = modeFilter === mode.key;
                        const count = mode.key === "ALL" ? departures.length : departures.filter(d => d.transport_mode === mode.key).length;
                        if (mode.key !== "ALL" && count === 0) return null;
                        return (
                          <button
                            key={mode.key}
                            onClick={() => setModeFilter(mode.key)}
                            className={`flex items-center gap-2 min-h-11 px-3 rounded-full border text-xs font-medium transition-colors flex-shrink-0 ${
                              isActive
                                ? "bg-primary text-primary-foreground border-primary"
                                : "bg-transparent text-foreground/80 border-border hover:border-foreground/30 hover:text-foreground"
                            }`}
                            aria-label={`${mode.label}, ${count} avgångar`}
                            aria-pressed={isActive}
                            data-testid={`filter-${mode.key.toLowerCase()}`}
                          >
                            {mode.icon && <mode.icon className={`w-3 h-3 ${isActive ? "text-primary-foreground" : mode.color}`} />}
                            {mode.label}
                            <span className={isActive ? "text-primary-foreground/70" : "text-muted-foreground"}>{count}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                {boardError && departures.length > 0 && (
                  <p className="p-3 text-sm text-danger border-b border-border" role="alert">
                    Kunde inte uppdatera. Visar avgångar från {updatedTime}.
                  </p>
                )}

                <div className="lg:max-h-[60vh] lg:overflow-y-auto">
                  {!selectedStop ? (
                    <div className="p-8 text-center">
                      <Search className="w-12 h-12 text-muted-foreground mx-auto mb-4" aria-hidden="true" />
                      <p className="text-muted-foreground">Sök efter en hållplats för att se avgångar</p>
                    </div>
                  ) : isLoadingDepartures ? (
                    <div aria-label="Hämtar avgångar" role="status">{[...Array(5)].map((_, i) => <DepartureSkeleton key={i} />)}</div>
                  ) : boardError && departures.length === 0 ? (
                    <div className="p-8 text-center" role="alert">
                      <AlertTriangle className="w-12 h-12 text-danger mx-auto mb-4" aria-hidden="true" />
                      <p className="text-foreground/80 mb-4">Kunde inte hämta avgångar. Kontrollera anslutningen.</p>
                      <Button onClick={refreshBoard} className="h-11">Försök igen</Button>
                    </div>
                  ) : filteredDepartures.length === 0 ? (
                    <div className="p-8 text-center">
                      <Clock className="w-12 h-12 text-muted-foreground mx-auto mb-4" aria-hidden="true" />
                      <p className="text-muted-foreground">
                        {modeFilter !== "ALL" ? "Inga avgångar med valt trafikslag" : "Inga avgångar den närmaste timmen"}
                      </p>
                      {modeFilter !== "ALL" && (
                        <button onClick={() => setModeFilter("ALL")} className="min-h-11 px-3 text-foreground text-sm underline">
                          Visa alla
                        </button>
                      )}
                    </div>
                  ) : (
                    filteredDepartures.map((dep, i) => (
                      <DepartureRow
                        key={`${dep.line}-${dep.destination}-${i}`}
                        departure={dep}
                        isAlerted={hasAlert(selectedStop.id, dep.line, dep.destination)}
                        onToggleAlert={toggleAlert}
                        stop={selectedStop}
                      />
                    ))
                  )}
                </div>
              </div>
            </div>
          </TabsContent>

          {/* ── Trip Planner Tab ── */}
          <TabsContent value="planner" className="space-y-6">
            <div className={`grid gap-6 ${trips.length > 0 ? "grid-cols-1 lg:grid-cols-2" : ""}`}>
              {/* Input Form */}
              <div className="tech-card p-[min(1.5rem,5vw)] sm:p-6">
                <h2 className="font-display text-lg font-bold text-foreground mb-6">Planera din resa</h2>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-6">
                <StopField
                  id="trip-from" label="Från" placeholder="Ange startpunkt..." testId="trip-planner-from-input"
                  stop={tripFrom} setStop={setTripFrom} query={tripFromQuery} setQuery={setTripFromQuery} search={fromSearch}
                />
                <StopField
                  id="trip-to" label="Till" placeholder="Ange slutpunkt..." testId="trip-planner-to-input"
                  stop={tripTo} setStop={setTripTo} query={tripToQuery} setQuery={setTripToQuery} search={toSearch}
                />
              </div>

              {/* Advanced Options */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6">
                <div className="space-y-2">
                  <label htmlFor="trip-date" className="small-label">Datum (valfritt)</label>
                  <Input
                    id="trip-date"
                    type="date"
                    value={tripDate}
                    onChange={(e) => setTripDate(e.target.value)}
                    className="bg-secondary border-border text-foreground h-12"
                  />
                </div>
                <div className="space-y-2">
                  <label htmlFor="trip-time" className="small-label">Tid (valfritt)</label>
                  <Input
                    id="trip-time"
                    type={tripTime ? "time" : "text"}
                    placeholder="HH:MM"
                    value={tripTime}
                    onFocus={(e) => { e.target.type = "time"; }}
                    onBlur={(e) => { if (!tripTime) e.target.type = "text"; }}
                    onChange={(e) => setTripTime(e.target.value)}
                    className="bg-secondary border-border text-foreground h-12"
                  />
                </div>
                <div className="space-y-2">
                  <label htmlFor="trip-time-type" className="small-label">Tidstyp</label>
                  <select
                    id="trip-time-type"
                    value={tripTimeType}
                    onChange={(e) => setTripTimeType(e.target.value)}
                    className="w-full bg-secondary border border-border text-foreground h-12 px-3 rounded"
                  >
                    <option value="departure">Avgång</option>
                    <option value="arrival">Ankomst</option>
                  </select>
                </div>
              </div>

              {/* Transport Mode Filter */}
              <div className="space-y-2 mb-6" role="group" aria-labelledby="trip-modes-label">
                <span id="trip-modes-label" className="small-label block">Trafikslag (valfritt)</span>
                <div className="flex flex-wrap gap-2">
                  {TRANSPORT_MODES.slice(1).map((mode) => (
                    <button
                      key={mode.key}
                      aria-pressed={tripTransportModes.includes(mode.key)}
                      onClick={() => {
                        setTripTransportModes(prev =>
                          prev.includes(mode.key)
                            ? prev.filter(m => m !== mode.key)
                            : [...prev, mode.key]
                        );
                      }}
                      className={`flex items-center gap-1.5 min-h-11 px-3 rounded text-xs font-medium transition-all border ${
                        tripTransportModes.includes(mode.key)
                          ? "bg-primary text-primary-foreground border-primary"
                          : "bg-transparent text-muted-foreground border-border hover:border-foreground/30"
                      }`}
                    >
                      {mode.icon && <mode.icon className={`w-3 h-3 ${tripTransportModes.includes(mode.key) ? "text-primary-foreground" : mode.color}`} />}
                      {mode.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex flex-wrap gap-3">
                <Button onClick={handlePlanTrip} disabled={!tripFrom || !tripTo || isLoadingTrips}
                  className="flex-1 md:w-auto h-auto min-h-12 whitespace-normal font-semibold px-4 sm:px-8"
                  data-testid="trip-planner-submit">
                  {isLoadingTrips ? <><RefreshCw className="w-4 h-4 mr-2 animate-spin" />Söker...</> : <><Search className="w-4 h-4 mr-2" />Sök resa</>}
                </Button>
                <Button 
                  onClick={() => {
                    setTripDate("");
                    setTripTime("");
                    setTripTimeType("departure");
                    setTripTransportModes([]);
                  }}
                  variant="outline"
                  className="h-auto min-h-12 whitespace-normal bg-transparent border-border text-muted-foreground hover:text-foreground hover:border-foreground/30 px-4 sm:px-6"
                >
                  Rensa filter
                </Button>
              </div>
              {tripError && (
                <p className="mt-4 text-sm text-danger" role="alert">
                  Kunde inte söka resan just nu. Försök igen om en stund.
                </p>
              )}
            </div>

            {/* Trip Results */}
            {trips.length > 0 && (
              <div className="tech-card">
                <div className="p-4 border-b border-border">
                  <h3 className="font-display font-bold text-foreground">Resealternativ</h3>
                  <p className="mt-1 text-sm text-muted-foreground">{tripFrom?.name} → {tripTo?.name}</p>
                </div>
                <div className="divide-y divide-border">
                  {trips.map((trip, ti) => (
                    <div key={ti} className={selectedTrip === ti ? "bg-secondary" : ""}>
                      <button
                        type="button"
                        className="block w-full text-left p-4 hover:bg-secondary transition-colors"
                        aria-expanded={selectedTrip === ti}
                        onClick={() => setSelectedTrip(selectedTrip === ti ? null : ti)}
                      >
                        <span className="flex flex-wrap items-center justify-between gap-2 mb-3">
                          <span className="flex flex-wrap items-center gap-3">
                            <span className="time-display text-xl text-foreground">{trip.departure_time}</span>
                            <ArrowRight className="w-4 h-4 text-muted-foreground" aria-label="till" />
                            <span className="time-display text-xl text-foreground">{trip.arrival_time}</span>
                          </span>
                          <span className="flex items-center gap-2 text-xs text-foreground/80">
                            {trip.interchanges > 0 && <span>{trip.interchanges} {trip.interchanges === 1 ? "byte" : "byten"}</span>}
                            <span>{trip.total_duration} min</span>
                            <ChevronDown className={`w-4 h-4 ${selectedTrip === ti ? "rotate-180" : ""}`} aria-hidden="true" />
                          </span>
                        </span>
                        <span className="flex flex-wrap gap-2">
                          {trip.legs.map((leg, li) => (
                            <span key={li} className="flex items-center gap-1">
                              {li > 0 && <ArrowRight className="w-3 h-3 text-muted-foreground" aria-hidden="true" />}
                              {leg.line ? (
                                <LineBadge line={leg.line} mode={leg.transport_mode} />
                              ) : (
                                <span className="line-badge line-badge-walk flex items-center gap-1">
                                  <Footprints className="w-3 h-3" aria-hidden="true" />
                                  Gång
                                </span>
                              )}
                            </span>
                          ))}
                        </span>
                      </button>
                      {/* Expanded details for selected trip */}
                      {selectedTrip === ti && (
                        <div className="mx-4 pb-4 pt-4 border-t border-border">
                          {/* Leg details */}
                          <div className="space-y-3 text-sm mb-4">
                            {trip.legs.map((leg, li) => (
                              <div key={li} className="flex items-start gap-2 text-muted-foreground">
                                <span className="text-muted-foreground">{li + 1}.</span>
                                <div className="flex-1">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <span className="text-foreground">{leg.origin}</span>
                                    <ArrowRight className="w-3 h-3" />
                                    <span className="text-foreground">{leg.destination}</span>
                                  </div>
                                  <div className="text-xs text-muted-foreground mt-0.5">
                                    {leg.departure_time} → {leg.arrival_time} ({leg.duration_minutes} min)
                                  </div>
                                </div>
                              </div>
                            ))}
                          </div>
                          {/* Map */}
                          <div className="h-64 rounded-lg overflow-hidden">
                            <TripMapLive legs={trip.legs} />
                          </div>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
            </div>
          </TabsContent>

          {/* ── Nearby Tab ── */}
          <TabsContent value="nearby" className="space-y-6">
            <div className="tech-card p-[min(1.5rem,5vw)] sm:p-6">
              <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
                <h2 className="font-display text-lg font-bold text-foreground flex items-center gap-2">
                  <LocateFixed className="w-5 h-5" />
                  Hållplatser nära dig
                </h2>
                <div className="flex flex-wrap items-center gap-2">
                  {nearbyStops.length > 0 && (
                    <div className="flex bg-secondary border border-border rounded overflow-hidden" data-testid="nearby-view-toggle" role="group" aria-label="Visningsläge">
                      <button 
                        onClick={() => setNearbyView("map")}
                        className={`icon-btn rounded-none transition-colors ${nearbyView === "map" ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"}`}
                        aria-label="Visa karta över närliggande hållplatser"
                        aria-pressed={nearbyView === "map"}
                      >
                        <MapIcon className="w-4 h-4" />
                      </button>
                      <button 
                        onClick={() => setNearbyView("list")}
                        className={`icon-btn rounded-none transition-colors ${nearbyView === "list" ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"}`}
                        aria-label="Visa lista över närliggande hållplatser"
                        aria-pressed={nearbyView === "list"}
                      >
                        <List className="w-4 h-4" />
                      </button>
                    </div>
                  )}
                  <Button onClick={handleFetchNearby} disabled={isLoadingNearby}
                    className="h-auto min-h-11 whitespace-normal font-semibold" data-testid="nearby-button">
                    {isLoadingNearby ? <><RefreshCw className="w-4 h-4 mr-2 animate-spin" />Söker...</> : <><LocateFixed className="w-4 h-4 mr-2" />Hitta nära mig</>}
                  </Button>
                </div>
              </div>

              {locationError && (
                <div className="p-3 bg-danger/10 border border-danger/30 rounded text-danger text-sm mb-4" role="alert">
                  <AlertTriangle className="w-4 h-4 inline mr-2" />{locationError}
                </div>
              )}

              {nearbyStops.length === 0 && !isLoadingNearby && (
                <p className="text-muted-foreground text-sm">
                  Tryck på "Hitta nära mig" för att visa hållplatser inom 1 km.
                </p>
              )}

              {/* Map View */}
              {nearbyStops.length > 0 && nearbyView === "map" && userLocation && (
                <div className="rounded-lg overflow-hidden border border-border mb-4" style={{ height: "400px" }} data-testid="nearby-map">
                  <MapBox label="Karta över hållplatser i närheten">
                    <NearbyMap
                      userLocation={userLocation}
                      stops={nearbyStops}
                      onSelectStop={(stop) => handleSelectStop({ ...stop, global_id: null })}
                    />
                  </MapBox>
                </div>
              )}

              {/* List View */}
              {nearbyStops.length > 0 && nearbyView === "list" && (
                <div className="space-y-2">
                  {nearbyStops.map((stop) => (
                    <button
                      key={stop.id}
                      onClick={() => handleSelectStop({ ...stop, global_id: null })}
                      className="w-full text-left p-[min(1rem,3vw)] bg-secondary border border-border rounded hover:border-foreground/20 transition-all"
                      data-testid="nearby-stop-item"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-[min(0.75rem,2vw)]">
                          <MapPin className="w-4 h-4 text-muted-foreground flex-shrink-0" />
                          <div className="min-w-0">
                            <StopName name={stop.name} locality={stop.locality} className="text-foreground text-sm font-medium" />
                          </div>
                        </div>
                        <div className="flex items-center gap-2">
                          <span className="text-muted-foreground text-sm font-mono">{stop.distance}m</span>
                          <ArrowRight className="w-4 h-4 text-muted-foreground" />
                        </div>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Active Alerts Section */}
            {alerts.length > 0 && (
              <div className="tech-card p-[min(1.5rem,5vw)] sm:p-6">
                <h3 className="font-display text-lg font-bold text-foreground mb-4 flex items-center gap-2">
                  <Bell className="w-5 h-5 text-highlight" />
                  Aktiva bevakningar
                </h3>
                <div className="space-y-2">
                  {alerts.map((alert) => (
                    <div key={alert.key} className="flex flex-wrap items-center justify-between gap-2 p-3 bg-secondary border border-border rounded">
                      <div className="flex min-w-0 flex-wrap items-center gap-3">
                        <LineBadge line={alert.line} mode={alert.mode} />
                        <div>
                          <p className="text-foreground text-sm">{alert.destination}</p>
                          <p className="text-muted-foreground text-xs">{alert.stopName}</p>
                        </div>
                      </div>
                      <button onClick={() => removeAlert(alert.key)}
                        aria-label={`Ta bort bevakning för linje ${alert.line} mot ${alert.destination}`}
                        className="icon-btn text-muted-foreground hover:text-danger transition-colors" data-testid="remove-alert-btn">
                        <X className="w-4 h-4" />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </TabsContent>
        </Tabs>
      </main>

      <Toaster position="bottom-right" theme={light ? "light" : "dark"} />
    </div>
  );
};

function App() {
  return (
    <div className="App">
      <Home />
    </div>
  );
}

export default App;
