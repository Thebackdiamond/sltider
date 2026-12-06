import { useState, useEffect, useCallback, useRef, Fragment } from "react";
import "@/App.css";
import { BrowserRouter, Routes, Route } from "react-router-dom";
import axios from "axios";
import { Toaster } from "@/components/ui/sonner";
import { toast } from "sonner";
import { MapContainer, TileLayer, Polyline, Marker, Popup, Circle } from "react-leaflet";
import "leaflet/dist/leaflet.css";
import L from "leaflet";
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
  X,
  Footprints,
  Bell,
  BellOff,
  Map as MapIcon,
  List,
  ChevronDown,
} from "lucide-react";

const BACKEND_URL = process.env.REACT_APP_BACKEND_URL;
const API = `${BACKEND_URL}/api`;

const TRANSPORT_MODES = [
  { key: "ALL", label: "Alla", icon: null },
  { key: "BUS", label: "Buss", icon: Bus, color: "text-red-400" },
  { key: "METRO", label: "Tunnelbana", icon: Train, color: "text-blue-400" },
  { key: "TRAIN", label: "Pendeltåg", icon: Train, color: "text-green-400" },
  { key: "TRAM", label: "Spårvagn", icon: TramFront, color: "text-yellow-400" },
  { key: "SHIP", label: "Båt", icon: Ship, color: "text-cyan-400" },
];

// Line badge component
const LineBadge = ({ line, mode }) => {
  const modeClass = `line-badge-${mode?.toLowerCase() || "bus"}`;
  return (
    <span className={`line-badge ${modeClass}`} data-testid="line-badge">
      {line}
    </span>
  );
};

// Departure row component
const DepartureRow = ({ departure, onToggleAlert, isAlerted }) => {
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
          <span className="min-w-0 text-white font-medium break-words">{departure.destination}</span>
          {hasDeviation && <AlertTriangle className="w-4 h-4 text-yellow-400 flex-shrink-0" aria-hidden="true" />}
        </div>
        {cancelled && <p className="text-xs font-bold text-red-400 mt-0.5">Inställd</p>}
        {hasDeviation && !/^inställd\.?$/i.test(departure.deviations[0]) && (
          <p className="text-xs text-yellow-400 line-clamp-2 mt-0.5">{departure.deviations[0]}</p>
        )}
      </div>
      <div className="ml-auto flex items-center gap-1 sm:gap-3">
        {onToggleAlert && !cancelled && (
          <button
            onClick={() => onToggleAlert(departure)}
            className={`icon-btn ${isAlerted ? "text-yellow-400" : "text-neutral-400 hover:text-white"}`}
            title={isAlerted ? "Ta bort bevakning" : "Bevaka avgång"}
            aria-label={alertLabel}
            aria-pressed={isAlerted}
            data-testid="departure-alert-toggle"
          >
            {isAlerted ? <Bell className="w-4 h-4" /> : <BellOff className="w-4 h-4" />}
          </button>
        )}
        <span className={`time-display text-2xl sm:text-3xl ${cancelled ? "line-through text-neutral-400" : "text-white"}`}>
          {departure.display_time}
        </span>
      </div>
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
    {locality && <span className="text-neutral-400 ml-1 text-xs">({locality})</span>}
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
        className="bg-secondary border-border text-white text-base h-12 pr-12"
        data-testid={testId}
      />
      {(stop || query) && (
        <button type="button" onClick={() => { setStop(null); setQuery(""); }}
          aria-label={`Rensa ${label.toLowerCase()}`}
          className="icon-btn absolute right-0.5 top-1/2 -translate-y-1/2 text-neutral-400 hover:text-white">
          <X className="w-4 h-4" />
        </button>
      )}
      {open && !stop && search.results.length > 0 && (
        <div className="absolute top-full left-0 right-0 z-10 mt-1 bg-card border border-border rounded-lg max-h-48 overflow-y-auto">
          {search.results.map((s) => (
            <button type="button" key={s.id} data-result
              onClick={() => { setStop(s); setQuery(""); }}
              className="w-full text-left min-h-11 px-4 py-3 hover:bg-secondary flex items-center gap-2">
              <MapPin className="w-4 h-4 text-neutral-400 flex-shrink-0" aria-hidden="true" />
              <StopName name={s.name} locality={s.locality} className="text-white text-sm" />
            </button>
          ))}
        </div>
      )}
    </div>
    {!stop && !search.searching && query.length >= 2 && search.results.length === 0 && (
      <p className="text-sm text-neutral-400" aria-hidden="true">{search.error ? SEARCH_FAILED : "Inga hållplatser hittades"}</p>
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

// Fix Leaflet default icon issue with bundlers
delete L.Icon.Default.prototype._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon-2x.png",
  iconUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon.png",
  shadowUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-shadow.png",
});

const stopIcon = new L.Icon({
  iconUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon.png",
  iconRetinaUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon-2x.png",
  shadowUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-shadow.png",
  iconSize: [25, 41],
  iconAnchor: [12, 41],
  popupAnchor: [1, -34],
});

const userIcon = new L.DivIcon({
  html: '<div style="width:16px;height:16px;border-radius:50%;background:#3B82F6;border:3px solid white;box-shadow:0 0 8px rgba(59,130,246,0.6)"></div>',
  iconSize: [16, 16],
  iconAnchor: [8, 8],
  className: "",
});

// Keyless OpenStreetMap tiles, darkened in App.css
const BaseTiles = () => (
  <TileLayer
    className="map-tiles"
    attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
    url="https://tile.openstreetmap.org/{z}/{x}/{y}.png"
  />
);

// Debounced, abortable stop search
const useStopSearch = (query) => {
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
  return { results: active ? state.results : [], searching, error: active && !searching && state.error };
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

const Home = () => {
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedStop, setSelectedStop] = useState(null);
  const [board, setBoard] = useState({ stopId: null, departures: [], error: false, updatedAt: null });
  const [refreshKey, setRefreshKey] = useState(0);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [activeTab, setActiveTab] = useState("departures");
  const [modeFilter, setModeFilter] = useState("ALL");
  const [searchOpen, setSearchOpen] = useState(false);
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

  const search = useStopSearch(searchQuery);
  const fromSearch = useStopSearch(tripFrom ? "" : tripFromQuery);
  const toSearch = useStopSearch(tripTo ? "" : tripToQuery);

  const { favorites, addFavorite, removeFavorite, isFavorite } = useFavorites();
  const { recents, addRecent, clearRecents } = useRecentSearches();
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
    load();
    const interval = setInterval(load, 15000);
    return () => { mounted = false; clearInterval(interval); };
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
              <Bus className="w-6 h-6 text-white" aria-hidden="true" />
              <h1 className="whitespace-nowrap font-display text-xl sm:text-2xl font-black text-white tracking-tight">
                SL Sök
              </h1>
            </div>
            {(updatedAt || boardError) && (
              <div className="flex items-center gap-2 ml-auto" role="status">
                {/* keyed so the dot pulses once per successful update */}
                <div key={updatedAt} className={boardError ? "w-2 h-2 rounded-full bg-neutral-400" : "live-pulse"} />
                <span className="small-label">{boardError ? "Ingen kontakt" : "Live"}</span>
              </div>
            )}
          </div>

          {/* Main Search */}
          <div
            ref={searchRef}
            className="header-search bg-card border border-border rounded-lg"
            onKeyDown={(e) => {
              arrowKeys(e);
              if (e.key === "Escape") {
                e.currentTarget.querySelector("input").focus();
                setSearchOpen(false);
              }
            }}
          >
            <div className="flex items-center gap-2 px-3">
              <Search className="h-4 w-4 shrink-0 text-neutral-400" aria-hidden="true" />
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
                className="h-12 w-full min-w-0 rounded-sm bg-transparent text-base text-white placeholder:text-neutral-400"
                data-testid="global-search-input"
              />
            </div>
            <SearchStatus query={searchOpen ? searchQuery : ""} search={search} />
            <div className={searchOpen ? "header-results max-h-[300px] overflow-y-auto" : "hidden"}>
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
                    <li key={stop.id} className="flex items-center">
                      <button
                        type="button"
                        data-result
                        onClick={() => handleSelectStop(stop)}
                        className="flex-1 min-w-0 min-h-11 flex items-center gap-3 p-3 text-left rounded hover:bg-secondary focus:bg-secondary"
                        data-testid="search-result-item"
                      >
                        <MapPin className="w-4 h-4 text-neutral-400 flex-shrink-0" aria-hidden="true" />
                        <StopName name={stop.name} locality={stop.locality} className="text-white text-sm" />
                      </button>
                      <button
                        type="button"
                        onClick={() => (isFavorite(stop.id) ? removeFavorite(stop.id) : addFavorite(stop))}
                        className={`favorite-btn icon-btn ${isFavorite(stop.id) ? "active" : "text-neutral-400"}`}
                        aria-label={isFavorite(stop.id) ? "Ta bort " + stop.name + " från favoriter" : "Lägg till " + stop.name + " i favoriter"}
                        data-testid="favorite-toggle-button"
                      >
                        <Star className="w-4 h-4" fill={isFavorite(stop.id) ? "currentColor" : "none"} />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {/* Recent Searches - show when no active search query */}
              {searchQuery.length < 2 && recents.length > 0 && (
                <div className="border-t border-border p-1">
                  <div className="flex items-center justify-between pl-3 text-xs text-neutral-400">
                    <span id="recents-label">Senaste sökningar</span>
                    <button
                      type="button"
                      onClick={clearRecents}
                      className="min-h-11 px-3 hover:text-white transition-colors"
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
                          <History className="w-4 h-4 text-neutral-400 flex-shrink-0" aria-hidden="true" />
                          <StopName name={stop.name} locality={stop.locality} className="text-white text-sm" />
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
              <TabsTrigger key={value} value={value} className="flex-auto min-h-11 px-[min(0.5rem,2vw)] sm:px-3 data-[state=active]:bg-white data-[state=active]:text-black">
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
                <h2 className="sr-only lg:not-sr-only font-display text-lg font-bold text-white lg:mb-4 lg:flex items-center gap-2">
                  <Star className="hidden lg:block w-5 h-5 text-yellow-400" aria-hidden="true" />
                  Favoriter
                </h2>
                {favorites.length === 0 ? (
                  <p className="text-neutral-400 text-sm">Inga favoriter ännu. Sök och spara hållplatser.</p>
                ) : (
                  <div className="flex gap-2 overflow-x-auto p-1 lg:flex-col lg:overflow-visible lg:p-0">
                    {favorites.map((fav) => (
                      <button
                        key={fav.id}
                        onClick={() => handleSelectStop(fav)}
                        aria-current={selectedStop?.id === fav.id ? "true" : undefined}
                        className={`flex-shrink-0 max-w-[90%] lg:max-w-none lg:w-full text-left min-h-11 px-[min(0.75rem,3vw)] py-2 rounded border transition-colors flex items-center gap-2 ${
                          selectedStop?.id === fav.id
                            ? "bg-white/10 border-white/30"
                            : "bg-secondary border-border hover:border-white/20"
                        }`}
                      >
                        <MapPin className="w-4 h-4 text-neutral-400 flex-shrink-0" aria-hidden="true" />
                        <StopName name={fav.name} locality={fav.locality} className="text-white text-sm" />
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
                      <h2 className="font-display text-base sm:text-lg font-bold text-white break-words hyphens-auto">
                        {selectedStop ? selectedStop.name : "Välj en hållplats"}
                      </h2>
                      {updatedTime && (
                        <p className="text-xs text-neutral-400">Uppdaterad {updatedTime}</p>
                      )}
                    </div>
                    {selectedStop && (
                      <div className="ml-auto flex items-center gap-1">
                        <button onClick={refreshBoard} className="icon-btn hover:bg-secondary" title="Uppdatera" aria-label="Uppdatera avgångar">
                          <RefreshCw className={`w-4 h-4 text-neutral-400 ${isRefreshing ? "animate-spin" : ""}`} />
                        </button>
                        <button
                          onClick={() => isFavorite(selectedStop.id) ? removeFavorite(selectedStop.id) : addFavorite(selectedStop)}
                          className={`favorite-btn icon-btn hover:bg-secondary ${isFavorite(selectedStop.id) ? "active" : "text-neutral-400"}`}
                          aria-label={isFavorite(selectedStop.id) ? "Ta bort " + selectedStop.name + " från favoriter" : "Lägg till " + selectedStop.name + " i favoriter"}
                          data-testid="favorite-toggle-button"
                        >
                          <Star className="w-4 h-4" fill={isFavorite(selectedStop.id) ? "currentColor" : "none"} />
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Transport Mode Filter */}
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
                                ? "bg-white text-black border-white"
                                : "bg-transparent text-neutral-300 border-border hover:border-white/30 hover:text-white"
                            }`}
                            aria-label={`${mode.label}, ${count} avgångar`}
                            aria-pressed={isActive}
                            data-testid={`filter-${mode.key.toLowerCase()}`}
                          >
                            {mode.icon && <mode.icon className={`w-3 h-3 ${isActive ? "text-black" : mode.color}`} />}
                            {mode.label}
                            <span className={isActive ? "text-black/70" : "text-neutral-400"}>{count}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                {boardError && departures.length > 0 && (
                  <p className="p-3 text-sm text-red-400 border-b border-border" role="alert">
                    Kunde inte uppdatera. Visar avgångar från {updatedTime}.
                  </p>
                )}

                <div className="lg:max-h-[60vh] lg:overflow-y-auto">
                  {!selectedStop ? (
                    <div className="p-8 text-center">
                      <Search className="w-12 h-12 text-neutral-400 mx-auto mb-4" aria-hidden="true" />
                      <p className="text-neutral-400">Sök efter en hållplats för att se avgångar</p>
                    </div>
                  ) : isLoadingDepartures ? (
                    <div aria-label="Hämtar avgångar" role="status">{[...Array(5)].map((_, i) => <DepartureSkeleton key={i} />)}</div>
                  ) : boardError && departures.length === 0 ? (
                    <div className="p-8 text-center" role="alert">
                      <AlertTriangle className="w-12 h-12 text-red-400 mx-auto mb-4" aria-hidden="true" />
                      <p className="text-neutral-300 mb-4">Kunde inte hämta avgångar. Kontrollera anslutningen.</p>
                      <Button onClick={refreshBoard} className="h-11 bg-white text-black hover:bg-neutral-200">Försök igen</Button>
                    </div>
                  ) : filteredDepartures.length === 0 ? (
                    <div className="p-8 text-center">
                      <Clock className="w-12 h-12 text-neutral-400 mx-auto mb-4" aria-hidden="true" />
                      <p className="text-neutral-400">
                        {modeFilter !== "ALL" ? "Inga avgångar med valt trafikslag" : "Inga avgångar den närmaste timmen"}
                      </p>
                      {modeFilter !== "ALL" && (
                        <button onClick={() => setModeFilter("ALL")} className="min-h-11 px-3 text-white text-sm underline">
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
                <h2 className="font-display text-lg font-bold text-white mb-6">Planera din resa</h2>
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
                    className="bg-secondary border-border text-white h-12"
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
                    className="bg-secondary border-border text-white h-12"
                  />
                </div>
                <div className="space-y-2">
                  <label htmlFor="trip-time-type" className="small-label">Tidstyp</label>
                  <select
                    id="trip-time-type"
                    value={tripTimeType}
                    onChange={(e) => setTripTimeType(e.target.value)}
                    className="w-full bg-secondary border border-border text-white h-12 px-3 rounded"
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
                          ? "bg-white text-black border-white"
                          : "bg-transparent text-neutral-400 border-border hover:border-white/30"
                      }`}
                    >
                      {mode.icon && <mode.icon className={`w-3 h-3 ${tripTransportModes.includes(mode.key) ? "text-black" : mode.color}`} />}
                      {mode.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex flex-wrap gap-3">
                <Button onClick={handlePlanTrip} disabled={!tripFrom || !tripTo || isLoadingTrips}
                  className="flex-1 md:w-auto h-auto min-h-12 whitespace-normal bg-white text-black hover:bg-neutral-200 font-semibold px-4 sm:px-8"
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
                  className="h-auto min-h-12 whitespace-normal bg-transparent border-border text-neutral-400 hover:text-white hover:border-white/30 px-4 sm:px-6"
                >
                  Rensa filter
                </Button>
              </div>
              {tripError && (
                <p className="mt-4 text-sm text-red-400" role="alert">
                  Kunde inte söka resan just nu. Försök igen om en stund.
                </p>
              )}
            </div>

            {/* Trip Results */}
            {trips.length > 0 && (
              <div className="tech-card">
                <div className="p-4 border-b border-border">
                  <h3 className="font-display font-bold text-white">Resealternativ</h3>
                  <p className="mt-1 text-sm text-neutral-400">{tripFrom?.name} → {tripTo?.name}</p>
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
                            <span className="time-display text-xl text-white">{trip.departure_time}</span>
                            <ArrowRight className="w-4 h-4 text-neutral-400" aria-label="till" />
                            <span className="time-display text-xl text-white">{trip.arrival_time}</span>
                          </span>
                          <span className="flex items-center gap-2 text-xs text-neutral-300">
                            {trip.interchanges > 0 && <span>{trip.interchanges} {trip.interchanges === 1 ? "byte" : "byten"}</span>}
                            <span>{trip.total_duration} min</span>
                            <ChevronDown className={`w-4 h-4 ${selectedTrip === ti ? "rotate-180" : ""}`} aria-hidden="true" />
                          </span>
                        </span>
                        <span className="flex flex-wrap gap-2">
                          {trip.legs.map((leg, li) => (
                            <span key={li} className="flex items-center gap-1">
                              {li > 0 && <ArrowRight className="w-3 h-3 text-neutral-400" aria-hidden="true" />}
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
                              <div key={li} className="flex items-start gap-2 text-neutral-400">
                                <span className="text-neutral-400">{li + 1}.</span>
                                <div className="flex-1">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <span className="text-white">{leg.origin}</span>
                                    <ArrowRight className="w-3 h-3" />
                                    <span className="text-white">{leg.destination}</span>
                                  </div>
                                  <div className="text-xs text-neutral-400 mt-0.5">
                                    {leg.departure_time} → {leg.arrival_time} ({leg.duration_minutes} min)
                                  </div>
                                </div>
                              </div>
                            ))}
                          </div>
                          {/* Map */}
                          <div className="h-64 rounded-lg overflow-hidden">
                            <MapContainer
                              style={{ height: "100%", width: "100%" }}
                              center={(() => {
                                // Calculate center from trip coordinates
                                const coords = trip.legs
                                  .filter(leg => leg.origin_lat && leg.origin_lon)
                                  .map(leg => [leg.origin_lat, leg.origin_lon]);
                                if (coords.length === 0) return [59.3293, 18.0686];
                                const avgLat = coords.reduce((sum, c) => sum + c[0], 0) / coords.length;
                                const avgLon = coords.reduce((sum, c) => sum + c[1], 0) / coords.length;
                                return [avgLat, avgLon];
                              })()}
                              zoom={12}
                              scrollWheelZoom={false}
                            >
                              <BaseTiles />
                              {trip.legs.map((leg, li) => {
                                if (leg.origin_lat && leg.origin_lon && leg.dest_lat && leg.dest_lon) {
                                  const positions = [
                                    [leg.origin_lat, leg.origin_lon],
                                    [leg.dest_lat, leg.dest_lon]
                                  ];
                                  return (
                                    <Fragment key={li}>
                                      <Polyline
                                        positions={positions}
                                        color={leg.transport_mode === "WALK" ? "#666" : "#fff"}
                                        weight={3}
                                        opacity={0.8}
                                      />
                                      <Marker position={[leg.origin_lat, leg.origin_lon]} title={leg.origin} alt={leg.origin}>
                                        <Popup>{leg.origin}</Popup>
                                      </Marker>
                                      <Marker position={[leg.dest_lat, leg.dest_lon]} title={leg.destination} alt={leg.destination}>
                                        <Popup>{leg.destination}</Popup>
                                      </Marker>
                                    </Fragment>
                                  );
                                }
                                return null;
                              })}
                            </MapContainer>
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
                <h2 className="font-display text-lg font-bold text-white flex items-center gap-2">
                  <LocateFixed className="w-5 h-5" />
                  Hållplatser nära dig
                </h2>
                <div className="flex flex-wrap items-center gap-2">
                  {nearbyStops.length > 0 && (
                    <div className="flex bg-secondary border border-border rounded overflow-hidden" data-testid="nearby-view-toggle" role="group" aria-label="Visningsläge">
                      <button 
                        onClick={() => setNearbyView("map")}
                        className={`icon-btn rounded-none transition-colors ${nearbyView === "map" ? "bg-white text-black" : "text-neutral-400 hover:text-white"}`}
                        aria-label="Visa karta över närliggande hållplatser"
                        aria-pressed={nearbyView === "map"}
                      >
                        <MapIcon className="w-4 h-4" />
                      </button>
                      <button 
                        onClick={() => setNearbyView("list")}
                        className={`icon-btn rounded-none transition-colors ${nearbyView === "list" ? "bg-white text-black" : "text-neutral-400 hover:text-white"}`}
                        aria-label="Visa lista över närliggande hållplatser"
                        aria-pressed={nearbyView === "list"}
                      >
                        <List className="w-4 h-4" />
                      </button>
                    </div>
                  )}
                  <Button onClick={handleFetchNearby} disabled={isLoadingNearby}
                    className="h-auto min-h-11 whitespace-normal bg-white text-black hover:bg-neutral-200 font-semibold" data-testid="nearby-button">
                    {isLoadingNearby ? <><RefreshCw className="w-4 h-4 mr-2 animate-spin" />Söker...</> : <><LocateFixed className="w-4 h-4 mr-2" />Hitta nära mig</>}
                  </Button>
                </div>
              </div>

              {locationError && (
                <div className="p-3 bg-red-500/10 border border-red-500/30 rounded text-red-400 text-sm mb-4" role="alert">
                  <AlertTriangle className="w-4 h-4 inline mr-2" />{locationError}
                </div>
              )}

              {nearbyStops.length === 0 && !isLoadingNearby && (
                <p className="text-neutral-400 text-sm">
                  Tryck på "Hitta nära mig" för att visa hållplatser inom 1 km.
                </p>
              )}

              {/* Map View */}
              {nearbyStops.length > 0 && nearbyView === "map" && userLocation && (
                <div className="rounded-lg overflow-hidden border border-border mb-4" style={{ height: "400px" }} data-testid="nearby-map">
                  <MapContainer
                    key={`${userLocation.lat}-${userLocation.lon}`} // Force re-render on location change
                    center={[userLocation.lat, userLocation.lon]}
                    zoom={15}
                    style={{ height: "100%", width: "100%" }}
                    zoomControl={true}
                    scrollWheelZoom={false}
                  >
                    <BaseTiles />
                    
                    {/* User location marker */}
                    <Marker position={[userLocation.lat, userLocation.lon]} icon={userIcon} title="Din position">
                      <Popup><span className="text-sm font-semibold">Din position</span></Popup>
                    </Marker>

                    {/* 1km radius circle */}
                    <Circle center={[userLocation.lat, userLocation.lon]} radius={1000}
                      pathOptions={{ color: "#3B82F6", fillColor: "#3B82F6", fillOpacity: 0.05, weight: 1 }} />

                    {/* Stop markers */}
                    {nearbyStops.map((stop) => (
                      <Marker key={`stop-${stop.id}`} position={[stop.lat, stop.lon]} icon={stopIcon} title={stop.name} alt={stop.name}>
                        <Popup>
                          <div className="text-sm min-w-[140px]">
                            <div className="font-bold">{stop.name}</div>
                            {stop.locality && <div className="text-gray-600 text-xs">{stop.locality}</div>}
                            <div className="text-gray-600 text-xs mt-1">{stop.distance} m bort</div>
                            <button
                              onClick={() => handleSelectStop({ ...stop, global_id: null })}
                              className="mt-2 w-full text-center min-h-11 bg-blue-700 text-white text-xs px-3 rounded hover:bg-blue-800 transition-colors"
                              data-testid="map-popup-departures-btn"
                            >
                              Visa avgångar
                            </button>
                          </div>
                        </Popup>
                      </Marker>
                    ))}
                  </MapContainer>
                </div>
              )}

              {/* List View */}
              {nearbyStops.length > 0 && nearbyView === "list" && (
                <div className="space-y-2">
                  {nearbyStops.map((stop) => (
                    <button
                      key={stop.id}
                      onClick={() => handleSelectStop({ ...stop, global_id: null })}
                      className="w-full text-left p-[min(1rem,3vw)] bg-secondary border border-border rounded hover:border-white/20 transition-all"
                      data-testid="nearby-stop-item"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-[min(0.75rem,2vw)]">
                          <MapPin className="w-4 h-4 text-neutral-400 flex-shrink-0" />
                          <div className="min-w-0">
                            <StopName name={stop.name} locality={stop.locality} className="text-white text-sm font-medium" />
                          </div>
                        </div>
                        <div className="flex items-center gap-2">
                          <span className="text-neutral-400 text-sm font-mono">{stop.distance}m</span>
                          <ArrowRight className="w-4 h-4 text-neutral-400" />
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
                <h3 className="font-display text-lg font-bold text-white mb-4 flex items-center gap-2">
                  <Bell className="w-5 h-5 text-yellow-400" />
                  Aktiva bevakningar
                </h3>
                <div className="space-y-2">
                  {alerts.map((alert) => (
                    <div key={alert.key} className="flex flex-wrap items-center justify-between gap-2 p-3 bg-secondary border border-border rounded">
                      <div className="flex min-w-0 flex-wrap items-center gap-3">
                        <LineBadge line={alert.line} mode={alert.mode} />
                        <div>
                          <p className="text-white text-sm">{alert.destination}</p>
                          <p className="text-neutral-400 text-xs">{alert.stopName}</p>
                        </div>
                      </div>
                      <button onClick={() => removeAlert(alert.key)}
                        aria-label={`Ta bort bevakning för linje ${alert.line} mot ${alert.destination}`}
                        className="icon-btn text-neutral-400 hover:text-red-400 transition-colors" data-testid="remove-alert-btn">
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

      <Toaster position="bottom-right" theme="dark" />
    </div>
  );
};

function App() {
  return (
    <div className="App">
      <BrowserRouter>
        <Routes>
          <Route path="/" element={<Home />} />
        </Routes>
      </BrowserRouter>
    </div>
  );
}

export default App;
