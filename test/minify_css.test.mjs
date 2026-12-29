import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { minifyCss } from "../tools/lib/minify_css.mjs";

test("minifyCss strips comments and whitespace while preserving CSS semantics", () => {
  assert.equal(minifyCss("/* banner */\nbody {\n  color: #111;\n  margin: 0;\n}\n"), "body{color:#111;margin:0}");
  assert.equal(minifyCss("/*! MIT License */\n.a { display: block; }"), "/*! MIT License */ .a{display:block}");
  assert.equal(minifyCss("div :hover { color: red; }"), "div :hover{color:red}");
  assert.equal(minifyCss(".a + .b > .c ~ .d { width: calc(100% - 2rem + var(--pad)); }"), ".a+.b>.c~.d{width:calc(100% - 2rem + var(--pad))}");
  assert.equal(minifyCss(":root { --empty: ; --also: }"), ":root{--empty: ;--also: }");
  assert.equal(minifyCss('@media screen and (min-width: 768px) { .x::before { content: "a /* not a comment */ + b"; } }'), '@media screen and (min-width:768px){.x::before{content:"a /* not a comment */ + b"}}');
  assert.equal(minifyCss(".bg { background: url( '/img/a b.svg' ) no-repeat; }"), ".bg{background:url('/img/a b.svg') no-repeat}");
  assert.equal(minifyCss(".u { background: url(data:image/svg+xml;utf8,<svg/>); }"), ".u{background:url(data:image/svg+xml;utf8,<svg/>)}");
  assert.equal(minifyCss("border: 1px/*sep*/solid red;"), "border:1px solid red;");
});

test("minifyCss is idempotent and reduces every committed site stylesheet without unbalancing braces", () => {
  const files = readdirSync("site").filter((name) => name.endsWith(".css")).sort();
  assert.ok(files.length >= 20);
  let rawBytes = 0;
  let minBytes = 0;
  for (const name of files) {
    const src = readFileSync(`site/${name}`, "utf8");
    const min = minifyCss(src);
    assert.equal(minifyCss(min), min, `minifyCss must be idempotent on site/${name}`);
    const opens = (min.match(/\{/g) || []).length;
    const closes = (min.match(/\}/g) || []).length;
    assert.equal(opens, closes, `balanced braces in site/${name}`);
    assert.ok(min.length <= src.length, `minified site/${name} must not grow`);
    rawBytes += Buffer.byteLength(src);
    minBytes += Buffer.byteLength(min);
  }
  assert.ok(minBytes < rawBytes * 0.9, `expected >10% raw CSS reduction, got ${minBytes}/${rawBytes}`);
});
