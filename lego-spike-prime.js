/**
 * LegoSpikePrime – Web Bluetooth library for LEGO Spike Prime hubs.
 *
 * Uploads a MicroPython tunnel program to the hub, scans for connected motors,
 * and drives a single motor with simple speed values.  All BLE framing (COBS
 * encoding, CRC-32, Pybricks protocol) is handled internally.
 *
 * Usage
 * -----
 *   const hub = new LegoSpikePrime({
 *     onLog:  msg => console.log(msg),
 *     onData: msg => console.log('hub says:', msg),
 *   });
 *
 *   await hub.connect();
 *   const ports = await hub.scanMotors();  // e.g. ['A', 'C']
 *   await hub.setMotor('A',  60);          // forward 60 %
 *   await hub.setMotor('A',   0);          // stop
 *   await hub.disconnect();
 */

class LegoSpikePrime {

  // ── BLE UUIDs ────────────────────────────────────────────────────────────
  static SERVICE_UUID = '0000fd02-0000-1000-8000-00805f9b34fb';
  static RX_UUID      = '0000fd02-0001-1000-8000-00805f9b34fb';
  static TX_UUID      = '0000fd02-0002-1000-8000-00805f9b34fb';

  // ── COBS framing constants ───────────────────────────────────────────────
  static #DELIMITER        = 0x02;
  static #NO_DELIMITER     = 255;
  static #MAX_BLOCK_SIZE   = 84;
  static #COBS_CODE_OFFSET = 2;
  static #XOR              = 0x03;

  // Max bytes per file-transfer chunk (protocol limit)
  static #CHUNK_SIZE = 445;

  // ── Instance state ───────────────────────────────────────────────────────
  #device = null;
  #rx     = null;
  #tx     = null;
  #onLog;
  #onData;

  /**
   * @param {object} [options]
   * @param {function(string):void} [options.onLog]  – status messages
   * @param {function(string):void} [options.onData] – data received from hub
   */
  constructor({ onLog, onData } = {}) {
    this.#onLog  = onLog  || (() => {});
    this.#onData = onData || (() => {});
  }

  // ── Public API ───────────────────────────────────────────────────────────

  /** Open a BLE connection, upload the tunnel program and start it. */
  async connect() {
    this.#log('Requesting Bluetooth device…');
    this.#device = await navigator.bluetooth.requestDevice({
      filters:          [{ services: [LegoSpikePrime.SERVICE_UUID] }],
      optionalServices: [LegoSpikePrime.SERVICE_UUID],
    });
    this.#log('Connecting…');
    const server  = await this.#device.gatt.connect();
    const service = await server.getPrimaryService(LegoSpikePrime.SERVICE_UUID);
    this.#rx = await service.getCharacteristic(LegoSpikePrime.RX_UUID);
    this.#tx = await service.getCharacteristic(LegoSpikePrime.TX_UUID);

    this.#log('Enabling notifications…');
    await this.#tx.startNotifications();
    this.#tx.addEventListener('characteristicvaluechanged', e => this.#handleData(e));

    this.#log('Uploading program…');
    await this.#clear();
    await this.#sendFileUpload();
    await this.#transferChunks();
    await this.#sendCommandStart();
    await this.#waitForReady();

    this.#log('Hub ready.');
  }

  /**
   * Scan all ports and return the letters of ports that have a device connected.
   * Call this after connect().
   * @returns {Promise<string[]>}  e.g. ['A', 'C']
   */
  async scanMotors() {
    this.#log('Scanning ports…');
    const response = await this.#sendCommand('scan');
    if (!response?.startsWith('ports:')) return [];
    const csv = response.slice(6);
    return csv ? csv.split(',') : [];
  }

  /**
   * Set the speed of a single motor.
   * @param {string} port  – hub port letter ('A'–'F')
   * @param {number} speed – speed (-100…100)
   */
  async setMotor(port, speed) {
    await this.#sendCommand(port + LegoSpikePrime.#formatSpeed(speed));
  }

  /**
   * Run a motor for a specific number of degrees (fire-and-forget –
   * the hub starts the motion and immediately signals ready; the JS
   * caller does not wait for the rotation to complete).
   *
   * Command wire format: lowercase-port (1) + signed-degrees (5) + velocity (4)
   * Example: "a+03600660" → port A, 360°, 660 deg/s
   *
   * @param {string} port     – hub port letter ('A'–'F')
   * @param {number} degrees  – signed rotation (positive = forward)
   * @param {number} velocity – speed in degrees/sec (0–1110 depending on motor type)
   */
  async setMotorDegrees(port, degrees, velocity) {
    const cmd = port.toLowerCase()
      + LegoSpikePrime.#formatDeg(degrees)
      + LegoSpikePrime.#formatVel(velocity);
    await this.#sendCommand(cmd);
  }

  /** Send bye signal and close BLE connection. */
  async disconnect() {
    try { await this.#sendCommand('bye.bye.AB'); } catch (_) {}
    this.#device?.gatt.disconnect();
    this.#device = null;
    this.#rx     = null;
    this.#tx     = null;
    this.#log('Disconnected.');
  }

  // ── Private helpers ──────────────────────────────────────────────────────

  #log(msg) { this.#onLog(msg); }

  /** Format a speed value (-100…100) as a 4-char signed string, e.g. "+050". */
  static #formatSpeed(v) {
    const sign = v >= 0 ? '+' : '-';
    const abs  = Math.abs(v);
    const pad  = abs < 10 ? '00' : abs < 100 ? '0' : '';
    return sign + pad + abs;
  }

  /** Format signed degrees as 5-char string, e.g.  360 → "+0360", -720 → "-0720". */
  static #formatDeg(v) {
    const sign = v >= 0 ? '+' : '-';
    const abs  = Math.min(9999, Math.abs(Math.round(v)));
    return sign + (abs < 10 ? '000' : abs < 100 ? '00' : abs < 1000 ? '0' : '') + abs;
  }

  /** Format velocity as 4-char unsigned string, e.g. 660 → "0660". */
  static #formatVel(v) {
    const n = Math.max(0, Math.min(9999, Math.round(v)));
    return n < 10 ? '000' + n : n < 100 ? '00' + n : n < 1000 ? '0' + n : '' + n;
  }

  // ── BLE send helpers ─────────────────────────────────────────────────────

  async #writeRaw(data) {
    await this.#rx.writeValue(LegoSpikePrime.#pack(data));
  }

  async #clear() {
    await this.#writeRaw(new TextEncoder().encode('\x46\x00'));
  }

  async #sendCommandStart() {
    await this.#writeRaw(new TextEncoder().encode('\x1e\x00\x00'));
  }

  async #sendCommand(command) {
    const data = new TextEncoder().encode('\x32\x0a\x00' + command);
    await this.#writeRaw(data);
    this.#log('Sent: ' + command);
    if (command !== 'bye.bye.AB') {
      return await this.#waitForReady();
    }
  }

  // ── File upload ──────────────────────────────────────────────────────────

  async #sendFileUpload() {
    const enc  = new TextEncoder();
    const code = enc.encode(LegoSpikePrime.#getTunnelProgram());
    const crc  = LegoSpikePrime.#crc32(code, 0, true);

    let data = enc.encode('\x0c');
    data = LegoSpikePrime.#concat(data, enc.encode('program.py\0'));
    data = LegoSpikePrime.#concat(data, enc.encode('\x00'));
    data = LegoSpikePrime.#concat(data, LegoSpikePrime.#uint32LE(crc).reverse());
    await this.#writeRaw(data);
  }

  async #transferChunks() {
    const enc    = new TextEncoder();
    const source = LegoSpikePrime.#getTunnelProgram();
    let prevCrc  = 0;

    for (let offset = 0; offset < source.length; offset += LegoSpikePrime.#CHUNK_SIZE) {
      const chunk = enc.encode(source.substring(offset, offset + LegoSpikePrime.#CHUNK_SIZE));
      const crc   = LegoSpikePrime.#crc32(chunk, prevCrc, true);
      prevCrc     = crc;

      let data = enc.encode('\x10');
      data = LegoSpikePrime.#concat(data, LegoSpikePrime.#uint32LE(crc).reverse());
      data = LegoSpikePrime.#concat(data, LegoSpikePrime.#uint16LE(chunk.length));
      data = LegoSpikePrime.#concat(data, chunk);
      await this.#writeRaw(data);
    }
  }

  // ── Ready signal ─────────────────────────────────────────────────────────

  #waitForReady() {
    return new Promise(resolve => {
      const listener = event => {
        const raw = new TextEncoder().encode(new TextDecoder().decode(event.target.value));
        const msg = new TextDecoder().decode(LegoSpikePrime.#unpack(raw));
        this.#log('Hub: ' + msg);
        if (msg.includes('color:') || msg.includes('button:') || msg.includes('distance:')) {
          this.#onData(msg);
        } else {
          this.#tx.removeEventListener('characteristicvaluechanged', listener);
          resolve(msg);
        }
      };
      this.#tx.addEventListener('characteristicvaluechanged', listener);
    });
  }

  // ── Data reception ───────────────────────────────────────────────────────

  #handleData(event) {
    const raw = new TextEncoder().encode(new TextDecoder().decode(event.target.value));
    const msg = new TextDecoder().decode(LegoSpikePrime.#unpack(raw));
    this.#onData(msg);
  }

  // ── Utility ──────────────────────────────────────────────────────────────

  static #concat(a, b) {
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
  }

  static #uint16LE(v) {
    const buf = new Uint8Array(2);
    new DataView(buf.buffer).setUint16(0, v, true);
    return buf;
  }

  static #uint32LE(v) {
    const buf = new Uint8Array(4);
    new DataView(buf.buffer).setUint32(0, v, false);
    return buf;
  }

  // ── COBS encode / pack ───────────────────────────────────────────────────

  static #pack(data) {
    const buffer = LegoSpikePrime.#cobsEncode(data);
    for (let i = 0; i < buffer.length; i++) buffer[i] ^= LegoSpikePrime.#XOR;
    buffer.push(LegoSpikePrime.#DELIMITER);
    return new Uint8Array(buffer);
  }

  static #cobsEncode(data) {
    const D  = LegoSpikePrime.#DELIMITER;
    const ND = LegoSpikePrime.#NO_DELIMITER;
    const MB = LegoSpikePrime.#MAX_BLOCK_SIZE;
    const CO = LegoSpikePrime.#COBS_CODE_OFFSET;

    const buffer = [];
    let codeIdx = 0, block = 0;

    const beginBlock = () => { codeIdx = buffer.length; buffer.push(ND); block = 1; };
    beginBlock();

    for (let i = 0; i < data.length; i++) {
      const byte = data[i];
      if (byte > D) { buffer.push(byte); block++; }
      if (byte <= D || block > MB) {
        if (byte <= D) buffer[codeIdx] = byte * MB + block + CO;
        beginBlock();
      }
    }
    buffer[codeIdx] = block + CO;
    return buffer;
  }

  // ── COBS decode / unpack ─────────────────────────────────────────────────

  static #unpack(frame) {
    if (!(frame instanceof Uint8Array)) frame = new Uint8Array(frame);
    const start    = frame[0] === 0x01 ? 1 : 0;
    const unframed = new Uint8Array(
      Array.from(frame.slice(start, -1)).map(x => x ^ LegoSpikePrime.#XOR)
    );
    return LegoSpikePrime.#cobsDecode(unframed);
  }

  static #cobsDecode(data) {
    const ND = LegoSpikePrime.#NO_DELIMITER;
    const MB = LegoSpikePrime.#MAX_BLOCK_SIZE;
    const CO = LegoSpikePrime.#COBS_CODE_OFFSET;

    const unescape = code => {
      if (code === ND) return [null, MB + 1];
      let value = Math.floor((code - CO) / MB);
      let blk   = (code - CO) % MB;
      if (blk === 0) { blk = MB; value--; }
      return [value, blk];
    };

    const buffer = [];
    let [value, block] = unescape(data[0]);

    for (let i = 1; i < data.length; i++) {
      block--;
      if (block > 0) { buffer.push(data[i]); continue; }
      if (value !== null) buffer.push(value);
      [value, block] = unescape(data[i]);
    }
    return new Uint8Array(buffer);
  }

  // ── CRC-32 ───────────────────────────────────────────────────────────────

  static #crc32(data, seed, littleEndian = true) {
    const rev = w => (((w & 0xff) << 24) | ((w & 0xff00) << 8) |
                      ((w & 0xff0000) >>> 8) | ((w & 0xff000000) >>> 24)) >>> 0;

    let crc = (seed === undefined ? 0 : seed) ^ (-1);
    if (!littleEndian && seed !== undefined) crc = rev(crc);

    const rem = data.length % 4;
    let aligned = data;
    if (rem) { aligned = new Uint8Array(data.length + 4 - rem); aligned.set(data); }

    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = !littleEndian ? rev(n) : n;
      for (let k = 0; k < 8; k++) c = ((c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1)) >>> 0;
      table[n] = (!littleEndian ? rev(c) : c) >>> 0;
    }

    for (let i = 0; i < aligned.length; i++) {
      crc = littleEndian
        ? (crc >>> 8) ^ table[(crc ^ aligned[i]) & 0xFF]
        : (crc >>> 8) ^ table[(crc & 0xFF) ^ aligned[i]];
    }
    return (crc ^ (-1)) >>> 0;
  }

  // ── Embedded MicroPython tunnel program ──────────────────────────────────

  static #getTunnelProgram() {
    return `from hub import light_matrix
import motor
import color_sensor
from hub import port
try:
    import force_sensor as _fs
except:
    _fs=None
try:
    import distance_sensor as _ds
except:
    _ds=None

light_matrix.write("HI")
import hub
tunnel = hub.config['module_tunnel']
ALL_PORTS=[(port.A,'A'),(port.B,'B'),(port.C,'C'),(port.D,'D'),(port.E,'E'),(port.F,'F')]
COLORS={0:'black',1:'violet',2:'purple',3:'blue',4:'azure',5:'cyan',6:'green',7:'yellow',8:'orange',9:'red',10:'white'}
def receive_tunnel_message(data):
    if data==b"bye.bye.AB":
        quit()
    elif data[:4]==b"scan":
        result=[]
        for p,n in ALL_PORTS:
            if p.device is not None:
                result.append(n)
        tunnel.send(bytes("ports:"+(",".join(result)),"utf-8"))
        return
    elif chr(data[0]) in 'abcdef':
        n=''
        for i in range(1,6):
            n=n+chr(data[i])
        deg=int(n)
        n=''
        for i in range(6,10):
            n=n+chr(data[i])
        vel=int(n)
        p=chr(data[0]).upper()
        if p=='A':
            motor.run_for_degrees(port.A,deg,vel)
        elif p=='B':
            motor.run_for_degrees(port.B,deg,vel)
        elif p=='C':
            motor.run_for_degrees(port.C,deg,vel)
        elif p=='D':
            motor.run_for_degrees(port.D,deg,vel)
        elif p=='E':
            motor.run_for_degrees(port.E,deg,vel)
        elif p=='F':
            motor.run_for_degrees(port.F,deg,vel)
    else:
        n=''
        for i in range(1,5):
            n=n+chr(data[i])
        spd=int(n)*10
        p=chr(data[0])
        if p=='A':
            motor.run(port.A,spd)
        elif p=='B':
            motor.run(port.B,spd)
        elif p=='C':
            motor.run(port.C,spd)
        elif p=='D':
            motor.run(port.D,spd)
        elif p=='E':
            motor.run(port.E,spd)
        elif p=='F':
            motor.run(port.F,spd)
    tunnel.send(b'rdy')
tunnel.callback(receive_tunnel_message)
tunnel.send(b'rdy')
last_c={}
last_b={}
last_d={}
while True:
    for p,n in ALL_PORTS:
        try:
            c=color_sensor.color(p)
            if c is not None and c!=-1 and last_c.get(n)!=c:
                last_c[n]=c
                tunnel.send(bytes("color:"+n+":"+COLORS.get(c,str(c)),"utf-8"))
        except:
            pass
        if _fs:
            try:
                pressed=_fs.pressed(p)
                if last_b.get(n)!=pressed:
                    last_b[n]=pressed
                    tunnel.send(bytes("button:"+n+":"+('1' if pressed else '0'),"utf-8"))
            except:
                pass
        if _ds:
            try:
                d=_ds.distance(p)
                if d is not None and d>=50 and last_d.get(n)!=d:
                    last_d[n]=d
                    tunnel.send(bytes("distance:"+n+":"+str(d),"utf-8"))
            except:
                pass
    pass`;
  }
}
