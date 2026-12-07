import { Fragment, useState } from "react";
import { t } from "@/lib/i18n";
import { MapContainer, TileLayer, Polyline, CircleMarker, Marker, Popup, Tooltip, Circle } from "react-leaflet";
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
const legClass = (mode) => `route-leg route-${MODE_CLASS[mode] || "walk"}`;

// The feed's bearing, or else the way to the next stop ahead (more than 60 m off) when it leaves the bearing out
const heading = (v) => {
  if (v.bearing) return v.bearing;
  const kx = Math.cos((v.lat * Math.PI) / 180);
  for (const p of v.route || []) {
    const dx = (p.lon - v.lon) * kx;
    const dy = p.lat - v.lat;
    if (Math.hypot(dx, dy) * 111320 > 60) return (Math.atan2(dx, dy) * 180) / Math.PI;
  }
  return 0;
};

// A live vehicle. With a line (the departure map): a pin in the colour of the line, its number inside and an arrow
// orbiting it. Without one (the trip map): the plain yellow arrow.
const vehicleIcon = (v, selected) => {
  const { bearing, line, tone } = v;
  return line
    ? new L.DivIcon({
        html: `<div class="vpin vpin-${tone}${selected ? " vpin-on" : ""}"><i class="vpin-dir" style="transform:rotate(${heading(v)}deg)"></i>${String(line).replace(/[^\w]/g, "")}</div>`,
        iconSize: [34, 34],
        iconAnchor: [17, 17],
        className: "",
      })
    : new L.DivIcon({
        html: `<div class="vehicle-pin"><span style="transform:rotate(${bearing || 0}deg)">▲</span></div>`,
        iconSize: [30, 30],
        iconAnchor: [15, 15],
        className: "",
      });
};

const Vehicle = ({ vehicle, selected, onSelect }) => (
  <Marker
    position={[vehicle.lat, vehicle.lon]}
    icon={vehicleIcon(vehicle, selected)}
    zIndexOffset={selected ? 1500 : 1000}
    title={vehicle.line ? `${vehicle.line}` : "Fordon"}
    eventHandlers={onSelect ? { click: onSelect } : undefined}
  >
    {vehicle.label && (vehicle.line
      ? <Tooltip permanent direction="right" offset={[18, 0]} className="map-label">{vehicle.label}</Tooltip>
      : <Tooltip permanent direction="top" offset={[0, -14]}>{vehicle.label}</Tooltip>)}
  </Marker>
);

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
      scrollWheelZoom={false}
    >
      <BaseTiles />
      {drawn.map((leg, i) => (
        <Fragment key={i}>
          <Polyline
            positions={shape(leg)}
            className={legClass(leg.transport_mode)}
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
      {legs.map((leg, i) => vehicles[i] && leg.path && <Vehicle key={`v${i}`} vehicle={vehicles[i]} />)}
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

export const NearbyMap = ({ userLocation, stops, onSelectStop }) => {
  const here = [userLocation.lat, userLocation.lon];
  return (
    <MapContainer
      key={`${userLocation.lat}-${userLocation.lon}`} // new location, new map
      bounds={L.circle(here, { radius: RADIUS }).getBounds()}
      boundsOptions={FIT}
      style={{ height: "100%", width: "100%" }}
      scrollWheelZoom={false}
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
  <MapContainer center={[stop.lat, stop.lon]} zoom={16} style={{ height: "100%", width: "100%" }} scrollWheelZoom={false}>
    <BaseTiles />
    <CircleMarker center={[stop.lat, stop.lon]} radius={9} className="stop-dot stop-dot-end">
      <Tooltip permanent direction="top">{stop.name}</Tooltip>
    </CircleMarker>
  </MapContainer>
);

// Chaikin corner cutting: stop-to-stop straight lines become smooth curves
const smooth = (pts, rounds = 2) => {
  for (let r = 0; r < rounds && pts.length > 2; r++) {
    const out = [pts[0]];
    for (let i = 0; i < pts.length - 1; i++) {
      const [a, b] = [pts[i], pts[i + 1]];
      out.push([0.75 * a[0] + 0.25 * b[0], 0.75 * a[1] + 0.25 * b[1]], [0.25 * a[0] + 0.75 * b[0], 0.25 * a[1] + 0.75 * b[1]]);
    }
    out.push(pts[pts.length - 1]);
    pts = out;
  }
  return pts;
};

// The vehicles of a line and direction (each labelled with its time to the station) and the board's own stop. Rail follows
// the real track (`path`); without one the line goes straight (smoothed) from stop to stop. Click a vehicle to see its own
// route. `route`, `path` and `tone` are the clicked departure's, for when it has no vehicle on the map.
export const VehicleMap = ({ vehicles, route: ownRoute, path: ownPath, tone: ownTone, stop }) => {
  // the selection follows the departure (`id`), not the list position: the list shrinks as trains leave
  const [selId, setSelId] = useState(null);
  const cur = vehicles.find((v) => v.id === selId) || vehicles[0];
  const route = cur ? cur.route : ownRoute;
  const tone = cur ? cur.tone : ownTone;
  const line = (cur ? cur.path : ownPath) || (route ? smooth(route.map((p) => [p.lat, p.lon])) : []);
  const mine = stop?.lat && stop?.lon && [stop.lat, stop.lon];
  // fit the clicked departure's vehicle and the stop; the whole route would zoom out to the end of the line
  const first = vehicles[0] && [vehicles[0].lat, vehicles[0].lon];
  const points = [first, mine, ...(first ? [] : (route || []).slice(0, 4).map((p) => [p.lat, p.lon]))].filter(Boolean);
  return (
    <MapContainer bounds={points} boundsOptions={{ ...FIT, maxZoom: 15 }} style={{ height: "100%", width: "100%" }} scrollWheelZoom={false}>
      <BaseTiles />
      {line.length > 1 && <Polyline positions={line} className={`route-leg route-${tone}`} weight={6} />}
      {(route || []).map((p, k) => (
        <CircleMarker key={k} center={[p.lat, p.lon]} radius={2.5} className="stop-dot stop-dot-mini">
          <Tooltip direction="top" className="map-label">{p.name}</Tooltip>
        </CircleMarker>
      ))}
      {mine && (
        <CircleMarker center={mine} radius={8} className="stop-dot stop-dot-end">
          <Tooltip permanent direction="bottom" offset={[0, 8]} className="map-label">{stop.name}</Tooltip>
        </CircleMarker>
      )}
      {vehicles.map((v) => <Vehicle key={v.id} vehicle={v} selected={v === cur} onSelect={() => setSelId(v.id)} />)}
    </MapContainer>
  );
};
