import assert from "node:assert/strict";
import test from "node:test";

import { analyzeCssVariables } from "./check-css-variables.mjs";

const source = (relativePath, contents, global = false) => ({
  path: `/source/${relativePath}`,
  relativePath,
  source: contents,
  global,
});

test("component declarations do not leak into another component", () => {
  const violations = analyzeCssVariables([
    source("styles.css", ":root { --text: black; }", true),
    source(
      "components/Owner.svelte",
      "<style>.owner { --private-tone: red; color: var(--text); }</style>",
    ),
    source(
      "components/Consumer.svelte",
      "<style>.consumer { color: var(--private-tone); }</style>",
    ),
  ]);

  assert.deepEqual(
    violations.map(({ file, name }) => ({ file, name })),
    [{ file: "components/Consumer.svelte", name: "--private-tone" }],
  );
});

test("inline styles, style directives, and literal setProperty calls declare variables", () => {
  const violations = analyzeCssVariables([
    source(
      "components/Inline.svelte",
      `<script>
        let node;
        node?.style.setProperty("--script-tone", "red");
      </script>
      <div style="--inline-tone: red; color: var(--inline-tone)"
        style:--directive-tone={tone}></div>
      <style>
        div {
          color: var(--directive-tone);
          border-color: var(--script-tone);
        }
      </style>`,
    ),
  ]);

  assert.deepEqual(violations, []);
});

test("a fallback makes an optional variable safe but still checks its fallback", () => {
  const violations = analyzeCssVariables([
    source(
      "components/Fallback.svelte",
      "<style>.item { color: var(--optional, var(--required)); }</style>",
    ),
  ]);

  assert.deepEqual(
    violations.map(({ name }) => name),
    ["--required"],
  );
});

test("component CSS imports contribute only to the importing component", () => {
  const violations = analyzeCssVariables([
    source("components/Card.css", ".card { --card-tone: teal; }"),
    source(
      "components/Card.svelte",
      '<script>import "./Card.css";</script><div style="color: var(--card-tone)"></div>',
    ),
    source(
      "components/Other.svelte",
      '<div style="color: var(--card-tone)"></div>',
    ),
  ]);

  assert.deepEqual(
    violations.map(({ file, name }) => ({ file, name })),
    [{ file: "components/Other.svelte", name: "--card-tone" }],
  );
});

test("opaque style expressions and constructed property names fail closed", () => {
  const violations = analyzeCssVariables([
    source(
      "components/Dynamic.svelte",
      `<div style={runtimeStyle}></div>
      <script>
        node.style.setProperty(propertyName, value);
        node.style.setProperty(\`--\${kind}-tone\`, value);
      </script>`,
    ),
  ]);

  assert.deepEqual(
    violations.map(({ line, message }) => ({ line, message })),
    [
      {
        line: 1,
        message:
          "dynamic style attribute cannot be checked; use style:property directives",
      },
      {
        line: 3,
        message:
          "dynamic style.setProperty name cannot be checked; use a literal property name",
      },
      {
        line: 4,
        message:
          "dynamic style.setProperty name cannot be checked; use a literal property name",
      },
      {
        line: 4,
        message:
          "runtime-constructed CSS custom property name cannot be checked",
      },
    ],
  );
});
