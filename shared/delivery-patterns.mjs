// SPDX-License-Identifier: MPL-2.0
// Repositories by name, such as `git.example/team/app`, or everything below a path with `/*` at the end.
const name = /^[\w.-]+(?::\d+)?(?:\/[\w.-]+)*(?:\/\*)?$/;
export const validPattern = value => typeof value === "string" && value.length <= 250 && value.includes("/") && name.test(value);
const plainName = value => value.startsWith("github.com/") ? value.toLowerCase() : value;
export const covers = (patterns, repository) => (patterns ?? []).some(pattern => {
  const [wanted, given] = [pattern, repository].map(plainName);
  return wanted === given || (wanted.endsWith("/*") && given.startsWith(wanted.slice(0, -1)));
});
