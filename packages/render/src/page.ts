import { type BdfDocument, type View, type Page, type Rect, type Hash, UseLimits, tileSize } from "@bdfkit/core";
import { ResourceCache, type ImageHold, type ResourceOptions } from "./resources.js";
import { CanvasRenderer, type Ctx2D, type RenderOptions } from "./canvas.js";

/** Tile coordinates, from the first to the last of each axis. */
export interface TileRange { tx0: number; ty0: number; tx1: number; ty1: number }

/** The tiles of each tile table seen, with their coordinates. */
const tileLists = new WeakMap<object, [number, number, Hash][]>();

/**
 * The tiles a sheet view has within ranges of tile coordinates, by row and
 * then by column, each once. The ranges follow from a region and the tile
 * size, so they may hold far more coordinates than the sheet has tiles (a
 * whole sheet selected): the tiles are then looked through instead.
 */
export function tilesIn(view: View, ranges: TileRange[]): [number, number, Hash][] {
  const tiles = view.tiles ?? {};
  let list = tileLists.get(tiles);
  if (!list) {
    list = [];
    for (const [key, h] of Object.entries(tiles)) {
      const m = /^(-?\d+),(-?\d+)$/.exec(key);
      // only the keys a lookup by coordinates finds
      if (m && `${Number(m[1])},${Number(m[2])}` === key && h) list.push([Number(m[1]), Number(m[2]), h]);
    }
    tileLists.set(tiles, list);
  }
  const count = ranges.reduce((n, r) => n + Math.max(0, r.tx1 - r.tx0 + 1) * Math.max(0, r.ty1 - r.ty0 + 1), 0);
  const found = new Map<string, [number, number, Hash]>();
  if (count <= list.length) {
    for (const r of ranges) {
      for (let ty = r.ty0; ty <= r.ty1; ty++) for (let tx = r.tx0; tx <= r.tx1; tx++) {
        const h = tiles[`${tx},${ty}`];
        if (h) found.set(`${tx},${ty}`, [tx, ty, h]);
      }
    }
  } else {
    for (const t of list) {
      if (ranges.some((r) => t[0] >= r.tx0 && t[0] <= r.tx1 && t[1] >= r.ty0 && t[1] <= r.ty1)) found.set(`${t[0]},${t[1]}`, t);
    }
  }
  return [...found.values()].sort((a, b) => a[1] - b[1] || a[0] - b[0]);
}

export interface PageRenderOptions extends RenderOptions {
  /** Device pixels per unit. */
  scale: number;
  /** Only draw layers whose role is in this set (default: all). */
  roles?: Iterable<string>;
  /** Fill color behind the page (default white; null for transparent). */
  background?: string | null;
}

/** Device-pixel edge of one cached sheet chunk (1024×1024 RGBA = 4 MiB). */
const SHEET_CHUNK_PX = 1024;
/** Maximum decoded bytes kept in the per-document sheet chunk cache. */
const SHEET_CHUNK_BUDGET = 64 * 1024 * 1024;

/**
 * Renders pages, continuous flow regions and sheet regions of one document.
 *
 * A region with SVG images is drawn twice when it needs rasters of them
 * that were not drawn yet: the first pass finds the sizes the images are
 * drawn at (ResourceCache.settle).
 */
export class PageRenderer {
  readonly res: ResourceCache;
  readonly renderer: CanvasRenderer;
  private sheetChunks = new Map<string, OffscreenCanvas>();
  private sheetChunkBytes = 0;

  constructor(readonly doc: BdfDocument, opts: RenderOptions = {}, fontSet?: FontFaceSet, resources: ResourceOptions = {}) {
    this.res = new ResourceCache(doc, fontSet, resources);
    this.renderer = new CanvasRenderer(this.res, opts);
  }

  /** Let the fonts and images go: the document is not drawn any more. */
  dispose(): void {
    this.sheetChunks.clear();
    this.sheetChunkBytes = 0;
    this.res.dispose();
  }

  /**
   * Load everything a page needs. To draw it afterwards with drawPageSync,
   * pass a hold (ResourceCache.hold) and release it after drawing, so that
   * its images stay decoded in between.
   */
  async preparePage(page: Page, hold?: ImageHold): Promise<void> {
    await Promise.all(page.layers.map((l) => this.res.prepare(l.obj, hold)));
  }

  /** Load what extracting a page's text needs: everything but its images. */
  async preparePageText(page: Page): Promise<void> {
    await Promise.all(page.layers.map((l) => this.res.prepareText(l.obj)));
  }

  /**
   * Run draw, and again once the SVG rasters it asked for are drawn. The
   * region is cleared first when the background is transparent.
   */
  private async drawSettled(ctx: Ctx2D, opts: PageRenderOptions, region: Rect, draw: () => void): Promise<void> {
    this.res.takeMisses(); // those of draws run directly
    draw();
    const misses = this.res.takeMisses();
    if (!misses.length || !(await this.res.settle(misses))) return;
    if (opts.background === null) {
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(region.x, region.y, region.w, region.h);
      ctx.restore();
    }
    draw();
    this.res.takeMisses(); // rasters dropped meanwhile by other renders: the next render draws them
  }

  /** Run a render: prepare with a hold on the images, draw, release. */
  private async held(render: (hold: ImageHold) => Promise<void>): Promise<void> {
    const hold = this.res.hold();
    try {
      await render(hold);
    } finally {
      this.res.release(hold);
    }
  }

  /**
   * Draw one page into ctx. The canvas must be at least page.w*scale by page.h*scale;
   * the page origin is placed at (dx, dy) device pixels.
   */
  renderPage(ctx: Ctx2D, page: Page, opts: PageRenderOptions, dx = 0, dy = 0): Promise<void> {
    return this.held(async (hold) => {
      await this.preparePage(page, hold);
      const region = { x: dx, y: dy, w: page.w * opts.scale, h: page.h * opts.scale };
      await this.drawSettled(ctx, opts, region, () => this.drawPageSync(ctx, page, opts, dx, dy));
    });
  }

  drawPageSync(ctx: Ctx2D, page: Page, opts: PageRenderOptions, dx = 0, dy = 0): void {
    const roles = opts.roles ? new Set(opts.roles) : undefined;
    const limits = new UseLimits(); // of the render
    ctx.save();
    ctx.setTransform(opts.scale, 0, 0, opts.scale, dx, dy);
    ctx.beginPath();
    ctx.rect(0, 0, page.w, page.h);
    ctx.clip();
    if (opts.background !== null) {
      ctx.fillStyle = opts.background ?? "#ffffff";
      ctx.fillRect(0, 0, page.w, page.h);
    }
    for (const layer of page.layers) {
      if (roles && !roles.has(layer.role)) continue;
      this.renderer.draw(ctx, this.res.object(layer.obj), true, undefined, limits);
    }
    ctx.restore();
  }

  /**
   * Continuous layout of a flow view: body rectangles stacked vertically
   * (for a scroll view, its strips, without gaps).
   * Returns the y offset of each page's body and the total height, in units.
   */
  continuousLayout(view: View): { offsets: number[]; width: number; height: number } {
    const gap = view.kind === "scroll" ? 0 : view.continuous?.gap ?? 0;
    const offsets: number[] = [];
    let y = 0;
    let width = 0;
    for (const p of view.pages ?? []) {
      const b = p.body ?? { x: 0, y: 0, w: p.w, h: p.h };
      offsets.push(y);
      y += b.h + gap;
      width = Math.max(width, b.w);
    }
    return { offsets, width, height: Math.max(0, y - gap) };
  }

  /**
   * Draw the part of the continuous layout that intersects viewport (units) into ctx,
   * with viewport's top-left at device (0,0).
   */
  renderContinuous(ctx: Ctx2D, view: View, viewport: Rect, opts: PageRenderOptions): Promise<void> {
    return this.held((hold) => this.continuousHeld(ctx, view, viewport, opts, hold));
  }

  private async continuousHeld(ctx: Ctx2D, view: View, viewport: Rect, opts: PageRenderOptions, hold: ImageHold): Promise<void> {
    const pages = view.pages ?? [];
    const { offsets } = this.continuousLayout(view);
    const roles = opts.roles ?? ["body", "annotation"];
    const visible: number[] = [];
    pages.forEach((p, i) => {
      const b = p.body ?? { x: 0, y: 0, w: p.w, h: p.h };
      if (offsets[i] < viewport.y + viewport.h && offsets[i] + b.h > viewport.y) visible.push(i);
    });
    await Promise.all(visible.map((i) => this.preparePage(pages[i], hold)));
    const region = { x: 0, y: 0, w: viewport.w * opts.scale, h: viewport.h * opts.scale };
    await this.drawSettled(ctx, opts, region, () => this.drawContinuous(ctx, view, viewport, opts, visible, offsets, roles));
  }

  private drawContinuous(ctx: Ctx2D, view: View, viewport: Rect, opts: PageRenderOptions, visible: number[], offsets: number[], roles: Iterable<string>): void {
    const pages = view.pages ?? [];
    const limits = new UseLimits(); // of the render
    for (const i of visible) {
      const p = pages[i];
      const b = p.body ?? { x: 0, y: 0, w: p.w, h: p.h };
      ctx.save();
      ctx.setTransform(opts.scale, 0, 0, opts.scale, -viewport.x * opts.scale, (offsets[i] - viewport.y) * opts.scale);
      ctx.beginPath();
      ctx.rect(0, 0, b.w, b.h);
      ctx.clip();
      if (opts.background !== null) {
        ctx.fillStyle = opts.background ?? "#ffffff";
        ctx.fillRect(0, 0, b.w, b.h);
      }
      ctx.translate(-b.x, -b.y);
      const roleSet = new Set(roles);
      // the part of the page in the viewport, in page units
      const seen = { x: viewport.x + b.x, y: viewport.y - offsets[i] + b.y, w: viewport.w, h: viewport.h };
      for (const layer of p.layers) {
        if (!roleSet.has(layer.role)) continue;
        this.renderer.draw(ctx, this.res.object(layer.obj), true, seen, limits);
      }
      ctx.restore();
    }
  }

  /** Total size of a sheet in units, from its row/column runs. */
  sheetSize(view: View): { width: number; height: number } {
    const sum = (runs?: [number, number][]) => (runs ?? []).reduce((acc, [n, s]) => acc + n * s, 0);
    return { width: sum(view.cols), height: sum(view.rows) };
  }

  /**
   * Draw the region of a sheet that intersects viewport (units) into ctx,
   * with viewport's top-left at device (0,0). Draws gridlines when the view asks for them;
   * row/column headers and frozen panes are the viewer's job.
   */
  renderSheet(ctx: Ctx2D, view: View, viewport: Rect, opts: PageRenderOptions): Promise<void> {
    return this.held((hold) => this.sheetHeld(ctx, view, viewport, opts, hold));
  }

  private async sheetHeld(ctx: Ctx2D, view: View, viewport: Rect, opts: PageRenderOptions, hold: ImageHold): Promise<void> {
    if (typeof OffscreenCanvas !== "undefined" && opts.scale > 0 && typeof (ctx as unknown as { drawImage?: unknown }).drawImage === "function") {
      await this.sheetChunked(ctx, view, viewport, opts, hold);
      return;
    }
    const tile = tileSize(view);
    const tx0 = Math.floor(viewport.x / tile), ty0 = Math.floor(viewport.y / tile);
    const tx1 = Math.floor((viewport.x + viewport.w - 1e-6) / tile), ty1 = Math.floor((viewport.y + viewport.h - 1e-6) / tile);
    const keys = tilesIn(view, [{ tx0, ty0, tx1, ty1 }]);
    await Promise.all(keys.map(([, , h]) => this.res.prepare(h, hold)));
    const region = { x: 0, y: 0, w: viewport.w * opts.scale, h: viewport.h * opts.scale };
    await this.drawSettled(ctx, opts, region, () => this.drawSheet(ctx, view, viewport, opts, keys));
  }

  private async sheetChunked(ctx: Ctx2D, view: View, viewport: Rect, opts: PageRenderOptions, hold: ImageHold): Promise<void> {
    const s = opts.scale;
    const ox = Math.round(viewport.x * s);
    const oy = Math.round(viewport.y * s);
    const pw = Math.max(1, Math.ceil(viewport.w * s));
    const ph = Math.max(1, Math.ceil(viewport.h * s));
    const cx0 = Math.floor(ox / SHEET_CHUNK_PX);
    const cy0 = Math.floor(oy / SHEET_CHUNK_PX);
    const cx1 = Math.floor((ox + pw - 1) / SHEET_CHUNK_PX);
    const cy1 = Math.floor((oy + ph - 1) / SHEET_CHUNK_PX);
    const bgKey = opts.background === null ? "null" : (opts.background ?? "#ffffff");
    const scaleKey = s.toFixed(4);
    const tile = tileSize(view);

    // Determine which chunks are missing so we only prepare tiles for uncached chunks.
    const missing: { key: string; cx: number; cy: number; rect: Rect }[] = [];
    for (let cy = cy0; cy <= cy1; cy++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        const key = `${view.id}|${scaleKey}|${bgKey}|${cx},${cy}`;
        const hit = this.sheetChunks.get(key);
        if (hit) {
          // Refresh LRU order
          this.sheetChunks.delete(key);
          this.sheetChunks.set(key, hit);
        } else {
          missing.push({
            key, cx, cy,
            rect: { x: (cx * SHEET_CHUNK_PX) / s, y: (cy * SHEET_CHUNK_PX) / s, w: SHEET_CHUNK_PX / s, h: SHEET_CHUNK_PX / s },
          });
        }
      }
    }

    if (missing.length > 0) {
      const ranges: TileRange[] = missing.map(({ rect }) => ({
        tx0: Math.floor(rect.x / tile),
        ty0: Math.floor(rect.y / tile),
        tx1: Math.floor((rect.x + rect.w - 1e-6) / tile),
        ty1: Math.floor((rect.y + rect.h - 1e-6) / tile),
      }));
      const allKeys = tilesIn(view, ranges);
      await Promise.all(allKeys.map(([, , h]) => this.res.prepare(h, hold)));

      const chunkRegion = { x: 0, y: 0, w: SHEET_CHUNK_PX, h: SHEET_CHUNK_PX };
      const chunkBytes = SHEET_CHUNK_PX * SHEET_CHUNK_PX * 4;
      for (const item of missing) {
        const chunk = new OffscreenCanvas(SHEET_CHUNK_PX, SHEET_CHUNK_PX);
        const cctx = chunk.getContext("2d")!;
        const tx0 = Math.floor(item.rect.x / tile), ty0 = Math.floor(item.rect.y / tile);
        const tx1 = Math.floor((item.rect.x + item.rect.w - 1e-6) / tile), ty1 = Math.floor((item.rect.y + item.rect.h - 1e-6) / tile);
        const keys = tilesIn(view, [{ tx0, ty0, tx1, ty1 }]);
        await this.drawSettled(cctx, opts, chunkRegion, () => this.drawSheet(cctx, view, item.rect, opts, keys));
        this.sheetChunks.set(item.key, chunk);
        this.sheetChunkBytes += chunkBytes;
        while (this.sheetChunkBytes > SHEET_CHUNK_BUDGET && this.sheetChunks.size > 1) {
          const oldest = this.sheetChunks.keys().next().value;
          if (!oldest) break;
          this.sheetChunks.delete(oldest);
          this.sheetChunkBytes -= chunkBytes;
        }
      }
    }

    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    for (let cy = cy0; cy <= cy1; cy++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        const key = `${view.id}|${scaleKey}|${bgKey}|${cx},${cy}`;
        const chunk = this.sheetChunks.get(key);
        if (chunk) {
          ctx.drawImage(chunk, cx * SHEET_CHUNK_PX - ox, cy * SHEET_CHUNK_PX - oy);
        }
      }
    }
    ctx.restore();
  }

  private drawSheet(ctx: Ctx2D, view: View, viewport: Rect, opts: PageRenderOptions, keys: [number, number, string][]): void {
    const tile = tileSize(view);
    const s = opts.scale;
    const limits = new UseLimits(); // of the render
    ctx.save();
    ctx.setTransform(s, 0, 0, s, -viewport.x * s, -viewport.y * s);
    if (opts.background !== null) {
      ctx.fillStyle = opts.background ?? "#ffffff";
      ctx.fillRect(viewport.x, viewport.y, viewport.w, viewport.h);
    }
    if (view.gridlines) this.drawGridlines(ctx, view, viewport, s);
    for (const [tx, ty, h] of keys) {
      ctx.save();
      ctx.translate(tx * tile, ty * tile);
      ctx.beginPath();
      ctx.rect(0, 0, tile, tile);
      ctx.clip();
      // a region shows a part of a tile: the rest of its cells are skipped
      this.renderer.draw(ctx, this.res.object(h), true, { x: viewport.x - tx * tile, y: viewport.y - ty * tile, w: viewport.w, h: viewport.h }, limits);
      ctx.restore();
    }
    ctx.restore();
  }

  private drawGridlines(ctx: Ctx2D, view: View, vp: Rect, scale: number): void {
    ctx.save();
    ctx.strokeStyle = "#d9d9d9";
    ctx.lineWidth = 1 / scale;
    ctx.beginPath();
    const walkRuns = (runs: [number, number][] | undefined, from: number, to: number, line: (pos: number) => void) => {
      let pos = 0;
      for (const [n, size] of runs ?? []) {
        for (let i = 0; i < n; i++) {
          pos += size;
          if (pos > to) return;
          if (pos >= from) line(pos);
        }
      }
    };
    const { width, height } = this.sheetSize(view);
    const x1 = Math.min(vp.x + vp.w, width), y1 = Math.min(vp.y + vp.h, height);
    const snap = (v: number) => Math.round(v * scale) / scale + 0.5 / scale;
    walkRuns(view.cols, vp.x, x1, (x) => { ctx.moveTo(snap(x), vp.y); ctx.lineTo(snap(x), y1); });
    walkRuns(view.rows, vp.y, y1, (y) => { ctx.moveTo(vp.x, snap(y)); ctx.lineTo(x1, snap(y)); });
    ctx.stroke();
    ctx.restore();
  }
}
