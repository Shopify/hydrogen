/**
 * Returns the path and query of an on-site `Location` header, and the full URL of an off-site one.
 * Hydrogen sends an absolute `Location` on the request's origin, so specs compare the on-site path.
 */
export function sitePath(
  location: string | undefined,
  baseURL: string | undefined,
): string | undefined {
  if (!location || !baseURL) return location;
  const url = new URL(location, baseURL);
  return url.origin === new URL(baseURL).origin ? `${url.pathname}${url.search}` : url.href;
}
