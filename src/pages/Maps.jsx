import { useEffect, useMemo, useState } from "react";
import L from "leaflet";
import Navbar from "../components/NavBar";
import { useSearchParams } from "react-router-dom";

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
const FLOOR_DISPLAY_ORDER = [4, 0, 1, 2, 3];

const CATEGORY_COLORS = {
  stairs: "#f59e0b",
  elevators: "#64748b",
  restrooms: "#8b5cf6",
  laboratory: "#22c55e",
  classroom: "#ef4444",
  "graduate space": "#06b6d4",
  "meeting room": "#ec4899",
  "administrative offices": "#f97316",
  "study space": "#14b8a6",
};

function getCategoryColor(category) {
  const normalizedCategory = String(category ?? "")
    .trim()
    .toLowerCase();

  return CATEGORY_COLORS[normalizedCategory] ?? "#3b82f6";
}

function MapUpdater({ bounds }) {
  const map = useMap();

  useEffect(() => {
    map.setMaxBounds(bounds);
    map.fitBounds(bounds);
  }, [map, bounds]);

  return null;
}

function Maps() {
  // State variables for building, floors, rooms, and selected floor
  const [building, setBuilding] = useState(null);
  const [floors, setFloors] = useState([]);
  const orderedFloors = useMemo(
    () =>
      [...floors].sort((first, second) => {
        const firstOrder = FLOOR_DISPLAY_ORDER.indexOf(first.level);
        const secondOrder = FLOOR_DISPLAY_ORDER.indexOf(second.level);

        return (
          (firstOrder === -1 ? FLOOR_DISPLAY_ORDER.length : firstOrder) -
          (secondOrder === -1 ? FLOOR_DISPLAY_ORDER.length : secondOrder)
        );
      }),
    [floors]
  );
  const [rooms, setRooms] = useState([]);
  const [selectedFloor, setSelectedFloor] = useState(null);
  const [searchText, setSearchText] = useState("");
  const [selectedCategories, setSelectedCategories] = useState([]);
  const [searchParams] = useSearchParams();
  const requestedRoomId = searchParams.get("room");

  const [loadingBuilding, setLoadingBuilding] =
    useState(true);

  const [loadingRooms, setLoadingRooms] =
    useState(false);

  const [error, setError] = useState(null);

  /*
   *  Load Drosdick Hall and its floors.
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
   * Determine the selected floor record.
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
  * Load the requested room's floor when the room ID is available.
  */
  useEffect(() => {
    if (!requestedRoomId || floors.length === 0) {
      return;
    }

    let cancelled = false;

    async function selectRequestedRoomFloor() {
      const { data, error: roomError } = await supabase
        .from("rooms")
        .select(`
        id,
        floor_id
      `)
        .eq("id", requestedRoomId)
        .maybeSingle();

      if (cancelled) {
        return;
      }

      if (roomError) {
        console.error(
          "Unable to find requested room:",
          roomError
        );
        return;
      }

      if (!data) {
        console.warn(
          `Room ${requestedRoomId} was not found`
        );
        return;
      }

      const targetFloor = floors.find(
        (floor) =>
          String(floor.id) === String(data.floor_id)
      );

      if (!targetFloor) {
        console.warn(
          `Floor ${data.floor_id} was not found`
        );
        return;
      }

      setSelectedFloor(targetFloor.level);
    }

    selectRequestedRoomFloor();

    return () => {
      cancelled = true;
    };
  }, [requestedRoomId, floors]);
  /*
  * find available categories from the rooms
  */
  const availableCategories = useMemo(() => {
    return [
      ...new Set(
        rooms.map((room) => room.category?.trim()).filter(Boolean)
      ),
    ].sort();
  }, [rooms]);

  /*
 * Select all categories when rooms for a floor load.
 */
  useEffect(() => {
    setSelectedCategories(availableCategories);
  }, [currentFloor?.id, availableCategories]);

  /*
   * Clear search only when the user changes floors.
   */
  useEffect(() => {
    setSearchText("");
  }, [currentFloor?.id]);

  /*
   * Load rooms for the selected floor.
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
   * Set the dimensions for the current floor.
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
  * filtered rooms based on search text and selected categories
  */
  const filteredRooms = useMemo(() => {
    const normalizedQuery = searchText
      .trim()
      .toLowerCase();

    return rooms.filter((room) => {
      const category = room.category?.trim();

      /*
       * Match the Directory page's searchable fields.
       */
      const searchableText = [
        room.name,
        room.room_number,
        room.category,
        room.description,
        selectedFloor,
        getFloorName(selectedFloor),
      ]
        .filter(
          (value) =>
            value !== null &&
            value !== undefined &&
            value !== ""
        )
        .join(" ")
        .toLowerCase();

      const searchMatches =
        !normalizedQuery ||
        searchableText.includes(normalizedQuery);

      /*
       * While searching, show matches even if every
       * category was previously deselected.
       */
      const categoryMatches =
        normalizedQuery !== "" ||
        selectedCategories.includes(category);

      return searchMatches && categoryMatches;
    });
  }, [
    rooms,
    searchText,
    selectedCategories,
    selectedFloor,
  ]);

  /*
   * Convert the Supabase room rows into GeoJSON.
   */
  const visibleRooms = useMemo(() => {
    console.log(
      "Rooms before GeoJSON conversion:",
      rooms
    );

    const features = filteredRooms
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
  }, [filteredRooms, mapHeight, selectedFloor]);

  /*
  * Function to convert the numeric floor id to display text
  */
  function getFloorName(level) {
    const floorNames = {
      4: "Basement Floor",
      0: "Ground Floor",
      1: "First Floor",
      2: "Second Floor",
      3: "Third Floor",
    };

    return floorNames[Number(level)] ?? `Floor ${level}`;
  }
  /*
   * Bind a popup to every room polygon.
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
      room.level !== null && room.level !== undefined
        ? getFloorName(room.level)
        : "Floor: Unknown";

    popupContent.appendChild(floor);

    const roomNumber = document.createElement("div");

    roomNumber.textContent = `Location ID: ${room.room_number ?? "Unknown"}`;

    popupContent.appendChild(roomNumber);

    const category =
      document.createElement("div");

    category.textContent =
      `Category: ${room.category ?? "Uncategorized"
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

    if (
      requestedRoomId &&
      String(room.id) === String(requestedRoomId)
    ) {
      function openRequestedRoom() {
        /*
         * Wait until Leaflet has completely added the
         * polygon to the map.
         */
        window.setTimeout(() => {
          const map = layer._map;

          if (map && typeof layer.getBounds === "function") {
            map.fitBounds(layer.getBounds(), {
              padding: [60, 60],
              maxZoom: 2,
            });
          }

          layer.openPopup();
        }, 100);

        layer.off("add", openRequestedRoom);
      }

      layer.on("add", openRequestedRoom);
    }
  }

  function handleCoordinateChange(coordinate) {
    console.log(
      `Map point: [${coordinate.x}, ${coordinate.y}]`
    );
  }

  /*
   * Style rooms by category.
   */
  function getRoomStyle(feature) {
    const category = feature.properties.category;

    return {
      color: "#172554",
      weight: 2,
      fillColor: getCategoryColor(category),
      fillOpacity: 0.3,
      interactive: true,
    };
  }

  /*
  * functions for search
  */
  function toggleCategory(category) {
    setSelectedCategories((currentCategories) => {
      if (currentCategories.includes(category)) {
        return currentCategories.filter(
          (currentCategory) => currentCategory !== category
        );
      }

      return [...currentCategories, category];
    });
  }

  function selectAllCategories() {
    setSelectedCategories(availableCategories);
  }

  function deselectAllCategories() {
    setSelectedCategories([]);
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
      <Navbar />
      <header className="maps-header">
        <div>
          <h1>
            {building?.name ?? "Building"} Map
          </h1>
          <br />

          <p>
            {building?.description ??
              "Select a floor, then choose a room."}
          </p>
        </div>

        <div
          className="floor-selector"
          aria-label="Choose a floor"
        >
          {orderedFloors.map((floor) => (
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

      <section className="map-controls">
        <div className="map-search">
          <label htmlFor="room-search">
            Search locations
          </label>

          <div className="search-input-wrapper">
            <span
              className="search-icon"
              aria-hidden="true"
            >
              ⌕
            </span>

            <input
              id="room-search"
              type="search"
              value={searchText}
              placeholder="Search by name, room, or category"
              onChange={(event) =>
                setSearchText(event.target.value)
              }
            />

            {searchText && (
              <button
                type="button"
                className="clear-search"
                onClick={() => setSearchText("")}
                aria-label="Clear search"
              >
                Clear
              </button>
            )}
          </div>
        </div>

        {searchText && filteredRooms.length === 0 && (
          <p className="map-search-message">
            No matching locations were found on{" "}
            {getFloorName(selectedFloor)}.
          </p>
        )}

        {searchText && filteredRooms.length > 0 && (
          <p className="map-search-message">
            {filteredRooms.length}{" "}
            {filteredRooms.length === 1
              ? "location"
              : "locations"}{" "}
            found on {getFloorName(selectedFloor)}.
          </p>
        )}

        <p className="filter-results">
          Showing {filteredRooms.length} of {rooms.length} locations
        </p>
      </section>

      {error && (
        <p className="map-error">
          Could not load rooms: {error}
        </p>
      )}

      {loadingRooms && (
        <p>Loading rooms...</p>
      )}

      <aside className="map-legend">
        <div className="legend-header">
          <h2>Room Types</h2>

          <span>
            {filteredRooms.length} of {rooms.length} selected
          </span>
        </div>

        <div className="legend-options">
          {availableCategories.map((category) => {
            const color = getCategoryColor(category);

            return (
              <label
                key={category}
                className="legend-option"
              >
                <input
                  type="checkbox"
                  checked={selectedCategories.includes(category)}
                  onChange={() => toggleCategory(category)}
                  style={{ accentColor: color }}
                />

                <span
                  className="legend-color"
                  style={{ backgroundColor: color }}
                  aria-hidden="true"
                />

                <span className="legend-label">
                  {category}
                </span>
              </label>
            );
          })}
        </div>

        <div className="legend-buttons">
          <button
            type="button"
            onClick={selectAllCategories}
          >
            Select all
          </button>

          <button
            type="button"
            onClick={deselectAllCategories}
          >
            Deselect all
          </button>
        </div>
      </aside>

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

        {visibleRooms.features.length > 0 && (
          <GeoJSON
            key={`rooms-${currentFloor.id}-${requestedRoomId ?? "none"}-${filteredRooms
              .map((room) => room.id)
              .join("-")}`}
            data={visibleRooms}
            style={getRoomStyle}
            onEachFeature={addRoomPopup}
            interactive
          />
        )}
      </MapContainer>
    </main>
  );
}

export default Maps;