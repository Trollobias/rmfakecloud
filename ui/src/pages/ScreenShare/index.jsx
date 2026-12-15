import { useState, useEffect, useRef, useCallback } from "react";
import { Spinner, Button } from "react-bootstrap";
import {
  BsGearFill,
  BsFullscreenExit,
  BsArrowCounterclockwise,
  BsArrowClockwise,
  BsBroadcast,
  BsExclamationCircle,
  BsWifi,
} from "react-icons/bs";
import pako from "pako";
import constants from "../../common/constants";
import apiService from "../../services/api.service";

const MSG = {
  FRAMEBUFFER: 0,
  CURSOR: 100,
  SHUTDOWN: 101,
  ROTATION: 102,
  PING: 103,
  HANDSHAKE: 104,
};

const HEADER_SIZE = 7;
const RECT_HEADER_SIZE = 12;

class FrameAssembler {
  constructor() {
    this.reset();
  }

  reset() {
    this.buffer = null;
    this.expectedSize = 0;
    this.receivedSize = 0;
  }

  process(data) {
    if (this.buffer) return this.appendChunk(data);
    if (data.byteLength < HEADER_SIZE) return data;
    const view = new DataView(data);
    if (view.getUint8(0) !== MSG.FRAMEBUFFER) return data;
    const total = HEADER_SIZE + view.getUint32(3, false);
    if (data.byteLength >= total) return data;
    this.expectedSize = total;
    this.buffer = new Uint8Array(total);
    this.buffer.set(new Uint8Array(data), 0);
    this.receivedSize = data.byteLength;
    return null;
  }

  appendChunk(data) {
    const chunk = new Uint8Array(data);
    const take = Math.min(chunk.byteLength, this.expectedSize - this.receivedSize);
    this.buffer.set(chunk.subarray(0, take), this.receivedSize);
    this.receivedSize += take;
    if (this.receivedSize < this.expectedSize) return null;
    const done = this.buffer.buffer;
    this.reset();
    return done;
  }
}

function decodeFramebuffer(data, view) {
  const rectCount = view.getUint16(1, false);
  const deflatedSize = view.getUint32(3, false);
  if (HEADER_SIZE + deflatedSize > data.byteLength) {
    throw new Error("deflated size exceeds message buffer");
  }
  const compressed = new Uint8Array(data.slice(HEADER_SIZE, HEADER_SIZE + deflatedSize));
  const raw = pako.inflate(compressed);
  if (!raw) throw new Error("inflate produced no output (truncated stream)");

  const rv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const rects = [];
  let pos = 0;
  for (let i = 0; i < rectCount; i++) {
    if (pos + RECT_HEADER_SIZE > raw.byteLength) break;
    const x = rv.getUint16(pos, false);
    const y = rv.getUint16(pos + 2, false);
    const w = rv.getUint16(pos + 4, false);
    const h = rv.getUint16(pos + 6, false);
    const pxDataLen = rv.getUint32(pos + 8, false);
    if (pos + RECT_HEADER_SIZE + pxDataLen > raw.byteLength) break;

    const pxView = new DataView(raw.buffer, raw.byteOffset + pos + RECT_HEADER_SIZE, pxDataLen);
    const imgData = new ImageData(w, h);
    const out = imgData.data;
    const pixels = w * h;
    for (let p = 0; p < pixels; p++) {
      const val = pxView.getUint16(p * 2, true);
      const r5 = (val >> 11) & 0x1f;
      const g6 = (val >> 5) & 0x3f;
      const b5 = val & 0x1f;
      out[p * 4] = (r5 << 3) | (r5 >> 2);
      out[p * 4 + 1] = (g6 << 2) | (g6 >> 4);
      out[p * 4 + 2] = (b5 << 3) | (b5 >> 2);
      out[p * 4 + 3] = 255;
    }
    pos += RECT_HEADER_SIZE + pxDataLen;
    rects.push({ x, y, imageData: imgData });
  }
  return { type: MSG.FRAMEBUFFER, rects };
}

function parseMessage(data) {
  if (data.byteLength < 1) throw new Error("empty message");
  const view = new DataView(data);
  const type = view.getUint8(0);
  switch (type) {
    case MSG.HANDSHAKE:
      if (data.byteLength < HEADER_SIZE) throw new Error("short handshake");
      return { type, width: view.getUint16(3, false), height: view.getUint16(5, false) };
    case MSG.FRAMEBUFFER:
      return decodeFramebuffer(data, view);
    case MSG.CURSOR:
      return { type, x: view.getUint16(1, false), y: view.getUint16(3, false) };
    case MSG.ROTATION:
      return { type, degrees: (360 - view.getUint32(1, false)) % 360 };
    case MSG.SHUTDOWN:
    case MSG.PING:
      return { type };
    default:
      throw new Error(`unknown message type: ${type}`);
  }
}

const STATUS = {
  WAITING: "waiting",
  CONNECTING: "connecting",
  STREAMING: "streaming",
  DISCONNECTED: "disconnected",
  ERROR: "error",
};

const BACKDROP_PRESETS = {
  white: "#FBFBF9",
  "off-white": "#F4F1EA",
  gray: "#262930",
  black: "#111317",
};

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

function isValidBackdropPref(val) {
  return Boolean(val && (Object.prototype.hasOwnProperty.call(BACKDROP_PRESETS, val) || HEX_COLOR_RE.test(val)));
}

function getBackdrop() {
  const saved = localStorage.getItem("screenshare-backdrop");
  return isValidBackdropPref(saved) ? saved : "black";
}

function setBackdropPref(val) {
  if (isValidBackdropPref(val)) {
    localStorage.setItem("screenshare-backdrop", val);
  }
}

function getCustomColor() {
  const saved = localStorage.getItem("screenshare-custom-color");
  return saved && HEX_COLOR_RE.test(saved) ? saved : "#808080";
}

function setCustomColorPref(val) {
  if (val && HEX_COLOR_RE.test(val)) {
    localStorage.setItem("screenshare-custom-color", val);
  }
}

function resolveBackdrop(pref) {
  if (Object.prototype.hasOwnProperty.call(BACKDROP_PRESETS, pref)) {
    return BACKDROP_PRESETS[pref];
  }
  return pref && HEX_COLOR_RE.test(pref) ? pref : BACKDROP_PRESETS.black;
}

function isLightColor(hex) {
  const c = hex.replace("#", "");
  const r = parseInt(c.substring(0, 2), 16);
  const g = parseInt(c.substring(2, 4), 16);
  const b = parseInt(c.substring(4, 6), 16);
  return (r * 299 + g * 587 + b * 114) / 1000 > 128;
}

function api(path, opts = {}) {
  return fetch(`${constants.ROOT_URL}/screenshare/${path}`, {
    ...opts,
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      "X-Requested-With": "XMLHttpRequest",
      ...apiService.authHeaders(),
      ...(opts.headers || {}),
    },
  });
}

export default function ScreenShare() {
  const [status, setStatus] = useState(STATUS.WAITING);
  const [errorMsg, setErrorMsg] = useState("");
  const [poppedOut, setPoppedOut] = useState(false);
  const [manualRotation, setManualRotation] = useState(0);
  const [backdrop, setBackdrop] = useState(getBackdrop);
  const [customColor, setCustomColor] = useState(getCustomColor);
  const [showControls, setShowControls] = useState(false);
  const [pinnedPosition, setPinnedPosition] = useState(null);
  const [controlsPosition, setControlsPosition] = useState("right");
  const controlsRef = useRef(null);
  const manualRotationRef = useRef(0);

  useEffect(() => {
    if (!showControls && !poppedOut) return;
    const onMouseDown = (e) => {
      if (showControls && controlsRef.current && !controlsRef.current.contains(e.target)) {
        setShowControls(false);
      }
    };
    const onKeyDown = (e) => {
      if (e.key === "Escape") {
        if (showControls) setShowControls(false);
        else if (poppedOut) setPoppedOut(false);
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [showControls, poppedOut]);

  useEffect(() => {
    if (!poppedOut) return;
    const check = () => {
      const canvas = videoRef.current;
      if (!canvas || !canvas.width || !canvas.height) return;
      const rot = ((manualRotation % 360) + 360) % 360;
      const isRotated = rot % 180 !== 0;
      const aspect = isRotated ? canvas.height / canvas.width : canvas.width / canvas.height;
      const vpAspect = (window.innerWidth - 50) / window.innerHeight;
      setControlsPosition(aspect < vpAspect ? "right" : "top");
    };
    check();
    window.addEventListener("resize", check);
    return () => window.removeEventListener("resize", check);
  }, [poppedOut, manualRotation]);

  const videoRef = useRef(null);
  const pcRef = useRef(null);
  const dcRef = useRef(null);
  const roomIdRef = useRef(null);
  const tabletClientIdRef = useRef(null);
  const disconnectedRef = useRef(false);

  const cleanup = useCallback(() => {
    dcRef.current = null;
    if (pcRef.current) {
      pcRef.current.close();
      pcRef.current = null;
    }
    roomIdRef.current = null;
  }, []);

  const setupPeerConnection = useCallback(
    (iceServers) => {
      if (pcRef.current) pcRef.current.close();

      const config = {};
      if (iceServers?.length) {
        config.iceServers = iceServers.map((s) => ({
          urls: s.url || s.urls,
          username: s.username,
          credential: s.credential,
        }));
      }

      const pc = new RTCPeerConnection(config);
      pcRef.current = pc;

      pc.ondatachannel = (event) => {
        const dc = event.channel;
        dc.binaryType = "arraybuffer";
        dcRef.current = dc;

        let screenWidth = 0;
        let screenHeight = 0;
        const canvas = videoRef.current;
        let ctx = null;
        let lastPenX = 0;
        let lastPenY = 0;
        let rotation = 0;
        const assembler = new FrameAssembler();

        function updateCursor() {
          const cursor = document.getElementById("pen-cursor");
          if (!cursor || !canvas) return;
          if (lastPenX === 0 && lastPenY === 0) {
            cursor.style.display = "none";
            return;
          }
          const rect = canvas.getBoundingClientRect();
          const cw = canvas.width;
          const ch = canvas.height;
          const rot = ((manualRotationRef.current % 360) + 360) % 360;
          const isLandscape = rot === 90 || rot === 270;
          const renderedW = isLandscape ? rect.height : rect.width;
          const renderedH = isLandscape ? rect.width : rect.height;
          const scaleX = renderedW / cw;
          const scaleY = renderedH / ch;

          const cx = (lastPenX - cw / 2) * scaleX;
          const cy = (lastPenY - ch / 2) * scaleY;

          const rad = (rot * Math.PI) / 180;
          const rx = cx * Math.cos(rad) - cy * Math.sin(rad);
          const ry = cx * Math.sin(rad) + cy * Math.cos(rad);

          const screenX = rect.left + rect.width / 2 + rx;
          const screenY = rect.top + rect.height / 2 + ry;

          cursor.style.display = "block";
          cursor.style.left = screenX - 4 + "px";
          cursor.style.top = screenY - 4 + "px";
        }

        dc.onopen = () => {
          const header = new TextEncoder().encode("reMarkable");
          const buf = new ArrayBuffer(header.length + 2);
          new Uint8Array(buf).set(header);
          dc.send(buf);
        };

        dc.onmessage = (e) => {
          const data = e.data;
          if (!(data instanceof ArrayBuffer)) return;

          const complete = assembler.process(data);
          if (!complete) return;

          try {
            const msg = parseMessage(complete);
            switch (msg.type) {
              case MSG.HANDSHAKE: {
                screenWidth = msg.width;
                screenHeight = msg.height;
                if (canvas) {
                  canvas.width = screenWidth;
                  canvas.height = screenHeight;
                  ctx = canvas.getContext("2d", { willReadFrequently: true });
                }
                setStatus(STATUS.STREAMING);
                break;
              }
              case MSG.FRAMEBUFFER: {
                if (!ctx) break;
                for (const rect of msg.rects) {
                  const { width: w, height: h } = rect.imageData;
                  if (
                    rect.x === 0 &&
                    rect.y === 0 &&
                    w >= screenWidth * 0.9 &&
                    h >= screenHeight * 0.9
                  ) {
                    screenWidth = w;
                    screenHeight = h;
                    canvas.width = screenWidth;
                    canvas.height = screenHeight;
                  }
                  ctx.putImageData(rect.imageData, rect.x, rect.y);
                }
                break;
              }
              case MSG.CURSOR: {
                if (!ctx) break;
                lastPenX = msg.x;
                lastPenY = msg.y;
                updateCursor();
                break;
              }
              case MSG.ROTATION: {
                const newRotation = msg.degrees;
                if (newRotation !== rotation) {
                  const prev = rotation;
                  rotation = newRotation;
                  setManualRotation((r) => r + (((newRotation - prev + 540) % 360) - 180));
                }
                break;
              }
              case MSG.SHUTDOWN:
              case MSG.PING:
                break;
            }
          } catch (err) {
            console.error("[screenshare] message error:", err);
            assembler.reset();
          }
        };

        dc.onclose = () => {
          if (!disconnectedRef.current) {
            setStatus(STATUS.WAITING);
          }
        };
      };

      pc.onicecandidate = () => {};

      pc.onconnectionstatechange = () => {
        if (
          pc.connectionState === "failed" ||
          pc.connectionState === "disconnected"
        ) {
          cleanup();
          if (!disconnectedRef.current) {
            setStatus(STATUS.WAITING);
          }
        }
      };

      return pc;
    },
    [cleanup]
  );

  const joinRoom = useCallback(async () => {
    try {
      setStatus(STATUS.CONNECTING);

      const offerRes = await api("offer");
      if (!offerRes.ok) throw new Error("Failed to get offer from device");

      const data = await offerRes.json();
      roomIdRef.current = data.roomId;

      const pc = setupPeerConnection(data.iceServers);

      const msgs = data.messages || [];
      const offerMsg = msgs.find((m) => {
        let p = m.payload;
        if (p && p.type === "webtrc" && p.payload) p = p.payload;
        return p && p.type === "offer";
      });

      if (!offerMsg) throw new Error("No offer received from device");

      if (offerMsg.clientId) tabletClientIdRef.current = offerMsg.clientId;
      let offerPayload = offerMsg.payload;
      if (offerPayload.type === "webtrc") offerPayload = offerPayload.payload;

      const sdp = offerPayload.description || offerPayload.sdp;
      await pc.setRemoteDescription(new RTCSessionDescription({ type: "offer", sdp }));

      for (const msg of msgs) {
        let inner = msg.payload;
        if (!inner) continue;
        if (inner.type === "webtrc" && inner.payload) inner = inner.payload;
        if (inner.type === "candidate") {
          await pc.addIceCandidate(
            new RTCIceCandidate({
              candidate: inner.candidate,
              sdpMid: inner.mid || "0",
            })
          );
        }
      }

      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);

      if (pc.iceGatheringState !== "complete") {
        await new Promise((resolve) => {
          const check = () => {
            if (pc.iceGatheringState === "complete") {
              pc.removeEventListener("icegatheringstatechange", check);
              resolve();
            }
          };
          pc.addEventListener("icegatheringstatechange", check);
          setTimeout(resolve, 5000);
        });
      }

      await api(`room/${data.roomId}/answer`, {
        method: "POST",
        body: JSON.stringify({
          targetClientId: offerMsg.clientId,
          payload: {
            type: "webtrc",
            payload: { type: "answer", description: pc.localDescription.sdp },
          },
        }),
      });
    } catch (e) {
      setErrorMsg(e.message);
      setStatus(STATUS.ERROR);
    }
  }, [setupPeerConnection]);

  useEffect(() => {
    if (status !== STATUS.WAITING) return;

    const check = setInterval(async () => {
      const r = await api("room").catch(() => null);
      if (r?.ok) {
        clearInterval(check);
        joinRoom();
      }
    }, 2000);

    return () => clearInterval(check);
  }, [status, joinRoom]);

  useEffect(() => {
    manualRotationRef.current = manualRotation;
  }, [manualRotation]);
  useEffect(() => cleanup, [cleanup]);

  const disconnect = () => {
    if (dcRef.current && dcRef.current.readyState === "open") {
      const buf = new ArrayBuffer(4);
      new DataView(buf).setInt32(0, 0x65, false);
      dcRef.current.send(buf);
    }
    cleanup();
    setPoppedOut(false);
    setShowControls(false);
    disconnectedRef.current = true;
    setErrorMsg("");
    setStatus(STATUS.DISCONNECTED);
  };

  const reconnect = () => {
    disconnectedRef.current = false;
    setErrorMsg("");
    setStatus(STATUS.WAITING);
  };

  return (
    <div className="rm-page">
      <div className="rm-page-header">
        <div>
          <h1 className="rm-page-title">Screen Share</h1>
          <p className="rm-page-subtitle">
            View a live stream from your reMarkable tablet over WebRTC.
          </p>
        </div>
      </div>

      <div style={{ maxWidth: "760px" }}>
        {status === STATUS.ERROR && (
          <div className="rm-status-banner is-error align-items-center justify-content-between flex-wrap" role="alert">
            <div className="d-flex align-items-start gap-2">
              <BsExclamationCircle size={18} aria-hidden="true" className="mt-1 flex-shrink-0" />
              <div>
                <strong>Connection error:</strong> {errorMsg}
              </div>
            </div>
            <Button variant="primary" size="sm" onClick={reconnect}>
              Retry
            </Button>
          </div>
        )}

        {status === STATUS.DISCONNECTED && (
          <div className="rm-status-banner align-items-center justify-content-between flex-wrap" role="status">
            <div className="d-flex align-items-start gap-2">
              <BsBroadcast size={18} aria-hidden="true" className="mt-1 flex-shrink-0" />
              <div>
                <strong>Session disconnected.</strong> Start a new screen share from your tablet or reconnect to wait for the stream.
              </div>
            </div>
            <Button variant="primary" size="sm" onClick={reconnect}>
              Reconnect
            </Button>
          </div>
        )}

        {status === STATUS.WAITING && (
          <div className="rm-card p-4 d-flex flex-column gap-3">
            <div className="d-flex align-items-center gap-3">
              <Spinner animation="border" size="sm" aria-hidden="true" />
              <div>
                <div className="fw-semibold">Waiting for tablet stream</div>
                <div style={{ color: "var(--rm-text-secondary)", fontSize: "0.9375rem" }}>
                  Polling for an active screen share room from your paired reMarkable device.
                </div>
              </div>
            </div>
            <div className="rm-prose" style={{ fontSize: "0.9375rem", color: "var(--rm-text-secondary)" }}>
              <strong style={{ color: "var(--rm-text)" }}>How to start:</strong> On your tablet, open a notebook and select{" "}
              <strong>Screen Share</strong> from the sharing menu. This view connects automatically once the room is active.
            </div>
          </div>
        )}

        {status === STATUS.CONNECTING && (
          <div className="rm-status-banner" role="status" aria-live="polite">
            <BsWifi size={18} aria-hidden="true" className="mt-1 flex-shrink-0" />
            <div>
              <strong>Connecting:</strong> Negotiating WebRTC session with your device...
            </div>
          </div>
        )}
      </div>

      <div
        style={
          poppedOut
            ? {
                position: "fixed",
                inset: 0,
                zIndex: 9999,
                background: resolveBackdrop(backdrop),
                display: status === STATUS.STREAMING ? "flex" : "none",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                paddingTop: controlsPosition === "top" ? 48 : 0,
                paddingRight: controlsPosition === "right" ? 56 : 0,
              }
            : {
                display: status === STATUS.STREAMING ? "flex" : "none",
                flexDirection: "column",
                alignItems: "center",
                gap: "12px",
              }
        }
      >
        {!poppedOut && status === STATUS.STREAMING && (
          <div className="rm-status-banner is-success w-100" style={{ maxWidth: "640px" }}>
            <BsBroadcast size={18} aria-hidden="true" className="mt-1 flex-shrink-0" />
            <div>
              <strong>Live stream active</strong> — Receiving frames from reMarkable.
            </div>
          </div>
        )}

        {(() => {
          const isRotated = ((((manualRotation % 360) + 360) % 360) % 180) !== 0;
          const canvasStyle = {
            background: "#000",
            borderRadius: poppedOut ? 0 : "8px",
            transform: `rotate(${manualRotation}deg)`,
            transition: "transform 0.3s ease",
          };
          if (poppedOut) {
            const pad = controlsPosition === "right" ? 56 : 0;
            const topPad = controlsPosition === "top" ? 48 : 0;
            if (isRotated) {
              canvasStyle.maxWidth = `calc(100vh - ${topPad}px)`;
              canvasStyle.maxHeight = `calc(100vw - ${pad}px)`;
            } else {
              canvasStyle.maxWidth = `calc(100vw - ${pad}px)`;
              canvasStyle.maxHeight = `calc(100vh - ${topPad}px)`;
            }
            canvasStyle.width = "auto";
          } else if (isRotated) {
            canvasStyle.maxHeight = "min(70vh, 100%)";
            canvasStyle.maxWidth = "100%";
            canvasStyle.width = "auto";
          } else {
            canvasStyle.width = "100%";
            canvasStyle.maxWidth = "min(600px, 100%)";
          }
          return (
            <div
              style={{
                width: "100%",
                maxWidth: poppedOut ? "100%" : "640px",
                overflow: "hidden",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <canvas ref={videoRef} style={canvasStyle} />
            </div>
          );
        })()}

        <div
          id="pen-cursor"
          style={{
            display: "none",
            position: "fixed",
            width: 8,
            height: 8,
            borderRadius: "50%",
            backgroundColor: "red",
            pointerEvents: "none",
            zIndex: 10000,
          }}
        />

        {(() => {
          const btnVar = poppedOut ? "outline-light" : "outline-secondary";
          if (poppedOut) {
            return (
              <div
                ref={controlsRef}
                style={{
                  position: "fixed",
                  top: 12,
                  right: 12,
                  zIndex: 10001,
                  display: "flex",
                  flexDirection: "column",
                  alignItems: controlsPosition === "right" ? "center" : "flex-end",
                  gap: 8,
                  maxHeight: "calc(100vh - 24px)",
                  overflowY: "auto",
                }}
              >
                <div
                  className="rm-scrim-bar"
                  style={{
                    display: "flex",
                    flexDirection: controlsPosition === "right" ? "column" : "row",
                    gap: 4,
                  }}
                >
                  <Button
                    variant={btnVar}
                    size="sm"
                    onClick={() => setPoppedOut(false)}
                    aria-label="Exit fullscreen"
                  >
                    <BsFullscreenExit aria-hidden="true" />
                  </Button>
                  <Button
                    variant={btnVar}
                    size="sm"
                    onClick={() => {
                      setShowControls((s) => {
                        if (!s) setPinnedPosition(controlsPosition);
                        return !s;
                      });
                    }}
                    aria-label="Stream options"
                    aria-expanded={showControls}
                  >
                    <BsGearFill aria-hidden="true" />
                  </Button>
                </div>
                {showControls && (
                  <div
                    className="rm-card"
                    style={{
                      position: "fixed",
                      top: (pinnedPosition || controlsPosition) === "right" ? 104 : 56,
                      right: 8,
                      zIndex: 10002,
                      display: "flex",
                      flexDirection: "column",
                      gap: 12,
                      padding: 12,
                      minWidth: 220,
                    }}
                  >
                    <div className="d-flex gap-2">
                      <Button
                        variant="outline-secondary"
                        size="sm"
                        onClick={() => setManualRotation((r) => r - 90)}
                      >
                        <BsArrowCounterclockwise aria-hidden="true" /> Rotate L
                      </Button>
                      <Button
                        variant="outline-secondary"
                        size="sm"
                        onClick={() => setManualRotation((r) => r + 90)}
                      >
                        <BsArrowClockwise aria-hidden="true" /> Rotate R
                      </Button>
                    </div>
                    <Button variant="outline-danger" size="sm" onClick={disconnect}>
                      Disconnect
                    </Button>
                    <div>
                      <div className="mb-2" style={{ fontSize: "0.75rem", fontWeight: 600, color: "var(--rm-text-secondary)" }}>
                        Backdrop
                      </div>
                      <div className="d-flex gap-2 align-items-center justify-content-between">
                        {Object.entries(BACKDROP_PRESETS).map(([name, color]) => {
                          const selected = backdrop === name;
                          return (
                            <button
                              key={name}
                              type="button"
                              aria-label={`Backdrop ${name}`}
                              aria-pressed={selected}
                              onClick={() => {
                                setBackdrop(name);
                                setBackdropPref(name);
                              }}
                              style={{
                                width: 40,
                                height: 40,
                                borderRadius: 6,
                                border: selected
                                  ? "2px solid var(--rm-accent)"
                                  : "1px solid var(--rm-border-control)",
                                background: color,
                                color: isLightColor(color) ? "#111317" : "#ffffff",
                                cursor: "pointer",
                                padding: 0,
                                display: "inline-flex",
                                alignItems: "center",
                                justifyContent: "center",
                                fontSize: "0.75rem",
                                fontWeight: 700,
                              }}
                            >
                              {selected ? "✓" : ""}
                            </button>
                          );
                        })}
                        <label
                          aria-label="Custom backdrop color"
                          style={{
                            position: "relative",
                            width: 40,
                            height: 40,
                            cursor: "pointer",
                            margin: 0,
                          }}
                        >
                          <span
                            style={{
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "center",
                              width: 40,
                              height: 40,
                              borderRadius: 6,
                              border: !BACKDROP_PRESETS[backdrop]
                                ? "2px solid var(--rm-accent)"
                                : "1px solid var(--rm-border-control)",
                              background: "conic-gradient(red, yellow, lime, aqua, blue, magenta, red)",
                              color: "#ffffff",
                              fontSize: "0.75rem",
                              fontWeight: 700,
                              textShadow: "0 1px 2px #000",
                            }}
                          >
                            {!BACKDROP_PRESETS[backdrop] ? "✓" : ""}
                          </span>
                          <input
                            type="color"
                            value={customColor}
                            aria-label="Pick custom backdrop color"
                            onClick={() => {
                              setBackdrop(customColor);
                              setBackdropPref(customColor);
                            }}
                            onInput={(e) => {
                              setCustomColor(e.target.value);
                              setCustomColorPref(e.target.value);
                              setBackdrop(e.target.value);
                              setBackdropPref(e.target.value);
                            }}
                            style={{
                              position: "absolute",
                              inset: 0,
                              opacity: 0,
                              cursor: "pointer",
                              width: "100%",
                              height: "100%",
                            }}
                          />
                        </label>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            );
          }

          return (
            <div className="d-flex flex-wrap align-items-center gap-2 mt-2">
              <Button
                variant={btnVar}
                onClick={() => setManualRotation((r) => r - 90)}
                aria-label="Rotate left"
              >
                <BsArrowCounterclockwise aria-hidden="true" />
              </Button>
              <Button
                variant={btnVar}
                onClick={() => setManualRotation((r) => r + 90)}
                aria-label="Rotate right"
              >
                <BsArrowClockwise aria-hidden="true" />
              </Button>
              <Button variant="primary" onClick={() => setPoppedOut(true)}>
                Fullscreen
              </Button>
              <Button variant="outline-danger" onClick={disconnect}>
                Disconnect
              </Button>
            </div>
          );
        })()}
      </div>
    </div>
  );
}
