export function isDistinct(actual: number, expected: number): boolean {
  return actual === expected && !Number.isNaN(actual);
}
