import { useEffect, useMemo, useState } from "react";
import L from "leaflet";

import {
  GeoJSON,
  ImageOverlay,
  MapContainer,
  useMap,
} from "react-leaflet";

import CoordinatePicker from "../components/CoordinatePicker";
import { supabase } from "../lib/supabaseClient";

import "leaflet/dist/leaflet.css";

const DEFAULT_MAP_WIDTH = 1600;
const DEFAULT_MAP_HEIGHT = 1000;

function MapUpdater({ bounds }) {
  const map = useMap();

  useEffect(() => {
    map.setMaxBounds(bounds);
    map.fitBounds(bounds);
  }, [map, bounds]);

  return null;
}

function Maps() {
  const [building, setBuilding] = useState(null);
  const [floors, setFloors] = useState([]);
  const [rooms, setRooms] = useState([]);
  const [selectedFloor, setSelectedFloor] = useState(null);

  const [loadingBuilding, setLoadingBuilding] =
    useState(true);

  const [loadingRooms, setLoadingRooms] =
    useState(false);

  const [error, setError] = useState(null);

  /*
   * 1. Load Drosdick Hall and its floors.
   */
  useEffect(() => {
    async function loadBuilding() {
      setLoadingBuilding(true);
      setError(null);

      const { data, error: buildingError } =
        await supabase
          .from("buildings")
          .select(`
            id,
            name,
            description,
            floors (
              id,
              building_id,
              level,
              name,
              image_url,
              map_width,
              map_height
            )
          `)
          .eq("id", 1)
          .single();

      console.log("Building response:", {
        data,
        buildingError,
      });

      if (buildingError) {
        console.error(
          "Building loading error:",
          buildingError
        );

        setError(buildingError.message);
        setLoadingBuilding(false);
        return;
      }

      const sortedFloors = [
        ...(data.floors ?? []),
      ].sort((a, b) => a.level - b.level);

      setBuilding(data);
      setFloors(sortedFloors);

      /*
       * Start on the first floor when available.
       */
      const startingFloor =
        sortedFloors.find(
          (floor) => floor.name === "First Floor"
        ) ??
        sortedFloors.find(
          (floor) => floor.level === 1
        ) ??
        sortedFloors[0];

      setSelectedFloor(
        startingFloor?.level ?? null
      );

      setLoadingBuilding(false);
    }

    loadBuilding();
  }, []);

  /*
   * 2. Determine the selected floor record.
   *
   * This must appear before the room-loading effect.
   */
  const currentFloor = useMemo(() => {
    return (
      floors.find(
        (floor) => floor.level === selectedFloor
      ) ?? null
    );
  }, [floors, selectedFloor]);

  /*
   * 3. Load rooms for the selected floor.
   */
  useEffect(() => {
    const floorId = currentFloor?.id;

    if (!floorId) {
      setRooms([]);
      return;
    }

    let cancelled = false;

    async function loadRooms() {
      setLoadingRooms(true);
      setError(null);

      console.log(
        "Loading rooms for floor:",
        currentFloor
      );

      const { data, error: roomError } =
        await supabase
          .from("rooms")
          .select(`
            id,
            floor_id,
            name,
            room_number,
            description,
            category,
            coordinates:polygon
          `)
          .eq("floor_id", floorId)
          .order("name", { ascending: true });

      console.log("Raw room query result:", {
        floorId,
        roomCount: data?.length,
        data,
        roomError,
      });

      if (cancelled) {
        return;
      }

      if (roomError) {
        console.error(
          "Room loading error:",
          roomError
        );

        setError(roomError.message);
        setRooms([]);
      } else {
        setRooms(data ?? []);
      }

      setLoadingRooms(false);
    }

    loadRooms();

    return () => {
      cancelled = true;
    };
  }, [currentFloor?.id]);

  /*
   * 4. Set the dimensions for the current floor.
   */
  const mapWidth =
    currentFloor?.map_width ?? DEFAULT_MAP_WIDTH;

  const mapHeight =
    currentFloor?.map_height ?? DEFAULT_MAP_HEIGHT;

  const mapBounds = useMemo(
    () => [
      [0, 0],
      [mapHeight, mapWidth],
    ],
    [mapHeight, mapWidth]
  );

  /*
   * 5. Convert the Supabase room rows into GeoJSON.
   */
  const visibleRooms = useMemo(() => {
    console.log(
      "Rooms before GeoJSON conversion:",
      rooms
    );

    const features = rooms
      .map((room) => {
        if (!Array.isArray(room.coordinates)) {
          console.warn(
            `Room ${room.id} has invalid coordinates`,
            room.coordinates
          );

          return null;
        }

        if (room.coordinates.length < 3) {
          console.warn(
            `Room ${room.id} has too few points`,
            room.coordinates
          );

          return null;
        }

        /*
         * Convert image Y coordinates into Leaflet Y
         * coordinates.
         */
        const points = room.coordinates.map(
          ([x, imageY]) => [
            Number(x),
            mapHeight - Number(imageY),
          ]
        );

        /*
         * Reject coordinates that could not be converted
         * into numbers.
         */
        const hasInvalidPoint = points.some(
          ([x, y]) =>
            !Number.isFinite(x) ||
            !Number.isFinite(y)
        );

        if (hasInvalidPoint) {
          console.warn(
            `Room ${room.id} has non-numeric coordinates`,
            room.coordinates
          );

          return null;
        }

        /*
         * Close the polygon if necessary.
         */
        const firstPoint = points[0];
        const lastPoint =
          points[points.length - 1];

        if (
          firstPoint[0] !== lastPoint[0] ||
          firstPoint[1] !== lastPoint[1]
        ) {
          points.push([...firstPoint]);
        }

        return {
          type: "Feature",

          geometry: {
            type: "Polygon",
            coordinates: [points],
          },

          properties: {
            id: String(room.id),
            name: room.name,
            room_number: room.room_number,
            description: room.description,
            category: room.category,
            type: room.category,
            level: selectedFloor,
          },
        };
      })
      .filter(Boolean);

    console.log(
      "GeoJSON room features:",
      features
    );

    return {
      type: "FeatureCollection",
      features,
    };
  }, [rooms, mapHeight, selectedFloor]);

  /*
   * 6. Bind a popup to every room polygon.
   */
  function addRoomPopup(feature, layer) {
    const room = feature.properties ?? {};

    const popupContent =
      document.createElement("div");

    popupContent.className = "room-popup";

    const title =
      document.createElement("strong");

    title.textContent =
      room.name ?? "Unnamed room";

    popupContent.appendChild(title);

    const floor =
      document.createElement("div");

    floor.textContent =
      `Floor: ${room.level ?? "Unknown"}`;

    popupContent.appendChild(floor);

    const roomNumber = document.createElement("div");

    roomNumber.textContent = `Room Number: ${room.room_number ?? "Unknown"}`;
    
    popupContent.appendChild(roomNumber);

    const category =
      document.createElement("div");

    category.textContent =
      `Category: ${
        room.category ?? "Uncategorized"
      }`;

    popupContent.appendChild(category);

    if (room.description) {
      const description =
        document.createElement("p");

      description.textContent =
        room.description;

      description.style.marginBottom = "0";

      popupContent.appendChild(description);
    }

    layer.bindPopup(popupContent, {
      maxWidth: 300,
      closeButton: true,
    });
  }

  function handleCoordinateChange(coordinate) {
    console.log(
      `Map point: [${coordinate.x}, ${coordinate.y}]`
    );
  }

  /*
   * 7. Style rooms by category.
   */
  function getRoomStyle(feature) {
    const category =
      feature?.properties?.category
        ?.trim()
        .toLowerCase() ?? "";

    let fillColor = "#3b82f6";

    if (category === "stairs") {
      fillColor = "#f59e0b";
    } else if (category === "restroom") {
      fillColor = "#8b5cf6";
    } else if (category === "laboratory") {
      fillColor = "#22c55e";
    } else if (category === "classroom") {
      fillColor = "#ef4444";
    } else if (category === "study space") {
      fillColor = "#06b6d4";
    } else if (category === "meeting room") {
      fillColor = "#ec4899";
    }

    return {
      color: "#172554",
      weight: 2,
      fillColor,
      fillOpacity: 0.3,
      interactive: true,
    };
  }

  /*
   * All hooks are above these conditional returns.
   */
  if (loadingBuilding) {
    return (
      <p>Loading Drosdick Hall map...</p>
    );
  }

  if (error && !building) {
    return (
      <p>Could not load map: {error}</p>
    );
  }

  if (!currentFloor) {
    return <p>No floor plans were found.</p>;
  }

  return (
    <main className="maps-page">
      <header className="maps-header">
        <div>
          <h1>
            {building?.name ?? "Building"} Map
          </h1>

          <p>
            {building?.description ??
              "Select a floor, then choose a room."}
          </p>
        </div>

        <div
          className="floor-selector"
          aria-label="Choose a floor"
        >
          {floors.map((floor) => (
            <button
              key={floor.id}
              type="button"
              className={
                selectedFloor === floor.level
                  ? "active-floor"
                  : ""
              }
              onClick={() =>
                setSelectedFloor(floor.level)
              }
            >
              {floor.name}
            </button>
          ))}
        </div>
      </header>

      {error && (
        <p className="map-error">
          Could not load rooms: {error}
        </p>
      )}

      {loadingRooms && (
        <p>Loading rooms...</p>
      )}

      <MapContainer
        crs={L.CRS.Simple}
        bounds={mapBounds}
        minZoom={-2}
        maxZoom={4}
        maxBounds={mapBounds}
        maxBoundsViscosity={1}
        className="indoor-map"
      >
        <MapUpdater bounds={mapBounds} />

        <ImageOverlay
          key={`image-${currentFloor.id}`}
          url={currentFloor.image_url}
          bounds={mapBounds}
        />

        <CoordinatePicker
          imageHeight={mapHeight}
          onCoordinateChange={
            handleCoordinateChange
          }
        />

        <GeoJSON
          key={`rooms-${currentFloor.id}-${rooms
            .map((room) => room.id)
            .join("-")}`}
          data={visibleRooms}
          style={getRoomStyle}
          onEachFeature={addRoomPopup}
          interactive={true}
        />
      </MapContainer>
    </main>
  );
}

export default Maps;