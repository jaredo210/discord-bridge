// Wall clock. Always the real clock; there is no override.
export function nowMs(_runtimeDir) {
    return Date.now();
}
