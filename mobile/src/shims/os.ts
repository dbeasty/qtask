/** `node:os` stub for Hermes: the few harmless values the shared code might ask for. */

let host = 'iphone';

/** The app may set a friendlier device name (e.g. from expo-device). */
export function setHostname(name: string): void {
  host = name;
}

export function hostname(): string {
  return host;
}
export function platform(): string {
  return 'ios';
}
export function type(): string {
  return 'Darwin';
}
export function tmpdir(): string {
  return '/tmp';
}
export function homedir(): string {
  return '/';
}
export function cpus(): Array<{ model: string; speed: number }> {
  return [];
}
export function networkInterfaces(): Record<string, never> {
  return {};
}
export const EOL = '\n';

export default { hostname, setHostname, platform, type, tmpdir, homedir, cpus, networkInterfaces, EOL };
