import { Fragment } from "react";
import { MapContainer, TileLayer, Polyline, Marker, Popup, Circle } from "react-leaflet";
import L from "leaflet";
import markerIcon from "leaflet/dist/images/marker-icon.png";
import markerIcon2x from "leaflet/dist/images/marker-icon-2x.png";
import markerShadow from "leaflet/dist/images/marker-shadow.png";

// Bundled marker images: a bundler breaks Leaflet's own icon lookup
const stopIcon = new L.Icon({
  iconUrl: markerIcon,
  iconRetinaUrl: markerIcon2x,
  shadowUrl: markerShadow,
  iconSize: [25, 41],
  iconAnchor: [12, 41],
  popupAnchor: [1, -34],
});
L.Marker.prototype.options.icon = stopIcon;

const userIcon = new L.DivIcon({
  html: '<div class="location-dot"></div>',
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

export const TripMap = ({ legs }) => {
  const coords = legs.filter((leg) => leg.origin_lat && leg.origin_lon).map((leg) => [leg.origin_lat, leg.origin_lon]);
  const center = coords.length === 0
    ? [59.3293, 18.0686]
    : [coords.reduce((sum, c) => sum + c[0], 0) / coords.length, coords.reduce((sum, c) => sum + c[1], 0) / coords.length];
  return (
    <MapContainer style={{ height: "100%", width: "100%" }} center={center} zoom={12} scrollWheelZoom={false}>
      <BaseTiles />
      {legs.map((leg, li) => {
        if (!(leg.origin_lat && leg.origin_lon && leg.dest_lat && leg.dest_lon)) return null;
        return (
          <Fragment key={li}>
            <Polyline
              positions={[[leg.origin_lat, leg.origin_lon], [leg.dest_lat, leg.dest_lon]]}
              className={leg.transport_mode === "WALK" ? "route-leg route-leg-walk" : "route-leg"}
              weight={3}
              opacity={0.8}
            />
            {/* a leg starts where the last one ended: one pin per stop */}
            {li === 0 && (
              <Marker position={[leg.origin_lat, leg.origin_lon]} title={leg.origin} alt={leg.origin}>
                <Popup>{leg.origin}</Popup>
              </Marker>
            )}
            <Marker position={[leg.dest_lat, leg.dest_lon]} title={leg.destination} alt={leg.destination}>
              <Popup>{leg.destination}</Popup>
            </Marker>
          </Fragment>
        );
      })}
    </MapContainer>
  );
};

export const NearbyMap = ({ userLocation, stops, onSelectStop }) => (
  <MapContainer
    key={`${userLocation.lat}-${userLocation.lon}`} // new location, new map
    center={[userLocation.lat, userLocation.lon]}
    zoom={15}
    style={{ height: "100%", width: "100%" }}
    zoomControl={true}
    scrollWheelZoom={false}
  >
    <BaseTiles />
    <Marker position={[userLocation.lat, userLocation.lon]} icon={userIcon} title="Din position">
      <Popup><span className="text-sm font-semibold">Din position</span></Popup>
    </Marker>
    {/* 1 km search radius */}
    <Circle center={[userLocation.lat, userLocation.lon]} radius={1000}
      className="location-ring" fillOpacity={0.05} weight={1} />
    {stops.map((stop) => (
      <Marker key={`stop-${stop.id}`} position={[stop.lat, stop.lon]} icon={stopIcon} title={stop.name} alt={stop.name}>
        <Popup>
          <div className="text-sm min-w-[140px]">
            <div className="font-bold">{stop.name}</div>
            {stop.locality && <div className="text-gray-600 text-xs">{stop.locality}</div>}
            <div className="text-gray-600 text-xs mt-1">{stop.distance} m bort</div>
            <button
              onClick={() => onSelectStop(stop)}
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
);
