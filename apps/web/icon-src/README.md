# App icons

The sources of the icons in `public/`: `../public/favicon.svg` (a rounded square, also the favicon) and
`icon-maskable.svg` (full bleed, with the mark inside the 80% safe zone that Android and iOS crop to their own
shape). They live outside `public/` so the build does not ship them twice. After changing either, regenerate the
PNGs from `apps/web` with [rsvg-convert](https://gitlab.gnome.org/GNOME/librsvg):

```bash
rsvg-convert -w 192 -h 192 public/favicon.svg -o public/icons/icon-192.png
rsvg-convert -w 512 -h 512 public/favicon.svg -o public/icons/icon-512.png
rsvg-convert -w 512 -h 512 icon-src/icon-maskable.svg -o public/icons/icon-maskable-512.png
rsvg-convert -w 180 -h 180 icon-src/icon-maskable.svg -o public/icons/apple-touch-icon.png
```

Then bump `VERSION` in `public/sw.js`, which caches `favicon.svg` and `icon-192.png`.
