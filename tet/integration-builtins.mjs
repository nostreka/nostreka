// SPDX-License-Identifier: MPL-2.0
// Built-in MCP servers that run inside the home, by kind. Each provider module adds its own import here.

import * as calendar from "./integration-calendar.mjs";
import * as mail from "./integration-mail.mjs";

export const builtins = {
  calendar,
  mail,
};
