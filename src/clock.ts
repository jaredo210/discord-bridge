// Wall clock. Always the real clock; there is no override.
export function nowMs(_runtimeDir: string): number {
  return Date.now();
}
