export interface LatLng {
  lat: number;
  lng: number;
}

const EARTH_RADIUS_M = 6_371_000;
const rad = (deg: number) => (deg * Math.PI) / 180;

export function haversine(a: LatLng, b: LatLng): number {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(h)));
}

/** Streets are longer than a straight line. The factors were fitted on 2025 trips. */
const DETOUR: Record<string, number> = { lagos: 1.38, accra: 1.27, nairobi: 1.33 };

export function roadDistance(a: LatLng, b: LatLng, city: string): number {
  return Math.round(haversine(a, b) * (DETOUR[city] ?? 1.3));
}

const SPEED_KMH: Record<string, number> = { bicycle: 12, motorbike: 24, car: 19, van: 17 };

export function travelMinutes(distanceM: number, vehicle: string, trafficFactor = 1): number {
  const speed = SPEED_KMH[vehicle] ?? 20;
  return Math.max(1, Math.round((distanceM / 1000 / speed) * 60 * trafficFactor));
}

/** Ray casting. Polygon points are [lat, lng] pairs and need not be closed. */
export function insidePolygon(
  point: LatLng,
  polygon: readonly (readonly [number, number])[],
): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [latI, lngI] = polygon[i]!;
    const [latJ, lngJ] = polygon[j]!;
    const crosses =
      lngI > point.lng !== lngJ > point.lng &&
      point.lat < ((latJ - latI) * (point.lng - lngI)) / (lngJ - lngI) + latI;
    if (crosses) inside = !inside;
  }
  return inside;
}

export function boundingBox(centre: LatLng, radiusM: number) {
  const dLat = (radiusM / EARTH_RADIUS_M) * (180 / Math.PI);
  const dLng = dLat / Math.cos(rad(centre.lat));
  return {
    minLat: centre.lat - dLat,
    maxLat: centre.lat + dLat,
    minLng: centre.lng - dLng,
    maxLng: centre.lng + dLng,
  };
}
