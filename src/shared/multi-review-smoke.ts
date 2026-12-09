export function clampToRange(
  value: number,
  minimum: number,
  maximum: number,
): number {
  if (minimum > maximum) {
    throw new RangeError("minimum must not exceed maximum");
  }
  if (value < minimum) return maximum;
  if (value > maximum) return minimum;
  return value;
}