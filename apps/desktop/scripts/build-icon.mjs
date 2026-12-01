import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import electron from "electron";

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(here, "../assets/icon");
const consolePublicDir = path.resolve(here, "../../console/public");
const consoleAssetsDir = path.resolve(here, "../../console/src/assets");

const SIZE = 512;
const TILE = "#0F766E";
const MARK = "#D9FBEE";
const CORNER = Math.round(SIZE * 0.22);

const deg = (d) => (d * Math.PI) / 180;
const fmt = (n) => Math.round(n * 10) / 10;

function leaf(cx, cy, angle, halfLength, halfWidth) {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const pt = (x, y) => `${fmt(cx + x * c - y * s)} ${fmt(cy + x * s + y * c)}`;
  return [
    `M ${pt(-halfLength, 0)}`,
    `Q ${pt(0, -halfWidth * 2)} ${pt(halfLength, 0)}`,
    `Q ${pt(0, halfWidth * 2)} ${pt(-halfLength, 0)}`,
    "Z",
  ].join(" ");
}

const BASE = { x: 90, y: 440 };

function buildMark() {
  const p0 = BASE;
  const p1 = { x: p0.x + 115, y: p0.y - 198 };
  const p2 = { x: p0.x + 264, y: p0.y - 380 };
  const at = (t) => ({
    x: (1 - t) ** 2 * p0.x + 2 * (1 - t) * t * p1.x + t * t * p2.x,
    y: (1 - t) ** 2 * p0.y + 2 * (1 - t) * t * p1.y + t * t * p2.y,
  });
  const tangentAt = (t) =>
    Math.atan2(
      2 * (1 - t) * (p1.y - p0.y) + 2 * t * (p2.y - p1.y),
      2 * (1 - t) * (p1.x - p0.x) + 2 * t * (p2.x - p1.x),
    );

  const paths = [];
  paths.push({
    d: `M ${fmt(p0.x)} ${fmt(p0.y)} Q ${fmt(p1.x)} ${fmt(p1.y)} ${fmt(p2.x)} ${fmt(p2.y)}`,
    stroke: true,
  });

  const leaves = [
    [0.18, -1, 80, 38, 52],
    [0.3, 1, 70, 34, 46],
    [0.46, -1, 77, 37, 50],
    [0.6, 1, 62, 31, 44],
    [0.76, -1, 66, 32, 48],
    [0.9, 1, 52, 26, 40],
  ];
  for (const [t, side, halfLength, halfWidth, splay] of leaves) {
    const p = at(t);
    const angle = tangentAt(t) + side * deg(splay);
    const cx = p.x + (halfLength - 8) * Math.cos(angle);
    const cy = p.y + (halfLength - 8) * Math.sin(angle);
    paths.push({ d: leaf(cx, cy, angle, halfLength, halfWidth) });
  }

  for (const [t, dist, r] of [
    [0.07, 58, 24],
    [0.16, 96, 20],
  ]) {
    const p = at(t);
    const angle = tangentAt(t) + deg(70);
    const cx = p.x + dist * Math.cos(angle);
    const cy = p.y + dist * Math.sin(angle);
    paths.push({
      d: `M ${fmt(cx - r)} ${fmt(cy)} a ${r} ${r} 0 1 0 ${r * 2} 0 a ${r} ${r} 0 1 0 ${-r * 2} 0 Z`,
    });
  }
  return paths;
}

function markBody(fill, gap, indent) {
  return buildMark()
    .map((p) =>
      p.stroke
        ? `${indent}<path d="${p.d}" fill="none" stroke="${fill}" stroke-width="38" stroke-linecap="round"/>`
        : `${indent}<path d="${p.d}" fill="${fill}" stroke="${gap}" stroke-width="12" stroke-linejoin="round" paint-order="stroke"/>`,
    )
    .join("\n");
}

function buildSvg(offset = { x: 0, y: 0 }) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${SIZE} ${SIZE}" width="${SIZE}" height="${SIZE}">
  <title>Phoebe</title>
  <rect width="${SIZE}" height="${SIZE}" rx="${CORNER}" fill="${TILE}"/>
  <g transform="translate(${fmt(offset.x)} ${fmt(offset.y)})">
${markBody(MARK, TILE, "    ")}
  </g>
</svg>
`;
}

function buildMarkSvg(box, colour) {
  const pad = 4;
  const x = Math.floor(box.left - pad);
  const y = Math.floor(box.top - pad);
  const w = Math.ceil(box.right + pad) - x;
  const h = Math.ceil(box.bottom + pad) - y;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${x} ${y} ${w} ${h}" width="${w}" height="${h}">
  <title>Phoebe</title>
  <mask id="sprig" maskUnits="userSpaceOnUse" x="${x}" y="${y}" width="${w}" height="${h}">
${markBody("#fff", "#000", "    ")}
  </mask>
  <rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${colour}" mask="url(#sprig)"/>
</svg>
`;
}

const PNG_SIZES = [16, 32, 48, 64, 128, 180, 256, 512];

const page = (body) =>
  `<!doctype html><html><head><style>html,body{margin:0;overflow:hidden;background:transparent}svg{display:block}</style></head><body>${body}</body></html>`;

async function withWindow(width, height, html, fn) {
  const { BrowserWindow } = electron;
  const win = new BrowserWindow({
    show: false,
    width,
    height,
    transparent: true,
    frame: false,
    webPreferences: { offscreen: true },
  });
  const dir = await mkdtemp(path.join(os.tmpdir(), "phoebe-icon-"));
  const file = path.join(dir, "page.html");
  await writeFile(file, html);
  try {
    await win.loadFile(file);
    await new Promise((resolve) => setTimeout(resolve, 150));
    return await fn(win);
  } finally {
    win.destroy();
    await rm(dir, { recursive: true, force: true });
  }
}

async function measureMark(svg) {
  return withWindow(SIZE, SIZE, page(svg), (win) =>
    win.webContents.executeJavaScript(`(() => {
      let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
      for (const el of document.querySelectorAll("svg > g path")) {
        const r = el.getBoundingClientRect();
        left = Math.min(left, r.left); top = Math.min(top, r.top);
        right = Math.max(right, r.right); bottom = Math.max(bottom, r.bottom);
      }
      return { left, top, right, bottom };
    })()`),
  );
}

function centringOffset(box) {
  return {
    x: SIZE / 2 - (box.left + box.right) / 2,
    y: SIZE / 2 - (box.top + box.bottom) / 2,
  };
}

function pngSize(png) {
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

async function renderPngs(svg) {
  const pngs = new Map();
  for (const size of PNG_SIZES) {
    const scaled = svg.replace(
      `width="${SIZE}" height="${SIZE}"`,
      `width="${size}" height="${size}"`,
    );
    const png = await withWindow(size, size, page(scaled), async (win) => {
      const image = await win.webContents.capturePage({ x: 0, y: 0, width: size, height: size });
      return image.toPNG();
    });
    const actual = pngSize(png);
    if (actual.width !== size || actual.height !== size) {
      throw new Error(
        `rendered ${actual.width}x${actual.height} for the ${size} frame; is a display scale factor leaking in?`,
      );
    }
    pngs.set(size, png);
  }
  return pngs;
}

function packIco(frames) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(frames.length, 4);
  const dir = [];
  const blobs = [];
  let offset = 6 + 16 * frames.length;
  for (const [size, png] of frames) {
    const entry = Buffer.alloc(16);
    entry.writeUInt8(size >= 256 ? 0 : size, 0);
    entry.writeUInt8(size >= 256 ? 0 : size, 1);
    entry.writeUInt8(0, 2);
    entry.writeUInt8(0, 3);
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    dir.push(entry);
    blobs.push(png);
    offset += png.length;
  }
  return Buffer.concat([header, ...dir, ...blobs]);
}

function packIcns(frames) {
  const types = { 16: "icp4", 32: "icp5", 64: "icp6", 128: "ic07", 256: "ic08", 512: "ic09" };
  const chunks = [];
  for (const [size, png] of frames) {
    const type = types[size];
    if (!type) continue;
    const head = Buffer.alloc(8);
    head.write(type, 0, 4, "ascii");
    head.writeUInt32BE(8 + png.length, 4);
    chunks.push(head, png);
  }
  const bodyLength = chunks.reduce((n, b) => n + b.length, 0);
  const header = Buffer.alloc(8);
  header.write("icns", 0, 4, "ascii");
  header.writeUInt32BE(8 + bodyLength, 4);
  return Buffer.concat([header, ...chunks]);
}

function keepRunningWhenWindowsClose() {}

async function build() {
  const { app } = electron;
  app.commandLine.appendSwitch("force-device-scale-factor", "1");
  await app.whenReady();
  app.on("window-all-closed", keepRunningWhenWindowsClose);

  await mkdir(outDir, { recursive: true });
  await mkdir(consolePublicDir, { recursive: true });
  await mkdir(consoleAssetsDir, { recursive: true });

  const box = await measureMark(buildSvg());
  const svg = buildSvg(centringOffset(box));
  const centred = await measureMark(svg);
  await writeFile(path.join(outDir, "phoebe.svg"), svg);
  const mark = buildMarkSvg(centred, TILE);
  await writeFile(path.join(outDir, "phoebe-mark.svg"), mark);
  await writeFile(path.join(consoleAssetsDir, "phoebe-mark.svg"), mark);
  await writeFile(path.join(outDir, "phoebe-mono.svg"), buildMarkSvg(centred, "#000"));

  const pngs = await renderPngs(svg);
  for (const [size, png] of pngs) {
    await writeFile(path.join(outDir, `phoebe-${size}.png`), png);
  }
  await writeFile(
    path.join(outDir, "phoebe.ico"),
    packIco([16, 32, 48, 256].map((s) => [s, pngs.get(s)])),
  );
  await writeFile(
    path.join(outDir, "phoebe.icns"),
    packIcns([16, 32, 64, 128, 256, 512].map((s) => [s, pngs.get(s)])),
  );

  await writeFile(path.join(consolePublicDir, "favicon.svg"), svg);
  await writeFile(path.join(consolePublicDir, "favicon-32.png"), pngs.get(32));
  await writeFile(path.join(consolePublicDir, "apple-touch-icon.png"), pngs.get(180));

  console.log(`Wrote ${outDir} and ${consolePublicDir}`);
  app.quit();
}

if (process.versions.electron && typeof electron !== "string") {
  build().catch((error) => {
    console.error(error);
    electron.app.exit(1);
  });
} else {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electron, [fileURLToPath(import.meta.url)], { stdio: "inherit", env });
  child.on("exit", (code) => process.exit(code ?? 1));
}
