"use strict";

const NO_SPACE_AROUND = new Set(["{", "}", ";", ","]);

function isWhitespace(ch) {
    return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

function minifyCss(css) {
    let out = "";
    let i = 0;
    const n = css.length;
    let quote = null;
    let inUrl = false;
    let pendingSpace = false;

    while (i < n) {
        const ch = css[i];
        if (quote) {
            out += ch;
            if (ch === "\\" && i + 1 < n) {
                out += css[++i];
            } else if (ch === quote) {
                quote = null;
            }
            i++;
            continue;
        }
        if (inUrl) {
            if (ch === "\"" || ch === "'") {
                quote = ch;
                out += ch;
                i++;
                continue;
            }
            if (ch === ")") {
                inUrl = false;
            }
            out += ch;
            i++;
            continue;
        }
        if (ch === "/" && css[i + 1] === "*") {
            const end = css.indexOf("*/", i + 2);
            i = end === -1 ? n : end + 2;
            continue;
        }
        if (isWhitespace(ch)) {
            pendingSpace = true;
            i++;
            continue;
        }
        if (ch === "\"" || ch === "'") {
            if (pendingSpace && out.length > 0 && !NO_SPACE_AROUND.has(out[out.length - 1]) && out[out.length - 1] !== "(") {
                out += " ";
            }
            pendingSpace = false;
            quote = ch;
            out += ch;
            i++;
            continue;
        }
        if ((ch === "u" || ch === "U") && css.slice(i, i + 4).toLowerCase() === "url(") {
            if (pendingSpace && out.length > 0 && !NO_SPACE_AROUND.has(out[out.length - 1]) && out[out.length - 1] !== "(") {
                out += " ";
            }
            pendingSpace = false;
            out += css.slice(i, i + 4);
            i += 4;
            inUrl = true;
            continue;
        }
        if (NO_SPACE_AROUND.has(ch)) {
            if (ch === "}" && out.endsWith(";")) {
                out = out.slice(0, -1);
            }
            pendingSpace = false;
            out += ch;
            i++;
            continue;
        }
        if (pendingSpace) {
            const prev = out[out.length - 1];
            if (out.length > 0 && !NO_SPACE_AROUND.has(prev) && prev !== "(") {
                out += " ";
            }
            pendingSpace = false;
        }
        out += ch;
        i++;
    }

    return out.trim();
}

module.exports = { minifyCss };
