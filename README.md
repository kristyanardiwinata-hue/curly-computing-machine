# CNCDeck

A touch-friendly CNC controller for **GRBL** machines (and GRBL-compatible boards such as grblHAL and FluidNC) that runs in a web browser. It's laid out for an **iPad** but works on desktop and phones too. It's similar in spirit to OpenBuilds CONTROL: connect, home, jog, set zero, probe, load G-code, preview the toolpath in 3D, and run the job.

## Features

- **Position readout:** work and machine coordinates, zero per axis or all axes, tap a value to set it, and go to zero (lifts to a safe Z first).
- **Jogging:** XY pad with diagonals, Z buttons, steps from 0.01 to 100 mm and an adjustable feed. *Step* mode moves one step per tap. *Hold* mode jogs while you press and stops the moment you let go (uses GRBL's `$J=` jog plus jog-cancel). On desktop you can also jog with the arrow keys and PgUp/PgDn.
- **Job streaming:** uses GRBL's character-counting protocol, so the controller's buffer stays full without overflowing. You get Run, Hold/Resume and Stop, a progress bar, elapsed time and time remaining. If GRBL reports an error the job pauses so you can decide what to do.
- **3D toolpath viewer:** drag with one finger to orbit, use two fingers to pan and pinch to zoom. Top, front, side and 3D views. Finished cuts turn green and the tool position is shown live.
- **Machine controls:** Home, Unlock, Soft reset, spindle CW/CCW/off, flood and mist coolant, and live feed, rapid and spindle overrides.
- **Alarms and errors:** shown in plain English, with Home and Unlock buttons right on the alarm banner.
- **Z probe:** works with a touch plate. Set the plate thickness, distance, feed and retract. A probe-input light lets you test the clip first.
- **Macros:** your own G-code buttons. You can edit, colour, import and export them.
- **GRBL settings editor:** reads `$$` and labels each setting with its name and unit.
- **Console:** with command history and quick buttons for `$$ $# $G $I $C`.
- **Installable on iPad:** use Share → Add to Home Screen. The screen stays awake while a job runs.
- **Built-in GRBL simulator:** try everything safely without a machine.

## Connecting to a machine

iPad Safari can't talk to USB serial devices directly. So CNCDeck has four ways to connect:

| Mode | Use it when | How |
|---|---|---|
| **Bridge** | iPad, or any browser | Run the included bridge on a computer or Raspberry Pi that is plugged into the controller by USB. Then open the page from that machine. |
| **USB** | Chrome or Edge on a desktop | Connects straight to the controller with Web Serial. No bridge needed. |
| **Network** | Wi-Fi controllers such as FluidNC | Connects by WebSocket, for example `ws://fluidnc.local:81`. |
| **Simulator** | Learning the app, checking a job | An emulated GRBL 1.1 controller that runs in the browser. |

### Running the bridge (Raspberry Pi, Mac, Windows or Linux)

You need Node.js 18 or newer.

```bash
git clone <this repo> cncdeck && cd cncdeck
npm install
npm start            # or: PORT=8080 HOST=0.0.0.0 npm start
```

The bridge prints its network address, for example `http://192.168.1.50:8080`. Open that address in Safari on the iPad and tap **Connect → Bridge**. Then tap **Refresh**, pick the serial port (`/dev/ttyUSB0`, `/dev/ttyACM0`, `COM3`…), set the baud rate (GRBL default is 115200) and tap **Connect**.

Notes:
- On Linux, add your user to the `dialout` group so the bridge can open serial ports: `sudo usermod -aG dialout $USER` (then log out and back in).
- Only one browser can control the port at a time. If a second device connects, it's asked whether to take over.
- If the iPad goes to sleep, the bridge notices within about 10 seconds and releases the port.
- Load the page from the bridge itself (plain `http://`). A page served over `https://` is not allowed to open a `ws://` connection to the bridge.

## Using it

1. **Connect**, then **Home** (or **Unlock** if your machine has no homing switches).
2. Jog to the corner or centre of your stock and tap **Zero XY**. For Z, either use the **Probe** tab or jog down to the surface and tap **Zero** next to Z.
3. **Open** a G-code file (or drag it onto the viewer). Check the outline and depths in the preview.
4. Tap **Run**. Use **Hold** to pause, then **Resume**. **Stop** feed-holds the machine and then resets it.

Try **Load demo** with the **Simulator** to see the whole flow.

## Project layout

```
public/              static web app (no build step, plain ES modules)
  index.html
  css/app.css
  js/app.js          UI wiring
  js/grbl.js         GRBL protocol: status parsing, character-counting streamer, realtime commands
  js/transports.js   Web Serial / Bridge / WebSocket / Simulator transports
  js/simulator.js    GRBL 1.1 emulator
  js/gcode.js        G-code parser and arc interpolation for the viewer and simulator
  js/viewer.js       canvas 3D toolpath viewer
  js/grbl-codes.js   error, alarm and setting descriptions
  sw.js, manifest.webmanifest   offline / installable app
server/bridge.js     static server + serial <-> WebSocket relay
test/                node --test suite (controller driven against the simulator)
```

The `public/` folder can also be hosted as a static site (for example GitHub Pages). From there USB (Web Serial), Network and Simulator work. The Bridge mode needs the page served by the bridge itself.

## Tests

```bash
npm test
```

## Safety

This is control software for machines that can hurt you. Always know where your emergency stop is, check the toolpath preview and your work zero before running, and keep a hardware E-stop wired to your machine. Don't rely on a browser tab for safety.

## License

MIT
