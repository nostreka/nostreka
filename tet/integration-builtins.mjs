// SPDX-License-Identifier: MPL-2.0
// Built-in MCP servers that run inside the home, by kind. Each provider module adds its own import here.
import * as homeAssistant from "./integration-home-assistant.mjs";
import * as weather from "./integration-weather.mjs";

export const builtins = Object.fromEntries([
  homeAssistant,
  weather,
].map(module => [module.kind, module]));
