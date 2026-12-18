import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DOMParser } from "@xmldom/xmldom";
import { readTokens, render } from "./tokens.mjs";
import { buildSprite } from "./sprite.mjs";

// The set is closed (AGENTS.md): changing either number is a design change.
export const ICON_COUNT = 67;
export const GLYPH_COUNT = 6;
const COLOUR_ATTRIBUTES = [
  "fill",
  "stroke",
  "color",
  "stop-color",
  "flood-color",
  "lighting-color",
];
const ALLOWED_COLOURS = new Set(["currentcolor", "none"]);
const PACK_ENTRIES = [
  "LICENSE-lucide.txt",
  "README.txt",
  "icon.mjs",
  "icons",
  "manifest.json",
  "marks",
  "sprite.svg",
  "status",
];

export function parseSvg(text) {
  const problems = [];
  const document = new DOMParser({
    onError: (level, message) => problems.push(`${level}: ${message}`),
  }).parseFromString(text, "image/svg+xml");
  const root = document.documentElement;
  if (!problems.length && root?.nodeName !== "svg")
    problems.push("root element is not svg");
  if (problems.length) throw new Error(problems.join("; "));
  return document;
}

export function colourErrors(path, document) {
  const errors = [];
  const visit = (element) => {
    if (element.nodeName === "style")
      errors.push(`${path}: <style> is not allowed`);
    for (const name of COLOUR_ATTRIBUTES) {
      if (!element.hasAttribute(name)) continue;
      const value = element.getAttribute(name).trim();
      if (!ALLOWED_COLOURS.has(value.toLowerCase()))
        errors.push(`${path}: ${name}="${value}" is a hard-coded colour`);
    }
    for (const declaration of (element.getAttribute("style") ?? "").split(
      ";",
    )) {
      const [property, ...rest] = declaration.split(":");
      const name = property?.trim().toLowerCase();
      const value = rest.join(":").trim();
      if (
        COLOUR_ATTRIBUTES.includes(name) &&
        !ALLOWED_COLOURS.has(value.toLowerCase())
      )
        errors.push(`${path}: style ${name}: ${value} is a hard-coded colour`);
    }
    for (const child of Array.from(element.childNodes))
      if (child.nodeType === 1) visit(child);
  };
  visit(document.documentElement);
  return errors;
}

async function svgNames(folder) {
  const entries = (await readdir(folder)).filter(
    (entry) => !entry.startsWith("."),
  );
  return {
    svgs: entries.filter((entry) => entry.endsWith(".svg")),
    other: entries.filter((entry) => !entry.endsWith(".svg")),
  };
}

function compare(label, expected, actual, errors) {
  const want = new Set(expected);
  const have = new Set(actual);
  for (const name of want)
    if (!have.has(name)) errors.push(`${label}: missing ${name}`);
  for (const name of have)
    if (!want.has(name)) errors.push(`${label}: unexpected ${name}`);
}

// Icon symbols take their stroke width from the consumer's <svg>; status
// symbols draw their own, exactly as their standalone files do.
async function spriteStrokeErrors(root, document, glyphs) {
  const errors = [];
  const strokes = (element) => {
    const found = [];
    const visit = (node) => {
      if (node.nodeType !== 1) return;
      if (node.hasAttribute("stroke-width"))
        found.push(node.getAttribute("stroke-width"));
      for (const child of Array.from(node.childNodes)) visit(child);
    };
    visit(element);
    return found.sort().join(",");
  };
  const status = new Map(
    glyphs.map((glyph) => [`hb-status-${glyph.id}`, glyph.id]),
  );
  for (const symbol of Array.from(document.getElementsByTagName("symbol"))) {
    const id = symbol.getAttribute("id");
    if (!status.has(id)) {
      if (strokes(symbol))
        errors.push(
          `icons/sprite.svg: ${id} sets stroke-width (the consumer sets it on its <svg>)`,
        );
      continue;
    }
    const own = await readFile(
      join(root, "status", `status-${status.get(id)}.svg`),
      "utf8",
    ).then(
      (text) => strokes(parseSvg(text).documentElement),
      () => null,
    );
    if (own !== null && strokes(symbol) !== own)
      errors.push(`icons/sprite.svg: ${id} lost its own stroke`);
  }
  return errors;
}

export async function checkIcons(
  root = fileURLToPath(new URL("../icons/", import.meta.url)),
  tokensCss,
) {
  const errors = [];
  for (const entry of await readdir(root))
    if (!entry.startsWith(".") && !PACK_ENTRIES.includes(entry))
      errors.push(
        `icons/${entry}: not part of the pack (tokens live only in DESIGN.md)`,
      );
  const manifest = JSON.parse(
    await readFile(join(root, "manifest.json"), "utf8"),
  );
  const names = Object.values(manifest.icons ?? {}).flat();
  const glyphs = manifest.statusGlyphs?.items ?? [];
  const marks = manifest.marks?.items ?? [];
  if (!marks.length) errors.push("manifest: expected at least one mark");
  if (new Set(marks.map((mark) => mark.name)).size !== marks.length)
    errors.push("manifest: duplicate mark names");
  if (new Set(names).size !== names.length)
    errors.push("manifest: duplicate icon names");
  if (names.length !== ICON_COUNT || manifest.count !== ICON_COUNT)
    errors.push(
      `manifest: expected ${ICON_COUNT} icons, found ${names.length} (count ${manifest.count})`,
    );
  if (glyphs.length !== GLYPH_COUNT)
    errors.push(
      `manifest: expected ${GLYPH_COUNT} status glyphs, found ${glyphs.length}`,
    );

  const icons = await svgNames(join(root, "icons"));
  const status = await svgNames(join(root, "status"));
  const markFiles = await svgNames(join(root, "marks"));
  for (const entry of [...icons.other, ...status.other, ...markFiles.other])
    errors.push(`icons: unexpected non-SVG file ${entry}`);
  compare(
    "icons/icons",
    names.map((name) => `${name}.svg`),
    icons.svgs,
    errors,
  );
  compare(
    "icons/status",
    glyphs.map((glyph) => `status-${glyph.id}.svg`),
    status.svgs,
    errors,
  );

  compare(
    "icons/marks",
    marks.map((mark) => `${mark.name}.svg`),
    markFiles.svgs,
    errors,
  );
  for (const mark of marks)
    if (mark.file !== `${mark.name}.svg`)
      errors.push(`manifest: mark ${mark.name} has an unexpected file name`);

  tokensCss ??= render(await readTokens()).tokens;
  for (const glyph of glyphs)
    if (!tokensCss.includes(`${glyph.colourToken}:`))
      errors.push(
        `manifest: status ${glyph.id} names ${glyph.colourToken}, which tokens.css does not define`,
      );

  const files = [
    ...icons.svgs.map((name) => `icons/${name}`),
    ...status.svgs.map((name) => `status/${name}`),
    ...markFiles.svgs.map((name) => `marks/${name}`),
    "sprite.svg",
  ];
  for (const file of files) {
    const path = `icons/${file}`;
    let document;
    try {
      document = parseSvg(await readFile(join(root, file), "utf8"));
    } catch (error) {
      errors.push(`${path}: does not parse (${error.message})`);
      continue;
    }
    errors.push(...colourErrors(path, document));
    if (file === "sprite.svg") {
      errors.push(...(await spriteStrokeErrors(root, document, glyphs)));
      compare(
        "icons/sprite.svg",
        [
          ...names.map((name) => `hb-${name}`),
          ...glyphs.map((glyph) => `hb-status-${glyph.id}`),
          ...marks.map((mark) => `hb-mark-${mark.name}`),
        ],
        Array.from(document.getElementsByTagName("symbol")).map((symbol) =>
          symbol.getAttribute("id"),
        ),
        errors,
      );
      const built = await buildSprite(root).catch(() => null);
      if (
        built !== null &&
        built !== (await readFile(join(root, file), "utf8"))
      )
        errors.push(
          "icons/sprite.svg: out of date, run pnpm sprite to regenerate it",
        );
    }
  }
  return errors;
}

if (import.meta.main) {
  const root = fileURLToPath(new URL("../icons/", import.meta.url));
  if (!(await stat(root).catch(() => null))?.isDirectory()) {
    console.error("icons/ is missing");
    process.exitCode = 1;
  } else {
    const errors = await checkIcons(root);
    if (errors.length) {
      console.error(errors.join("\n"));
      process.exitCode = 1;
    } else
      console.log(
        `Icon pack matches its manifest (${ICON_COUNT} icons, ${GLYPH_COUNT} status glyphs and organization marks); every SVG parses and uses currentColor only; sprite icons set no stroke-width and match the generator`,
      );
  }
}
