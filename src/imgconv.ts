// Photon (WASM) image library: lets ta convert JPEG/WebP/GIF to PNG for terminals that only
// take PNG in the Kitty graphics protocol (Ghostty, kitty, WezTerm, ...). Copied from pi
// (pi-coding-agent dist/utils/photon.js + exif-orientation.js + image-convert.js).
import { createRequire } from "node:module";
const fs: typeof import("node:fs") = createRequire(import.meta.url)("node:fs");
import * as path from "node:path";
import { fileURLToPath } from "node:url";

let photonModule: any = null;
let loadPromise: Promise<any> | null = null;
const WASM_FILENAME = "photon_rs_bg.wasm";
function pathOrNull(file: unknown): string | null {
	if (typeof file === "string") return file;
	if (file instanceof URL) return fileURLToPath(file);
	return null;
}
function patchPhotonWasmRead(): () => void {
	const originalReadFileSync = fs.readFileSync.bind(fs);
	const fallbackPaths = [path.join(path.dirname(process.execPath), WASM_FILENAME), path.join(process.cwd(), "photon", WASM_FILENAME)];
	const patched = (...args: any[]) => {
		const file = pathOrNull(args[0]);
		if (file && file.endsWith(WASM_FILENAME)) {
			try { return (originalReadFileSync as any)(...args); } catch (error: any) {
				if (error?.code && error.code !== "ENOENT") throw error;
				for (const p of fallbackPaths) if (fs.existsSync(p)) return (originalReadFileSync as any)(p);
				throw error;
			}
		}
		return (originalReadFileSync as any)(...args);
	};
	(fs as any).readFileSync = patched;
	return () => { (fs as any).readFileSync = originalReadFileSync; };
}
export async function loadPhoton(): Promise<any> {
	if (photonModule) return photonModule;
	if (loadPromise) return loadPromise;
	loadPromise = (async () => {
		const restore = patchPhotonWasmRead();
		try { photonModule = await import("@silvia-odwyer/photon-node"); } catch { photonModule = null; }
		finally { restore(); }
		return photonModule;
	})();
	return loadPromise;
}

function readOrientationFromTiff(bytes: any, tiffStart: any) {
    if (tiffStart + 8 > bytes.length)
        return 1;
    const byteOrder = (bytes[tiffStart] << 8) | bytes[tiffStart + 1];
    const le = byteOrder === 0x4949;
    const read16 = (pos: any) => {
        if (le)
            return bytes[pos] | (bytes[pos + 1] << 8);
        return (bytes[pos] << 8) | bytes[pos + 1];
    };
    const read32 = (pos: any) => {
        if (le)
            return bytes[pos] | (bytes[pos + 1] << 8) | (bytes[pos + 2] << 16) | (bytes[pos + 3] << 24);
        return ((bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3]) >>> 0;
    };
    const ifdOffset = read32(tiffStart + 4);
    const ifdStart = tiffStart + ifdOffset;
    if (ifdStart + 2 > bytes.length)
        return 1;
    const entryCount = read16(ifdStart);
    for (let i = 0; i < entryCount; i++) {
        const entryPos = ifdStart + 2 + i * 12;
        if (entryPos + 12 > bytes.length)
            return 1;
        if (read16(entryPos) === 0x0112) {
            const value = read16(entryPos + 8);
            return value >= 1 && value <= 8 ? value : 1;
        }
    }
    return 1;
}
function findJpegTiffOffset(bytes: any) {
    let offset = 2;
    while (offset < bytes.length - 1) {
        if (bytes[offset] !== 0xff)
            return -1;
        const marker = bytes[offset + 1];
        if (marker === 0xff) {
            offset++;
            continue;
        }
        if (marker === 0xe1) {
            if (offset + 4 >= bytes.length)
                return -1;
            const segmentStart = offset + 4;
            if (segmentStart + 6 > bytes.length)
                return -1;
            if (hasExifHeader(bytes, segmentStart))
                return segmentStart + 6;
        }
        if (offset + 4 > bytes.length)
            return -1;
        const length = (bytes[offset + 2] << 8) | bytes[offset + 3];
        offset += 2 + length;
    }
    return -1;
}
function findWebpTiffOffset(bytes: any) {
    let offset = 12;
    while (offset + 8 <= bytes.length) {
        const chunkId = String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
        const chunkSize = bytes[offset + 4] | (bytes[offset + 5] << 8) | (bytes[offset + 6] << 16) | (bytes[offset + 7] << 24);
        const dataStart = offset + 8;
        if (chunkId === "EXIF") {
            if (dataStart + chunkSize > bytes.length)
                return -1;
            // Some WebP files have "Exif\0\0" prefix before the TIFF header
            const tiffStart = chunkSize >= 6 && hasExifHeader(bytes, dataStart) ? dataStart + 6 : dataStart;
            return tiffStart;
        }
        // RIFF chunks are padded to even size
        offset = dataStart + chunkSize + (chunkSize % 2);
    }
    return -1;
}
function hasExifHeader(bytes: any, offset: any) {
    return (bytes[offset] === 0x45 &&
        bytes[offset + 1] === 0x78 &&
        bytes[offset + 2] === 0x69 &&
        bytes[offset + 3] === 0x66 &&
        bytes[offset + 4] === 0x00 &&
        bytes[offset + 5] === 0x00);
}
function getExifOrientation(bytes: any) {
    let tiffOffset = -1;
    // JPEG: starts with FF D8
    if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) {
        tiffOffset = findJpegTiffOffset(bytes);
    }
    // WebP: starts with RIFF....WEBP
    else if (bytes.length >= 12 &&
        bytes[0] === 0x52 &&
        bytes[1] === 0x49 &&
        bytes[2] === 0x46 &&
        bytes[3] === 0x46 &&
        bytes[8] === 0x57 &&
        bytes[9] === 0x45 &&
        bytes[10] === 0x42 &&
        bytes[11] === 0x50) {
        tiffOffset = findWebpTiffOffset(bytes);
    }
    if (tiffOffset === -1)
        return 1;
    return readOrientationFromTiff(bytes, tiffOffset);
}
function rotate90(photon: any, image: any, dstIndex: any) {
    const w = image.get_width();
    const h = image.get_height();
    const src = image.get_raw_pixels();
    const dst = new Uint8Array(src.length);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const srcIdx = (y * w + x) * 4;
            const dstIdx = dstIndex(x, y, w, h) * 4;
            dst[dstIdx] = src[srcIdx];
            dst[dstIdx + 1] = src[srcIdx + 1];
            dst[dstIdx + 2] = src[srcIdx + 2];
            dst[dstIdx + 3] = src[srcIdx + 3];
        }
    }
    return new photon.PhotonImage(dst, h, w);
}
// Flip orientations mutate in-place. Rotations return a new image (caller must free the old one if different).
export function applyExifOrientation(photon: any, image: any, originalBytes: any) {
    const orientation = getExifOrientation(originalBytes);
    if (orientation === 1)
        return image;
    switch (orientation) {
        case 2:
            photon.fliph(image);
            return image;
        case 3:
            photon.fliph(image);
            photon.flipv(image);
            return image;
        case 4:
            photon.flipv(image);
            return image;
        case 5: {
            const rotated = rotate90(photon, image, (x: any, y: any, _w: any, h: any) => x * h + (h - 1 - y));
            photon.fliph(rotated);
            return rotated;
        }
        case 6:
            return rotate90(photon, image, (x: any, y: any, _w: any, h: any) => x * h + (h - 1 - y));
        case 7: {
            const rotated = rotate90(photon, image, (x: any, y: any, w: any, h: any) => (w - 1 - x) * h + y);
            photon.fliph(rotated);
            return rotated;
        }
        case 8:
            return rotate90(photon, image, (x: any, y: any, w: any, h: any) => (w - 1 - x) * h + y);
        default:
            return image;
    }
}


import { getCapabilities, setImageTranscoder } from "@earendil-works/pi-tui";

function encodePng(photon: any, bytes: Uint8Array): Uint8Array | null {
	try {
		const rawImage = photon.PhotonImage.new_from_byteslice(bytes);
		const image = applyExifOrientation(photon, rawImage, bytes);
		if (image !== rawImage) rawImage.free();
		try { return new Uint8Array(image.get_bytes()); } finally { image.free(); }
	} catch { return null; }
}
/**
 * On Kitty-protocol terminals register a PNG transcoder so JPEG/WebP/GIF images render instead
 * of the text placeholder (Kitty graphics only takes PNG; pi does the same with photon).
 * Await at startup so the first image already has it. Returns true when registered.
 */
export async function ensurePngTranscoder(): Promise<boolean> {
	if (getCapabilities().images !== "kitty") return false;
	const photon = await loadPhoton();
	if (!photon) return false;
	setImageTranscoder((base64Data: string) => {
		const png = encodePng(photon, new Uint8Array(Buffer.from(base64Data, "base64")));
		return png ? Buffer.from(png).toString("base64") : null;
	});
	return true;
}
