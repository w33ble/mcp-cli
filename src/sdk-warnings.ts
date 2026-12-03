import { AsyncLocalStorage } from 'node:async_hooks';

const currentServer = new AsyncLocalStorage<string>();
const sdkPrefix = '[mcp-sdk] ';
let installed = false;

/**
 * The SDK reports some failures (e.g. a rejected OAuth token refresh) with a bare
 * console.warn that never names the server. Tag those warnings with the server
 * whose request triggered them; async context keeps concurrent servers apart.
 */
export function withServerName<T>(serverName: string, fn: () => T): T {
  if (!installed) {
    installed = true;
    const warn = console.warn.bind(console);
    console.warn = (...args: unknown[]) => {
      const name = currentServer.getStore();
      if (name && typeof args[0] === 'string' && args[0].startsWith(sdkPrefix)) {
        args[0] = `[mcp-sdk:${name}] ${args[0].slice(sdkPrefix.length)}`;
      }
      warn(...args);
    };
  }
  return currentServer.run(serverName, fn);
}
