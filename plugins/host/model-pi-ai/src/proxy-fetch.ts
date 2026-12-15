// Re-exports outbound HTTP/HTTPS/SOCKS5 proxy transport and Windows system proxy resolver from `@sokami/safe-net`.

export {
  createProxyAwareFetch,
  createWindowsProxyReader,
  fetchViaResolvedProxy,
  type ProxyFetchOptions,
  parseBypassList,
  parseWindowsProxyServer,
  parseWindowsRegistryOutput,
  proxiedFetch,
  type ResolveProxyEnv,
  resolveProxyUrl,
  shouldBypassProxy,
  stripBrackets,
  type WindowsProxySettings,
} from "@sokami/safe-net";
