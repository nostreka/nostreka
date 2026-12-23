// SPDX-License-Identifier: MPL-2.0
// Pinned and restored tabs can still hold the address Settings had before it moved.
location.replace("about:preferences" + (location.hash || "#fleet"));
