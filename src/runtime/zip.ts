// lib/shim-zip.ts
// Zero-dependency ZIP encoder & hardened decoder built on Node's zlib + CRC-32.
// Used for exporting shims as .zip files and validating uploaded shim .zip archives.
import zlib from "node:zlib";
import { isValidEntrypointFilename } from "@/runtime/format-spec";

export const MAX_SHIM_ZIP_BYTES = 2 * 1024 * 1024; // 2 MB compressed archive
export const MAX_SHIM_ZIP_ENTRIES = 32;
export const MAX_SHIM_ZIP_ENTRY_UNCOMPRESSED_BYTES = 500 * 1024; // 500 KB per file
export const MAX_SHIM_ZIP_TOTAL_UNCOMPRESSED_BYTES = 1024 * 1024; // 1 MB total

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function computeCrc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    const byte = data[i] ?? 0;
    crc = CRC32_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export interface ZipFileEntryInput {
  name: string;
  content: Buffer | string;
}

export interface ZipExtractedEntry {
  name: string;
  data: Buffer;
}

export class ShimZipError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "ShimZipError";
    this.status = status;
  }
}

function validateSafeArchivePath(rawName: string): string {
  if (!rawName || rawName.includes("\0")) {
    throw new ShimZipError("ZIP contains an invalid filename.");
  }
  if (rawName.includes("\\")) {
    throw new ShimZipError(`ZIP entry path must use forward slashes: ${rawName}`);
  }
  if (rawName.startsWith("/") || /^[A-Za-z]:/.test(rawName)) {
    throw new ShimZipError(`ZIP entry cannot use an absolute path: ${rawName}`);
  }
  const normalized = rawName.replace(/^\.\//, "");
  const segments = normalized.split("/");
  for (const seg of segments) {
    if (seg === "..") {
      throw new ShimZipError(`ZIP entry contains unsafe path traversal: ${rawName}`);
    }
  }
  return normalized;
}

function isIgnoredMetadataPath(entryName: string): boolean {
  if (!entryName || entryName.endsWith("/")) return true;
  if (entryName.startsWith("__MACOSX/") || entryName.includes("/__MACOSX/")) return true;
  const base = entryName.split("/").pop() ?? "";
  if (base === ".DS_Store" || base.startsWith("._")) return true;
  return false;
}

export function buildZipArchive(entries: ZipFileEntryInput[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const safeName = validateSafeArchivePath(entry.name);
    const nameBuf = Buffer.from(safeName, "utf-8");
    const rawBuf = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content, "utf-8");
    const crc = computeCrc32(rawBuf);
    const deflated = zlib.deflateRawSync(rawBuf, { level: 6 });
    const useDeflate = deflated.length < rawBuf.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : rawBuf;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(LFH_SIG, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(rawBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localParts.push(lfh, nameBuf, payload);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(CD_SIG, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(rawBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(offset, 42);

    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + payload.length;
  }

  const centralSize = centralParts.reduce((acc, b) => acc + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function findEocdOffset(buf: Buffer): number {
  const minOffset = Math.max(0, buf.length - 65_557);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) {
        return i;
      }
    }
  }
  return -1;
}

export function extractZipArchive(
  zipBytes: Buffer,
  limits?: {
    maxZipBytes?: number;
    maxEntries?: number;
    maxEntryUncompressedBytes?: number;
    maxTotalUncompressedBytes?: number;
  },
): ZipExtractedEntry[] {
  const maxZipBytes = limits?.maxZipBytes ?? MAX_SHIM_ZIP_BYTES;
  const maxEntries = limits?.maxEntries ?? MAX_SHIM_ZIP_ENTRIES;
  const maxEntryBytes = limits?.maxEntryUncompressedBytes ?? MAX_SHIM_ZIP_ENTRY_UNCOMPRESSED_BYTES;
  const maxTotalBytes = limits?.maxTotalUncompressedBytes ?? MAX_SHIM_ZIP_TOTAL_UNCOMPRESSED_BYTES;

  if (!zipBytes || zipBytes.length < 22) {
    throw new ShimZipError("Uploaded file is not a valid ZIP archive.");
  }
  if (zipBytes.length > maxZipBytes) {
    throw new ShimZipError(
      `ZIP file is too large (${Math.ceil(zipBytes.length / 1024)} KB). Maximum is ${Math.floor(maxZipBytes / 1024)} KB.`,
      413,
    );
  }

  const eocdOffset = findEocdOffset(zipBytes);
  if (eocdOffset < 0) {
    throw new ShimZipError("Could not find ZIP directory header. Make sure the file is a valid .zip archive.");
  }

  const diskNum = zipBytes.readUInt16LE(eocdOffset + 4);
  const cdDisk = zipBytes.readUInt16LE(eocdOffset + 6);
  const totalEntries = zipBytes.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBytes.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBytes.readUInt32LE(eocdOffset + 16);

  if (diskNum !== 0 || cdDisk !== 0) {
    throw new ShimZipError("Multi-disk ZIP archives are not supported.");
  }
  if (totalEntries > maxEntries) {
    throw new ShimZipError(`ZIP contains too many entries (${totalEntries}). Maximum is ${maxEntries}.`);
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new ShimZipError("ZIP central directory is corrupted.");
  }

  const results: ZipExtractedEntry[] = [];
  const seenNames = new Set<string>();
  let cursor = cdOffset;
  let totalExtractedBytes = 0;

  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > eocdOffset) {
      throw new ShimZipError("ZIP central directory ended unexpectedly.");
    }
    if (zipBytes.readUInt32LE(cursor) !== CD_SIG) {
      throw new ShimZipError("Invalid ZIP central directory entry.");
    }

    const flags = zipBytes.readUInt16LE(cursor + 8);
    const method = zipBytes.readUInt16LE(cursor + 10);
    const expectedCrc = zipBytes.readUInt32LE(cursor + 16);
    const compressedSize = zipBytes.readUInt32LE(cursor + 20);
    const declaredUncompressedSize = zipBytes.readUInt32LE(cursor + 24);
    const nameLen = zipBytes.readUInt16LE(cursor + 28);
    const extraLen = zipBytes.readUInt16LE(cursor + 30);
    const commentLen = zipBytes.readUInt16LE(cursor + 32);
    const localOffset = zipBytes.readUInt32LE(cursor + 42);

    const headerEnd = cursor + 46 + nameLen + extraLen + commentLen;
    if (headerEnd > eocdOffset) {
      throw new ShimZipError("ZIP central directory metadata is truncated.");
    }

    const rawName = zipBytes.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf-8");
    cursor = headerEnd;

    const safeName = validateSafeArchivePath(rawName);
    if (isIgnoredMetadataPath(safeName)) {
      continue;
    }

    if ((flags & 0x0001) !== 0) {
      throw new ShimZipError(`Encrypted ZIP entries are not supported (${safeName}).`);
    }
    if (declaredUncompressedSize > maxEntryBytes) {
      throw new ShimZipError(
        `ZIP entry '${safeName}' exceeds the ${Math.floor(maxEntryBytes / 1024)} KB per-file limit.`,
        413,
      );
    }
    if (seenNames.has(safeName)) {
      throw new ShimZipError(`ZIP contains duplicate file entry: ${safeName}`);
    }
    seenNames.add(safeName);

    if (localOffset + 30 > cdOffset) {
      throw new ShimZipError(`ZIP local header is out of bounds for '${safeName}'.`);
    }
    if (zipBytes.readUInt32LE(localOffset) !== LFH_SIG) {
      throw new ShimZipError(`Invalid ZIP local header for '${safeName}'.`);
    }

    const lfhNameLen = zipBytes.readUInt16LE(localOffset + 26);
    const lfhExtraLen = zipBytes.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > cdOffset || dataEnd < dataStart) {
      throw new ShimZipError(`ZIP entry data is corrupted for '${safeName}'.`);
    }

    const compressedSlice = zipBytes.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (method === 0) {
      if (compressedSlice.length > maxEntryBytes) {
        throw new ShimZipError(
          `ZIP entry '${safeName}' exceeds the ${Math.floor(maxEntryBytes / 1024)} KB per-file limit.`,
          413,
        );
      }
      data = Buffer.from(compressedSlice);
    } else if (method === 8) {
      try {
        data = zlib.inflateRawSync(compressedSlice, { maxOutputLength: maxEntryBytes });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        if (msg.toLowerCase().includes("buffer length")) {
          throw new ShimZipError(
            `ZIP entry '${safeName}' expands beyond the ${Math.floor(maxEntryBytes / 1024)} KB safety limit.`,
            413,
          );
        }
        throw new ShimZipError(`Failed to decompress ZIP entry '${safeName}'.`);
      }
    } else {
      throw new ShimZipError(`Unsupported ZIP compression method (${method}) for '${safeName}'.`);
    }

    totalExtractedBytes += data.length;
    if (totalExtractedBytes > maxTotalBytes) {
      throw new ShimZipError(
        `Extracted ZIP contents exceed the ${Math.floor(maxTotalBytes / 1024)} KB safety limit.`,
        413,
      );
    }

    const actualCrc = computeCrc32(data);
    if (actualCrc !== expectedCrc) {
      throw new ShimZipError(`Checksum mismatch while reading '${safeName}'.`);
    }

    results.push({ name: safeName, data });
  }

  return results;
}

export interface PackedShimZipInput {
  shimVersionId: string;
  shimName: string;
  version: string;
  runtime: string;
  manifest: Record<string, unknown>;
  entrypoint?: string | null;
  sourceCode?: string | null;
}

export function buildShimExportZip(input: PackedShimZipInput): {
  filename: string;
  bytes: Buffer;
} {
  const safeBase = `${input.shimName}-${input.version}`
    .replace(/[^0-9A-Za-z._-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "shim";
  const folder = safeBase;

  const entries: ZipFileEntryInput[] = [
    {
      name: `${folder}/shim.json`,
      content: `${JSON.stringify(input.manifest, null, 2)}\n`,
    },
  ];

  const hasSource = typeof input.sourceCode === "string" && input.sourceCode.length > 0;
  const effectiveEntrypoint =
    input.entrypoint && isValidEntrypointFilename(input.entrypoint)
      ? input.entrypoint.trim()
      : "index.mjs";

  if (hasSource) {
    entries.push({
      name: `${folder}/${effectiveEntrypoint}`,
      content: input.sourceCode!,
    });
  }

  entries.push({
    name: `${folder}/README.md`,
    content: [
      `# ${input.shimName} (${input.version})`,
      "",
      `- Runtime: \`${input.runtime}\``,
      `- Shim ID: \`${input.shimVersionId}\``,
      "",
      "## How to edit and re-upload",
      "",
      "1. Edit `shim.json`" + (hasSource ? ` and \`${effectiveEntrypoint}\`` : "") + " in your local editor.",
      "2. Re-zip this folder (or zip the files directly at the archive root).",
      "3. In ShimShimma, open **Shims** and click **Upload ZIP** to publish your changes.",
      "",
      "> Keep the same `name` and `version` in `shim.json` to save a new revision,",
      "> or change `name` / `version` to install it as a new shim.",
      "",
    ].join("\n"),
  });

  return {
    filename: `${safeBase}.zip`,
    bytes: buildZipArchive(entries),
  };
}

export interface ParsedShimZipPackage {
  manifest: Record<string, unknown>;
  entrypoint: string | null;
  sourceCode: string | null;
  files: string[];
}

const PREFERRED_ENTRYPOINTS = [
  "index.mjs",
  "index.js",
  "main.mjs",
  "main.js",
  "handler.mjs",
  "handler.js",
];

function stripSingleTopLevelFolder(entries: ZipExtractedEntry[]): ZipExtractedEntry[] {
  const hasRootManifest = entries.some((e) => e.name === "shim.json");
  if (hasRootManifest) return entries;

  const topSegments = new Set<string>();
  for (const e of entries) {
    const slashIdx = e.name.indexOf("/");
    if (slashIdx <= 0) {
      return entries;
    }
    topSegments.add(e.name.slice(0, slashIdx));
  }

  if (topSegments.size !== 1) return entries;
  const prefix = `${Array.from(topSegments)[0]}/`;
  return entries.map((e) => ({
    name: e.name.slice(prefix.length),
    data: e.data,
  }));
}

export function parseShimZipPackage(zipBytes: Buffer): ParsedShimZipPackage {
  const rawEntries = extractZipArchive(zipBytes);
  if (rawEntries.length === 0) {
    throw new ShimZipError("The uploaded ZIP archive is empty.");
  }

  const entries = stripSingleTopLevelFolder(rawEntries);
  const manifestEntry = entries.find((e) => e.name === "shim.json");
  if (!manifestEntry) {
    throw new ShimZipError("Missing shim.json inside the ZIP archive.");
  }

  let manifestObj: unknown;
  try {
    manifestObj = JSON.parse(manifestEntry.data.toString("utf-8"));
  } catch (err) {
    throw new ShimZipError(
      `Invalid JSON in shim.json: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!manifestObj || typeof manifestObj !== "object" || Array.isArray(manifestObj)) {
    throw new ShimZipError("shim.json must contain a JSON object.");
  }

  const manifest = manifestObj as Record<string, unknown>;
  const runtime = typeof manifest.runtime === "string" ? manifest.runtime : "amplify_js";

  const rootJsEntries = entries.filter(
    (e) => !e.name.includes("/") && isValidEntrypointFilename(e.name),
  );

  let chosenJs: ZipExtractedEntry | undefined;
  for (const preferred of PREFERRED_ENTRYPOINTS) {
    const match = rootJsEntries.find((e) => e.name === preferred);
    if (match) {
      chosenJs = match;
      break;
    }
  }
  if (!chosenJs && rootJsEntries.length === 1) {
    chosenJs = rootJsEntries[0];
  } else if (!chosenJs && rootJsEntries.length > 1) {
    const names = rootJsEntries.map((e) => e.name).join(", ");
    throw new ShimZipError(
      `Found multiple JS entrypoints (${names}). Name your entrypoint 'index.mjs' or keep only one .mjs/.js file.`,
    );
  }

  if (runtime === "amplify_js" && !chosenJs) {
    throw new ShimZipError(
      "JS shims require an entrypoint file (such as index.mjs) alongside shim.json.",
    );
  }

  const sourceCode = chosenJs ? chosenJs.data.toString("utf-8") : null;
  if (sourceCode !== null && Buffer.byteLength(sourceCode, "utf-8") > 200_000) {
    throw new ShimZipError("Entrypoint source code exceeds the 200 KB limit.", 413);
  }

  return {
    manifest,
    entrypoint: chosenJs?.name ?? null,
    sourceCode,
    files: entries.map((e) => e.name),
  };
}
