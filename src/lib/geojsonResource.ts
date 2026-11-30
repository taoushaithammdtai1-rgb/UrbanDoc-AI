import type { Feature, FeatureCollection, MultiPoint, MultiPolygon, Point, Polygon, Position } from "geojson";
import type { LngLatBoundsLike } from "maplibre-gl";

type ZoneGeometry = Polygon | MultiPolygon | Point | MultiPoint;
export type ZoneFeature = Feature<ZoneGeometry, Record<string, unknown>>;
export type ZoneLayer = {
  name: string;
  data: FeatureCollection<ZoneGeometry, Record<string, unknown>>;
  bounds: LngLatBoundsLike;
};
export type ProjectLayer = ZoneLayer & { id: string; original?: File };

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validPosition(value: unknown): value is Position {
  return Array.isArray(value) && value.length >= 2 &&
    value.every((coordinate) => typeof coordinate === "number" && Number.isFinite(coordinate)) &&
    Math.abs(value[0]) <= 180 && Math.abs(value[1]) <= 90;
}

function validPolygon(value: unknown): value is Position[][] {
  return Array.isArray(value) && value.length > 0 && value.every((ring) =>
    Array.isArray(ring) && ring.length >= 4 && ring.every(validPosition) &&
    ring[0][0] === ring.at(-1)?.[0] && ring[0][1] === ring.at(-1)?.[1]);
}

export function readLayer(name: string, input: unknown): ZoneLayer {
  if (!record(input) || input.type !== "FeatureCollection" || !Array.isArray(input.features)) {
    throw new Error("Le fichier doit contenir une collection GeoJSON.");
  }

  let west = Infinity;
  let south = Infinity;
  let east = -Infinity;
  let north = -Infinity;
  const features: ZoneFeature[] = [];
  for (const feature of input.features as unknown[]) {
    if (!record(feature) || feature.type !== "Feature" || !record(feature.geometry)) continue;
    const { type, coordinates } = feature.geometry;
    let geometry: ZoneGeometry;
    let positions: Position[];
    if (type === "Polygon" && validPolygon(coordinates)) {
      geometry = { type, coordinates };
      positions = coordinates.flat();
    } else if (type === "MultiPolygon" && Array.isArray(coordinates) &&
      coordinates.length > 0 && coordinates.every(validPolygon)) {
      geometry = { type, coordinates };
      positions = coordinates.flat(2);
    } else if (type === "Point" && validPosition(coordinates)) {
      geometry = { type, coordinates };
      positions = [coordinates];
    } else if (type === "MultiPoint" && Array.isArray(coordinates) && coordinates.length && coordinates.every(validPosition)) {
      geometry = { type, coordinates };
      positions = coordinates;
    } else if (type === "Polygon" || type === "MultiPolygon" || type === "Point" || type === "MultiPoint") {
      throw new Error("La couche contient des coordonnées invalides. Utilise un GeoJSON en longitude et latitude (WGS 84).");
    } else {
      continue;
    }

    for (const [longitude, latitude] of positions) {
      west = Math.min(west, longitude);
      south = Math.min(south, latitude);
      east = Math.max(east, longitude);
      north = Math.max(north, latitude);
    }
    features.push({
      type: "Feature",
      id: features.length,
      geometry,
      properties: record(feature.properties) ? feature.properties : {},
    });
  }
  if (!features.length) throw new Error("Aucun point ni polygone trouvé dans le fichier.");
  return { name, data: { type: "FeatureCollection", features }, bounds: [[west, south], [east, north]] };
}

