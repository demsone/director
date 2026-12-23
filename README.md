# Director

Local, model-agnostic workspace for photography and design critique. Available as a Mac app and as a web version; both show the same data.

## Open Director

**Mac app:** open **Director** from Applications (or the Dock). Everything runs inside the app.

**Web version:** double-click **`Director.command`** in this folder. It opens Director in your browser at http://127.0.0.1:4747. Keep the launcher window open while you use it; close it to stop. The first launch installs and builds, which takes about a minute.

If one is already open, the other simply connects to it. Your feedback, comparisons, projects and prompts are shared.

Requires LM Studio (or another OpenAI-compatible server) running locally for model features. Set the server URL and models in **Settings → Model**. The web version also needs Node.js 22.13 or newer.

## Contact Sheets (shop selection)

Contact Sheets choose photos for the shop's collections.

1. **Settings → Contact Sheets:** set the shop folder (the one that contains `Collections/<collection>/Selects`), the house-rules file, and the shop brief. Create one token per agent.
2. **Create a sheet:** pick a collection. Director makes `Collections/<collection>/Contact-Sheets/<title>/`, or uses a folder you choose. Put photos there and use **Scan folder**. Photos are linked in place, never copied or moved.
3. **Ask an agent:** connect Claude Code or Codex to `http://director.localhost/mcp` with its token (copy the setup from Settings), then paste the request from the sheet's **Brief & agents** tab. The agent gives every photo pick, maybe or reject, with a reason, collection fit, fixes before printing, the largest print size, and a paper.
4. **Decide:** open each photo to select or decline it, tick fixes as you do them, and read earlier notes from past chats. **Ask for a re-check** after editing.
5. **Approve selection:** optionally copies the selected originals into the collection's `Selects` folder. It never overwrites or deletes anything.

Agents can read sheets, look at photos and submit reviews or re-checks. They cannot approve, move, copy or delete anything. Director must be open for agents to connect.

## Retouch (darkroom fixes)

Retouch fixes a photograph with AI image services, through the Retouch Engine (a background service shared with the other apps, which must be running). It never regenerates the scene.

- **Focus & noise:** Refocus (free, on this Mac), Sharpen (AI focus restoration through a service), Denoise.
- **Clean up:** Dust & Scratches (film scans), Sensor Spots (found automatically), Fix Fringing, Paint & Fix (paint an area, say what to do).
- **Tone & shape:** Highlights / Shadows, Straighten / Perspective, Restore Old Photo.
- **Your words:** Fix (one fix in plain words).
- **Size & output:** Upscale 2×/4× (Venice), Print Ready (exact pixels for 8×10 to A1 at 300 ppi; large photos are resized free on this Mac, small ones are first AI-upscaled with Venice), Remove Background.
- **Ask Director:** the local vision model (Settings → Model) looks at the photo and suggests fixes; click one to select it.
- **Send to Darkroom:** opens the photo or a version in Director for photography feedback.

1. **Settings → Image Services:** use **Copy MISE's settings**, or paste a Venice key. ChatGPT through Codex works with no key if Codex is signed in.
2. **Retouch → Add photos…** links photos from Finder in place. Originals are never changed.
3. Each fix is a new version (Sharpen, Fix and Paint & Fix keep the exact pixel size and format). Pick a version on the strip to fix it further, compare **Before / After**, check at **100%**, then **Save next to original** (never overwrites).

**Refocus** is for a small focus miss. It runs Restormer's defocus-deblurring model (MIT licence, trained on real in-focus/out-of-focus pairs) on the Mac's GPU, at full resolution, in 16 bits. It undoes the blur and redraws nothing, so eyes, faces and patterns cannot change; the gain is real but modest. **How soft is it?**: Normal (start here) works at the model's own scale (about 1680 px), Slight at twice that, Strong smaller; Strength 25–150%. About 30 s for a 16 MP photo. One-time setup from Retouch (**Set up Refocus**): the model (105 MB, from the authors' GitHub release) and PyTorch, kept in `~/Library/Application Support/Director/refocus/`; after that it works offline. Sharpen goes through an image service that redraws the photo from a 2048 px copy: stronger, but faces and fine patterns can drift.

**Upscaling a raw file:** use Lightroom's Enhance → Super Resolution (free, 2×, keeps the raw editable as a DNG). Venice's upscaler works from a 2048 px copy (up to 4096 px). A local Real-ESRGAN upscaler was tried and removed: its textures came out smooth and plastic. ChatGPT cannot upscale: its image tool returns at most about 1536 px.

**Zoom:** scroll to zoom where the pointer is, drag to move. ⌘+ / ⌘− step, ⌘0 fit, ⌘1 or Z 100% (one photo pixel per screen pixel), 5 = 50%, 2 = 200%, arrows move, double-click toggles fit / 100%. Before / After keeps both sides locked at any zoom; `\` flips between them. The full-size file is shown when zoomed (NEF and TIFF are rendered once to a full-size copy for viewing).

**Files:** a fix of a NEF (or any raw) or a TIFF is saved as a 16-bit TIFF (ZIP compressed, the source's colour profile embedded); JPEG stays JPEG. Fixes keep the exact pixel size. The AI services work from a 2048 px sRGB copy, so the real detail added is at about that resolution.

**Lightroom (Edit In):** in Lightroom Classic, Settings → External Editing → Additional External Editor: Application = Director, File Format TIFF, Colour Space ProPhoto RGB (or Adobe RGB), Bit Depth 16 bits/component, Resolution 300; save it as a preset (e.g. "Director"). Then right-click a photo → Edit In → Director, choose Edit a Copy with Lightroom Adjustments. Director opens it in Retouch; fix it, pick the version and press **Send back to Lightroom**. That replaces the `-Edit.tif` Lightroom made (Director keeps a copy of it as received), and Lightroom shows the fix stacked with your NEF.

Versions live in `~/Library/Application Support/Director/retouch/`; keys in the Retouch Engine's `providers.json`.

## Where things live

- `app/` — the application: interface in `app/src`, local server in `app/server`, Mac app wrapper in `app/electron`.
- `~/Library/Application Support/Director/` — your database and image previews, shared by both versions. Never committed.
- `docs/`, `assets/` — product brief, design notes, fonts, icons and reference screenshots.

## Development

```bash
cd app && npm run dev
```

Rebuild the Mac app (output in `app/release/`, then copy `Director.app` to Applications):

```bash
cd app && npm run package:mac
```
