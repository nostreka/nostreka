// SPDX-License-Identifier: MPL-2.0
import { locale, t } from "./ui.js";

const count = new Intl.PluralRules(locale);
// `few` and `many` are the Polish forms, for example "2 pliki" and "5 plików".
export const plural = (n, [one, other], [jeden, few, many]) => n + " " +
  t(n === 1 ? one : other, { one: jeden, few }[count.select(n)] ?? many);
export const filesCount = n => plural(n, ["file", "files"], ["plik", "pliki", "plików"]);
