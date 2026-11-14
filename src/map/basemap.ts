/**
 * Basemap: OpenFreeMap "dark" (keyless vector tiles, OpenMapTiles schema), re-tinted at load time from the
 * app's design tokens so the neutral grey style becomes a cool ink-blue night map that recedes behind the
 * route and forecast layers.
 */
import type { LayerSpecification, StyleSpecification } from 'maplibre-gl';
import { mixHex, rgba, type MapTheme } from './theme';

export const BASEMAP_STYLE_URL = 'https://tiles.openfreemap.org/styles/dark';
export const BASEMAP_GLYPHS_URL = 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf';
/** Font stacks that exist on the OpenFreeMap glyph server. */
export const FONT_REGULAR = ['Noto Sans Regular'];
export const FONT_BOLD = ['Noto Sans Bold'];

type AnyPaint = Record<string, unknown>;

/** Mutates and returns the fetched style with the night-drive palette applied. Unknown layers are left alone. */
export function restyleBasemap(style: StyleSpecification, theme: MapTheme): StyleSpecification {
  const land = mixHex(theme.bg, theme.surface, 0.55);
  const water = mixHex(theme.bg, '#0a2038', 0.42);
  const green = mixHex(land, '#123026', 0.3);
  const roadMinor = theme.lineSoft;
  const roadMajor = mixHex(theme.lineSoft, theme.line, 0.6);
  const motorway = mixHex(theme.line, theme.textFaint, 0.35);
  const casing = theme.bg;
  const halo = rgba(theme.bg, 0.85);

  const layers: LayerSpecification[] = [];
  for (const layer of style.layers) {
    const id = layer.id;
    const paint = ((layer as { paint?: AnyPaint }).paint ??= {}) as AnyPaint;
    const set = (patch: AnyPaint) => Object.assign(paint, patch);

    // Too detailed / too noisy for a route-scale instrument map.
    if (id === 'building' || id.startsWith('road_oneway') || id.startsWith('aeroway') || id === 'highway_path') continue;

    if (layer.type === 'background') set({ 'background-color': land });
    else if (id === 'water') set({ 'fill-color': water });
    else if (id === 'waterway') set({ 'line-color': water });
    else if (id.startsWith('landcover_ice') || id === 'landcover_glacier') set({ 'fill-color': mixHex(land, theme.text, 0.06) });
    else if (id === 'landuse_residential') set({ 'fill-color': mixHex(land, theme.surface2, 0.6), 'fill-opacity': 0.5 });
    else if (id === 'landcover_wood' || id === 'landuse_park') {
      delete paint['fill-pattern'];
      set({ 'fill-color': green });
    } else if (id === 'road_area_pier') set({ 'fill-color': land });
    else if (id === 'road_pier') set({ 'line-color': land });
    else if (id === 'highway_minor') set({ 'line-color': roadMinor });
    else if (id === 'highway_major_casing' || id === 'highway_motorway_casing') set({ 'line-color': casing });
    else if (id === 'highway_major_inner' || id === 'highway_major_subtle') set({ 'line-color': roadMajor });
    else if (id === 'highway_motorway_inner' || id === 'highway_motorway_subtle') set({ 'line-color': motorway });
    else if (id.startsWith('railway') && id.endsWith('dashline')) set({ 'line-color': land });
    else if (id.startsWith('railway')) set({ 'line-color': theme.lineSoft });
    else if (id.startsWith('boundary_')) set({ 'line-color': mixHex(theme.line, theme.textFaint, 0.25), 'line-opacity': 0.8 });
    else if (id === 'water_name') set({ 'text-color': mixHex(water, theme.precip, 0.4), 'text-halo-color': rgba(theme.bg, 0.6), 'text-halo-width': 1 });
    else if (id.startsWith('highway_name')) set({ 'text-color': theme.textFaint, 'text-halo-color': halo, 'text-halo-width': 1 });
    else if (id === 'place_city_large' || id === 'place_city') {
      set({ 'text-color': mixHex(theme.textDim, theme.text, 0.5), 'text-halo-color': halo, 'text-halo-width': 1.4 });
    } else if (id === 'place_state' || id.startsWith('place_country')) {
      set({ 'text-color': mixHex(theme.textFaint, theme.line, 0.3), 'text-halo-color': halo, 'text-halo-width': 1 });
      const layout = ((layer as { layout?: AnyPaint }).layout ??= {}) as AnyPaint;
      layout['text-letter-spacing'] = 0.18;
    } else if (id.startsWith('place_')) set({ 'text-color': theme.textDim, 'text-halo-color': halo, 'text-halo-width': 1.2 });

    // The dark style's sprite has no dot icon for its place layers; drop the reference instead of warning per tile.
    if (id.startsWith('place_')) delete ((layer as { layout?: AnyPaint }).layout ?? {})['icon-image'];

    layers.push(layer);
  }

  // The dark style declares a shaded-relief raster source it never draws; drop it to avoid a dangling source.
  const sources = { ...style.sources };
  const used = new Set(layers.map((l) => (l as { source?: string }).source).filter(Boolean));
  for (const key of Object.keys(sources)) if (!used.has(key)) delete sources[key];

  return { ...style, sources, layers };
}

/** Minimal style used if the OpenFreeMap style cannot be fetched (offline): the route and forecast still draw. */
export function fallbackStyle(theme: MapTheme): StyleSpecification {
  return {
    version: 8,
    glyphs: BASEMAP_GLYPHS_URL,
    sources: {},
    layers: [{ id: 'background', type: 'background', paint: { 'background-color': mixHex(theme.bg, theme.surface, 0.55) } }],
  };
}

/** Id of the first basemap symbol layer: the forecast raster is inserted below it so place labels stay legible. */
export function firstSymbolLayerId(style: StyleSpecification | undefined): string | undefined {
  return style?.layers.find((l) => l.type === 'symbol')?.id;
}

/** Id of the first road layer: the forecast field sits under the road network so the map still reads as a map. */
export function firstRoadLayerId(style: StyleSpecification | undefined): string | undefined {
  return style?.layers.find((l) => l.id.startsWith('highway_') || l.id.startsWith('road_'))?.id ?? firstSymbolLayerId(style);
}
