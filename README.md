# PrintDeck

Self-hosted 3D print management for Bambu Lab printers. One Docker container, made to run as a custom app on TrueNAS SCALE.

- **Printers**: live status, temperatures, progress, camera and AMS slots over your LAN. Pause, resume, stop, light and speed.
- **Filament**: spool stock with price and remaining weight, linked to AMS slots, deducted automatically after each print.
- **Prints**: every print is logged with duration, filament and cost. A queue of sliced files you start from the app.
- **Library**: STL, 3MF, STEP and G-code files with thumbnails, a 3D preview for STL, tags and projects.
- **Costs and orders**: filament, electricity and machine cost per print. Customers, quotes and orders with margin.
- **Maintenance**: schedules by print hours or days, a maintenance log, and spare parts stock.

- **Plate is clear, start the next one**: when a print ends, the notification links to a page where you confirm the plate is empty; one tap starts the next job that is ready. The dashboard has the same button per printer.
- **Inbox folder**: files saved to the `inbox` folder inside the data folder (for example `/mnt/tank/apps/printdeck/inbox`) are moved into the Library, and sliced files are queued. Share that folder over SMB in TrueNAS and export from the slicer straight into it.
- **Prints started from the slicer keep their file**, so they can be printed again from the history.
- **Check finished prints**: a list of prints whose result, filament use and order you have not confirmed yet.
- **Orders to queue**: choose a file per order item and queue everything the order needs in one step; the order follows its prints to "in progress" and "done".
- **Which spool to fetch**: when a queued print lacks filament, the queue says which spool to load and where it is stored.
- **Search everything** with Ctrl+K, and a phone layout that can be added to the home screen.
- **Smart queue**: each queued print shows whether it can start now: printer free, right filament loaded, enough left on the spool.
- **Scheduled starts**: start a queued print by itself at a set time. It is skipped, with a notification, if the printer is busy or offline, the filament is wrong, or another print has run on the printer since you scheduled it.
- **Print again** from the history, and **failure statistics** per printer, material and file.
- **Bambu RFID spools** are recognised when loaded, linked to their slot and added to your filament if new (can be turned off under Settings).
- **Spool labels with QR codes**: print labels and scan one with your phone to open the spool and link it to a slot.
- **Price history**: what each filament has cost per kilo over time.
- **Failure reasons**: when a print fails, the printer's error is saved on the print record in plain words, and included in the notification. The texts are downloaded from Bambu Lab's public error list and cached; without internet access the app shows the error code instead.
- **Notifications**: phone push (ntfy), Discord, email or a webhook when a print finishes, fails, or a spool runs low. Set up under Settings.
- **Reorder list**: filaments that are low or used up, with a link to where you buy them.

It talks to the printers directly (MQTT, FTPS and the camera stream). It does not use Bambu's cloud.

## Install on TrueNAS SCALE

1. Create a dataset for the app's data, for example `tank/apps/printdeck`.
2. Build the image. Pushing this repository to GitHub runs `.github/workflows/docker.yml`, which publishes
   `ghcr.io/<your-user>/printdeck:latest`. Make the package public under the repository's Packages settings,
   or add registry credentials in TrueNAS.
3. In TrueNAS go to **Apps → Discover Apps → ⋮ → Install via YAML**, paste `docker-compose.yml`, and change the
   image name and the dataset path.
4. Open `http://<truenas-ip>:8080` and choose a password.

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `8080` | Web port inside the container |
| `DATA_DIR` | `/data` | Database, model files and thumbnails |
| `ADMIN_PASSWORD` | unset | Sets the password on first start instead of the setup screen |
| `MAX_UPLOAD_MB` | `2048` | Largest file upload |
| `TZ` | UTC | Time zone |

The app is meant for your LAN. To reach it from outside, put it behind a VPN or a reverse proxy with HTTPS.

**Backups**: snapshot the dataset. Settings → Backup also downloads a copy of the database.
Printer access codes are stored in the database, so treat backups as sensitive.

## Connect a printer

On the printer's screen, find the **IP address**, **serial number** and **LAN access code** (Settings → Network / WLAN,
and Settings → Device), then add the printer under Printers.

- Monitoring works with LAN access enabled.
- **Control** (pause, stop, starting prints) on current firmware needs **LAN Only Mode** with **Developer Mode** turned on.
  Without it the printer ignores commands from third-party software.
- The printer shows its camera to one app at a time. If the camera view is open in Bambu Studio, OrcaSlicer or Bambu Handy, PrintDeck gets no picture until you close it there.
- TrueNAS must be able to reach the printer on ports 8883 (status), 990 (file upload) and 6000 or 322 (camera).

## Printing from the app

Slice in Bambu Studio or OrcaSlicer and export the sliced plate (**File → Export → Export plate sliced file**, a
`.gcode.3mf`). Upload it to the Library, choose **Add to queue**, then **Start** under Prints. You choose which AMS slot
each filament comes from. Jobs never start on their own: you confirm the build plate is clear each time.

Prints started from Bambu Studio, OrcaSlicer or the printer's screen are logged too. PrintDeck reads the sliced file
from the printer's storage to get the filament use per colour and a cover image. Printers do not always expose that
file; when they don't, usage falls back to the AMS "remaining" reading, which only exists for spools with a Bambu RFID
tag. For other spools, open the print and enter the grams.

## Development

```bash
npm install && npm --prefix web install
npm run mock                                   # simulated printer: 127.0.0.1, serial 01P00A000000001, code 12345678
BAMBU_FTP_PORT=9990 npm run dev                # API on :8080
npm --prefix web run dev                       # UI with hot reload on :5173
```

Requires Node 22.18 or newer (the server runs TypeScript directly and uses the built-in SQLite).

## Status

Developed and tested against the simulated printer in `mock/`, which follows the Bambu LAN protocol as documented by the
community. It has not yet been verified on physical printers; the camera and print-start details differ between
models and firmware versions, so report what you see.
