// railway-vless-node — VLESS over WebSocket, 零依赖（仅 Node 内置 http / net / crypto）
// 用途: 部署到 Railway 的两个服务（US West / Southeast Asia），各生成公开域名，
// 每个服务同时提供本机 + 对端节点的订阅链接。
//
// 环境变量:
//   PORT     监听端口（Railway 自动注入；本地默认 8080）
//   UUID     VLESS 用户 UUID（默认见下方 DEFAULT_UUID，部署后请务必改成自己的）
//   HOST_US  美国加利福尼亚机房的公开域名（默认占位，部署后填真实域名）
//   HOST_SG  新加坡机房的公开域名（默认占位，部署后填真实域名）
//   HOST     当前服务的公开域名（可选；设置后 /sub 里对应机房的链接自动用它）

'use strict';

const http = require('http');
const net = require('net');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT || '8080', 10);
const UUID = (process.env.UUID || 'bec46da7-d08a-4f6c-94db-646188091954').toLowerCase();
const HOST_US = process.env.HOST_US || 'us-west.example.up.railway.app';
const HOST_SG = process.env.HOST_SG || 'singapore.example.up.railway.app';
const SELF_HOST = process.env.HOST || '';

// ---- 工具 ----
function uuidToBytes(uuid) {
  return Buffer.from(uuid.replace(/-/g, ''), 'hex');
}
const UUID_BYTES = uuidToBytes(UUID);

function buildSubLinks() {
  // 两个服务共用同一份代码：当前服务自己的域名优先用 HOST（若设置），
  // 另一机房用 HOST_US / HOST_SG；未设置时均为占位域名，部署后替换。
  const usHost = SELF_HOST && process.env.REGION === 'us' ? SELF_HOST : HOST_US;
  const sgHost = SELF_HOST && process.env.REGION === 'sg' ? SELF_HOST : HOST_SG;
  const link = (host, remark) =>
    `vless://${UUID}@${host}:443?encryption=none&security=tls&sni=${host}` +
    `&type=ws&host=${host}&path=%2Fws#${encodeURIComponent(remark)}`;
  return [
    link(usHost, '美国加利福尼亚机房'),
    link(sgHost, '新加坡机房'),
  ].join('\n');
}

// ---- HTTP 路由 ----
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
    return;
  }
  if (req.method === 'GET' && url.pathname === '/sub') {
    const body = Buffer.from(buildSubLinks(), 'utf8').toString('base64');
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(body);
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('not found');
});

// ---- WebSocket（RFC 6455，最小实现：握手 + 帧编解码）----
function wsAcceptKey(key) {
  return crypto
    .createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');
}

// 编码一帧发给客户端（服务端帧不掩码；opcode 2 = binary）
function wsSend(socket, payload, opcode = 2) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  socket.write(Buffer.concat([header, payload]));
}

// 解析客户端帧；返回 { frames: [{opcode, payload}], rest }，帧不完整时 frames 为空
function wsParseFrames(buf) {
  const frames = [];
  let offset = 0;
  while (true) {
    if (buf.length - offset < 2) break;
    const b0 = buf[offset];
    const b1 = buf[offset + 1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let p = offset + 2;
    if (len === 126) {
      if (buf.length - p < 2) break;
      len = buf.readUInt16BE(p);
      p += 2;
    } else if (len === 127) {
      if (buf.length - p < 8) break;
      len = Number(buf.readBigUInt64BE(p));
      p += 8;
    }
    let mask = null;
    if (masked) {
      if (buf.length - p < 4) break;
      mask = buf.slice(p, p + 4);
      p += 4;
    }
    if (buf.length - p < len) break;
    let payload = buf.slice(p, p + len);
    if (masked) {
      payload = Buffer.from(payload);
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    }
    frames.push({ fin, opcode, payload });
    offset = p + len;
  }
  return { frames, rest: buf.slice(offset) };
}

// ---- VLESS 协议头解析 ----
// 请求: [version 1B][uuid 16B][addonLen 1B][addon][command 1B][port 2B][addrType 1B][addr][data...]
// command: 1 = TCP, 2 = UDP, 3 = MUX（仅支持 TCP）
// addrType: 1 = IPv4, 2 = 域名, 3 = IPv6
// 响应头: [version 1B][addonLen 1B=0]，随后转发目标服务器数据
function parseVlessHeader(buf) {
  if (buf.length < 1 + 16 + 1 + 1 + 2 + 1) return null; // 头还不完整
  const version = buf[0];
  const uuid = buf.slice(1, 17);
  if (!uuid.equals(UUID_BYTES)) return { error: 'uuid mismatch' };
  const addonLen = buf[17];
  let p = 18 + addonLen;
  if (buf.length < p + 1 + 2 + 1) return null;
  const command = buf[p];
  const port = buf.readUInt16BE(p + 1);
  const addrType = buf[p + 3];
  p += 4;
  let host;
  if (addrType === 1) {
    if (buf.length < p + 4) return null;
    host = Array.from(buf.slice(p, p + 4)).join('.');
    p += 4;
  } else if (addrType === 2) {
    if (buf.length < p + 1) return null;
    const n = buf[p];
    if (buf.length < p + 1 + n) return null;
    host = buf.slice(p + 1, p + 1 + n).toString('utf8');
    p += 1 + n;
  } else if (addrType === 3) {
    if (buf.length < p + 16) return null;
    const parts = [];
    for (let i = 0; i < 16; i += 2) parts.push(buf.readUInt16BE(p + i).toString(16));
    host = parts.join(':');
    p += 16;
  } else {
    return { error: 'unknown address type ' + addrType };
  }
  return { version, command, port, host, headerLen: p };
}

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  const key = req.headers['sec-websocket-key'];
  if (url.pathname !== '/ws' || !key) {
    socket.destroy();
    return;
  }
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${wsAcceptKey(key)}\r\n\r\n`
  );

  let buf = Buffer.from(head || []);
  let msgBuf = Buffer.alloc(0); // 重组分片后的完整消息
  let target = null; // 已建立的 TCP 连接
  let headerParsed = false;

  const cleanup = () => {
    if (target && !target.destroyed) target.destroy();
    if (!socket.destroyed) socket.destroy();
  };

  socket.on('error', cleanup);
  socket.on('close', cleanup);

  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    const { frames, rest } = wsParseFrames(buf);
    buf = rest;
    for (const frame of frames) {
      if (frame.opcode === 0x8) return cleanup(); // Close
      if (frame.opcode === 0x9) {
        wsSend(socket, frame.payload, 0xA); // Ping -> Pong
        continue;
      }
      if (frame.opcode !== 0x0 && frame.opcode !== 0x1 && frame.opcode !== 0x2) continue;
      msgBuf = Buffer.concat([msgBuf, frame.payload]);
      if (!frame.fin) continue; // 分片未完，继续等

      const msg = msgBuf;
      msgBuf = Buffer.alloc(0);

      if (target) {
        target.write(msg);
        continue;
      }
      if (headerParsed) continue;

      const parsed = parseVlessHeader(msg);
      if (parsed === null) {
        // 头还不完整：理论上不应发生（首条消息含完整头），保守起见丢弃
        return cleanup();
      }
      if (parsed.error) {
        console.error('VLESS header error:', parsed.error);
        return cleanup();
      }
      if (parsed.command !== 1) {
        console.error('VLESS command not supported:', parsed.command, '(only TCP=1)');
        return cleanup();
      }
      headerParsed = true;
      const rest = msg.slice(parsed.headerLen);

      target = net.connect(parsed.port, parsed.host, () => {
        // VLESS 响应头：version + addonLen(0)
        wsSend(socket, Buffer.from([parsed.version, 0x00]));
        if (rest.length) target.write(rest);
      });
      target.on('data', (data) => {
        // 分片发送，避免单帧过大
        for (let i = 0; i < data.length; i += 65535) {
          wsSend(socket, data.slice(i, i + 65535));
        }
      });
      target.on('error', (err) => {
        console.error('target error:', parsed.host + ':' + parsed.port, err.message);
        cleanup();
      });
      target.on('close', cleanup);
    }
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`listening on 0.0.0.0:${PORT} (UUID ${UUID})`);
});
