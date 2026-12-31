const EARTH_RADIUS_KM = 6371.0088;

export interface Coordinates {
  latitude: number;
  longitude: number;
}

export function isValidCoordinates(coordinates: Coordinates) {
  return Number.isFinite(coordinates.latitude) &&
    coordinates.latitude >= -90 && coordinates.latitude <= 90 &&
    Number.isFinite(coordinates.longitude) &&
    coordinates.longitude >= -180 && coordinates.longitude <= 180;
}

export function distanceBetweenKm(from: Coordinates, to: Coordinates) {
  const radians = (degrees: number) => degrees * Math.PI / 180;
  const latitudeDelta = radians(to.latitude - from.latitude);
  const longitudeDelta = radians(to.longitude - from.longitude);
  const fromLatitude = radians(from.latitude);
  const toLatitude = radians(to.latitude);
  const haversine =
    Math.sin(latitudeDelta / 2) ** 2 +
    Math.cos(fromLatitude) * Math.cos(toLatitude) * Math.sin(longitudeDelta / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(Math.min(1, haversine)));
}

export function estimateTravelMinutes(distanceKm: number, averageSpeedKmh: number) {
  if (!Number.isFinite(distanceKm) || distanceKm < 0 ||
      !Number.isFinite(averageSpeedKmh) || averageSpeedKmh <= 0) {
    throw new Error("Distance and average rider speed must be valid positive numbers.");
  }
  return Math.max(1, Math.ceil(distanceKm / averageSpeedKmh * 60));
}
