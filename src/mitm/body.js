// Request-body helpers shared by the MITM server and its handlers.
// Clients such as Antigravity compress large generation requests, so the
// routing layer must decode the body before inspecting or rewriting JSON.
const zlib = require("zlib");
const { promisify } = require("util");

const gunzip = promisify(zlib.gunzip);
const inflate = promisify(zlib.inflate);
const inflateRaw = promisify(zlib.inflateRaw);
const brotliDecompress = promisify(zlib.brotliDecompress);
const zstdDecompress = zlib.zstdDecompress ? promisify(zlib.zstdDecompress) : null;

function collectBodyRaw(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function encodingChain(header) {
  return String(header || "")
    .split(",")
    .map(value => value.trim().toLowerCase())
    .filter(value => value && value !== "identity")
    .reverse(); // Content-Encoding lists the order applied; decode in reverse.
}

async function decodeOne(buffer, encoding) {
  switch (encoding) {
    case "gzip":
    case "x-gzip":
      return gunzip(buffer);
    case "deflate":
      try {
        return await inflate(buffer);
      } catch {
        return inflateRaw(buffer);
      }
    case "br":
      return brotliDecompress(buffer);
    case "zstd":
      if (!zstdDecompress) throw new Error("zstd is not supported by this Node.js runtime");
      return zstdDecompress(buffer);
    default:
      throw new Error(`Unsupported content-encoding: ${encoding}`);
  }
}

/**
 * Decode a request body according to its Content-Encoding header.
 * Returns the original buffer when no encoding (or identity) is present.
 */
async function decodeBody(buffer, contentEncoding) {
  let decoded = buffer;
  for (const encoding of encodingChain(contentEncoding)) {
    decoded = await decodeOne(decoded, encoding);
  }
  return decoded;
}

module.exports = { collectBodyRaw, decodeBody };
