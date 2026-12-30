# MapFill

Bucket-fill countries, regions, districts, cities and your own areas on an OpenStreetMap map, then export a PNG. Static files, no build step.

## Turn on boundary lookup (required once)

Boundary shapes come from the public Nominatim server, which is donated and limited.
Read its [usage policy](https://operations.osmfoundation.org/policies/nominatim/) first. In short:

- At most **1 request per second for the whole site, all visitors combined**. The app can only limit each open tab.
- Only for moderate, user-triggered use. No bulk or systematic lookups, no autocomplete.
- Keep the attribution. Data is under ODbL.
- The service must be switchable off: empty `geocoderUrl` in `config.json` (it is read on every page load).
- You, as the developer, are responsible for compliance. The policy can change and access can be withdrawn.
- If the site gets popular, run your own Nominatim or use a commercial provider with the same API.

If that works for you, put this in `config.json`:

```json
"geocoderUrl": "https://nominatim.openstreetmap.org"
```

The app also uses the public [Overpass API](https://wiki.openstreetmap.org/wiki/Overpass_API) (which areas contain a point)
and [OSM tiles](https://operations.osmfoundation.org/policies/tiles/) (base map). Both are shared services with their own limits.
All three URLs are in `config.json`.

## Run and publish

- Locally: `python3 -m http.server`, then open http://localhost:8000. Opening `index.html` directly does not work.
- GitHub Pages: push these files to a repository, then Settings → Pages → Deploy from a branch → `main`, `/ (root)`.

## Use

| Action | How |
|---|---|
| Hand / Fill / Area tool | `H` / `B` / `P` |
| Erase | `E`, the Erase button, or right-click with Fill |
| Finish a custom area | click the first point, `Enter`, or Finish |
| Undo | `Ctrl+Z` |
| Export | Export PNG, drag the crop box, Download |

Work is saved in the browser. **Save** / **Open** moves it between machines as a JSON file.

## How scales work

Each scale stores only what you paint on it.

- Coarser fills show through on finer scales.
- On a coarser scale, an area looks filled if anything inside it is filled. Nothing is written for it.
- If the fills inside have different colors, the most common one wins (ties: newest).
- A direct fill on the current scale always wins.
- A custom area that crosses borders lights up each parent found under its middle and up to four corners.

## Limits

- Scales map to OSM `admin_level`: country 2; region 4, 3 or 5; district 6 or 5; city 8 or 7, else a town boundary or level 9.
  What these mean differs by country (in Poland: województwo, powiat, town or gmina). Edit `pickChain` in `geo.js` to change it.
- Borders are simplified, so neighbours can show hairline gaps when zoomed far in.
- The exported base map uses the tiles on screen, so at 2× or 3× it is softer than the shapes.
