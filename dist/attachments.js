// Spec revision 8, section 6a: viewing image attachments. Revision 9: the image type comes from the downloaded
// bytes, candidates may come from original_content_type or (both types missing) the file-name ending, 20 MB limit.
// Downloads only viewable images (PNG, JPEG, GIF, WebP) from cdn.discordapp.com or media.discordapp.net,
// over HTTPS, without following redirects and without sending the Discord token or any other secret.
// Saves into the install's own runtime folder under attachments/<trigger message_id>/, named by message id and index.
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import https from "node:https";
import { join } from "node:path";
import { redactKnown, redactSecrets } from "./redact.js";
export const viewableImageTypes = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/gif": "gif",
    "image/webp": "webp",
};
// Revision 9: 20 MB = 20 x 1024 x 1024 bytes.
export const maxAttachmentBytes = 20 * 1024 * 1024;
export const maxImagesPerCommand = 4;
export const attachmentDownloadTimeoutMs = 20_000;
export const attachmentRetentionMs = 24 * 60 * 60 * 1000;
export const attachmentNameMaxChars = 80;
export const cdnHosts = ["cdn.discordapp.com", "media.discordapp.net"];
// Reported content type, lower-cased, without parameters. "" when missing.
export function reportedType(a) {
    return String(a.content_type ?? "").split(";")[0].trim().toLowerCase();
}
// Revision 8 name, kept for callers: content_type alone is one of the four image types.
export function isViewableImage(a) {
    return Object.prototype.hasOwnProperty.call(viewableImageTypes, reportedType(a));
}
// Discord's original_content_type, lower-cased, without parameters. "" when missing.
export function originalType(a) {
    return String(a.original_content_type ?? "").split(";")[0].trim().toLowerCase();
}
function isImageType(t) {
    return Object.prototype.hasOwnProperty.call(viewableImageTypes, t);
}
const imageNameEndings = [".png", ".jpg", ".jpeg", ".gif", ".webp"];
// Revision 9, section 6a item 3: SVG when content_type or original_content_type is image/svg+xml.
export function isSvgAttachment(a) {
    return reportedType(a) === "image/svg+xml" || originalType(a) === "image/svg+xml";
}
// Revision 9, section 6a item 3: candidate image (tried and downloaded) when content_type OR
// original_content_type is image/png, image/jpeg, image/gif or image/webp, or when both are missing and the
// file name ends in .png, .jpg, .jpeg, .gif or .webp (case-insensitive). The file name only decides whether to
// try; the bytes decide whether it is saved. SVG-labeled attachments are never candidates.
export function isCandidateImage(a) {
    if (isSvgAttachment(a))
        return false;
    const ct = reportedType(a);
    const ot = originalType(a);
    if (isImageType(ct) || isImageType(ot))
        return true;
    if (!ct && !ot) {
        const name = String(a.filename ?? "").toLowerCase();
        return imageNameEndings.some((e) => name.endsWith(e));
    }
    return false;
}
// Revision 9: downloaded bytes that look like SVG or XML (optional BOM, whitespace, XML declaration,
// comments or doctype). Checked only when the bytes are not PNG, JPEG, GIF or WebP.
export function looksLikeSvgOrXml(buf) {
    let s = buf.subarray(0, 4096).toString("utf8");
    if (s.charCodeAt(0) === 0xfeff)
        s = s.slice(1);
    if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) {
        s = buf.subarray(0, 4096).toString("latin1").replace(/\0/g, "");
    }
    s = s.replace(/^\s+/, "");
    if (/^<\?xml|^<svg[\s>/]|^<!--|^<!doctype\b/i.test(s))
        return true;
    return /<svg[\s>]/i.test(s.slice(0, 2048));
}
// File name is untrusted: strip control characters, path separators and the characters that would break the
// "[attachment ...]" listing, clip to 80 characters, then redact like message text.
export function cleanAttachmentName(name, known) {
    let s = String(name ?? "");
    s = s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "");
    s = s.replace(/[\/\\]/g, "");
    s = s.replace(/[\[\],]/g, "_");
    s = s.replace(/\s+/g, " ").trim();
    if (s.length > attachmentNameMaxChars)
        s = s.slice(0, attachmentNameMaxChars);
    s = redactKnown(redactSecrets(s), known);
    if (!s)
        s = "unnamed";
    return s;
}
export function attachmentLines(list, known) {
    return (list ?? []).map((a, i) => {
        const type = reportedType(a) || "unknown type";
        const size = typeof a.size === "number" && Number.isFinite(a.size) ? String(a.size) : "unknown";
        const safeType = type.replace(/[^a-z0-9.+\/-]/g, "").slice(0, 60) || "unknown type";
        return `[attachment ${i + 1}: ${cleanAttachmentName(a.filename, known)}, ${safeType}, ${size} bytes, ${isCandidateImage(a) ? "image" : "not an image"}]`;
    });
}
// Signature check. Returns the extension the bytes actually are, or null.
export function sniffImage(buf) {
    if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
        return "png";
    if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)
        return "jpg";
    if (buf.length >= 6) {
        const h = buf.subarray(0, 6).toString("latin1");
        if (h === "GIF87a" || h === "GIF89a")
            return "gif";
    }
    if (buf.length >= 12 && buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP")
        return "webp";
    return null;
}
// Checks the URL Discord returned. Only https, only the two CDN hosts, default port, no userinfo.
export function checkCdnUrl(raw) {
    if (typeof raw !== "string" || !raw)
        return { ok: false, reason: "no download URL from Discord" };
    let u;
    try {
        u = new URL(raw);
    }
    catch {
        return { ok: false, reason: "bad download URL from Discord" };
    }
    if (u.protocol !== "https:")
        return { ok: false, reason: "download URL is not HTTPS" };
    if (!cdnHosts.includes(u.hostname.toLowerCase()))
        return { ok: false, reason: "download host not allowed" };
    if (u.port && u.port !== "443")
        return { ok: false, reason: "download host not allowed" };
    if (u.username || u.password)
        return { ok: false, reason: "download URL has credentials" };
    return { ok: true, url: u };
}
export function downloadImage(url, timeoutMs = attachmentDownloadTimeoutMs) {
    return new Promise((resolve) => {
        let done = false;
        const finish = (r) => { if (!done) {
            done = true;
            clearTimeout(timer);
            resolve(r);
        } };
        // No authorization header and no cookies: the CDN gets no token or secret.
        const req = https.request({ protocol: "https:", hostname: url.hostname, port: 443, path: url.pathname + url.search, method: "GET", headers: { "user-agent": "DiscordBot (discord-bridge, 1.0.0)", accept: "image/png,image/jpeg,image/gif,image/webp" } }, (res) => {
            const status = res.statusCode ?? 0;
            if (status >= 300 && status < 400) {
                res.resume();
                req.destroy();
                finish({ ok: false, reason: "redirect not followed" });
                return;
            }
            if (status !== 200) {
                res.resume();
                req.destroy();
                finish({ ok: false, reason: `download failed (HTTP ${status})` });
                return;
            }
            const declared = Number(res.headers["content-length"]);
            if (Number.isFinite(declared) && declared > maxAttachmentBytes) {
                res.resume();
                req.destroy();
                finish({ ok: false, reason: "larger than 20 MB" });
                return;
            }
            const chunks = [];
            let total = 0;
            res.on("data", (c) => {
                total += c.length;
                if (total > maxAttachmentBytes) {
                    req.destroy();
                    finish({ ok: false, reason: "larger than 20 MB" });
                    return;
                }
                chunks.push(c);
            });
            res.on("end", () => finish({ ok: true, data: Buffer.concat(chunks) }));
            res.on("error", () => finish({ ok: false, reason: "download error" }));
        });
        const timer = setTimeout(() => { req.destroy(); finish({ ok: false, reason: "download timed out after 20 seconds" }); }, timeoutMs);
        req.on("error", () => finish({ ok: false, reason: "download error" }));
        req.end();
    });
}
function plainDir(p) {
    try {
        const st = lstatSync(p);
        return st.isDirectory() && !st.isSymbolicLink();
    }
    catch {
        return false;
    }
}
// runtime/attachments/ (0700). Refuses a symlink or a non-directory in its place.
export function ensureAttachmentsRoot(runtime) {
    const root = join(runtime, "attachments");
    if (existsSync(root) || isSymlink(root)) {
        if (!plainDir(root))
            throw new Error("attachments folder is not a plain directory");
        chmodSync(root, 0o700);
    }
    else {
        mkdirSync(root, { mode: 0o700 });
    }
    return root;
}
function isSymlink(p) {
    try {
        return lstatSync(p).isSymbolicLink();
    }
    catch {
        return false;
    }
}
// Deletes attachment folders (named by trigger message id) older than 24 hours. Returns how many were removed.
export function cleanupAttachments(root, now) {
    let removed = 0;
    for (const name of readdirSync(root)) {
        if (!/^\d{5,25}$/.test(name))
            continue;
        const p = join(root, name);
        try {
            const st = lstatSync(p);
            if (now - st.mtimeMs > attachmentRetentionMs) {
                rmSync(p, { recursive: true, force: true });
                removed += 1;
            }
        }
        catch { /* ignore */ }
    }
    return removed;
}
export function ensureTriggerDir(root, triggerId) {
    if (!/^\d{5,25}$/.test(triggerId))
        throw new Error("bad trigger id");
    const d = join(root, triggerId);
    if (existsSync(d) || isSymlink(d)) {
        if (!plainDir(d))
            throw new Error("attachment folder is not a plain directory");
    }
    else {
        mkdirSync(d, { mode: 0o700 });
    }
    chmodSync(d, 0o700);
    return d;
}
// Writes 0600, replacing an existing file of the same name (same command, same trigger, same source and index).
export function saveImage(dir, sourceId, index, ext, data) {
    if (!/^\d{5,25}$/.test(sourceId) || !/^(png|jpg|gif|webp)$/.test(ext) || !Number.isInteger(index) || index < 1)
        throw new Error("bad save target");
    const name = `${sourceId}-${index}.${ext}`;
    const dest = join(dir, name);
    const tmp = join(dir, `.${name}.${process.pid}.tmp`);
    try {
        const st = lstatSync(dest);
        if (st.isSymbolicLink() || !st.isFile())
            unlinkSync(dest);
    }
    catch { /* absent */ }
    writeFileSync(tmp, data, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, dest);
    chmodSync(dest, 0o600);
    return dest;
}
