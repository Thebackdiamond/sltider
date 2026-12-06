import { Fragment } from "react";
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

// Keyless CARTO dark tiles: dark and quiet, so routes and stops stand out
const BaseTiles = () => (
  <TileLayer
    attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &copy; <a href="https://carto.com/attributions">CARTO</a>'
    url="https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png"
    subdomains="abcd"
    maxZoom={19}
  />
);

const MODE_CLASS = { METRO: "metro", BUS: "bus", TRAIN: "train", TRAM: "tram", SHIP: "ship" };
// Unknown modes (walking, transfers) are drawn dashed and grey
const legClass = (mode) => `route-leg route-${MODE_CLASS[mode] || "walk"}`;

export const TripMap = ({ legs }) => {
  const drawn = legs.filter((l) => l.origin_lat && l.origin_lon && l.dest_lat && l.dest_lon);
  const points = drawn.flatMap((l) => [[l.origin_lat, l.origin_lon], [l.dest_lat, l.dest_lon]]);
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
            positions={[[leg.origin_lat, leg.origin_lon], [leg.dest_lat, leg.dest_lon]]}
            className={legClass(leg.transport_mode)}
            weight={5}
          />
          {/* a leg starts where the last one ended: one dot per change */}
          {i > 0 && (
            <CircleMarker center={[leg.origin_lat, leg.origin_lon]} radius={5} className="stop-dot">
              <Tooltip direction="top">{leg.origin}</Tooltip>
            </CircleMarker>
          )}
        </Fragment>
      ))}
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
                Visa avgångar
              </button>
            </div>
          </Popup>
        </CircleMarker>
      ))}
    </MapContainer>
  );
};
