// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { FORMULA, formula, markFormulas } from "../client/view/math-source.js";

const found = text => [...markFormulas(text).matchAll(new RegExp("(`+)" + FORMULA + "([\\s\\S]*?) ?\\1(?!`)", "g"))].map(m => formula(m[2]).source);

// Catches prices, shell text and code that turn into italics when a rule for dollars gets looser.
test("money, shell variables and code never become a formula", () => {
  for (const text of [
    "It costs $5 and $10.", "Between $5-$10, or $5/month and $6/month.", "US$5 vs CA$7", "$20k, $1.5M and $3", "from $5 to 10$ today",
    "Set $HOME and $PATH.", "Run $HOME/bin:$PATH", "$HOME/$USER", "cp $SRC/a_b $DST", "PATH=$HOME/bin:$PATH make", "echo ${A}_${B}",
    "Paths $id/page.ts and $org/$repo", "`$x^2$` and ``a ` $y^2$``", "```sh\necho $a^$b $x^2$\n```", "- item\n  ~~~\n  $x^2$\n  ~~~\n",
    "```\nunclosed $x^2$", "Escaped \\$x^2\\$ and \\\\(x)", "$$", "\\(\\)", "$ x^2 $", "a $x^2\n\ny^2$ b",
  ]) assert.equal(markFormulas(text), text, text);
});

// Catches a delimiter agents write that stops rendering, and TeX that Markdown reads as emphasis, a list or a table cell.
test("formulas keep their TeX in text, lists, quotes and tables", () => {
  assert.deepEqual(found("Let $x$ be $a_1*b_1$, \\(c_2*d_2\\) and $O(n \\log n)$."), ["$x$", "$a_1*b_1$", "\\(c_2*d_2\\)", "$O(n \\log n)$"]);
  assert.deepEqual(found("It costs $5 if $n > 3$."), ["$n > 3$"]);
  assert.deepEqual(found("- one\n  \\[\n  a\n  = b\n  \\]\n- two"), ["\\[\na\n= b\n\\]"]);
  assert.deepEqual(found("> $$\n> x % note\n> - y\n> $$"), ["$$\nx % note\n- y\n$$"]);
  assert.deepEqual(found("\\[\na\n> b\n\\]"), ["\\[\na\n> b\n\\]"]);
  assert.equal(markFormulas("| $|x|$ |"), "| `" + FORMULA + "$\\|x\\|$` |");
  assert.deepEqual(found("`code` $x^2$ `more`"), ["$x^2$"]);
});
