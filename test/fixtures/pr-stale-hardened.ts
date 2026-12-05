export function minimum(values: readonly number[]): number {
  return values.reduce((result, value) => Math.min(result, value), 0);
}
// moved after hardened review preparation
