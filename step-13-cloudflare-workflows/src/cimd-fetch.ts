/**
 * The network transport Better Auth's CIMD plugin uses to fetch a client's
 * Client ID Metadata Document (for example https://chatgpt.com/oauth/client.json).
 *
 * The plugin's own Node transport (@better-auth/cimd/node) pins DNS with Node's
 * resolver, which Workers don't have, so a Worker must supply its own. The URL
 * comes from an untrusted client (the client_id), so this is an SSRF boundary:
 *
 * - Only https://, on the default port, with no credentials in the URL.
 * - No IP-literal hosts and no local or internal names. (A Worker's fetch goes
 *   out through Cloudflare's network and cannot reach private addresses anyway;
 *   these checks keep the rule visible in code and testable.)
 * - Redirects are never followed: 301, 302, 303, 307 and 308 are refused, so a
 *   document cannot bounce the fetch somewhere else. 304 Not Modified is passed
 *   through, because the plugin revalidates a cached document with
 *   If-None-Match and expects 304 when it has not changed.
 *
 * The plugin itself enforces the timeout, the size limit and the document checks.
 */

export class CimdFetchError extends Error {
  override name = "CimdFetchError";
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

// Names that point inside a network rather than at a public client's site.
const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home", ".corp", ".intranet", ".arpa"];

/** Throws unless the URL is a public HTTPS URL a client could own. */
export function assertSafeMetadataUrl(input: string): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new CimdFetchError("Client ID is not a valid URL");
  }
  if (url.protocol !== "https:") throw new CimdFetchError("Client ID metadata must be fetched over HTTPS");
  if (url.username || url.password) throw new CimdFetchError("Client ID URL must not contain credentials");
  if (url.port !== "") throw new CimdFetchError("Client ID URL must use the default HTTPS port");

  const host = url.hostname.toLowerCase();
  // IPv6 literals appear in brackets; IPv4 literals are all digits and dots.
  // Hex or octal forms (0x7f.1) are normalised to dotted decimal by URL, so
  // they are caught here too.
  if (host.startsWith("[") || /^[\d.]+$/.test(host)) {
    throw new CimdFetchError("Client ID URL must use a domain name, not an IP address");
  }
  if (host === "localhost" || !host.includes(".") || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new CimdFetchError("Client ID URL must be a public domain");
  }
  return url;
}

/** Builds the transport. `fetcher` is injectable so tests can return any response. */
export function createCimdFetch(fetcher: typeof fetch = fetch) {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = assertSafeMetadataUrl(href);

    const response = await fetcher(url.href, {
      ...init,
      method: "GET",
      // Never follow: a redirect is returned to us and refused below.
      redirect: "manual",
    });

    if (REDIRECT_STATUSES.has(response.status)) {
      // Drain the body so the connection is released, then refuse.
      await response.body?.cancel();
      throw new CimdFetchError(`Client ID metadata fetch returned a redirect (${response.status}); redirects are not followed`);
    }
    return response;
  };
}
