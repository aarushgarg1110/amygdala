import { agyProvider } from './agy.ts';
import { claudeProvider } from './claude.ts';
import type { Provider } from './types.ts';

/** All registered providers; adding a vendor means one module plus one entry here (#158). */
export const PROVIDERS: readonly Provider[] = [claudeProvider, agyProvider];

export const providerById = (
  id: string,
  providers: readonly Provider[] = PROVIDERS,
): Provider | undefined => providers.find((provider) => provider.id === id);

export const providerForModelRequest = (
  host: string,
  method: string,
  path: string,
  providers: readonly Provider[] = PROVIDERS,
): Provider | undefined =>
  providers.find((provider) => provider.isModelRequest(host, method, path));

export const providerForVendorHost = (
  host: string,
  providers: readonly Provider[] = PROVIDERS,
): Provider | undefined => providers.find((provider) => provider.isVendorHost(host));

export function defaultInterceptHosts(providers: readonly Provider[] = PROVIDERS): string[] {
  return [...new Set(providers.flatMap((provider) => provider.defaultInterceptHosts))];
}
