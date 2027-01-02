# PrintDeck

Self-hosted 3D print management for Bambu Lab printers. One Docker container, made to run as a custom app on TrueNAS SCALE.

- **Printers**: live status, temperatures, progress, camera and AMS slots over your LAN. Pause, resume, stop, light and speed.
- **Filament**: spool stock with price and remaining weight, linked to AMS slots, deducted automatically after each print.
- **Prints**: every print is logged with duration, filament and cost. A queue of sliced files you start from the app.
- **Library**: a list of projects. Each holds its files with all their versions, photos, notes and to-dos, and says what makes one complete product.
- **To-dos**: one list sorted by due date. Type a to-do and press Enter, tick it off in the list, or open it for its steps, notes and model. To-dos for a batch of models can come from a batch file.
- **Costs and orders**: filament, electricity and machine cost per print. Customers, quotes and orders with margin.
- **Maintenance**: schedules by print hours or days, a maintenance log, and spare parts stock.

- **Plate is clear, start the next one**: when a print ends, the notification links to a page where you confirm the plate is empty; one tap starts the next job that is ready. The dashboard has the same button per printer.
- **Inbox folder**: files saved to the `inbox` folder inside the data folder (for example `/mnt/tank/apps/printdeck/inbox`) are moved into the Library, and sliced files are queued. Share that folder over SMB in TrueNAS and export from the slicer straight into it.
- **Prints started from the slicer keep their file**, so they can be printed again from the history.
- **Check finished prints**: a list of prints whose result, filament use and order you have not confirmed yet.
- **Orders to queue**: choose a file per order item and queue everything the order needs in one step; the order follows its prints to "in progress" and "done".
- **Which spool to fetch**: when a queued print lacks filament, the queue says which spool to load and where it is stored.
- **Search everything** with Ctrl+K, and a phone layout that can be added to the home screen.
- **Several plates**: tick the plates of a sliced file to print and queue them in one step, each as its own print. Orders and the price calculator count every plate that a product needs.
- **Choose the filament**: pick a spool in stock, or a loaded slot, when you add a print to the queue or while it waits there. The print then only starts by itself with that filament. Without a choice, the closest match is used.
- **Smart queue**: each queued print shows whether it can start now: printer free, right filament loaded, enough left on the spool.
- **Scheduled starts**: start a queued print by itself at a set time. It is skipped, with a notification, if the printer is busy or offline, the filament is wrong, or another print has run on the printer since you scheduled it.
- **The right printer**: PrintDeck reads which printer a file was sliced for, and only starts it there. P1 and X1 models can print each other's files.
- **Print again** from the history, and **failure statistics** per printer, material and file.
- **Bambu RFID spools** are recognised when loaded, linked to their slot and added to your filament if new (can be turned off under Settings).
- **Spool labels with QR codes**: print labels and scan one with your phone to open the spool and link it to a slot.
- **Price history**: what each filament has cost per kilo over time.
- **Failure reasons**: when a print fails, the printer's error is saved on the print record in plain words, and included in the notification. The texts are downloaded from Bambu Lab's public error list and cached; without internet access the app shows the error code instead.
- **Notifications**: phone push (ntfy), Discord, email or a webhook when a print finishes, fails, or a spool runs low. Set up under Settings.
- **Reorder list**: filaments that are low or used up, with a link to where you buy them.

It talks to the printers directly (MQTT, FTPS and the camera stream). It does not use Bambu's cloud.

### More

- **Timelapse and final photo**: per printer, a timelapse of each print and a photo of the result on the print's record (and as a push message with ntfy).
- **Picture check**: an optional, simple comparison of camera frames that warns when the picture changes sharply or freezes during a print. It is not a trained failure detector and can raise false alarms.
- **Start by itself**: optionally start the next job when a printer is free, its plate is marked clear and the right filament is loaded. With several printers, a job without a chosen printer goes to the one whose loaded filament is closest in colour, then to the least used one. Start options from the last successful print of a file are reused.
- **Drying and weighing**: per-material limits for how long a spool may sit out before drying, a "Dried today" button, AMS dryness on the printer page, and setting what is left from a scale reading.
- **Spool list**: quick filters (low, in a printer, on the shelf, to dry, never used), grouping by material, brand or location, sorting, and actions on several spools at once: move, mark as dried, print labels, archive or delete. Opening a spool shows the prints it was used for and how long it lasts at the current pace.
- **Colour overview**: every spool as a ring in its colour, grouped by material.
- **Price calculator**: price a sliced file from filament, electricity, machine time, your time and markup, and turn it into a quote.
- **Quotes and invoices**: download a PDF with your name, logo (PNG or JPEG) and payment details, or print the page.
- **Customer status link**: a page a customer can open without signing in, showing the order's status and items, never prices.
- **Measured electricity**: read a Shelly or Tasmota plug at the start and end of each print.
- **File versions**: a file with a known name (uploaded, or saved to the inbox folder) becomes a new version, with a note on what changed. You can go back to an earlier version at any time.
- **Complete prints**: name the plates, from one or several files, and the bought parts that make one product ("Full kit", "Spare ring"), with how many of each and how many pieces a plate makes.
- **Builds**: "Print complete" queues every plate for the number you want and follows them together. If a plate fails, only that plate is missing. A build keeps the file versions it started with.
- **Stock**: a finished build adds its products to the stock and takes the bought parts out of the parts stock. Orders use what is in stock first, and a delivered order takes its products out.
- **Real cost**: what a finished product cost, failed prints and bought parts included, next to its selling price.
- **Finding things**: the library can be searched, filtered, grouped and sorted by category, status, tag, filament, print time, cost, price, margin, stock, failure rate and more, and you choose the columns. Prints, orders, customers and to-dos have a search box too.
- **Automatic backups**: a nightly copy of the database (and optionally the model files) to `/data/backups`, or to another dataset mounted at the path in `BACKUP_DIR`.
- **Home Assistant**: printer status, progress, time left and temperatures over MQTT, found by Home Assistant's MQTT discovery.
- **Several users**: extra sign-ins with a user name; viewers can look but not change anything.

**Upgrading from a version without projects for every file**: the first start moves the library into projects. Files that are in a project stay there, the rest are put together by name, and files with the same name become versions. A copy of the database from before is kept as `printdeck-before-projects.db` in the backup folder.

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

### H3C

Choose **H3C** as the model. PrintDeck shows the nine slots of its AMS 3H and starts prints on them.

- Turn on **LAN Only Liveview** on the printer to see its camera.
- When the printer reports the nozzle size of each tool, a slot whose tool has another size than the file was sliced for is not used.
- Prints from the external inputs on the tools are not supported; start those in Bambu Studio.
- The slot behind the 2.85 mm tool is not told apart from the others. With TPU loaded in more than one slot, check the slot before you start.
- A print started in Bambu Studio is logged, but its filament has to be added by hand if the printer does not give out the file.

## Printing from the app

Slice in Bambu Studio or OrcaSlicer and export the sliced plate, or all plates in one file (**File → Export → Export
plate sliced file** or **Export all plates' sliced file**, a `.gcode.3mf`). Upload it to the Library, choose **Add to queue**, then **Start** under Prints. You choose which AMS slot
each filament comes from. Jobs never start on their own: you confirm the build plate is clear each time.

Prints started from Bambu Studio, OrcaSlicer or the printer's screen are logged too. PrintDeck reads the sliced file
from the printer's storage to get the filament use per colour and a cover image. Printers do not always expose that
file; when they don't, usage falls back to the AMS "remaining" reading, which only exists for spools with a Bambu RFID
tag. For other spools, open the print and enter the grams.

## To-dos from a batch file

A batch file is a zip named `something.todo.zip`. Save it to the inbox folder, or choose **Import batch** on the To-dos page.
It holds `todos.json` and any model files the to-dos refer to, which are added to the Library:

```json
{ "source": "Batch 03", "todos": [{
  "ref": "makerworld/my-lamp", "title": "Print, check and publish: My lamp", "due_date": "2027-01-15",
  "details": "Free text", "file": "my-lamp.3mf",
  "plates": [{ "name": "Shade", "hours": 1.5, "grams": 40 }],
  "steps": [{ "group": "Fit checks", "text": "The shade clips on by hand" }] }] }
```

Another program can send a batch file with an upload key, made under Settings → Workflow. The key can do nothing else:

```bash
curl -H "Authorization: Bearer $KEY" -F file=@batch.todo.zip http://<truenas-ip>:8080/api/todos/import
```

`ref` identifies a to-do. Importing the same one again updates it and keeps ticked steps, notes and whether it is done.

## Development

```bash
npm install && npm --prefix web install
npm run mock                                   # simulated printer: 127.0.0.1, serial 01P00A000000001, code 12345678
MOCK_MODEL=H3C MOCK_HOST=127.0.0.2 npm run mock # a simulated H3C beside it: 127.0.0.2, serial 32X00A000000001, same code
BAMBU_FTP_PORT=9990 npm run dev                # API on :8080
npm --prefix web run dev                       # UI with hot reload on :5173
```

Requires Node 22.18 or newer (the server runs TypeScript directly and uses the built-in SQLite).

### Tests

```bash
npm run typecheck
npm test
```

The tests start the app on a free port with an empty data folder, and one of them runs a whole print on the simulated printer. They also run on GitHub for every pull request and push to `main`.

## Status

Developed and tested against the simulated printer in `mock/`, which follows the Bambu LAN protocol as documented by the
community. It has not yet been verified on physical printers; the camera and print-start details differ between
models and firmware versions, so report what you see.
