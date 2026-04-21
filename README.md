# LEGO Spike Prime Web Controller

A browser-based controller for the **LEGO Spike Prime** hub using the **Web Bluetooth API**. No app — serve the files with Python or Node.js, open the page in Chrome, and control your hub directly from the browser.

![screenshot](screenshot.jpg)

---

## Features

- **Motor control** — run at a set power level (hold to drive) or rotate a precise number of degrees
- **Live sensor display** — color sensor, push/force button, and distance sensor all update in real time via hub-pushed events
- **Two-column desktop layout** — controls on the left, sensors on the right
- **Zero dependencies** — single HTML file + single JS library, no build step

---

## Requirements

| Requirement | Details |
|---|---|
| Browser | Chrome 85+ (Web Bluetooth required) |
| Hardware | LEGO Spike Prime hub (firmware 3.x) |
| Connection | Bluetooth LE |

> Web Bluetooth is not available in Firefox or Safari.

---

## Quick start

1. Clone or download this repo
2. Serve the files over HTTP (required for Web Bluetooth):
   ```bash
   npx serve .
   # or
   python -m http.server 8080
   ```
3. Open `http://localhost:8080` in Chrome
4. Power on your Spike Prime hub
5. Click **Connect** and select the hub from the Bluetooth picker

---

## Supported sensors

| Sensor | Display |
|---|---|
| Color sensor | Colored tile with color name |
| Force / push button | Tile highlights blue when pressed |
| Ultrasonic distance | Distance in mm (valid range 50–2000 mm) |

Sensors are detected automatically — tiles appear as soon as a reading arrives.

---

## How it works

On connect, the library uploads a small **MicroPython tunnel program** to the hub over BLE using the Pybricks protocol. That program:

- Handles motor commands sent from the browser
- Continuously polls all ports for sensor changes and pushes updates back unprompted

The browser library (`lego-spike-prime.js`) handles all BLE framing: COBS encoding, CRC-32, and the Pybricks message protocol.

---

## Project structure

```
index.html            — UI and page logic
lego-spike-prime.js   — Web Bluetooth library (no dependencies)
```

---

## Acknowledgements

BLE framing and Pybricks protocol implementation informed by [etomasfe/SpikeRemoteControl](https://github.com/etomasfe/SpikeRemoteControl/blob/main/ControlSpike.html).

---

## License

MIT — see [LICENSE](LICENSE)
