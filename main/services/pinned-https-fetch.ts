/** HTTPS fetch pinned to a vetted public address, for importing product images by URL. */
import * as dns from 'dns';
import * as https from 'https';
import * as net from 'net';
import { isBlockedSsrfTarget } from '../middleware/security';
import {
  assertOnlineAllowed,
  getOfflineModeAbortSignal,
  isOfflineMode,
  OfflineModeError,
} from './offline-mode';

export const MAX_FETCH_BYTES = 10 * 1024 * 1024;

/** Resolves hostname and rejects loopback/private/metadata/reserved IPs (SSRF guard). */
export async function resolvePublicHostname(
  hostname: string,
  signal: AbortSignal,
): Promise<string> {
  const directAddress = hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(directAddress)) {
    if (isBlockedSsrfTarget(directAddress)) throw new Error('URL resolves to a disallowed address');
    return directAddress;
  }
  let addresses: dns.LookupAddress[];
  const resolver = new dns.promises.Resolver();
  const createAbortError = () => {
    const error = new Error('Hostname resolution aborted');
    error.name = 'AbortError';
    return error;
  };
  if (signal.aborted) {
    throw createAbortError();
  }
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      resolver.cancel();
      reject(createAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  const lookup = (async () => {
    const results = await Promise.allSettled([
      resolver.resolve4(hostname),
      resolver.resolve6(hostname),
    ]);
    if (signal.aborted) {
      throw createAbortError();
    }
    const resolvedAddresses: dns.LookupAddress[] = [];
    let firstError: { code?: string } | undefined;
    for (const [index, result] of results.entries()) {
      if (result.status === 'fulfilled') {
        const family: 4 | 6 = index === 0 ? 4 : 6;
        resolvedAddresses.push(...result.value.map((address) => ({ address, family })));
      } else {
        const error = result.reason as { code?: string } | undefined;
        if (error?.code !== 'ENODATA' && error?.code !== 'ENOTFOUND') {
          firstError ??= error;
        }
      }
    }
    if (resolvedAddresses.length > 0) {
      return resolvedAddresses;
    }
    if (firstError) {
      throw firstError;
    }
    const error = new Error('Hostname not found');
    (error as NodeJS.ErrnoException).code = 'ENOTFOUND';
    throw error;
  })();
  try {
    addresses = await Promise.race([lookup, aborted]);
  } catch (error: any) {
    if (error?.name === 'AbortError' || error?.code === 'ENOTFOUND') {
      throw error;
    }
    throw new Error('Could not resolve hostname');
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
  if (addresses.length === 0) {
    throw new Error('Could not resolve hostname');
  }
  for (const { address } of addresses) {
    if (isBlockedSsrfTarget(address)) {
      throw new Error('URL resolves to a disallowed address');
    }
  }
  return addresses[0].address;
}

export function fetchPinnedHttps(
  rawUrl: string,
  resolvedAddress: string,
  signal?: AbortSignal,
): Promise<{ status: number; headers: Headers; body: Buffer }> {
  try {
    assertOnlineAllowed('Image import');
  } catch (error) {
    return Promise.reject(error);
  }
  const parsedUrl = new URL(rawUrl);
  const offlineSignal = getOfflineModeAbortSignal();
  const effectiveSignal = signal ? AbortSignal.any([signal, offlineSignal]) : offlineSignal;
  if (effectiveSignal.aborted) {
    if (isOfflineMode() || offlineSignal.aborted) {
      return Promise.reject(new OfflineModeError('Image import'));
    }
    const abortError = new Error('The operation was aborted');
    abortError.name = 'AbortError';
    return Promise.reject(abortError);
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error, result?: { status: number; headers: Headers; body: Buffer }) => {
      if (settled) return;
      settled = true;
      effectiveSignal.removeEventListener('abort', onAbort);
      if (error) {
        if (isOfflineMode() || offlineSignal.aborted) {
          reject(new OfflineModeError('Image import'));
        } else {
          reject(error);
        }
      } else if (isOfflineMode() || offlineSignal.aborted) {
        reject(new OfflineModeError('Image import'));
      } else {
        resolve(result!);
      }
    };

    const onAbort = () => {
      request.destroy();
      if (isOfflineMode() || offlineSignal.aborted) {
        finish(new OfflineModeError('Image import'));
        return;
      }
      const abortError = new Error('The operation was aborted');
      abortError.name = 'AbortError';
      finish(abortError);
    };

    const request = https.request(
      {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || 443,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: 'GET',
        headers: { 'User-Agent': 'FloCafe-ImageProxy/1.0' },
        servername: parsedUrl.hostname,
        signal: effectiveSignal,
        lookup: ((_hostname, options, callback) => {
          const family = net.isIP(resolvedAddress);
          // Restrict lookup strictly to the verified SSRF-safe address.
          if (options.all) {
            callback(null, [{ address: resolvedAddress, family }]);
            return;
          }
          callback(null, resolvedAddress, family);
        }) as net.LookupFunction,
      },
      (response) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;

        response.on('data', (chunk: Buffer) => {
          if (isOfflineMode() || offlineSignal.aborted) {
            response.destroy();
            request.destroy();
            finish(new OfflineModeError('Image import'));
            return;
          }
          totalBytes += chunk.length;
          if (totalBytes > MAX_FETCH_BYTES) {
            response.destroy();
            request.destroy();
            finish(new Error('Image too large'));
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () =>
          finish(undefined, {
            status: response.statusCode || 502,
            headers: new Headers(response.headers as Record<string, string>),
            body: Buffer.concat(chunks),
          }),
        );
        response.on('error', (error) => finish(error));
      },
    );

    request.on('error', (error) => finish(error));
    if (effectiveSignal.aborted) {
      onAbort();
      return;
    }
    effectiveSignal.addEventListener('abort', onAbort, { once: true });
    request.end();
  });
}
