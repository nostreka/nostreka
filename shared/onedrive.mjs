// SPDX-License-Identifier: MPL-2.0
// Where Microsoft keeps the contents of a personal OneDrive. A pre-authenticated address, and any redirect from it,
// must lead there before file contents or a request for them are sent.
const contentHosts = /(^|\.)(1drv\.com|onedrive\.com|live\.com|microsoftpersonalcontent\.com|sharepoint\.com|svc\.ms)$/i;

// Characters no OneDrive name has. Names come back from outside, so they are checked in both directions.
export const refusedCharacters = /["*:<>?/\\|\p{Cc}]/u;

export function isContentAddress(address) {
  const url = URL.parse(address);
  return url?.protocol === "https:" && !url.username && !url.password && !url.port && contentHosts.test(url.hostname);
}

// Reads from such an address. Returns undefined when it, or a redirect, leads anywhere else.
export async function fetchContent(fetch, address, init) {
  for (let hop = 0; hop < 4 && isContentAddress(address); hop++) {
    const response = await fetch(address, { ...init, redirect: "manual" });
    const location = response.status >= 300 && response.status < 400 && response.headers.get("location");
    if (!location) return response;
    await response.body?.cancel();
    address = URL.parse(location, address)?.href;
  }
}
