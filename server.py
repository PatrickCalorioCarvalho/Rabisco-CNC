"""Rabisco CNC - backend GRBL (serial + simulador) com WebSocket.

Rodar:  .venv\\Scripts\\python server.py [--host 0.0.0.0] [--port 8000]
"""
import argparse
import asyncio
import base64
import json
import math
import os
import re
import secrets
import threading
import time
from pathlib import Path

import serial
import serial.tools.list_ports
import uvicorn
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse

BASE = Path(__file__).parent
RX_BUFFER = 120  # GRBL tem 128 bytes; deixamos folga


# ---------------------------------------------------------------- simulador
class SimGrbl:
    """GRBL falso: aceita linhas, responde ok, simula movimento e status."""

    def __init__(self, legacy=False):
        self.legacy = legacy  # imita GRBL 0.9
        self.pos = [0.0, 0.0, 0.0]
        self.wco = [0.0, 0.0, 0.0]
        self.settings = {130: 200.0, 131: 200.0, 132: 40.0}
        self.rel = False
        self.feed = 500.0
        self.rx = bytearray()
        self.out = []  # linhas a entregar
        self.lock = threading.Lock()
        self.queue = []  # blocos de movimento pendentes: (target, feed)
        self.state = "Idle"
        self.hold = False
        self.alive = True
        self.t = threading.Thread(target=self._run, daemon=True)
        self.t.start()
        self._say("\r\nGrbl 1.1h ['$' for help] (SIMULADOR)")

    def _say(self, s):
        with self.lock:
            self.out.append(s)

    # interface tipo Serial
    def write(self, data: bytes):
        for b in data:
            c = bytes([b])
            if c == b"?":
                s = self.state if not self.hold else "Hold:0"
                if self.legacy:
                    w = [self.pos[i] - self.wco[i] for i in range(3)]
                    self._say("<%s,MPos:%.3f,%.3f,%.3f,WPos:%.3f,%.3f,%.3f>" % (s.split(":")[0], *self.pos, *w))
                else:
                    self._say(
                        "<%s|MPos:%.3f,%.3f,%.3f|FS:%d,0|WCO:%.3f,%.3f,%.3f>"
                        % (s, *self.pos, self.feed if self.queue else 0, *self.wco)
                    )
            elif c == b"!":
                self.hold = True
            elif c == b"~":
                self.hold = False
            elif b == 0x18:
                self.queue.clear()
                self.hold = False
                self.state = "Idle"
                self._say("\r\nGrbl 1.1h ['$' for help] (SIMULADOR)")
            elif b == 0x85:
                self.queue.clear()
            elif c == b"\n":
                line = self.rx.decode(errors="ignore").strip()
                self.rx.clear()
                if line:
                    self._line(line)
            elif c != b"\r":
                self.rx.append(b)

    def readline(self):
        for _ in range(50):
            with self.lock:
                if self.out:
                    return (self.out.pop(0) + "\r\n").encode()
            time.sleep(0.01)
        return b""

    def close(self):
        self.alive = False

    # lógica
    def _line(self, line):
        u = line.upper()
        if u == "$$":
            for k, v in self.settings.items():
                self._say("$%d=%s" % (k, v))
            self._say("ok")
            return
        if u.startswith("$J="):
            if self.legacy:
                self._say("error: Bad number format")
                return
            u = u[3:]
        elif u.startswith("$"):
            m = re.match(r"\$(\d+)=([-\d.]+)", u)
            if m:
                self.settings[int(m.group(1))] = float(m.group(2))
            self._say("ok")
            return
        u = re.sub(r"\(.*?\)|;.*", "", u)
        words = dict(re.findall(r"([A-Z])(-?\d*\.?\d+)", u))
        gs = re.findall(r"G(\d+)", u)
        if "10" in gs:  # G10 L2/L20 P1: define offset de trabalho
            for i, a in enumerate("XYZ"):
                if a in words:
                    v = float(words[a])
                    self.wco[i] = v if words.get("L") == "2" else self.pos[i] - v
            self._say("ok")
            return
        if "91" in gs:
            self.rel = True
        if "90" in gs:
            self.rel = False
        if "92" in gs:
            for i, a in enumerate("XYZ"):
                if a in words:
                    self.wco[i] = self.pos[i] - float(words[a])
        if "F" in words:
            self.feed = float(words["F"])
        if any(a in words for a in "XYZ") and ("92" not in gs):
            base = self.queue[-1][0] if self.queue else self.pos
            tgt = list(base)
            for i, a in enumerate("XYZ"):
                if a in words:
                    v = float(words[a])
                    tgt[i] = base[i] + v if self.rel else v + self.wco[i]
            rapid = "0" in gs
            self.queue.append((tgt, 3000.0 if rapid else self.feed))
        elif "G4" in u or "4" in gs:
            pass
        self._say("ok")

    def _run(self):
        last = time.time()
        while self.alive:
            time.sleep(0.02)
            now = time.time()
            dt, last = now - last, now
            if self.hold or not self.queue:
                self.state = "Idle" if not self.queue else "Run"
                continue
            self.state = "Run"
            tgt, f = self.queue[0]
            d = [tgt[i] - self.pos[i] for i in range(3)]
            dist = math.sqrt(sum(x * x for x in d))
            step = f / 60.0 * dt * 4  # 4x mais rápido que real, para testes
            if dist <= step or dist < 1e-6:
                self.pos = list(tgt)
                self.queue.pop(0)
            else:
                self.pos = [self.pos[i] + d[i] / dist * step for i in range(3)]


# ---------------------------------------------------------------- controlador
class Controller:
    def __init__(self):
        self.link = None
        self.port = None
        self.clients = set()
        self.loop = None
        self.status = {"state": "Desconectado"}
        self.mpos = [0, 0, 0]
        self.wco = [0, 0, 0]
        self.settings = {}
        # envio (character counting)
        self.job = []
        self.job_idx = 0
        self.job_total = 0
        self.sent_lens = []
        self.running = False
        self.lock = threading.Lock()
        self.stop_flag = threading.Event()
        self.soft_flag = False
        self.legacy = False  # True = GRBL 0.9
        self.warned_mask = False
        self.werr = 0
        self.wlock = threading.RLock()
        self.cmd_wait = False
        self.cmd_result = None
        self.cmd_evt = threading.Event()

    def run_cmds(self, lines):
        """Envia comandos de configuração um a um, esperando ok; tenta de novo se falhar."""
        if self.running:
            self.log("Há um trabalho rodando: configuração ignorada.", "err")
            return False
        all_ok = True
        for l in lines:
            done = False
            for attempt in (1, 2, 3):
                self.cmd_result = None
                self.cmd_evt.clear()
                self.cmd_wait = True
                self.log("> " + l)
                self.raw(l + "\n")
                got = self.cmd_evt.wait(2.5)
                self.cmd_wait = False
                if got and self.cmd_result == "ok":
                    done = True
                    break
                self.log("  falhou (%s)%s" % (self.cmd_result or "sem resposta", ", tentando de novo" if attempt < 3 else ""), "err")
                time.sleep(0.3)
            all_ok = all_ok and done
            time.sleep(0.1)
        self.raw("$$\n")
        self.log("Configuração enviada com sucesso." if all_ok else "ATENÇÃO: algum comando não foi aceito. Confira os valores.", "ok" if all_ok else "err")
        return all_ok

    # --- util
    def emit(self, msg):
        if self.loop and self.clients:
            asyncio.run_coroutine_threadsafe(self._broadcast(msg), self.loop)

    async def _broadcast(self, msg):
        data = json.dumps(msg)
        for ws in list(self.clients):
            try:
                await ws.send_text(data)
            except Exception:
                self.clients.discard(ws)

    def log(self, text, kind="info"):
        self.emit({"t": "log", "kind": kind, "text": text})

    # --- conexão
    def connect(self, port, baud=115200):
        self.disconnect()
        reset_seen = port in ("SIM", "SIM09")
        try:
            if port in ("SIM", "SIM09"):
                self.link = SimGrbl(legacy=(port == "SIM09"))
            else:
                ser = serial.Serial()
                ser.port, ser.baudrate = port, baud
                ser.timeout, ser.write_timeout = 0.05, 3.0
                ser.dtr = False  # tenta abrir a porta SEM resetar o Arduino
                ser.rts = False
                ser.open()
                self.link = ser
                t0 = time.time()
                while time.time() - t0 < 3.0:  # se o Arduino reiniciou, a mensagem "Grbl ..." aparece
                    if "Grbl" in ser.readline().decode(errors="ignore"):
                        reset_seen = True
                        time.sleep(0.3)
                        ser.reset_input_buffer()
                        break
        except Exception as e:
            self.link = None
            self.log("Falha ao conectar: %s" % e, "err")
            return
        self.port = port
        self.legacy = False
        self.warned_mask = False
        self.werr = 0
        self.stop_flag.clear()
        self.sent_lens.clear()
        threading.Thread(target=self._reader, daemon=True).start()
        threading.Thread(target=self._poller, daemon=True).start()
        threading.Thread(target=self._sender, daemon=True).start()
        self.log("Conectado em %s" % port, "ok")
        self.log("O Arduino REINICIOU ao conectar: a posição foi zerada." if reset_seen
                 else "Conectado SEM reiniciar o Arduino: a posição anterior foi preservada.", "err" if reset_seen else "ok")
        self.raw("$$\n")
        self.emit({"t": "conn", "port": port, "reset": reset_seen})

    def disconnect(self):
        self.stop_flag.set()
        self.running = False
        self.job = []
        if self.link:
            try:
                self.link.close()
            except Exception:
                pass
        self.link = None
        self.port = None
        self.status = {"state": "Desconectado"}
        self.emit({"t": "conn", "port": None})
        self.emit({"t": "status", **self.status})

    def raw(self, s, block=True):
        """Escreve na serial. Devolve True se a escrita deu certo."""
        link = self.link
        if not link:
            return False
        if not self.wlock.acquire(block):  # o poller não espera: pula a rodada
            return False
        try:
            link.write(s.encode() if isinstance(s, str) else s)
            self.werr = 0
            return True
        except Exception as e:
            if self.link is not link:
                return False
            self.werr += 1
            if self.werr == 1 or self.werr % 5 == 0:
                self.log("Erro de escrita: %s (tentativa %d)" % (e, self.werr), "err")
            try:
                link.reset_output_buffer()
            except Exception:
                pass
            limit = 10 if self.running else 4  # durante um trabalho, tenta por mais tempo antes de desistir
            if self.werr >= limit:
                msg = "A porta serial não responde (%d falhas seguidas). Desconectando: a calibração será descartada. " \
                      "Verifique cabo USB, alimentação e ruído dos motores." % self.werr
                if self.running:
                    msg += " O trabalho parou na linha %d de %d." % (self.job_idx, self.job_total)
                self.log(msg, "err")
                self.disconnect()
            return False
        finally:
            self.wlock.release()

    # --- threads
    def _reader(self):
        link = self.link
        while not self.stop_flag.is_set() and self.link is link:
            try:
                raw = link.readline()
            except Exception as e:
                self.log("Serial caiu: %s" % e, "err")
                self.disconnect()
                return
            line = raw.decode(errors="ignore").strip()
            if line:
                self._handle(line)

    def _handle(self, line):
        if line.startswith("<"):
            self._status(line)
        elif (line == "ok" or line.startswith("error")) and self.cmd_wait:
            self.cmd_result = line  # resposta de um comando de configuração
            self.cmd_evt.set()
        elif line == "ok" or line.startswith("error"):
            with self.lock:
                if self.sent_lens:
                    self.sent_lens.pop(0)
            if line != "ok":
                self.log(line, "err")
                if self.running:
                    self.log("Job pausado por erro. Verifique e reinicie.", "err")
                    self.running = False
        elif line.startswith("$"):
            m = re.match(r"\$(\d+)=([-\d.]+)", line)
            if m:
                self.settings[int(m.group(1))] = float(m.group(2))
                self.emit({"t": "settings", "v": self.settings})
        elif line.startswith("ALARM"):
            self.running = False
            self.log(line, "err")
            self.emit({"t": "lost", "why": line})  # posição pode ter sido perdida
        elif line.startswith("Grbl"):
            with self.lock:
                self.sent_lens.clear()
            self.log(line)
            soft, self.soft_flag = self.soft_flag, False
            self.emit({"t": "reset", "soft": soft})
        else:
            self.log(line)

    def _status(self, line):
        body = line.strip().strip("<>")
        legacy = "|" not in body  # GRBL 0.9: <Idle,MPos:x,y,z,WPos:x,y,z>
        if legacy != self.legacy:
            self.legacy = legacy
            self.log("GRBL %s detectado: %s" % (
                "0.9" if legacy else "1.1",
                "jog feito por G-code (sem $J), sem cancelar jog em movimento" if legacy else "jog em tempo real"), "ok")
        if legacy:
            st = {"state": body.split(",")[0].split(":")[0]}
            num = r"([-\d.]+),([-\d.]+),([-\d.]+)"
            mp = re.search("MPos:" + num, body)
            wp = re.search("WPos:" + num, body)
            if mp:
                self.mpos = [float(x) for x in mp.groups()]
            if mp and wp:
                w = [float(x) for x in wp.groups()]
                self.wco = [self.mpos[i] - w[i] for i in range(3)]
            elif wp:
                w = [float(x) for x in wp.groups()]
                self.mpos = [w[i] + self.wco[i] for i in range(3)]
            elif not self.warned_mask:
                self.warned_mask = True
                self.log("O GRBL só envia MPos. Configure $10=3 para enviar também WPos.", "err")
        else:
            st = {"state": body.split("|")[0].split(":")[0]}
            for p in body.split("|")[1:]:
                k, _, v = p.partition(":")
                if k == "MPos":
                    self.mpos = [float(x) for x in v.split(",")]
                elif k == "WPos":
                    w = [float(x) for x in v.split(",")]
                    self.mpos = [w[i] + self.wco[i] for i in range(3)]
                elif k == "WCO":
                    self.wco = [float(x) for x in v.split(",")]
        st["mpos"] = self.mpos
        st["wco"] = self.wco
        st["wpos"] = [round(self.mpos[i] - self.wco[i], 3) for i in range(3)]
        with self.lock:
            inflight = len(self.sent_lens)
        st["job"] = {"running": self.running, "done": self.job_idx, "total": self.job_total,
                     "acked": max(0, self.job_idx - inflight)}
        self.status = st
        self.emit({"t": "status", **st})

    def _poller(self):
        link = self.link
        while not self.stop_flag.is_set() and self.link is link:
            self.raw("?", block=False)
            time.sleep(0.2)

    def _sender(self):
        link = self.link
        while not self.stop_flag.is_set() and self.link is link:
            if not self.running or self.job_idx >= len(self.job):
                if self.running and self.job_idx >= len(self.job):
                    with self.lock:
                        pending = len(self.sent_lens)
                    if pending == 0:
                        self.running = False
                        self.log("Job concluído.", "ok")
                time.sleep(0.02)
                continue
            line = self.job[self.job_idx]
            n = len(line) + 1
            with self.lock:
                used = sum(self.sent_lens)
                if used + n <= RX_BUFFER:
                    self.sent_lens.append(n)
                    ok = True
                else:
                    ok = False
            if ok:
                if self.raw(line + "\n"):
                    self.job_idx += 1
                else:  # a escrita falhou: desfaz a contagem e tenta a MESMA linha de novo
                    with self.lock:
                        if self.sent_lens:
                            self.sent_lens.pop()
                    time.sleep(0.3)
            else:
                time.sleep(0.005)

    # --- comandos
    def start_job(self, lines):
        clean = []
        for l in lines:
            l = re.sub(r"\(.*?\)|;.*", "", l).strip()
            if l:
                clean.append(l)
        self.job = clean
        self.job_total = len(clean)
        self.job_idx = 0
        self.running = True
        self.log("Job iniciado: %d linhas" % len(clean), "ok")

    def safe_abort(self):
        """Pausa (!), espera os motores pararem de verdade e só então faz soft reset.
        Resetar com a máquina em movimento faz o GRBL perder a posição."""
        st = str(self.status.get("state", ""))
        if st.startswith("Idle"):
            self.log("Máquina já parada.")
            return
        self.raw(b"!")
        t0 = time.time()
        while time.time() - t0 < 4 and not str(self.status.get("state", "")).startswith("Hold"):
            time.sleep(0.05)
        held = str(self.status.get("state", "")).startswith("Hold")
        time.sleep(0.3 if held else 0.1)
        self.soft_flag = True
        self.raw(b"\x18")
        if held:
            self.log("Parada segura: posição mantida (se aparecer ALARM, a posição foi perdida).", "ok")
        else:
            self.emit({"t": "lost", "why": "parada sem confirmar a pausa (GRBL 0.9)"})

    def stop_job(self):
        self.running = False
        if self.legacy:
            self.safe_abort()
        else:
            self.raw(b"!")
            time.sleep(0.1)
            self.soft_flag = True
            self.raw(b"\x18")  # soft reset
        with self.lock:
            self.sent_lens.clear()
        self.job = []
        self.log("Job interrompido.", "err")

    def handle(self, m):
        t = m.get("t")
        if t == "connect":
            self.connect(m["port"], int(m.get("baud", 115200)))
        elif t == "disconnect":
            self.disconnect()
        elif t == "cmds":  # lista de comandos de configuração, com confirmação
            self.run_cmds([str(x).strip() for x in m["lines"]])
        elif t == "gcode":  # linha avulsa
            self.log("> " + m["line"].strip())
            self.raw(m["line"].strip() + "\n")
        elif t == "jog":
            ax, d, f = m["axis"], float(m["dist"]), float(m.get("feed", 600))
            if self.legacy:  # GRBL 0.9 não tem $J=
                self.raw("G91 G21 G1 %s%.3f F%.0f\nG90\n" % (ax, d, f))
            else:
                self.raw("$J=G91 G21 %s%.3f F%.0f\n" % (ax, d, f))
        elif t == "jogcancel":
            if self.legacy:  # sem 0x85: pausa, espera parar, e só então reinicia
                self.safe_abort()
            else:
                self.raw(b"\x85")
        elif t == "start":
            self.start_job(m["lines"])
        elif t == "pause":
            self.raw(b"!")
        elif t == "resume":
            self.raw(b"~")
        elif t == "stop":
            self.stop_job()
        elif t == "unlock":
            self.raw("$X\n")
        elif t == "zero":  # zera eixos no work coords atual
            axes = m.get("axes", "XYZ")
            self.raw("G10 L20 P1 " + " ".join("%s0" % a for a in axes) + "\n")
        elif t == "settings":
            self.raw("$$\n")


ctl = Controller()
app = FastAPI()

# Senha opcional (HTTP Basic, qualquer usuário). Defina CNC_PASSWORD para exigir.
PASSWORD = os.environ.get("CNC_PASSWORD", "")


class BasicAuth:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if PASSWORD and scope["type"] in ("http", "websocket"):
            hdr = dict(scope["headers"]).get(b"authorization", b"").decode()
            ok = False
            if hdr.lower().startswith("basic "):
                try:
                    cred = base64.b64decode(hdr[6:]).decode()
                    ok = secrets.compare_digest(cred.partition(":")[2].encode(), PASSWORD.encode())
                except Exception:
                    ok = False
            if not ok:
                if scope["type"] == "http":
                    await send({"type": "http.response.start", "status": 401, "headers": [
                        (b"www-authenticate", b'Basic realm="Rabisco CNC"'), (b"content-type", b"text/plain")]})
                    await send({"type": "http.response.body", "body": b"Senha necessaria"})
                else:
                    await send({"type": "websocket.close", "code": 1008})
                return
        await self.app(scope, receive, send)


app.add_middleware(BasicAuth)


@app.on_event("startup")
async def _startup():
    ctl.loop = asyncio.get_running_loop()


@app.get("/")
async def index():
    return FileResponse(BASE / "web" / "index.html", headers={"Cache-Control": "no-store"})


@app.get("/gen.js")
async def genjs():
    return FileResponse(BASE / "web" / "gen.js", media_type="text/javascript", headers={"Cache-Control": "no-store"})


@app.get("/api/ports")
async def ports():
    ps = [{"device": p.device, "desc": p.description} for p in serial.tools.list_ports.comports()]
    ps.append({"device": "SIM", "desc": "Simulador GRBL 1.1 (sem máquina)"})
    ps.append({"device": "SIM09", "desc": "Simulador GRBL 0.9 (sem máquina)"})
    return ps


@app.websocket("/ws")
async def ws(ws: WebSocket):
    await ws.accept()
    ctl.clients.add(ws)
    await ws.send_text(json.dumps({"t": "conn", "port": ctl.port}))
    await ws.send_text(json.dumps({"t": "settings", "v": ctl.settings}))
    try:
        while True:
            m = json.loads(await ws.receive_text())
            await asyncio.get_running_loop().run_in_executor(None, ctl.handle, m)
    except WebSocketDisconnect:
        pass
    finally:
        ctl.clients.discard(ws)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8000)
    a = ap.parse_args()
    if a.host not in ("127.0.0.1", "localhost") and not PASSWORD:
        print("AVISO: servidor aberto na rede SEM senha. Defina CNC_PASSWORD para proteger.")
    uvicorn.run(app, host=a.host, port=a.port, log_level="warning")
