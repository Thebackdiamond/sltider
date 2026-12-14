import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { t } from "@/lib/i18n";
import { smooth } from "@/lib/smooth";
import { course, drift } from "@/lib/drift";
import { MapContainer, TileLayer, Polyline, CircleMarker, Marker, Popup, Tooltip, Circle, useMap } from "react-leaflet";
import L from "leaflet";

const STOCKHOLM = [59.3293, 18.0686];
const FIT = { padding: [32, 32], maxZoom: 16 };

const userIcon = new L.DivIcon({
  html: '<div class="location-dot"></div>',
  iconSize: [16, 16],
  iconAnchor: [8, 8],
  className: "",
});

// Standard keyless OpenStreetMap tiles
const BaseTiles = () => (
  <TileLayer
    attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
    url="https://tile.openstreetmap.org/{z}/{x}/{y}.png"
    maxZoom={19}
  />
);

const MODE_CLASS = { METRO: "metro", BUS: "bus", TRAIN: "train", TRAM: "tram", SHIP: "ship" };
// Unknown modes (walking, transfers) are drawn dashed and grey
// `tone`: the line's own colour (red metro, blue bus, light rail lines) when the caller knows it
const legClass = (mode, tone) => `route-leg route-${MODE_CLASS[mode] ? tone || MODE_CLASS[mode] : "walk"}`;

// The way the line runs where the vehicle is drawn (`at`); without a line there, the way to the next stop ahead (more than
// 60 m off), else the feed's bearing (from its last positions, so it can point off the line)
const heading = (v, at = [v.lat, v.lon]) => {
  const dir = course(v.ahead, at) ?? course(v.course, at);
  if (dir !== null) return dir;
  const kx = Math.cos((v.lat * Math.PI) / 180);
  // `passed` lags a minute, so a stop timed before the report is behind too
  for (const p of (v.route || []).filter((q) => !q.passed && !(q.time && q.time <= v.timestamp))) {
    const dx = (p.lon - v.lon) * kx;
    const dy = p.lat - v.lat;
    if (Math.hypot(dx, dy) * 111320 > 60) return (Math.atan2(dx, dy) * 180) / Math.PI;
  }
  return v.bearing || 0;
};

// A live vehicle: a pin in the colour of the line, its number inside and an arrow orbiting it towards its heading
const vehicleIcon = (v, dir, selected, small) => new L.DivIcon({
  html: `<div class="vpin vpin-${v.tone}${selected ? " vpin-on" : ""}${small ? " vpin-small" : ""}"><i class="vpin-dir" style="transform:rotate(${dir}deg)"><svg viewBox="-2 -2 20 11"><path d="M0 7 L8 0 L16 7"/></svg></i>${String(v.line).replace(/[^\w]/g, "")}</div>`,
  iconSize: [34, 34],
  iconAnchor: [17, 17],
  className: "",
});

const STILL = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

// Between reports the vehicle moves on at its reported speed (lib/drift); a new report is glided to over a second
// (jumped to when the user prefers less motion), so a correction does not teleport it.
// `fast`: moved 5 times a second; otherwise once a second outside a glide (a whole line's buses would re-render 150 times a second)
const useDriftedPosition = (vehicle, fast) => {
  const shown = useRef(null);
  const [pos, setPos] = useState([vehicle.lat, vehicle.lon]);
  useEffect(() => {
    const from = shown.current;
    const start = Date.now();
    const dir = vehicle.bearing || heading(vehicle); // for moving on where there is no path
    const tick = () => {
      const g = drift(vehicle, Date.now() / 1000 + (vehicle.skew || 0), vehicle.ahead, dir); // by the server clock
      const k = !from || STILL ? 1 : Math.min((Date.now() - start) / 1000, 1);
      shown.current = [from ? from[0] + (g[0] - from[0]) * k : g[0], from ? from[1] + (g[1] - from[1]) * k : g[1]];
      setPos(shown.current);
      const gliding = from && Date.now() - start < 1000;
      id = setTimeout(tick, STILL || !(fast || gliding) ? 1000 : 200);
    };
    let id;
    tick();
    return () => clearTimeout(id);
  }, [vehicle.lat, vehicle.lon, vehicle.timestamp, vehicle.ahead, vehicle.skew, vehicle.route, fast]);
  return pos;
};

const Vehicle = ({ vehicle, selected, small, onSelect, fast = true }) => {
  const pos = useDriftedPosition(vehicle, fast);
  // the same icon object while nothing on it changes: a new one would rebuild the marker five times a second
  const dir = Math.round(heading(vehicle, pos) / 5) * 5;
  const icon = useMemo(() => vehicleIcon(vehicle, dir, selected, small), [dir, vehicle.line, vehicle.tone, selected, small]);
  return (
  <Marker
    position={pos}
    icon={icon}
    zIndexOffset={selected ? 1500 : 1000}
    title={`${vehicle.line}`}
    eventHandlers={onSelect ? { click: onSelect } : undefined}
  >
    {vehicle.label && <Tooltip permanent direction="right" offset={[18, 0]} className="map-label">{vehicle.label}</Tooltip>}
  </Marker>
  );
};

// Live vehicles turn up after the map has opened, often outside the trip (still on their way to it): each time one
// more appears, the view widens to the trip and every vehicle, so none is off-screen
const FitVehicles = ({ points, vehicles }) => {
  const map = useMap();
  const seen = useRef(0);
  useEffect(() => {
    if (vehicles.length > seen.current && points.length) map.fitBounds([...points, ...vehicles], FIT);
    seen.current = vehicles.length;
  }, [vehicles.length]); // not on every move: the user may have panned away since
  return null;
};

export const TripMap = ({ legs, vehicles = [] }) => {
  const drawn = legs.filter((l) => l.origin_lat && l.origin_lon && l.dest_lat && l.dest_lon);
  const shape = (l) => l.path || [[l.origin_lat, l.origin_lon], [l.dest_lat, l.dest_lon]];
  const points = drawn.flatMap(shape);
  const first = drawn[0];
  const last = drawn[drawn.length - 1];
  return (
    <MapContainer
      style={{ height: "100%", width: "100%" }}
      {...(points.length ? { bounds: points, boundsOptions: FIT } : { center: STOCKHOLM, zoom: 12 })}
      scrollWheelZoom={false} dragging={TOUCH_DRAG}
    >
      <BaseTiles />
      {drawn.map((leg, i) => (
        <Fragment key={i}>
          {/* the rest of the line, faded */}
          {leg.line_path && <Polyline positions={leg.line_path} className={`${legClass(leg.transport_mode, leg.tone)} route-past`} weight={5} />}
          {(leg.line_stops || []).map(([lat, lon, name], k) => (
            <CircleMarker key={`o${k}`} center={[lat, lon]} radius={3} className="stop-dot stop-dot-mini stop-dot-past">
              <Tooltip direction="top">{name}</Tooltip>
            </CircleMarker>
          ))}
          <Polyline
            positions={shape(leg)}
            className={legClass(leg.transport_mode, leg.tone)}
            weight={5}
          />
          {/* every stop the vehicle passes, name on hover */}
          {(leg.stops || []).slice(1, -1).map((st, k) => (
            <CircleMarker key={k} center={[st.lat, st.lon]} radius={3} className="stop-dot stop-dot-mini">
              <Tooltip direction="top">{st.name}</Tooltip>
            </CircleMarker>
          ))}
          {/* a leg starts where the last one ended: one dot per change */}
          {i > 0 && (
            <CircleMarker center={[leg.origin_lat, leg.origin_lon]} radius={5} className="stop-dot">
              <Tooltip direction="top">{leg.origin}</Tooltip>
            </CircleMarker>
          )}
        </Fragment>
      ))}
      {legs.map((leg, i) => vehicles[i] && leg.path && <Vehicle key={`v${i}`} vehicle={{ ...vehicles[i], line: leg.line, tone: leg.tone, course: leg.path }} />)}
      <FitVehicles points={points} vehicles={legs.flatMap((leg, i) => (vehicles[i] && leg.path ? [[vehicles[i].lat, vehicles[i].lon]] : []))} />
      {first && (
        <CircleMarker center={[first.origin_lat, first.origin_lon]} radius={9} className="stop-dot stop-dot-start">
          <Tooltip permanent direction="top">{first.origin}</Tooltip>
        </CircleMarker>
      )}
      {last && (
        <CircleMarker center={[last.dest_lat, last.dest_lon]} radius={9} className="stop-dot stop-dot-end">
          <Tooltip permanent direction="top">{last.destination}</Tooltip>
        </CircleMarker>
      )}
    </MapContainer>
  );
};

const RADIUS = 1000; // matches the backend /nearby default

// phones: one finger scrolls the page; pinching still zooms and pans the map
const TOUCH_DRAG = !L.Browser.mobile;

export const NearbyMap = ({ userLocation, stops, onSelectStop }) => {
  const here = [userLocation.lat, userLocation.lon];
  return (
    <MapContainer
      key={`${userLocation.lat}-${userLocation.lon}`} // new location, new map
      bounds={L.circle(here, { radius: RADIUS }).getBounds()}
      boundsOptions={FIT}
      style={{ height: "100%", width: "100%" }}
      scrollWheelZoom={false} dragging={TOUCH_DRAG}
    >
      <BaseTiles />
      <Circle center={here} radius={RADIUS} className="location-ring" fillOpacity={0.05} weight={1} />
      <Marker position={here} icon={userIcon} title="Din position" />
      {stops.map((stop) => (
        <CircleMarker key={stop.id} center={[stop.lat, stop.lon]} radius={8} className="stop-dot">
          <Tooltip direction="top">{stop.name} · {stop.distance} m</Tooltip>
          <Popup>
            <div className="min-w-[140px]">
              <div className="font-semibold">{stop.name}</div>
              {stop.locality && <div className="text-xs text-muted-foreground">{stop.locality}</div>}
              <div className="text-xs text-muted-foreground mt-1">{stop.distance} m bort</div>
              <button
                onClick={() => onSelectStop(stop)}
                className="mt-2 w-full min-h-11 rounded bg-primary text-primary-foreground text-xs font-medium px-3"
                data-testid="map-popup-departures-btn"
              >
                {t("Visa avgångar")}
              </button>
            </div>
          </Popup>
        </CircleMarker>
      ))}
    </MapContainer>
  );
};

// One stop on the map: tells apart stops that share a name
export const StopMap = ({ stop }) => (
  <MapContainer center={[stop.lat, stop.lon]} zoom={16} style={{ height: "100%", width: "100%" }} scrollWheelZoom={false} dragging={TOUCH_DRAG}>
    <BaseTiles />
    <CircleMarker center={[stop.lat, stop.lon]} radius={9} className="stop-dot stop-dot-end">
      <Tooltip permanent direction="top">{stop.name}</Tooltip>
    </CircleMarker>
  </MapContainer>
);

// A whole line's stations: a dot each, a larger ring at both ends
const LineStops = ({ stops }) => stops.map((p, k) => {
  const end = k === 0 || k === stops.length - 1;
  return (
    <CircleMarker key={k} center={[p.lat, p.lon]} radius={end ? 6 : 3} className={`stop-dot ${end ? "stop-dot-start" : "stop-dot-mini"}`}>
      <Tooltip direction="top" className="map-label">{p.name}</Tooltip>
    </CircleMarker>
  );
});

// A rail line's whole track and stations
export const LineMap = ({ path, stops, mode, tone }) => (
  <MapContainer bounds={path} boundsOptions={FIT} style={{ height: "100%", width: "100%" }} scrollWheelZoom={false} dragging={TOUCH_DRAG}>
    <BaseTiles />
    <Polyline positions={path} className={legClass(mode, tone)} weight={5} />
    <LineStops stops={stops || []} />
  </MapContainer>
);

// The vehicles of a line and direction (each labelled with its time to the station) and the board's own stop. The whole
// line is drawn, faded where the vehicle has already been. Rail follows the real track and buses their road (`path`,
// `aheadPath`); without one the line is a smooth curve through every stop. Click a vehicle to see its own line. `route`, `path`, `aheadPath` and
// `tone` are the clicked departure's, for when it has no vehicle on the map.
// `picked`: the id of the clicked departure's vehicle, highlighted until another is tapped (the others are drawn smaller)
// `fitAll`: open on every vehicle (a whole line) instead of the picked one and the stop; `lineStops`: the line's stations, shown until a vehicle is picked
export const VehicleMap = ({ vehicles, picked, route: ownRoute, path: ownPath, aheadPath: ownAhead, tone: ownTone, stop, fitAll, lineStops }) => {
  // the selection follows the departure (`id`), not the list position: the list shrinks as trains leave
  const [selId, setSelId] = useState(null);
  const first = vehicles.find((v) => v.id === picked);
  const cur = vehicles.find((v) => v.id === selId) || first; // a whole line: the feed order changes, so only a tap picks one
  const route = cur ? cur.route : ownRoute;
  const tone = cur ? cur.tone : ownTone;
  const xy = (ps) => ps.map((p) => [p.lat, p.lon]);
  const whole = (cur ? cur.path : ownPath) || (route ? smooth(xy(route)) : []);
  const ahead = (cur ? cur.ahead : ownAhead) || smooth([...(cur ? [[cur.lat, cur.lon]] : []), ...xy((route || []).filter((p) => !p.passed))]);
  const mine = stop?.lat && stop?.lon && [stop.lat, stop.lon];
  // first view: the clicked vehicle and the stop, as close as they fit but no closer than zoom 13.5 (about 2.5 km across on a phone); without a vehicle, the stop and two stops on
  // each side of it (the route stop nearest to the stop, if one is within about 150 m)
  const gap = (p) => Math.hypot(p.lat - stop.lat, (p.lon - stop.lon) * 0.5); // degrees; a degree of longitude is about half as long at 59°N
  const at = mine && !first ? (route || []).reduce((best, p, i) => (gap(p) < 0.0015 && (best < 0 || gap(p) < gap(route[best])) ? i : best), -1) : -1;
  const near = at < 0 ? [] : xy(route.slice(Math.max(0, at - 2), at + 3));
  const points = fitAll ? vehicles.map((v) => [v.lat, v.lon]) : [first && [first.lat, first.lon], mine, ...near].filter(Boolean);
  if (!points.length) points.push(...xy((route || []).slice(0, 4))); // nothing to centre on: the first stops of the line
  return (
    <MapContainer bounds={points} boundsOptions={{ padding: [48, 48], maxZoom: 13.5 }} zoomSnap={0.25} style={{ height: "100%", width: "100%" }} scrollWheelZoom dragging={TOUCH_DRAG}>
      <BaseTiles />
      {fitAll && !cur
        // nothing picked: the whole line (rail track, else each road shape once, else a curve through each vehicle's stops)
        ? (ownPath ? [ownPath] : [...new Set(vehicles.map((v) => v.path || smooth(xy(v.route || []))))])
            .filter((l) => l.length > 1).map((l, k) => <Polyline key={k} positions={l} className={`route-leg route-${tone}`} weight={5} />)
        : <>
            {whole.length > 1 && <Polyline positions={whole} className={`route-leg route-past route-${tone}`} weight={6} />}
            {ahead.length > 1 && <Polyline positions={ahead} className={`route-leg route-${tone}`} weight={6} />}
          </>}
      {!route && lineStops && <LineStops stops={lineStops} />}
      {(route || []).map((p, k) => (
        <CircleMarker key={k} center={[p.lat, p.lon]} radius={2.5} className={`stop-dot stop-dot-mini${p.passed ? " stop-dot-past" : ""}`}>
          <Tooltip direction="top" className="map-label">{p.name}</Tooltip>
        </CircleMarker>
      ))}
      {mine && (
        <CircleMarker center={mine} radius={8} className="stop-dot stop-dot-end">
          <Tooltip permanent direction="auto" className="map-label">{stop.name}</Tooltip>
        </CircleMarker>
      )}
      {vehicles.map((v) => <Vehicle key={v.id} vehicle={v} selected={v === cur} small={!!cur && v !== cur} fast={v === cur || vehicles.length <= 3} onSelect={() => setSelId(selId === v.id ? null : v.id)} />)}
    </MapContainer>
  );
};
