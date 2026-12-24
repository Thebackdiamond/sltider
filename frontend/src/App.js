import { Component, useState, useEffect, useCallback, useRef, useId, lazy, Suspense } from "react";
import "@/App.css";
import { get } from "@/lib/api";
import { Toaster } from "@/components/ui/sonner";
import { toast } from "sonner";
import "leaflet/dist/leaflet.css";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { useDismiss } from "@/lib/useDismiss";
import { alertKey, closestStation, dayKey, dueAlerts, dueClocks, isCancelled, liveAlerts, nextInstead, soon } from "@/lib/departures";
import { t, LANG, switchLang } from "@/lib/i18n";
import { stopParam, stopFromParam } from "@/lib/url";
import {
  Search,
  Star,
  MapPin,
  Clock,
  ArrowRight,
  Bus,
  Train,
  TrainFrontTunnel,
  TramFront,
  Ship,
  RefreshCw,
  Navigation,
  Route,
  AlertTriangle,
  OctagonX,
  History,
  LocateFixed,
  X,
  Footprints,
  Bell,
  BellOff,
  Map as MapIcon,
  List,
  ChevronDown,
  Sun,
  Moon,
  House,
  Landmark,
} from "lucide-react";

const BACKEND_URL = process.env.REACT_APP_BACKEND_URL || "/_/backend"; // same domain on Vercel; .env.development points elsewhere
const API = `${BACKEND_URL}/api`;

// Storage can be full or blocked (some private modes): losing a saved item must not crash the page
const saveLocal = (key, value) => {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage full or blocked */ }
};

// A list kept in localStorage: [value, save]. `save` takes the new value or a function of the old one;
// `prepare` cleans what was stored before it is used.
const useStored = (key, prepare = (v) => v) => {
  const [value, setValue] = useState(() => {
    try { return prepare(JSON.parse(localStorage.getItem(key)) || []); } catch { return []; }
  });
  const save = useCallback((next) => setValue((prev) => {
    const v = typeof next === "function" ? next(prev) : next;
    if (v !== prev) saveLocal(key, v);
    return v;
  }), [key]);
  return [value, save];
};

const TRANSPORT_MODES = [
  { key: "ALL", label: t("Alla"), icon: null },
  { key: "BUS", label: t("Buss"), icon: Bus, color: "text-transit-bus" },
  { key: "METRO", label: t("Tunnelbana"), icon: TrainFrontTunnel, color: "text-transit-metro" },
  { key: "TRAIN", label: t("Pendeltåg"), icon: Train, color: "text-transit-train" },
  { key: "TRAM", label: t("Spårvagn"), icon: TramFront, color: "text-transit-tram" },
  { key: "SHIP", label: t("Båt"), icon: Ship, color: "text-transit-ship" },
];

// Line badge component
// Light rail by line number (the legend of SL's Spårtrafikkarta); pendeltåg (TRAIN 40-48) stays pink
const RAIL_TONE = { 7: "spar", 12: "nockeby", 21: "liding", 25: "salt", 26: "salt", 27: "roslag", 28: "roslag", 29: "roslag", 30: "tvar", 31: "tvar" };
const METRO_LINE_COLOR = { 10: "blue", 11: "blue", 13: "red", 14: "red", 17: "green", 18: "green", 19: "green" };

// `withIcon`: shows the mode too, where a colour alone is ambiguous (buses and the red metro share a red)
const LineBadge = ({ line, mode, tone, withIcon }) => {
  const metroColor = mode === "METRO" ? METRO_LINE_COLOR[line] : null;
  const modeClass = tone ? `line-badge-${tone}` : metroColor ? `line-badge-metro-${metroColor}` : `line-badge-${mode?.toLowerCase() || "bus"}`;
  const m = withIcon && TRANSPORT_MODES.find((x) => x.key === mode && x.icon);
  return (
    <span className={`line-badge ${modeClass}${m ? " inline-flex items-center gap-1" : ""}`} data-testid="line-badge">
      {m && <m.icon className="w-3 h-3" aria-label={m.label} />}
      {line}
    </span>
  );
};

const LegBadge = ({ leg }) => leg.line ? (
  <LineBadge line={leg.line} mode={leg.transport_mode} tone={toneOf(leg)} withIcon />
) : (
  <span className="line-badge line-badge-walk flex items-center gap-1">
    <Footprints className="w-3 h-3" aria-hidden="true" />
    {t("Gång")}
  </span>
);

// One leg as a timeline: stop and time first, the rest smaller and indented
const stopTime = (iso) => iso ? new Date(iso).toLocaleTimeString("sv-SE", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Stockholm" }) : "";
// the timetable time, struck through, when the live time differs from it
const Planned = ({ time }) => time ? <s className="time-display text-xs text-muted-foreground"><span className="sr-only">{t("ordinarie tid")} </span>{time}</s> : null;
// SL's own notices on a trip: delays, line notices, lifts out of order. They are in Swedish only.
const Notices = ({ items, className = "" }) => items?.length ? (
  <ul className={`space-y-1 text-xs text-highlight ${className}`} lang="sv">
    {items.map((n, i) => <li key={i} className="flex gap-1.5"><AlertTriangle className="w-3.5 h-3.5 mt-px shrink-0" aria-hidden="true" />{n}</li>)}
  </ul>
) : null;
const Stop = ({ time, planned, name, extra }) => (
  <div className="relative flex items-baseline gap-3">
    <span className="leg-dot top-[0.45rem]" aria-hidden="true" />
    <span className="time-display w-11 shrink-0 font-semibold text-foreground">{time}</span>
    <Planned time={planned} />
    <span lang="sv" className="font-medium text-foreground">{name}</span>
    {extra}
  </div>
);
// One line on a closed trip: cancelled, else SL's first notice and how many more there are
const TripNotice = ({ trip }) => {
  const notes = [...new Set(trip.legs.flatMap((l) => l.deviations || []))]; // a change station's notice is on both its legs
  if (trip.legs.some((l) => l.cancelled)) return <span className="block mt-2 text-xs font-bold text-danger">{t("Inställd")}</span>;
  if (!notes.length) return null;
  return (
    <span className="mt-2 flex gap-1.5 text-xs text-highlight">
      <AlertTriangle className="w-3.5 h-3.5 mt-px shrink-0" aria-hidden="true" />
      <span lang="sv" className="line-clamp-1">{notes[0]}</span>
      {notes.length > 1 && <span className="shrink-0">+{notes.length - 1}</span>}
    </span>
  );
};
// SL gives a platform only where one is signposted: "Spår 2" at rail stations, "Läge H" at bus terminals
const RAIL = new Set(["METRO", "TRAIN", "TRAM"]);
const LegDetail = ({ leg }) => {
  const mid = (leg.stops || []).slice(1, -1);
  const info = leg.line
    ? [leg.direction && `${t("mot")} ${leg.direction}`, leg.stops?.length > 1 && (leg.stops.length === 2 ? t("1 stopp") : t("{0} stopp", leg.stops.length - 1)), `${leg.duration_minutes} min`]
    : [`${leg.duration_minutes} min`, leg.distance_m && `${leg.distance_m} m`];
  return (
    <div className={`leg leg-${leg.line ? toneOf(leg) : "walk"}`}>
      <div className="leg-rail">
        <Stop time={leg.departure_time} planned={leg.planned_departure} name={leg.origin}
          extra={leg.line && leg.platform && <span className="text-xs text-muted-foreground">{t(RAIL.has(leg.transport_mode) ? "spår" : "läge")} {leg.platform}</span>} />
        <div className="my-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <LegBadge leg={leg} />
          <span>{info.filter(Boolean).join(" · ")}</span>
        </div>
        {leg.cancelled && <p className="ml-14 mb-2 text-xs font-bold text-danger">{t("Inställd")}</p>}
        <Notices items={leg.deviations} className="ml-14 mb-2" />
        {mid.length > 0 && (
          <details className="ml-14 mb-2 text-xs text-muted-foreground">
            <summary className="cursor-pointer">{t("Visa mellanstopp")}</summary>
            <ul className="mt-1 space-y-0.5">
              {mid.map((st, i) => <li key={i}><span className="time-display inline-block w-11">{stopTime(st.time)}</span>{st.name}</li>)}
            </ul>
          </details>
        )}
      </div>
      <Stop time={leg.arrival_time} planned={leg.planned_arrival} name={leg.destination} />
    </div>
  );
};

// Live vehicle positions (Trafiklab realtime, via our backend). One request per entry of `requests`
// ({ at: [times], stop_point_id: [...] } or { at, platform_id }); null skips an entry. Polls while mounted and visible.
// `answers[i]` is the backend's answer to `requests[i]` (vehicle, route, path, ahead_path, stop), or null.
const useVehicles = (requests) => {
  const key = JSON.stringify(requests);
  const [state, setState] = useState({ key: "", answers: [], configured: true, failed: false });
  useEffect(() => {
    const reqs = JSON.parse(key);
    let stale = false;
    let timer;
    let busy = false; // a request in flight: coming back to the tab must not start a second poll chain
    const load = async () => {
      if (busy) return;
      if (!document.hidden) {
        busy = true;
        const res = await Promise.all(reqs.map((params) =>
          params ? get(`${API}/vehicle`, { params }).then(({ data }) => (data.vehicle && data.now
            // `skew`: server clock minus this device's, so the map times the vehicle's report by the server's clock
            ? { ...data, vehicle: { ...data.vehicle, skew: data.now - Date.now() / 1000 } } : data)).catch(() => null) : null));
        busy = false;
        if (stale) return;
        const asked = res.filter((_, i) => reqs[i]);
        if (asked.length && asked.every((r) => !r)) {
          // the backend did not answer: keep what we showed, and say so
          setState((prev) => ({ ...(prev.key === key ? prev : { key, answers: [], configured: true }), failed: true }));
        } else {
          setState({ key, answers: res, configured: res.every((r) => r?.configured !== false), failed: false });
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
  // the same requests with a shifted expected time keep showing the last answer instead of going back to "looking"
  return { ...state, loaded: state.key === key || (state.key !== "" && state.answers.length === requests.length) };
};

const VehicleNote = ({ children }) => <p className="text-xs text-muted-foreground py-2" role="status">{children}</p>;

// Every live vehicle of a line (by SL line id), every 15 s while the page is visible; null while loading, false on error.
// `shapes` gathers the road shapes so far: the server leaves out the ones named in `have`. `cachedOnly`: see the backend.
const useLineVehicles = (lineId, cachedOnly) => {
  const [live, setLive] = useState(null);
  useEffect(() => {
    setLive(null);
    if (lineId == null) return;
    let stale = false;
    let shapes = {};
    const load = () => {
      if (document.hidden) return;
      get(`${API}/lines/${lineId}/vehicles?${new URLSearchParams([...Object.keys(shapes).map((id) => ["have", id]), ...(cachedOnly ? [["cached_only", "true"]] : [])])}`)
        .then((r) => {
          if (stale) return;
          shapes = { ...shapes, ...r.data.shapes };
          const skew = r.data.now - Date.now() / 1000; // server clock minus this device's, as in useVehicles
          setLive({ ...r.data, shapes, vehicles: (r.data.vehicles || []).map((v) => ({ ...v, skew })) });
        })
        .catch(() => { if (!stale) setLive((prev) => prev || false); }); // keep the last positions on a failed refresh
    };
    load();
    const timer = setInterval(load, 15000);
    return () => { stale = true; clearInterval(timer); };
  }, [lineId, cachedOnly]);
  return live;
};

// Where the vehicle of one departure is right now
// the colour class of a line: metro lines have their own, the rest follow the mode
const toneOf = (d) => {
  const c = d.transport_mode === "METRO" ? METRO_LINE_COLOR[d.line] : null;
  if (c) return `metro-${c}`;
  if (d.transport_mode === "BUS" && d.line_group === "Blåbuss") return "bus-blue";
  const mode = String(d.transport_mode || "bus").toLowerCase().replace(/[^a-z]/g, ""); // goes into a class name and HTML
  if (d.transport_mode === "TRAM" || d.transport_mode === "TRAIN") return RAIL_TONE[d.line] || mode;
  return mode;
};

const shownTime = (d) => (d.display_time === "Nu" ? t("Nu") : d.display_time);

// `siblings`: the board's other departures of this line and direction; their vehicles are on the map too
const VehicleBox = ({ departure, siblings, stop }) => {
  // the clicked departure first: its route and track are the ones drawn
  const deps = [departure, ...siblings.filter((d) => d !== departure && d.stop_point_id && !isCancelled(d))].slice(0, 5);
  const { answers, loaded, configured, failed } = useVehicles(deps.map((d) => (
    { at: [d.expected || d.scheduled], stop_point_id: [d.stop_point_id], line: d.line, mode: d.transport_mode }
  )));
    // each vehicle is labelled with its time to the station
  const line = (a) => (a?.route?.length > 1 ? a.route : null);
  const marks = deps.map((d, i) => answers[i]?.vehicle && {
    ...answers[i].vehicle, id: d.scheduled || d.expected, label: shownTime(d), line: d.line, tone: toneOf(d), route: line(answers[i]), path: answers[i].path, ahead: answers[i].ahead_path,
  }).filter(Boolean);
  const own = answers[0];
  // the rest of the line (other direction, further off), unlabelled; rail runs on the same track both ways
  const live = useLineVehicles(departure.line_id, true);
  const shown = new Set(marks.map((m) => m.trip));
  marks.push(...(live?.vehicles || []).filter((v) => !shown.has(v.id)).map((v) => ({
    ...v, line: departure.line, tone: toneOf(departure), path: live.shapes?.[v.shape] || (departure.transport_mode !== "BUS" ? own?.path : null), ahead: v.ahead_path,
  })));
  const route = line(own);
  if (!loaded) return <VehicleNote>{t("Letar efter fordonet...")}</VehicleNote>;
  if (!configured) return <VehicleNote>{t("Livepositioner är inte aktiverade.")}</VehicleNote>;
  if (!marks.length && !route && failed) return <VehicleNote>{t("Kunde inte hämta fordonets position. Försöker igen.")}</VehicleNote>;
  if (!marks.length && !route) return <VehicleNote>{t("Ingen live-position hittades för den här avgången. Fordonet kanske inte har startat ännu.")}</VehicleNote>;
  return (
    <div className="pt-2">
      <div className="h-56 rounded overflow-hidden">
        <MapBox label={t("Karta över linje {0} mot {1}", departure.line, departure.destination)}>
          <VehicleMap vehicles={marks} picked={own?.vehicle ? marks[0].id : undefined} route={route} path={own?.path} aheadPath={own?.ahead_path} tone={toneOf(departure)} stop={own?.stop ? { ...stop, ...own.stop } : stop} />
        </MapBox>
      </div>
      {route && (
        <details className="text-xs text-muted-foreground">
          <summary className="min-h-11 flex items-center cursor-pointer">{t("Visa hållplatser ({0})", route.filter((p) => !p.passed).length)}</summary>
          <ol className="list-decimal pl-6 pb-2 space-y-0.5">
            {route.filter((p) => !p.passed).map((p, k) => <li key={k}>{p.name}</li>)}
          </ol>
        </details>
      )}
      <VehicleNote>
        {marks.length ? t("Linjens fordon, de mot hållplatsen med tid kvar. Tryck på ett för att se dess linje. ") : t("Fordonets position hittades inte. ")}
        {route && t("Hela linjen visas, den körda delen blekt. ")}{t("Uppdateras var 15:e sekund.")}
      </VehicleNote>
    </div>
  );
};

// The trip map with the live vehicle of each leg
const TripMapLive = ({ legs }) => {
  const requests = legs.map((leg) => {
    const all = (leg.stops || []).filter((s) => s.platform_id && s.time);
    const ended = all.length && new Date(all[all.length - 1].time) < Date.now(); // vehicle is past this leg
    const stops = all.slice(0, 8);
    return stops.length && !ended && leg.transport_mode !== "OTHER"
      ? { at: stops.map((s) => s.time), platform_id: stops.map((s) => s.platform_id) }
      : null;
  });
  const { answers, loaded, configured, failed } = useVehicles(requests);
  const vehicles = answers.map((a) => (a?.vehicle ? { ...a.vehicle, route: a.route, ahead: a.ahead_path } : null));
  const live = vehicles.filter((v, i) => v && legs[i]?.path).length; // the map draws a vehicle only on a leg with a path
  const status = !requests.some(Boolean) ? null
    : !loaded ? t("Letar efter fordonen...")
    : !configured ? t("Livepositioner är inte aktiverade.")
    : failed ? t("Kunde inte hämta fordonens positioner. Försöker igen.")
    : live ? t("{0} fordon visas live på kartan", live)
    : t("Inga fordon live just nu. De syns när de har startat.");
  return (
    <>
      <div className="h-64 rounded-lg overflow-hidden">
        <MapBox label={t("Karta över resan")}>
          <TripMap legs={legs.map((l) => ({ ...l, tone: toneOf(l) }))} vehicles={vehicles} />
        </MapBox>
      </div>
      {status && <VehicleNote>{status}</VehicleNote>}
    </>
  );
};

// Departure row component
const DepartureRow = ({ departure, siblings, instead, onToggleAlert, isAlerted, stop }) => {
  const [showVehicle, setShowVehicle] = useState(false);
  const hasDeviation = departure.deviations && departure.deviations.length > 0;
  const cancelled = isCancelled(departure);
  const { next, short, full } = instead || {};
  const canShow = Boolean(departure.stop_point_id) && !cancelled;
  const alertLabel = t(isAlerted ? "Ta bort bevakning för linje {0} mot {1}" : "Bevaka avgång för linje {0} mot {1}", departure.line, departure.destination);
  const timeId = useId();
  const toggle = () => setShowVehicle((v) => !v);
  // the map toggle is a real button beside the alert button, never around it (no nested controls); spans, since a button holds phrasing content only
  const Main = canShow ? "button" : "div";
  return (
    <div
      className={`departure-row flex flex-wrap items-center gap-2 sm:gap-4 p-[min(0.75rem,3vw)] sm:p-4 border-b border-border ${canShow ? "cursor-pointer" : ""}`}
      data-testid="departure-board-row"
      // a click anywhere on the card opens the map too; the buttons keep their own job, and the map keeps its clicks
      onClick={(e) => { if (canShow && !e.target.closest("button, [data-vehicle-map]")) toggle(); }}
    >
      <Main
        className="flex flex-1 min-w-[9.5rem] items-center gap-2 sm:gap-4 text-left rounded"
        {...(canShow && { type: "button", onClick: toggle, "aria-expanded": showVehicle, "aria-describedby": timeId })}
      >
        <LineBadge line={departure.line} mode={departure.transport_mode} tone={toneOf(departure)} />
        {" " /* "41 Märsta", not "41Märsta", in the button's name; flex ignores it */}
        <span className="block flex-1 min-w-0">
          <span className="flex items-center gap-2">
            <span lang="sv" className="min-w-0 text-foreground font-medium break-words">{departure.destination}</span>
            {hasDeviation && <AlertTriangle className="w-4 h-4 text-highlight flex-shrink-0" aria-hidden="true" />}
          </span>
          {cancelled && <span className="block text-xs font-bold text-danger mt-0.5">{t("Inställd")}</span>}
          {departure.replacement && <span className="flex items-center gap-1 text-xs text-highlight mt-0.5"><AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />{t("Ersättningstrafik, annan hållplats")}</span>}
          {short && <span className="block text-xs text-highlight mt-0.5">↳ {t("nästa till {0}", next.destination)}</span>}
          {hasDeviation && !/^inställd\.?$/i.test(departure.deviations[0]) && (
            <span className="block text-xs text-highlight line-clamp-2 mt-0.5">{departure.deviations[0]}</span>
          )}
        </span>
      </Main>
      <div className="ml-auto flex items-center gap-1 sm:gap-3">
        {onToggleAlert && !cancelled && (
          <button
            onClick={() => onToggleAlert(departure)}
            className={`icon-btn ${isAlerted ? "text-highlight" : "text-muted-foreground hover:text-foreground"}`}
            title={isAlerted ? t("Ta bort bevakning") : t("Bevaka avgång")}
            aria-label={alertLabel}
            aria-pressed={isAlerted}
            data-testid="departure-alert-toggle"
          >
            {isAlerted ? <Bell className="w-4 h-4" /> : <BellOff className="w-4 h-4" />}
          </button>
        )}
        <div className="text-right">
          <span id={timeId} className={`time-display block min-w-[6ch] text-2xl sm:text-3xl ${cancelled ? "line-through text-muted-foreground" : "text-foreground"}`}>
            {shownTime(departure)}
          </span>
          {next && <span className="block text-sm font-medium text-foreground">{t("Nästa {0}", soon(next))}</span>}
          {full && <span className="block text-xs text-muted-foreground">{t("till {0} {1}", full.destination, soon(full))}</span>}
        </div>
      </div>
      {showVehicle && <div className="w-full basis-full cursor-auto" data-vehicle-map><VehicleBox departure={departure} siblings={siblings} stop={stop} /></div>}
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
    <span lang="sv">{name}</span>
    {locality && <span className="text-muted-foreground ml-1 text-xs">({locality})</span>}
  </span>
);

// Icons for the transport modes that stop at a place
const ModeIcons = ({ modes }) => (
  <span className="flex flex-shrink-0 items-center gap-1">
    {TRANSPORT_MODES.filter((m) => modes?.includes(m.key)).map(({ key, label, icon: Icon, color }) => (
      <Icon key={key} className={`w-4 h-4 ${color}`} role="img" aria-label={label} />
    ))}
  </span>
);

const SEARCH_FAILED = t("Sökningen misslyckades. Kontrollera anslutningen och försök igen.");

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
// `places`: the planner also finds addresses and places, so it counts "results"
const SearchStatus = ({ query, search, places }) => {
  const n = search.results.length;
  let message = "";
  if (query.length >= 2 && !search.searching) {
    if (search.error) message = SEARCH_FAILED;
    else if (places) message = n ? t("{0} resultat hittades", n) : t("Inga resultat hittades");
    else message = n ? t(n === 1 ? "{0} hållplats hittades" : "{0} hållplatser hittades", n) : t("Inga hållplatser hittades");
  }
  return <p className="sr-only" role="status">{message}</p>;
};

// Suggestion icons by result type; anything else is a stop
const PLACE_ICONS = { ADDRESS: [House, "Adress"], POI: [Landmark, "Plats"] };
const ResultIcon = ({ type }) => {
  const [Icon, label] = PLACE_ICONS[type] || [MapPin];
  return <Icon className="w-4 h-4 text-muted-foreground flex-shrink-0" {...(label ? { "aria-label": t(label), role: "img" } : { "aria-hidden": true })} />;
};

// Trip planner origin / destination field with suggestions
const StopField = ({ id, label, placeholder, testId, stop, setStop, query, setQuery, search, recents }) => {
  const [open, setOpen] = useState(false);
  const [mapId, setMapId] = useState(null);
  const ref = useDismiss(useCallback(() => setOpen(false), []));
  const inputRef = useRef(null);
  const showRecents = query.length < 2;
  const suggestions = showRecents ? recents : search.results;
  return (
  <div className="space-y-2 min-w-0">
    <label htmlFor={id} className="small-label">{label}</label>
    <div ref={ref} className="relative" onKeyDown={(e) => {
      arrowKeys(e);
      if (e.key === "Escape") { inputRef.current.focus(); setOpen(false); }
    }}>
      <Input
        ref={inputRef}
        id={id}
        autoComplete="off"
        role="combobox"
        aria-autocomplete="list"
        aria-haspopup="dialog"
        aria-expanded={open && !stop && suggestions.length > 0}
        aria-controls={`${id}-results`}
        value={stop ? `${stop.name}${stop.locality ? ` (${stop.locality})` : ""}` : query}
        onChange={(e) => { setQuery(e.target.value); setStop(null); setOpen(true); }}
        onFocus={() => setOpen(true)}
        onClick={() => setOpen(true)}
        onKeyDown={(e) => {
          if (e.key === "Escape") setQuery("");
          if (e.key === "Enter" && open && !stop && !search.searching && suggestions[0]) { setStop(suggestions[0]); setQuery(""); }
        }}
        placeholder={placeholder}
        className="bg-secondary border-border text-foreground text-base h-12 pr-12"
        data-testid={testId}
      />
      {(stop || query) && (
        <button type="button" onClick={() => { setStop(null); setQuery(""); inputRef.current.focus(); setOpen(true); }}
          aria-label={t("Rensa {0}", label.toLowerCase())}
          className="icon-btn absolute right-0.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground">
          <X className="w-4 h-4" />
        </button>
      )}
      {open && !stop && suggestions.length > 0 && (
        <div id={`${id}-results`} role="dialog" aria-label={t("Förslag")} className="absolute top-full left-0 right-0 z-10 mt-1 bg-card border border-border rounded-lg max-h-48 overflow-y-auto">
          {showRecents && <p className="px-4 pt-2 text-xs text-muted-foreground">{t("Senaste sökningar")}</p>}
          {suggestions.map((s) => (
            <div key={s.id}>
              <div className="flex items-center">
                <button type="button" data-result
                  onClick={() => { setStop(s); setQuery(""); }}
                  className="flex-1 min-w-0 text-left min-h-11 px-4 py-3 hover:bg-secondary flex items-center gap-2">
                  {showRecents
                    ? <History className="w-4 h-4 text-muted-foreground flex-shrink-0" aria-hidden="true" />
                    : <ResultIcon type={s.type} />}
                  <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
                    <StopName name={s.name} locality={s.locality} className="text-foreground text-sm" />
                    <ModeIcons modes={s.modes} />
                  </span>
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
      <p className="text-sm text-muted-foreground" aria-hidden="true">{search.error ? SEARCH_FAILED : t("Inga resultat hittades")}</p>
    )}
    <SearchStatus query={stop ? "" : query} search={search} places />
  </div>
  );
};

// ── Hooks ──────────────────────────────────────────

// Favorites hook
const useFavorites = () => {
  const [favorites, setFavorites] = useStored("sl-favorites");

  const addFavorite = useCallback((stop) => {
    if (favorites.some((f) => f.id === stop.id)) return;
    setFavorites([...favorites, stop]);
    toast.success(t("{0} tillagd i favoriter", stop.name));
  }, [favorites, setFavorites]);

  const removeFavorite = useCallback((stopId) => {
    setFavorites(favorites.filter((f) => f.id !== stopId));
    toast.info(t("Borttagen från favoriter"));
  }, [favorites, setFavorites]);

  const isFavorite = useCallback((stopId) => favorites.some((f) => f.id === stopId), [favorites]);
  return { favorites, addFavorite, removeFavorite, isFavorite };
};

// Recent searches hook
// Journeys searched before: the latest few, plus the ones the user starred
const useRoutes = () => {
  const [routes, setRoutes] = useStored("sl-routes");
  const save = (next) => setRoutes([...next.filter((r) => r.fav), ...next.filter((r) => !r.fav).slice(0, 5)]);
  const slim = ({ id, global_id, name, locality }) => ({ id, global_id, name, locality });
  const keyOf = (from, to) => `${from.id}-${to.id}`;
  const addRoute = (from, to) => {
    const old = routes.find((r) => r.key === keyOf(from, to));
    save([{ ...old, key: keyOf(from, to), from: slim(from), to: slim(to), fav: Boolean(old?.fav) }, ...routes.filter((r) => r !== old)]);
  };
  // unstarring also drops the daily reminder
  const toggleRoute = (key) => save(routes.map((r) => (r.key === key ? { ...r, fav: !r.fav, clock: r.fav ? undefined : r.clock } : r)));
  // "HH:MM", or "" for off. A time still ahead fires today; one already past waits for the next weekday.
  const setClock = (key, clock) => {
    try {
      const fired = JSON.parse(localStorage.getItem("sl-clock-fired") || "{}");
      const now = new Date();
      const nowHHMM = now.toTimeString().slice(0, 5);
      fired[key] = clock && clock < nowHHMM ? dayKey(now) : undefined;
      saveLocal("sl-clock-fired", fired);
    } catch { /* ignore */ }
    save(routes.map((r) => (r.key === key ? { ...r, clock: clock || undefined } : r)));
  };
  return { routes, addRoute, toggleRoute, setClock };
};

const useRecentSearches = () => {
  const [recents, setRecents] = useStored("sl-recent-searches");
  const addRecent = useCallback((stop) => setRecents((prev) => [stop, ...prev.filter((r) => r.id !== stop.id)].slice(0, 8)), [setRecents]);
  const clearRecents = useCallback(() => setRecents([]), [setRecents]);

  return { recents, addRecent, clearRecents };
};

// Leaflet (about 40 kB gzipped) loads only when a map is first shown
const NearbyMap = lazy(() => import("@/Maps").then((m) => ({ default: m.NearbyMap })));
const TripMap = lazy(() => import("@/Maps").then((m) => ({ default: m.TripMap })));
const VehicleMap = lazy(() => import("@/Maps").then((m) => ({ default: m.VehicleMap })));
const StopMap = lazy(() => import("@/Maps").then((m) => ({ default: m.StopMap })));
const LineMap = lazy(() => import("@/Maps").then((m) => ({ default: m.LineMap })));

// Pin button + inline map: stops often share a name, the map shows which one is meant
const ShowOnMap = ({ stop, open, onToggle }) =>
  stop.lat && stop.lon ? (
    <button
      type="button"
      onClick={onToggle}
      className={`icon-btn hover:bg-secondary ${open ? "text-foreground" : "text-muted-foreground"}`}
      aria-label={t(open ? "Dölj {0} på karta" : "Visa {0} på karta", stop.name)}
      aria-expanded={open}
    >
      <MapPin className="w-4 h-4" />
    </button>
  ) : null;
const StopMapBox = ({ stop }) => (
  <div className="h-40 rounded overflow-hidden mx-1 mb-1">
    <MapBox label={t("Karta över {0}", stop.name)}>
      <StopMap stop={stop} />
    </MapBox>
  </div>
);
const MapFallback = () => (
  <div className="h-full w-full flex items-center justify-center text-sm text-muted-foreground" role="status">{t("Laddar karta...")}</div>
);

// A map chunk that fails to load (offline, new deploy) would unmount the whole app without this
class MapErrorBoundary extends Component {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="h-full w-full flex flex-col items-center justify-center gap-2 p-4 text-center text-sm text-muted-foreground" role="alert">
        {t("Kartan kunde inte laddas.")}
        <button type="button" onClick={() => window.location.reload()} className="min-h-11 px-4 rounded border border-border text-foreground hover:bg-secondary">
          {t("Ladda om sidan")}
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

// A line picked in the search: its current disruptions and, for rail, its track
const LINE_QUERY = /^\d{1,3}[a-z]?$/i; // what a line number looks like: 4, 14, 42X
const LinePanel = ({ line, onClose }) => {
  const [info, setInfo] = useState(null); // line, disruptions and track; null while loading, false on error
  const live = useLineVehicles(line.id);
  const [openDev, setOpenDev] = useState(null); // the disruption whose details are shown
  const [rolling, setRolling] = useState(true); // the disruption row steps on by itself until the user touches it
  const devRow = useRef(null);
  useEffect(() => {
    if (!rolling || openDev !== null || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const timer = setInterval(() => {
      const row = devRow.current;
      if (!row || document.hidden || row.scrollWidth <= row.clientWidth) return; // everything fits: stay still
      const atEnd = row.scrollLeft + row.clientWidth >= row.scrollWidth - 1;
      const pad = row.children[0].offsetLeft; // the row's side padding
      const next = [...row.children].find((li) => li.offsetLeft - pad > row.scrollLeft + 1);
      row.scrollTo({ left: atEnd || !next ? 0 : next.offsetLeft - pad, behavior: "smooth" });
    }, 4000);
    return () => clearInterval(timer);
  }, [rolling, openDev, info]);
  // the line info, again every 15 s (while the page is visible) until it has loaded once
  useEffect(() => {
    setInfo(null);
    setOpenDev(null);
    setRolling(true);
    let stale = false;
    let gotInfo = false;
    const load = () => {
      if (document.hidden || gotInfo) return;
      get(`${API}/lines/${line.id}`, { params: { lang: LANG } })
        .then((r) => { if (!stale) { gotInfo = true; setInfo(r.data); } })
        .catch(() => { if (!stale) setInfo(false); });
    };
    load();
    const timer = setInterval(load, 15000);
    return () => { stale = true; clearInterval(timer); };
  }, [line.id]);
  const tone = toneOf(line);
  const vehicles = (live?.vehicles || []).map((v) => ({ ...v, line: line.line, tone, path: live.shapes?.[v.shape] || info?.path, ahead: v.ahead_path }));
  return (
    <section className="tech-card p-4 space-y-3" aria-label={t("Linje {0}", line.line)} data-testid="line-panel">
      <div className="flex items-center gap-3">
        <LineBadge line={line.line} mode={line.transport_mode} tone={toneOf(line)} withIcon />
        <span className="flex-1 min-w-0 truncate text-sm text-muted-foreground">{line.name || line.group}</span>
        <button type="button" onClick={onClose} aria-label={t("Stäng")} className="icon-btn text-muted-foreground hover:text-foreground">
          <X className="w-4 h-4" />
        </button>
      </div>
      {info === null && <p className="text-sm text-muted-foreground" role="status">{t("Laddar...")}</p>}
      {info === false && <p className="text-sm text-danger" role="alert">{t("Kunde inte hämta linjen just nu.")}</p>}
      {info && !info.deviations && <p className="text-sm text-muted-foreground">{t("Kunde inte hämta störningar just nu.")}</p>}
      {info?.deviations && (info.deviations.length ? (
        <div>
          {/* one swipeable row; a tap shows that disruption's details below it */}
          <ul
            ref={devRow}
            className="relative flex gap-2 overflow-x-auto snap-x scroll-px-4 -mx-4 px-4 pb-1"
            onPointerDown={() => setRolling(false)} onWheel={() => setRolling(false)} onFocus={() => setRolling(false)}
          >
            {info.deviations.map((d, i) => (
              <li key={i} className="snap-start flex-shrink-0">
                <button
                  type="button"
                  aria-expanded={openDev === i}
                  onClick={() => setOpenDev(openDev === i ? null : i)}
                  className={`flex min-h-11 items-center gap-2 whitespace-nowrap rounded-full border px-3 text-sm font-semibold text-foreground ${openDev === i ? "border-highlight" : "border-border"}`}
                >
                  <AlertTriangle className="w-4 h-4 text-highlight flex-shrink-0" aria-hidden="true" />{d.header}
                </button>
              </li>
            ))}
          </ul>
          {openDev !== null && info.deviations[openDev] && (
            <p className="mt-2 whitespace-pre-line text-sm text-muted-foreground">{info.deviations[openDev].details || info.deviations[openDev].header}</p>
          )}
        </div>
      ) : <p className="text-sm text-muted-foreground">{t("Inga störningar just nu")}</p>)}
      {(vehicles.length > 0 || info?.path) && (
        <div className="h-72 rounded overflow-hidden">
          <MapBox label={t("Karta över linje {0}", line.line)}>
            {vehicles.length
              ? <VehicleMap vehicles={vehicles} path={info?.path} lineStops={info?.stops} tone={tone} fitAll />
              : <LineMap path={info.path} stops={info.stops} mode={line.transport_mode} tone={tone} />}
          </MapBox>
        </div>
      )}
      <p className="text-xs text-muted-foreground" role="status">
        {live === null ? t("Letar efter fordon...")
          : live === false ? t("Kunde inte hämta fordonens positioner. Försöker igen.")
          : !live.configured ? t("Livepositioner är inte aktiverade.")
          : vehicles.length ? t("{0} fordon i trafik. Tryck på ett för att se dess hållplatser. Uppdateras var 15:e sekund.", vehicles.length)
          : t("Inga fordon på linjen just nu.")}
      </p>
    </section>
  );
};

// Debounced, abortable stop search; stops the user picked before (`recents`, newest first) come first
// `places`: addresses and points of interest too, after the stops (trip planner only: they have no departure board)
const useStopSearch = (query, recents, places = false) => {
  const [state, setState] = useState({ query: "", results: [], error: false });

  useEffect(() => {
    if (query.length < 2) return;
    const abort = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const r = await get(`${API}/stops/search`, { params: { q: query, ...(places && { places: true }) }, signal: abort.signal });
        if (!abort.signal.aborted) setState({ query, results: r.data, error: false });
      } catch (e) {
        if (!abort.signal.aborted) setState({ query, results: [], error: true });
      }
    }, 250);
    return () => { clearTimeout(timer); abort.abort(); };
  }, [query, places]);

  const active = query.length >= 2;
  const searching = active && state.query !== query;
  const rank = (stop) => {
    const i = recents.findIndex((r) => r.id === stop.id);
    return i < 0 ? recents.length : i;
  };
  const results = active ? [...state.results].sort((a, b) => rank(a) - rank(b)) : [];
  return { results, searching, error: active && !searching && state.error };
};

// A system notification when allowed, else a toast in the page
const notify = (title, body, tag) => {
  if (typeof Notification !== "undefined" && Notification.permission === "granted") {
    try { new Notification(title, { body, icon: "/favicon.svg", tag }); return; }
    catch { /* some mobile browsers only allow notifications from a service worker */ }
  }
  toast.info(title, { description: body });
};

// Daily reminders for saved journeys: at the set time on weekdays, the next trip. Works while the app is open.
const useCommuterClock = (routes) => {
  useEffect(() => {
    if (!routes.some((r) => r.clock)) return;
    const check = () => {
      let fired = {};
      try { fired = JSON.parse(localStorage.getItem("sl-clock-fired") || "{}"); } catch { /* ignore */ }
      const now = new Date();
      const due = dueClocks(routes, now, fired);
      if (!due.length) return;
      due.forEach((r) => { fired[r.key] = dayKey(now); });
      saveLocal("sl-clock-fired", fired); // before the request: another tab or the next tick must not fire it again
      due.forEach(async (r) => {
        const title = `${r.from.name} → ${r.to.name}`;
        try {
          const { data } = await get(`${API}/trips`, { params: { origin_id: r.from.global_id || r.from.id, dest_id: r.to.global_id || r.to.id } });
          const trip = data.trips?.[0];
          const leg = trip?.legs.find((l) => l.line);
          notify(title, !trip ? t("Inga resor hittades")
            : leg ? t("Nästa resa {0}–{1}: linje {2} från {3}", trip.departure_time, trip.arrival_time, leg.line, leg.origin)
            : t("Nästa resa {0}–{1}", trip.departure_time, trip.arrival_time), `clock-${r.key}`);
        } catch {
          notify(title, t("Kunde inte hämta nästa resa."), `clock-${r.key}`);
        }
      });
    };
    check();
    const interval = setInterval(check, 30000);
    return () => clearInterval(interval);
  }, [routes]);
};

// Notification hook for departure alerts
const useNotifications = () => {
  const [permission, setPermission] = useState(
    typeof Notification !== "undefined" ? Notification.permission : "denied"
  );
  const [alerts, setAlerts] = useStored("sl-alerts", (stored) => liveAlerts(stored, Date.now()));

  const requestPermission = useCallback(async () => {
    if (typeof Notification === "undefined") return "denied";
    const perm = await Notification.requestPermission();
    setPermission(perm);
    return perm;
  }, []);

  const addAlert = useCallback((stopId, stopName, { line, destination, transport_mode: mode, scheduled }) => {
    const key = alertKey(stopId, { line, destination, scheduled });
    if (alerts.some((a) => a.key === key)) return;
    setAlerts([...alerts, { key, stopId, stopName, line, destination, mode, scheduled }]);
    toast.success(t("Bevakning på för linje {0} → {1}", line, destination));
  }, [alerts, setAlerts]);

  const removeAlert = useCallback((key) => {
    setAlerts(alerts.filter((a) => a.key !== key));
    toast.info(t("Bevakning borttagen"));
  }, [alerts, setAlerts]);

  const hasAlert = useCallback((stopId, dep) => alerts.some((a) => a.key === alertKey(stopId, dep)), [alerts]);

  const seen = useRef(new Set());

  // Poll every watched stop, not only the one on screen. Works while the app is open.
  useEffect(() => {
    if (permission !== "granted" || alerts.length === 0) return;
    // a watch that fired, or whose departure is long gone, is removed
    const drop = (keys) => setAlerts((prev) => {
      const next = liveAlerts(prev, Date.now()).filter((a) => !keys.includes(a.key));
      return next.length === prev.length ? prev : next;
    });
    const check = () => {
      drop([]);
      [...new Set(alerts.map((a) => a.stopId))].forEach(async (stopId) => {
        try {
          const { data } = await get(`${API}/departures/${stopId}`);
          const due = dueAlerts(alerts, stopId, data.departures || [], seen.current);
          due.forEach((dep) => {
            const title = t("Linje {0} → {1}", dep.line, dep.destination);
            const body = t("Avgår {0} från {1}", dep.display_time === "Nu" ? t("Nu") : dep.display_time, alerts.find((a) => a.stopId === stopId).stopName);
            notify(title, body, alertKey(stopId, dep));
          });
          if (due.length) drop(due.map((dep) => alertKey(stopId, dep)));
        } catch (e) {
          console.error("Alert check failed:", e);
        }
      });
    };
    check();
    const interval = setInterval(check, 15000);
    return () => clearInterval(interval);
  }, [alerts, permission, setAlerts]);

  return { permission, alerts, requestPermission, addAlert, removeAlert, hasAlert };
};

// ── Main Component ──────────────────────────────────────────

function useTheme() {
  const [light, setLight] = useState(() => document.documentElement.classList.contains("light"));
  const toggle = () => {
    const next = !light;
    document.documentElement.classList.toggle("light", next);
    document.querySelector("meta[name=theme-color]")?.setAttribute("content", next ? "#f3f8fc" : "#0d1017");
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
  const [lineHits, setLineHits] = useState([]);
  const [selectedLine, setSelectedLine] = useState(null);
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
  const fromPicked = useRef(false); // the start was chosen by hand: stop following the departures stop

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
  useEffect(() => {
    setLineHits([]);
    if (!LINE_QUERY.test(searchQuery.trim())) return;
    const abort = new AbortController();
    get(`${API}/lines/search`, { params: { q: searchQuery.trim() }, signal: abort.signal })
      .then((r) => setLineHits(r.data))
      .catch(() => {}); // shortcut: a failed line search just shows no lines; stops still work
    return () => abort.abort();
  }, [searchQuery]);
  const pickLine = (line) => { setSelectedLine(line); setSearchQuery(""); setSearchOpen(false); setActiveTab("departures"); };
  const fromSearch = useStopSearch(tripFrom ? "" : tripFromQuery, recents, true);
  const toSearch = useStopSearch(tripTo ? "" : tripToQuery, recents, true);

  const { favorites, addFavorite, removeFavorite, isFavorite } = useFavorites();
  // Recent searches fill the favorites list up to 4 stops
  const quickStops = [...favorites, ...recents.filter((r) => !isFavorite(r.id)).slice(0, Math.max(0, 4 - favorites.length))];
  const starButton = (stop, extra = "") => (
    <button
      type="button"
      onClick={() => (isFavorite(stop.id) ? removeFavorite(stop.id) : addFavorite(stop))}
      className={`favorite-btn icon-btn ${extra} ${isFavorite(stop.id) ? "active" : "text-muted-foreground"}`}
      aria-label={t(isFavorite(stop.id) ? "Ta bort {0} från favoriter" : "Lägg till {0} i favoriter", stop.name)}
      data-testid="favorite-toggle-button"
    >
      <Star className="w-4 h-4" fill={isFavorite(stop.id) ? "currentColor" : "none"} />
    </button>
  );
  const { routes, addRoute, toggleRoute, setClock } = useRoutes();
  useCommuterClock(routes);
    const { permission: notifPerm, alerts, requestPermission, addAlert, removeAlert, hasAlert } = useNotifications();

  // A shared link (?stop= or ?from=&to=) wins; else the last station, else T-Centralen
  useEffect(() => {
    const url = new URLSearchParams(window.location.search);
    const [from, to] = [stopFromParam(url.get("from")), stopFromParam(url.get("to"))];
    if (from && to) {
      fromPicked.current = true;
      setTripFrom(from); setTripTo(to); setActiveTab("planner");
      handlePlanTrip(from, to);
    }
    const shared = stopFromParam(url.get("stop"));
    if (shared) { stopPicked.current = true; setSelectedStop(shared); return; }
    let stop = null;
    try { stop = JSON.parse(localStorage.getItem("sl-last-station")); } catch { /* ignore */ }
    if (stop) { setSelectedStop(stop); return; }
    get(`${API}/stops/search`, { params: { q: "T-Centralen" } })
      .then((r) => {
        const found = r.data?.find((s) => /t[- ]centralen/i.test(s.name));
        if (found) setSelectedStop((prev) => prev || found);
      })
      .catch((e) => console.error("Failed to get default station:", e));
  }, []);

  // Open the closest station (metro and rail first). Not saved: the last station the user picked stays the fallback.
  const stopPicked = useRef(false);
  useEffect(() => {
    navigator.permissions?.query({ name: "geolocation" }).then((p) => p.state === "granted" && navigator.geolocation.getCurrentPosition(
      async ({ coords }) => {
        try {
          const r = await get(`${API}/nearby`, { params: { lat: coords.latitude, lon: coords.longitude, radius: 1000 } });
          const near = closestStation(r.data.stops || []);
          if (near && !stopPicked.current) setSelectedStop(near);
        } catch { /* keep the restored station */ }
      },
      () => {},
      { timeout: 8000, maximumAge: 60000 }
    ), () => {});
  }, []);

  // The address follows what is on screen, so a reload keeps it and it can be shared
  useEffect(() => {
    const q = activeTab === "planner" && tripFrom && tripTo ? `?from=${stopParam(tripFrom)}&to=${stopParam(tripTo)}`
      : activeTab === "departures" && selectedStop ? `?stop=${stopParam(selectedStop)}` : "";
    if (q !== window.location.search) window.history.replaceState(null, "", q || window.location.pathname);
  }, [activeTab, selectedStop, tripFrom, tripTo]);

  // The planner starts at the station shown on the departures
  useEffect(() => { if (selectedStop && !fromPicked.current) setTripFrom(selectedStop); }, [selectedStop]);

  // The only place the board is loaded: on stop change, manual refresh and every 15 s
  useEffect(() => {
    const stopId = selectedStop?.id;
    if (!stopId) return;
    let mounted = true;
    const load = async () => {
      try {
        const { data } = await get(`${API}/departures/${stopId}`);
        if (!mounted) return;
        const deps = data.departures || [];
        setBoard({ stopId, departures: deps, error: false, updatedAt: Date.now() });
        // an empty response only carries a placeholder name
        if (deps.length) setSelectedStop((prev) => (prev && prev.name !== data.site_name ? { ...prev, name: data.site_name } : prev)); // same object if unchanged: a new one resets the planner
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
  // remember=false: picks from the favourites strip leave the recent order (and so the strip) unchanged
  const handleSelectStop = (stop, remember = true) => {
    stopPicked.current = true;
    setSelectedStop(stop);
    saveLocal("sl-last-station", stop);
    if (remember) addRecent(stop);
    setSearchQuery("");
    setSearchOpen(false);
    setModeFilter("ALL");
    setActiveTab("departures");
  };

  // addresses and places stay out: the departures search shows the same list
  const rememberStop = (stop) => { if (stop && !PLACE_ICONS[stop.type]) addRecent(stop); };
  // Route from the top search: the stop becomes the destination, from the planner's current start
  const routeTo = (stop) => {
    rememberStop(stop);
    setSearchQuery("");
    setSearchOpen(false);
    setTripTo(stop);
    setActiveTab("planner");
    if (tripFrom && tripFrom.id !== stop.id) handlePlanTrip(tripFrom, stop);
  };
  const planIfReady = (from, to) => {
    if (!from || !to || from.id === to.id) return;
    handlePlanTrip(from, to);
  };
  const routeButton = (stop) => (
    <button
      type="button"
      onClick={() => routeTo(stop)}
      className="icon-btn text-muted-foreground hover:bg-secondary hover:text-foreground"
      aria-label={t("Res till {0}", stop.name)}
      data-testid="route-to-button"
    >
      <Route className="w-4 h-4" />
    </button>
  );

  const toggleAlert = async (dep) => {
    if (hasAlert(selectedStop.id, dep)) {
      removeAlert(alertKey(selectedStop.id, dep));
      return;
    }
    if (notifPerm !== "granted" && (await requestPermission()) !== "granted") {
      toast.error(t("Tillåt notiser i webbläsaren för att bevaka avgångar"));
      return;
    }
    addAlert(selectedStop.id, selectedStop.name, dep);
  };

  // Fetch nearby stops
  const handleFetchNearby = () => {
    if (!navigator.geolocation) {
      setLocationError(t("Geolokalisering stöds inte i din webbläsare"));
      toast.error(t("Geolokalisering stöds inte i din webbläsare"));
      return;
    }
    
    setIsLoadingNearby(true);
    setLocationError(null);

    navigator.geolocation.getCurrentPosition(
      async (position) => {
        try {
          const { latitude, longitude } = position.coords;
          setUserLocation({ lat: latitude, lon: longitude });
          
          const response = await get(`${API}/nearby`, {
            params: { lat: latitude, lon: longitude, radius: 1000 },
          });
          
          setNearbyStops(response.data.stops || []);
          if (response.data.stops?.length === 0) {
            toast.info(t("Inga hållplatser hittades i närheten"));
          } else {
            toast.success(t("Hittade {0} hållplatser", response.data.stops.length));
            setNearbyView("list"); // Default to list view
          }
        } catch (error) {
          console.error('Nearby stops error:', error);
          toast.error(t("Kunde inte hämta hållplatser i närheten"));
          setLocationError(t("Kunde inte hämta hållplatser"));
        } finally {
          setIsLoadingNearby(false);
        }
      },
      (error) => {
        console.error('Geolocation error:', error);
        let errorMessage = t("Kunde inte hämta din position.");
        
        switch(error.code) {
          case error.PERMISSION_DENIED:
            errorMessage = t("Platsåtkomst nekades. Tillåt platsåtkomst i webbläsaren.");
            break;
          case error.POSITION_UNAVAILABLE:
            errorMessage = t("Din position kan inte hämtas just nu. Försök igen.");
            break;
          case error.TIMEOUT:
            errorMessage = t("Det tog för lång tid att hämta din position. Försök igen.");
            break;
          default:
            errorMessage = t("Okänt fel vid hämtning av position.");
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
  };

  // Plan trip
  const handlePlanTrip = async (from = tripFrom, to = tripTo) => {
    if (!from || !to) { toast.error(t("Välj både start och mål")); return; }
    setIsLoadingTrips(true);
    setTrips([]);
    setSelectedTrip(null);
    setTripError(false);
    try {
      const originId = from.global_id || from.id;
      const destId = to.global_id || to.id;
      const params = { 
        origin_id: originId, 
        dest_id: destId,
      };
      
      if (tripDate) params.date = tripDate;
      if (tripTime) params.time = tripTime;
      if (tripTimeType) params.time_type = tripTimeType;
      if (tripTransportModes.length > 0) params.transport_modes = tripTransportModes.join(",");
      
      const response = await get(`${API}/trips`, { params });
      setTrips(response.data.trips);
      addRoute(from, to);
      if (response.data.trips.length === 0) toast.info(t("Inga resor hittades"));
    } catch (e) {
      setTripError(true);
    } finally {
      setIsLoadingTrips(false);
    }
  };

  // the backend sends up to 30 per mode; "Alla" shows the next 30 of any mode
  const allDepartures = departures.slice(0, 30);
  const filteredDepartures = modeFilter === "ALL"
    ? allDepartures
    : departures.filter((d) => d.transport_mode === modeFilter);

  // opening the nearby tab is the request for nearby stops
  const openTab = (tab) => {
    setActiveTab(tab);
    if (tab === "nearby" && nearbyStops.length === 0 && !isLoadingNearby) handleFetchNearby();
  };

  return (
    <div className="min-h-screen bg-background">
      {/* Main Content */}
      <main className="app-main max-w-screen-xl mx-auto px-[min(1rem,4vw)] py-3 sm:py-8">
        <section className="mb-4 sm:mb-6">
          {/* wraps so the controls stay on screen at large text sizes (WCAG 1.4.4) */}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="flex h-9 w-9 sm:h-11 sm:w-11 shrink-0 items-center justify-center rounded-xl bg-primary text-primary-foreground" aria-hidden="true">
              <Bus className="h-5 w-5 sm:h-6 sm:w-6" />
            </span>
            <h1 className="text-xl sm:text-4xl font-bold tracking-tight text-foreground whitespace-nowrap">{t("SL Sök")}</h1>
            <div className="ml-auto flex items-center gap-1">
              {(updatedAt || boardError) && (
                <div className="flex items-center gap-2 mr-2" role="status">
                  {/* keyed so the dot pulses once per successful update */}
                  <div key={updatedAt} className={boardError ? "w-2 h-2 rounded-full bg-muted-foreground" : "live-pulse"} />
                  <span className="text-xs font-semibold text-muted-foreground whitespace-nowrap">{boardError ? t("Ingen kontakt") : "Live"}</span>
                </div>
              )}
              <button
                type="button"
                onClick={switchLang}
                aria-label={LANG === "en" ? "Byt till svenska" : "Switch to English"}
                className="icon-btn w-auto px-2 text-xs font-bold text-muted-foreground hover:text-foreground"
              >
                {LANG === "en" ? "SV" : "EN"}
              </button>
              <button
                type="button"
                onClick={toggleTheme}
                aria-label={t(light ? "Byt till mörkt läge" : "Byt till ljust läge")}
                className="icon-btn text-muted-foreground hover:text-foreground"
              >
                {light ? <Moon className="h-5 w-5" aria-hidden="true" /> : <Sun className="h-5 w-5" aria-hidden="true" />}
              </button>
            </div>
          </div>
          <p className="hidden sm:block mt-3 max-w-2xl text-muted-foreground">{t("Sök efter en station eller hållplats i Stockholms län för att se avgångar, planera resor och hitta hållplatser nära dig.")}</p>
        </section>

        <Tabs value={activeTab} onValueChange={openTab} className="w-full">
          <TabsList className="app-tabs flex flex-wrap w-full h-auto justify-start rounded-none bg-transparent border-b border-border p-0 mb-4 sm:mb-6">
            {[
              ["departures", t("Avgångar"), Clock],
              ["planner", t("Reseplanerare"), Navigation],
              ["nearby", t("Nära mig"), LocateFixed],
            ].map(([value, label, Icon]) => (
              <TabsTrigger key={value} value={value} className="min-h-12 px-3 sm:px-5 rounded-none border-b-2 border-transparent -mb-px text-muted-foreground hover:text-foreground data-[state=active]:bg-transparent data-[state=active]:shadow-none data-[state=active]:border-primary data-[state=active]:text-foreground">
                <Icon className="hidden min-[400px]:block w-4 h-4 mr-2" aria-hidden="true" />
                {label}
              </TabsTrigger>
            ))}
          </TabsList>

          {/* ── Departures Tab ── */}
          <TabsContent value="departures" className="space-y-6">
            {/* Stop search for the departure board */}
            <div
              ref={searchRef}
              className="relative z-20 max-w-3xl bg-card border border-border rounded-xl shadow-sm focus-within:ring-2 focus-within:ring-ring"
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
                  aria-label={t("Sök station eller hållplats")}
                  role="combobox"
                  aria-autocomplete="list"
                  aria-haspopup="dialog"
                  aria-expanded={searchOpen}
                  aria-controls="search-popup"
                  placeholder={t("Sök hållplats eller linje")}
                  value={searchQuery}
                  onChange={(e) => { setSearchQuery(e.target.value); setSearchOpen(true); }}
                  onFocus={() => setSearchOpen(true)}
                  onClick={() => setSearchOpen(true)}
                  onKeyDown={(e) => {
                    if (e.key !== "Enter" || !searchOpen || search.searching) return;
                    if (lineHits[0]) { pickLine(lineHits[0]); return; }
                    const first = searchQuery.length >= 2 ? search.results[0] : recents[0];
                    if (first) handleSelectStop(first);
                  }}
                  className="h-12 w-full min-w-0 rounded-sm bg-transparent text-base text-foreground placeholder:text-muted-foreground focus-visible:outline-none"
                  data-testid="global-search-input"
                />
              </div>
              <SearchStatus query={searchOpen ? searchQuery : ""} search={search} />
              <div id="search-popup" role="dialog" aria-label={t("Hållplatser")} className={searchOpen ? "header-results absolute top-full left-0 right-0 z-10 mt-1 bg-card border border-border rounded-lg shadow-lg max-h-[min(300px,60vh)] overflow-y-auto" : "hidden"}>
                {search.searching && (
                  <div className="flex items-center justify-center gap-2 py-4 text-sm">
                    <RefreshCw className="w-4 h-4 animate-spin" />
                    <span>{t("Söker...")}</span>
                  </div>
                )}
                {!search.searching && searchQuery.length >= 2 && search.results.length === 0 && lineHits.length === 0 && (
                  <p className="py-4 px-3 text-center text-sm" aria-hidden="true">
                    {search.error ? SEARCH_FAILED : t("Inga resultat hittades")}
                  </p>
                )}
                {/* Lines whose number matches */}
                {lineHits.length > 0 && (
                  <ul className="p-1" aria-label={t("Linjer")}>
                    {lineHits.map((line) => (
                      <li key={`line-${line.id}`}>
                        <button
                          type="button"
                          data-result
                          onClick={() => pickLine(line)}
                          className="w-full min-h-11 flex items-center gap-3 p-3 text-left rounded hover:bg-secondary focus:bg-secondary"
                          data-testid="line-result-item"
                        >
                          <LineBadge line={line.line} mode={line.transport_mode} tone={toneOf(line)} withIcon />
                          <span className="truncate text-sm text-foreground">{line.name || line.group}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                {/* Search Results */}
                {!search.searching && search.results.length > 0 && (
                  <ul className="border-t border-border p-1" aria-label={t("Hållplatser")}>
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
                          <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
                            <StopName name={stop.name} locality={stop.locality} className="text-foreground text-sm" />
                            <ModeIcons modes={stop.modes} />
                          </span>
                        </button>
                        <ShowOnMap stop={stop} open={resultMapId === stop.id} onToggle={() => setResultMapId(resultMapId === stop.id ? null : stop.id)} />
                        {routeButton(stop)}
                        {starButton(stop)}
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
                      <span id="recents-label">{t("Senaste sökningar")}</span>
                      <button
                        type="button"
                        onClick={clearRecents}
                        className="min-h-11 px-3 hover:text-foreground transition-colors"
                        aria-label={t("Rensa senaste sökningar")}
                        data-testid="clear-recent-searches"
                      >
                        {t("Rensa")}
                      </button>
                    </div>
                    <ul aria-labelledby="recents-label">
                      {recents.map((stop) => (
                        <li key={`recent-${stop.id}`} className="flex items-center">
                          <button
                            type="button"
                            data-result
                            onClick={() => handleSelectStop(stop)}
                            className="flex-1 min-w-0 min-h-11 flex items-center gap-3 p-3 text-left rounded hover:bg-secondary focus:bg-secondary"
                            data-testid="recent-search-item"
                          >
                            <History className="w-4 h-4 text-muted-foreground flex-shrink-0" aria-hidden="true" />
                            <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
                              <StopName name={stop.name} locality={stop.locality} className="text-foreground text-sm" />
                              <ModeIcons modes={stop.modes} />
                            </span>
                          </button>
                          {routeButton(stop)}
                          {starButton(stop)}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            </div>
            {selectedLine && <LinePanel line={selectedLine} onClose={() => setSelectedLine(null)} />}
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-3 lg:gap-6">
              {/* Favorites: a scrolling strip on phones so departures stay near the top */}
              {/* desktop: hugs its content and stays in reach beside the long board, instead of stretching to its height */}
              <div className={`min-w-0 lg:self-start lg:sticky lg:top-4 lg:max-h-[calc(100dvh-2rem)] lg:overflow-y-auto lg:bg-card lg:border lg:border-border lg:rounded-xl lg:shadow-sm lg:p-6 ${quickStops.every((f) => f.id === selectedStop?.id) ? "hidden lg:block" : ""}`}>
                <h2 className="sr-only lg:not-sr-only font-display text-lg font-bold text-foreground lg:mb-4 lg:flex items-center gap-2">
                  <Star className="hidden lg:block w-5 h-5 text-highlight" aria-hidden="true" />
                  {t("Favoriter")}
                </h2>
                {quickStops.length === 0 ? (
                  <p className="text-muted-foreground text-sm">{t("Inga favoriter ännu. Sök och spara hållplatser.")}</p>
                ) : (
                  <div className="flex gap-2 overflow-x-auto p-1 lg:flex-col lg:overflow-visible lg:p-0">
                    {quickStops.map((fav) => (
                      <button
                        key={fav.id}
                        onClick={() => handleSelectStop(fav, false)}
                        aria-current={selectedStop?.id === fav.id ? "true" : undefined}
                        className={`flex-shrink-0 max-w-[90%] lg:max-w-none lg:w-full text-left min-h-11 px-[min(0.75rem,3vw)] py-2 rounded border transition-colors flex items-center gap-2 ${
                          selectedStop?.id === fav.id
                            ? "bg-foreground/10 border-foreground/30"
                            : "bg-secondary border-border hover:border-foreground/20"
                        }`}
                      >
                        {isFavorite(fav.id)
                          ? <MapPin className="w-4 h-4 text-muted-foreground flex-shrink-0" aria-hidden="true" />
                          : <History className="w-4 h-4 text-muted-foreground flex-shrink-0" role="img" aria-label={t("Senast sökt")} />}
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
                        {selectedStop ? <span lang="sv">{selectedStop.name}</span> : t("Välj en hållplats")}
                      </h2>
                      {/* the line keeps its height before the first update, so nothing jumps when data arrives */}
                      {selectedStop && (
                        <p className="text-xs text-muted-foreground min-h-4">{updatedTime ? t("Uppdaterad {0}", updatedTime) : "\u00a0"}</p>
                      )}
                    </div>
                    {selectedStop && (
                      <div className="ml-auto flex items-center gap-1">
                        <ShowOnMap stop={selectedStop} open={boardMapOpen} onToggle={() => setBoardMapOpen((o) => !o)} />
                        <button onClick={refreshBoard} className="icon-btn hover:bg-secondary" title={t("Uppdatera")} aria-label={t("Uppdatera avgångar")}>
                          <RefreshCw className={`w-4 h-4 text-muted-foreground ${isRefreshing ? "animate-spin" : ""}`} />
                        </button>
                        {starButton(selectedStop, "hover:bg-secondary")}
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
                        const count = mode.key === "ALL" ? allDepartures.length : departures.filter(d => d.transport_mode === mode.key).length;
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
                            aria-label={t("{0}, {1} avgångar", mode.label, count)}
                            aria-pressed={isActive}
                            data-testid={`filter-${mode.key.toLowerCase()}`}
                          >
                            {mode.icon && <mode.icon className={`w-3 h-3 ${isActive ? "text-primary-foreground" : mode.color}`} />}
                            {mode.label}
                            <span className={isActive ? "text-primary-foreground" : "text-muted-foreground"}>{count}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                {boardError && departures.length > 0 && (
                  <p className="p-3 text-sm text-danger border-b border-border" role="alert">
                    {t("Kunde inte uppdatera. Visar avgångar från {0}.", updatedTime)}
                  </p>
                )}

                <div>
                  {!selectedStop ? (
                    <div className="p-8 text-center">
                      <Search className="w-12 h-12 text-muted-foreground mx-auto mb-4" aria-hidden="true" />
                      <p className="text-muted-foreground">{t("Sök efter en hållplats för att se avgångar")}</p>
                    </div>
                  ) : isLoadingDepartures ? (
                    <div aria-label={t("Hämtar avgångar")} role="status">{[...Array(5)].map((_, i) => <DepartureSkeleton key={i} />)}</div>
                  ) : boardError && departures.length === 0 ? (
                    <div className="p-8 text-center" role="alert">
                      <AlertTriangle className="w-12 h-12 text-danger mx-auto mb-4" aria-hidden="true" />
                      <p className="text-foreground/80 mb-4">{t("Kunde inte hämta avgångar. Kontrollera anslutningen.")}</p>
                      <Button onClick={refreshBoard} className="h-11">{t("Försök igen")}</Button>
                    </div>
                  ) : filteredDepartures.length === 0 ? (
                    <div className="p-8 text-center">
                      <Clock className="w-12 h-12 text-muted-foreground mx-auto mb-4" aria-hidden="true" />
                      <p className="text-muted-foreground">
                        {modeFilter !== "ALL" ? t("Inga avgångar med valt trafikslag") : t("Inga avgångar den närmaste timmen")}
                      </p>
                      {modeFilter !== "ALL" && (
                        <button onClick={() => setModeFilter("ALL")} className="min-h-11 px-3 text-foreground text-sm underline">
                          {t("Visa alla")}
                        </button>
                      )}
                    </div>
                  ) : (
                    filteredDepartures.map((dep) => (
                      <DepartureRow
                        key={`${dep.line}-${dep.destination}-${dep.scheduled}`} // not the index: rows move up as departures leave
                        departure={dep}
                        instead={isCancelled(dep) ? nextInstead(dep, departures) : undefined}
                        siblings={filteredDepartures.filter((d) => d.line === dep.line && d.destination === dep.destination)}
                        isAlerted={hasAlert(selectedStop.id, dep)}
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
            <div className={`grid gap-6 ${trips.length > 0 ? "grid-cols-1 lg:grid-cols-2" : "max-w-2xl"}`}>
              {/* Input Form */}
              <div className="tech-card p-[min(1.5rem,5vw)] sm:p-6">
                <h2 className="font-display text-lg font-bold text-foreground mb-6">{t("Planera din resa")}</h2>
                {/* picking both ends plans the trip right away */}
                <div className="relative z-20 mb-6 grid grid-cols-1 sm:grid-cols-2 gap-2 sm:gap-4">
                  <StopField
                    id="trip-from" label={t("Från")} placeholder={t("Ange startpunkt...")} testId="trip-planner-from-input"
                    stop={tripFrom} setStop={(s) => { fromPicked.current = true; rememberStop(s); setTripFrom(s); planIfReady(s, tripTo); }}
                    query={tripFromQuery} setQuery={setTripFromQuery} search={fromSearch} recents={recents.filter((r) => r.id !== tripTo?.id)}
                  />
                  <StopField
                    id="trip-to" label={t("Till")} placeholder={t("Ange slutpunkt...")} testId="trip-planner-to-input"
                    stop={tripTo} setStop={(s) => { rememberStop(s); setTripTo(s); planIfReady(tripFrom, s); }}
                    query={tripToQuery} setQuery={setTripToQuery} search={toSearch} recents={recents.filter((r) => r.id !== tripFrom?.id)}
                  />
                </div>
                {routes.length > 0 && (
                  <section className="mb-6" aria-labelledby="routes-label">
                    <h3 id="routes-label" className="small-label mb-2">{t("Sparade och senaste resor")}</h3>
                    <ul className="space-y-1">
                      {routes.map((r) => {
                        const label = `${r.from.name} → ${r.to.name}`;
                        return (
                          <li key={r.key} className="flex items-center">
                            <button
                              onClick={() => { fromPicked.current = true; setTripFrom(r.from); setTripTo(r.to); handlePlanTrip(r.from, r.to); }}
                              className="min-h-11 flex-1 min-w-0 truncate rounded px-2 text-left text-sm text-foreground hover:bg-secondary"
                            >{label}</button>
                            {r.fav && (
                              <input
                                type="time"
                                value={r.clock || ""}
                                onChange={(e) => {
                                  setClock(r.key, e.target.value);
                                  if (e.target.value && notifPerm !== "granted") requestPermission();
                                }}
                                aria-label={t("Daglig påminnelse för {0}, vardagar", label)}
                                title={t("Daglig påminnelse, vardagar")}
                                className={`min-h-11 w-[6.5rem] rounded bg-transparent px-1 text-sm hover:bg-secondary ${r.clock ? "text-highlight" : "text-muted-foreground"}`}
                              />
                            )}
                            <button
                              onClick={() => toggleRoute(r.key)}
                              aria-pressed={r.fav}
                              aria-label={t(r.fav ? "Ta bort sparad resa {0}" : "Spara resan {0}", label)}
                              className={`favorite-btn icon-btn hover:bg-secondary ${r.fav ? "active" : "text-muted-foreground"}`}
                            ><Star className="w-4 h-4" fill={r.fav ? "currentColor" : "none"} /></button>
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                )}

              {/* Advanced Options */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6">
                <div className="space-y-2">
                  <label htmlFor="trip-date" className="small-label">{t("Datum (valfritt)")}</label>
                  <Input
                    id="trip-date"
                    type={tripDate ? "date" : "text"}
                    placeholder={t("Idag")}
                    value={tripDate}
                    onFocus={(e) => { e.target.type = "date"; }}
                    onBlur={(e) => { if (!tripDate) e.target.type = "text"; }}
                    onChange={(e) => setTripDate(e.target.value)}
                    className="bg-secondary border-border text-foreground h-12"
                  />
                </div>
                <div className="space-y-2">
                  <label htmlFor="trip-time" className="small-label">{t("Tid (valfritt)")}</label>
                  <Input
                    id="trip-time"
                    type={tripTime ? "time" : "text"}
                    placeholder={t("Nu")}
                    value={tripTime}
                    onFocus={(e) => { e.target.type = "time"; }}
                    onBlur={(e) => { if (!tripTime) e.target.type = "text"; }}
                    onChange={(e) => setTripTime(e.target.value)}
                    className="bg-secondary border-border text-foreground h-12"
                  />
                </div>
                <div className="space-y-2">
                  <label htmlFor="trip-time-type" className="small-label">{t("Tidstyp")}</label>
                  <select
                    id="trip-time-type"
                    value={tripTimeType}
                    onChange={(e) => setTripTimeType(e.target.value)}
                    className="w-full bg-secondary border border-border text-foreground h-12 px-3 rounded"
                  >
                    <option value="departure">{t("Avgång")}</option>
                    <option value="arrival">{t("Ankomst")}</option>
                  </select>
                </div>
              </div>
              <p className="-mt-3 mb-6 text-xs text-muted-foreground">{t("Tomma fält betyder att resan startar nu.")}</p>

              {/* Transport Mode Filter */}
              <div className="space-y-2 mb-6" role="group" aria-labelledby="trip-modes-label">
                <span id="trip-modes-label" className="small-label block">{t("Trafikslag (valfritt)")}</span>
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
                <Button onClick={() => handlePlanTrip()} disabled={!tripFrom || !tripTo || isLoadingTrips}
                  className="flex-1 md:w-auto h-auto min-h-12 whitespace-normal font-semibold px-4 sm:px-8"
                  data-testid="trip-planner-submit">
                  {isLoadingTrips ? <><RefreshCw className="w-4 h-4 mr-2 animate-spin" />{t("Söker...")}</> : <><Search className="w-4 h-4 mr-2" />{t("Sök resa")}</>}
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
                  {t("Rensa filter")}
                </Button>
              </div>
              {tripError && (
                <p className="mt-4 text-sm text-danger" role="alert">
                  {t("Kunde inte söka resan just nu. Försök igen om en stund.")}
                </p>
              )}
            </div>

            {/* Trip Results */}
            {trips.length > 0 && (
              <div className="tech-card">
                <div className="p-4 border-b border-border">
                  <h3 className="font-display font-bold text-foreground">{t("Resealternativ")}</h3>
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
                            <Planned time={trip.legs[0].planned_departure} />
                            <ArrowRight className="w-4 h-4 text-muted-foreground" aria-label={t("till")} />
                            <span className="time-display text-xl text-foreground">{trip.arrival_time}</span>
                            <Planned time={trip.legs[trip.legs.length - 1].planned_arrival} />
                          </span>
                          <span className="flex items-center gap-2 text-xs text-foreground/80">
                            {trip.interchanges > 0 && <span>{t(trip.interchanges === 1 ? "{0} byte" : "{0} byten", trip.interchanges)}</span>}
                            <span>{trip.total_duration} min</span>
                            <ChevronDown className={`w-4 h-4 ${selectedTrip === ti ? "rotate-180" : ""}`} aria-hidden="true" />
                          </span>
                        </span>
                        <span className="flex flex-wrap gap-2">
                          {trip.legs.map((leg, li) => (
                            <span key={li} className="flex items-center gap-1">
                              {li > 0 && <ArrowRight className="w-3 h-3 text-muted-foreground" aria-hidden="true" />}
                              <LegBadge leg={leg} />
                              {leg.cancelled
                                ? <OctagonX className="w-4 h-4 text-danger" role="img" aria-label={t("Inställd")} />
                                : leg.deviations?.length > 0 && <AlertTriangle className="w-4 h-4 text-highlight" role="img" aria-label={t("Störning")} />}
                            </span>
                          ))}
                        </span>
                        <TripNotice trip={trip} />
                      </button>
                      {/* Expanded details for selected trip */}
                      {selectedTrip === ti && (
                        <div className="mx-4 pb-4 pt-4 border-t border-border">
                          {/* Leg details */}
                          <div className="text-sm mb-4">
                            {trip.legs.map((leg, li) => <LegDetail key={li} leg={leg} />)}
                          </div>
                          {/* Map */}
                          <TripMapLive legs={trip.legs} />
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
                  {t("Hållplatser nära dig")}
                </h2>
                <div className="flex flex-wrap items-center gap-2">
                  {nearbyStops.length > 0 && (
                    <div className="flex bg-secondary border border-border rounded overflow-hidden" data-testid="nearby-view-toggle" role="group" aria-label={t("Visningsläge")}>
                      <button 
                        onClick={() => setNearbyView("map")}
                        className={`icon-btn rounded-none transition-colors ${nearbyView === "map" ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"}`}
                        aria-label={t("Visa karta över närliggande hållplatser")}
                        aria-pressed={nearbyView === "map"}
                      >
                        <MapIcon className="w-4 h-4" />
                      </button>
                      <button 
                        onClick={() => setNearbyView("list")}
                        className={`icon-btn rounded-none transition-colors ${nearbyView === "list" ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"}`}
                        aria-label={t("Visa lista över närliggande hållplatser")}
                        aria-pressed={nearbyView === "list"}
                      >
                        <List className="w-4 h-4" />
                      </button>
                    </div>
                  )}
                  <Button onClick={handleFetchNearby} disabled={isLoadingNearby}
                    className="h-auto min-h-11 whitespace-normal font-semibold" data-testid="nearby-button">
                    {isLoadingNearby ? <><RefreshCw className="w-4 h-4 mr-2 animate-spin" />{t("Söker...")}</> : <><LocateFixed className="w-4 h-4 mr-2" />{t("Hitta nära mig")}</>}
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
                  {t('Tryck på "Hitta nära mig" för att visa hållplatser inom 1 km.')}
                </p>
              )}

              {/* Map View */}
              {nearbyStops.length > 0 && nearbyView === "map" && userLocation && (
                <div className="rounded-lg overflow-hidden border border-border mb-4" style={{ height: "400px" }} data-testid="nearby-map">
                  <MapBox label={t("Karta över hållplatser i närheten")}>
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
                          <ModeIcons modes={stop.modes} />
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
                  {t("Aktiva bevakningar")}
                </h3>
                <div className="space-y-2">
                  {alerts.map((alert) => (
                    <div key={alert.key} className="flex flex-wrap items-center justify-between gap-2 p-3 bg-secondary border border-border rounded">
                      <div className="flex min-w-0 flex-wrap items-center gap-3">
                        <LineBadge line={alert.line} mode={alert.mode} />
                        <div>
                          <p lang="sv" className="text-foreground text-sm">{alert.destination}</p>
                          <p className="text-muted-foreground text-xs">{alert.stopName} · {new Date(alert.scheduled).toLocaleTimeString("sv-SE", { hour: "2-digit", minute: "2-digit" })}</p>
                        </div>
                      </div>
                      <button onClick={() => removeAlert(alert.key)}
                        aria-label={t("Ta bort bevakning för linje {0} mot {1}", alert.line, alert.destination)}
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

      <footer className="max-w-screen-xl mx-auto px-[min(1rem,4vw)] pb-8 text-sm text-muted-foreground">
        <details>
          <summary className="cursor-pointer py-2">{t("Om appen")}</summary>
          <div className="mt-2 space-y-2 max-w-prose">
            <p>{t("SL Sök visar avgångar, planerar resor och hittar hållplatser nära dig i Stockholms kollektivtrafik, med fordonens positioner live på kartan.")}</p>
            <p>{t("Trafikdata kommer från Trafiklabs öppna API:er (öppen data från SL). Kartor © OpenStreetMaps bidragsgivare.")}</p>
            <p>{t("Det här är ett fristående hobbyprojekt och har ingen koppling till SL eller Region Stockholm. Tiderna kan avvika; kontrollera med SL vid behov.")}</p>
            <p>{t("Favoriter och sparade resor sparas bara i din webbläsare.")}</p>
          </div>
        </details>
      </footer>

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
