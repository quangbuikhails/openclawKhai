// Soát kho tri thức (Gói 5, G5-05, PLAN.md D58). CHỈ ĐỌC, không gọi mạng.
// Chạy qua scripts/soat-kho.sh: container tạm từ image OpenClaw đã ghim, --network none, --read-only, kho gắn /kho chỉ đọc.
// Bốn phép kiểm: (1) quá cũ, (2) lộ bí mật, (3) mồ côi theo YAML, (4) liên kết gãy; kèm kiểm phần đầu trang (chỉ các trường bốn phép cần).
// Báo cáo ra stdout: chỉ đường dẫn tương đối, dòng, loại, mô tả. KHÔNG in nội dung trang, KHÔNG in giá trị khớp.
// Mã thoát: 0 sạch, 1 có mục cần xem, 2 có mục mức cao, 3 lỗi chạy.
import { lstat, readdir, readFile } from "node:fs/promises";
import { isUtf8 } from "node:buffer";
import path from "node:path";

const TZ = "Asia/Ho_Chi_Minh";
const TIERS = ["nguon", "wiki", "ghi-nho"];
const TINH_TRANG_CHUA_RO = ["", "chua-ro"];
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const DRIVE_PREFIX = "https://drive.google.com/";

// ---- Tham số ----
function parseArgs(argv) {
  const opts = { kho: "/kho", quaCu: 180 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const v = argv[i + 1];
    if (a === "--kho" && v) (opts.kho = v), i++;
    else if (a === "--qua-cu" && /^[1-9]\d{0,4}$/.test(v ?? "")) (opts.quaCu = Number(v)), i++;
    else throw new Error(`tham số không hợp lệ: ${a}`);
  }
  return opts;
}

// ---- Ngày theo Asia/Ho_Chi_Minh (container chạy múi UTC; Node có ICU đầy đủ) ----
function nowParts() {
  const f = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const p = Object.fromEntries(f.formatToParts(new Date()).map((x) => [x.type, x.value]));
  return { iso: `${p.year}-${p.month}-${p.day}`, hien: `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}` };
}
// Ngày yyyy-mm-dd hợp lệ thì trả số ngày kể từ 1970-01-01 (theo lịch), không thì null.
function dayNumber(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s ?? "");
  if (!m) return null;
  const [y, mo, d] = m.slice(1).map(Number);
  const t = Date.UTC(y, mo - 1, d);
  const dt = new Date(t);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return t / 86400000;
}
const showDate = (iso) => iso.split("-").reverse().join("/");

// ---- Phần đầu YAML ----
// Bản chép tối giản từ frontMatter() của mcp-kho/server.mjs (không import được: tệp đó không export và chạy server khi nạp).
// Khác bản gốc: giữ số dòng của từng khóa, từng mục danh sách; bỏ chú thích " # …" ngoài dấu nháy; "[]" là danh sách rỗng.
function frontMatter(lines) {
  if (lines[0]?.trim() !== "---") return null;
  const val = {};
  const ln = {};
  let key = null;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "---") return { val, ln, bodyStart: i + 1 };
    const item = line.match(/^\s*-\s+(.*)$/); // nhận cả danh sách không thụt lề
    if (item && key) {
      if (!Array.isArray(val[key])) {
        val[key] = val[key] ? [val[key]] : [];
        ln[key] = val[key].map(() => ln[key]);
      }
      val[key].push(unquote(item[1]));
      ln[key].push(i + 1);
      continue;
    }
    const kv = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (kv) {
      key = kv[1];
      const v = unquote(kv[2]);
      val[key] = v === "[]" ? [] : v;
      ln[key] = i + 1;
    }
  }
  return null; // không đóng "---": coi như không có YAML
}
function unquote(raw) {
  const v = raw.trim();
  const q = v.match(/^"([^"]*)"\s*(?:#.*)?$/) ?? v.match(/^'([^']*)'\s*(?:#.*)?$/);
  if (q) return q[1];
  return v.replace(/(^|\s+)#.*$/, "").trim();
}
// Giá trị của trường thành danh sách {v, line}, bỏ mục rỗng.
function items(fm, key) {
  const v = fm.val[key];
  if (Array.isArray(v)) return v.map((x, i) => ({ v: x, line: fm.ln[key][i] })).filter((x) => x.v);
  return v ? [{ v, line: fm.ln[key] }] : [];
}

// ---- Mẫu bí mật (chỉ là mẫu, không chứa giá trị thật) ----
const HIGH = [
  ["khóa riêng (PRIVATE KEY)", /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/],
  ["client secret Google (GOCSPX-)", /GOCSPX-[A-Za-z0-9_-]{10,}/],
  ["khóa API Google (AIza)", /AIza[0-9A-Za-z_-]{35}/],
  ["access token Google (ya29.)", /ya29\.[0-9A-Za-z_-]{20,}/],
  ["refresh token Google (1//)", /(?<![A-Za-z0-9:/])1\/\/[0-9A-Za-z_-]{20,}/],
  ["token GitHub", /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/],
  ["token bot Telegram", /(?<![0-9])\d{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/],
  ["khóa sk-", /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{20,}/],
  ["khóa AWS (AKIA)", /(?<![A-Z0-9])AKIA[0-9A-Z]{16}(?![A-Z0-9])/],
  ["JWT", /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ["Authorization: Bearer", /Authorization:\s*Bearer\s+[\w.~+/=-]{16,}/i],
  ["gán TOKEN/PASSWORD/SECRET có giá trị", /(?<![A-Za-z0-9_])[A-Z0-9_]*(?:TOKEN|PASSWORD|SECRET)[A-Z0-9_]*\s*[=:]\s*["']?(?![<$])[^\s"'<>]{8,}/],
  ["chuỗi hex từ 32 ký tự", /(?<![0-9A-Za-z])[0-9a-fA-F]{32,}(?![0-9A-Za-z])/],
  ["email Service Account", /[a-z0-9-]+@[a-z0-9-]+\.iam\.gserviceaccount\.com/i],
  ["địa chỉ iCal bí mật", /calendar\.google\.com\/calendar\/ical\/[^\s/]+\/private-[0-9a-f]+/i],
  ["dấu độ mật (Độ mật:)", /độ mật\s*:/iu],
];
const DO_MAT = new Set(["MẬT", "TỐI MẬT", "TUYỆT MẬT"]); // so khớp cả dòng, sau NFC, bỏ ký tự Markdown
const REVIEW_EVERYWHERE = [["ID lịch Google", /[\w.-]+(?:@|%40)group\.calendar\.google\.com/i]];
// Link Sheets, Docs, Drive chỉ báo ngoài nguon/, wiki/, mau/ (hai tầng đó là thiết kế của kho, D53; mau/ chứa link mẫu; D58).
const REVIEW_OUTSIDE_TIERS = [["link Google Sheets, Docs, Drive", /(?:docs|drive|sheets)\.google\.com\/\S/i]];
// Chỉ cho tệp .json (chủ yếu .obsidian/plugins/*/data.json): khóa tên nhạy cảm mang chuỗi từ 16 ký tự, không phải giữ chỗ (D58).
const JSON_KEY = /token|secret|password|passwd|api[_-]?key|access[_-]?key|client[_-]?secret/i;
const JSON_PAIR = /"((?:[^"\\]|\\.)*)"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
const isPlaceholder = (v) => /^\s*(?:<[^>]*>|\$\{[^}]*\}|\$[A-Z_][A-Z0-9_]*)\s*$/.test(v);
const isDoMatLine = (line) => DO_MAT.has(line.replace(/^\s*(?:>\s*)*(?:[-+*]|\d+[.)])\s+/, "").replace(/[*_#>|`~[\]()]/g, " ").replace(/\s+/g, " ").trim());

// ---- Báo cáo ----
const findings = [];
const LOAI = { cu: "quá cũ", bimat: "bí mật", moco: "mồ côi", gay: "liên kết gãy", dau: "phần đầu trang", khong: "không quét được" };
const add = (muc, loai, rel, line, mota) => findings.push({ muc, loai, rel, line, mota });

// ---- Duyệt kho: mọi tệp, trừ thư mục .git; không đi theo symlink ----
async function walk(root) {
  const files = [];
  async function go(dir, rel) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      if (rel === "") throw new Error("không đọc được thư mục kho");
      add("XEM", "khong", rel, null, "không đọc được thư mục");
      return;
    }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory() && e.name === ".git") continue;
      if (e.isSymbolicLink()) add("XEM", "khong", r, null, "liên kết tượng trưng (symlink), không đi theo");
      else if (e.isDirectory()) await go(path.join(dir, e.name), r);
      else if (e.isFile()) files.push(r);
    }
  }
  await go(root, "");
  return files;
}

// ---- Phân giải liên kết trong thân trang ----
function makeResolver(files) {
  const all = new Set(files);
  const lower = new Map(); // đường dẫn thường hóa -> đường dẫn thật
  const byName = new Map(); // tên tệp thường hóa -> [đường dẫn]
  for (const f of files) {
    if (f.split("/").some((p) => p.startsWith("."))) continue; // Obsidian không liên kết tới tệp ẩn
    lower.set(f.toLowerCase(), f);
    const n = path.posix.basename(f).toLowerCase();
    byName.set(n, [...(byName.get(n) ?? []), f]);
  }
  const has = (p) => lower.has(p.toLowerCase());
  // Liên kết kiểu Obsidian [[đích#mục|tên]]: trả "ok" | "gay" | "mo-ho".
  function wiki(target, fromDir) {
    const t = target.replace(/^\/+/, "");
    const cands = /\.[A-Za-z0-9]{1,5}$/.test(t) ? [t, `${t}.md`] : [`${t}.md`, t];
    if (t.includes("/")) {
      for (const c of cands) if (has(c) || has(path.posix.normalize(path.posix.join(fromDir, c)))) return "ok";
      for (const c of cands) {
        const suf = `/${c.toLowerCase()}`;
        const hits = [...lower.keys()].filter((k) => k.endsWith(suf));
        if (hits.length === 1) return "ok";
        if (hits.length > 1) return "mo-ho";
      }
      return "gay";
    }
    for (const c of cands) {
      const hits = byName.get(c.toLowerCase()) ?? [];
      if (hits.length === 1) return "ok";
      if (hits.length > 1) return "mo-ho";
    }
    return "gay";
  }
  // Liên kết Markdown [chữ](đích.md): tương đối theo thư mục trang, rồi theo gốc kho.
  function md(target, fromDir) {
    let t = target;
    try {
      t = decodeURIComponent(t);
    } catch {
      return "gay";
    }
    const rel = path.posix.normalize(path.posix.join(fromDir, t));
    if (!rel.startsWith("../") && all.has(rel)) return "ok";
    const fromRoot = path.posix.normalize(t.replace(/^\/+/, ""));
    if (!fromRoot.startsWith("../") && all.has(fromRoot)) return "ok";
    return "gay";
  }
  return { wiki, md, all };
}

function checkBodyLinks(rel, lines, start, resolver) {
  const dir = path.posix.dirname(rel);
  let fence = false;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(```|~~~)/.test(line)) {
      fence = !fence;
      continue;
    }
    if (fence) continue;
    const text = line.replace(/`[^`]*`/g, ""); // bỏ mã nội dòng
    for (const m of text.matchAll(/\[\[([^\]\n]+?)\]\]/g)) {
      const target = m[1].split(/\\?\|/)[0].split("#")[0].trim(); // trong bảng Obsidian thoát "|" thành "\|"
      if (!target) continue; // [[#mục]] trong cùng trang
      const r = resolver.wiki(target, dir);
      if (r === "gay") add("XEM", "gay", rel, i + 1, "liên kết [[…]] không tới tệp nào");
      if (r === "mo-ho") add("XEM", "gay", rel, i + 1, "liên kết [[…]] mơ hồ: trùng tên tệp");
    }
    for (const m of text.matchAll(/\[[^\]\n]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
      const target = m[1].split("#")[0];
      if (/^[a-z][a-z0-9+.-]*:/i.test(target) || !/\.md$/i.test(target)) continue;
      if (resolver.md(target, dir) === "gay") add("XEM", "gay", rel, i + 1, "liên kết […](….md) không tới tệp nào");
    }
  }
}

function checkSecrets(rel, lines) {
  const linkOk = ["nguon/", "wiki/", "mau/"].some((t) => rel.startsWith(t));
  const isJson = rel.toLowerCase().endsWith(".json");
  lines.forEach((line, i) => {
    for (const [ten, re] of HIGH) if (re.test(line)) add("CAO", "bimat", rel, i + 1, ten);
    if (isDoMatLine(line)) add("CAO", "bimat", rel, i + 1, "dấu độ mật đứng riêng");
    for (const [ten, re] of REVIEW_EVERYWHERE) if (re.test(line)) add("XEM", "bimat", rel, i + 1, ten);
    if (!linkOk) for (const [ten, re] of REVIEW_OUTSIDE_TIERS) if (re.test(line)) add("XEM", "bimat", rel, i + 1, `${ten} ngoài nguon/, wiki/, mau/`);
    if (isJson && [...line.matchAll(JSON_PAIR)].some(([, k, v]) => JSON_KEY.test(k) && v.length >= 16 && !isPlaceholder(v)))
      add("CAO", "bimat", rel, i + 1, "khóa JSON tên nhạy cảm có giá trị");
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const root = opts.kho;
  let st;
  try {
    st = await lstat(root);
  } catch {
    st = null;
  }
  if (!st?.isDirectory()) throw new Error(`không có thư mục kho: ${root}`);
  const now = nowParts();
  const today = dayNumber(now.iso);

  const files = await walk(root);
  const resolver = makeResolver(files);
  const pages = new Map(); // rel -> { lines, fm }
  let scanned = 0;

  for (const rel of files) {
    const full = path.join(root, rel);
    const s = await lstat(full);
    if (s.size > MAX_FILE_BYTES) {
      add("XEM", "khong", rel, null, "tệp lớn hơn 5 MB");
      continue;
    }
    const buf = await readFile(full);
    if (buf.includes(0) || !isUtf8(buf)) {
      add("XEM", "khong", rel, null, "tệp nhị phân hoặc không phải UTF-8");
      continue;
    }
    scanned++;
    const lines = buf.toString("utf8").replace(/^﻿/, "").normalize("NFC").split(/\r?\n/);
    checkSecrets(rel, lines);
    const tier = rel.split("/")[0];
    if (TIERS.includes(tier) && rel.toLowerCase().endsWith(".md")) pages.set(rel, { lines, fm: frontMatter(lines) });
  }

  // Phần đầu trang và quá cũ (theo cap_nhat, tinh_trang); liên kết trong thân.
  for (const [rel, { lines, fm }] of pages) {
    const parts = rel.split("/");
    const tier = parts[0];
    checkBodyLinks(rel, lines, fm?.bodyStart ?? 0, resolver);
    if (!fm) {
      if (tier !== "ghi-nho") add("XEM", "dau", rel, 1, "không có phần đầu YAML (--- … ---)");
      continue;
    }
    const capNhat = fm.val.cap_nhat;
    if (typeof capNhat === "string" && capNhat) {
      const d = dayNumber(capNhat);
      if (d === null) add("XEM", "dau", rel, fm.ln.cap_nhat, "cap_nhat sai định dạng yyyy-mm-dd");
      else if (today - d > opts.quaCu) add("XEM", "cu", rel, fm.ln.cap_nhat, `cap_nhat ${showDate(capNhat)}, đã ${today - d} ngày (ngưỡng ${opts.quaCu})`);
    } else if (tier !== "ghi-nho") add("XEM", "dau", rel, fm.ln.cap_nhat ?? 1, "thiếu trường cap_nhat");
    if (tier === "ghi-nho") continue;

    const mangDir = parts.length >= 3 ? parts[1] : null;
    if (!fm.val.mang) add("XEM", "dau", rel, fm.ln.mang ?? 1, "thiếu trường mang");
    else if (fm.val.mang !== mangDir) add("XEM", "dau", rel, fm.ln.mang, mangDir ? "mang khác thư mục của trang" : "trang không nằm trong thư mục mảng");
    const nbh = fm.val.ngay_ban_hanh;
    if (typeof nbh === "string" && nbh && dayNumber(nbh) === null) add("XEM", "dau", rel, fm.ln.ngay_ban_hanh, "ngay_ban_hanh sai định dạng yyyy-mm-dd");
    const tt = fm.val.tinh_trang;
    if (typeof tt !== "string" || TINH_TRANG_CHUA_RO.includes(tt)) add("XEM", "cu", rel, fm.ln.tinh_trang ?? 1, tt === "chua-ro" ? "tinh_trang chua-ro" : "tinh_trang trống");
  }

  // nguon của trang nguon/: phải là link Drive. nguon của trang wiki/: phải trỏ trang có thật trong nguon/.
  const referenced = new Set();
  for (const [rel, { fm }] of pages) {
    if (!fm) continue;
    const tier = rel.split("/")[0];
    const list = items(fm, "nguon");
    if (tier === "nguon") {
      if (!list.length) add("XEM", "gay", rel, fm.ln.nguon ?? 1, "nguon rỗng (cần link Drive)");
      for (const x of list) if (!x.v.startsWith(DRIVE_PREFIX)) add("XEM", "gay", rel, x.line, "nguon không phải link https://drive.google.com/");
    } else if (tier === "wiki") {
      if (!list.length) add("XEM", "moco", rel, fm.ln.nguon ?? 1, "thiếu nguồn: nguon trống");
      for (const x of list) {
        const t = path.posix.normalize(x.v.replace(/^\.\//, ""));
        if (!t.startsWith("nguon/") || !t.toLowerCase().endsWith(".md")) {
          add("XEM", "gay", rel, x.line, "nguon trỏ ra ngoài nguon/ (cần đường dẫn nguon/<mang>/<tệp>.md)");
          continue;
        }
        const src = pages.get(t);
        if (!src) {
          add("XEM", "gay", rel, x.line, "nguon trỏ trang không có");
          continue;
        }
        referenced.add(t);
        const dw = dayNumber(fm.val.cap_nhat);
        const dn = src.fm ? dayNumber(src.fm.val.cap_nhat) : null;
        if (dw !== null && dn !== null && dw < dn) add("XEM", "cu", rel, fm.ln.cap_nhat, `wiki cũ hơn nguồn ${t} (cap_nhat ${showDate(fm.val.cap_nhat)} < ${showDate(src.fm.val.cap_nhat)})`);
      }
    }
  }
  for (const rel of pages.keys()) if (rel.startsWith("nguon/") && !referenced.has(rel)) add("XEM", "moco", rel, null, "chưa chưng cất: không trang wiki nào ghi trang này trong nguon");

  // ---- In báo cáo ----
  const cao = findings.filter((f) => f.muc === "CAO").length;
  const xem = findings.length - cao;
  const dem = Object.entries(LOAI).map(([k, ten]) => `${ten} ${findings.filter((f) => f.loai === k).length}`).join(", ");
  const nPages = (t) => [...pages.keys()].filter((r) => r.startsWith(`${t}/`)).length;
  const ketLuan = cao ? "MỨC CAO" : xem ? "CẦN XEM" : "SẠCH";
  console.log(`Soát kho ${now.hien} (${TZ}): ${ketLuan}. ${pages.size} trang (nguon ${nPages("nguon")}, wiki ${nPages("wiki")}, ghi-nho ${nPages("ghi-nho")}), ${scanned}/${files.length} tệp đã quét; mức cao ${cao}, cần xem ${xem}; ${dem}; ngưỡng quá cũ ${opts.quaCu} ngày.`);
  findings
    .sort((a, b) => (a.muc !== b.muc ? (a.muc === "CAO" ? -1 : 1) : a.rel !== b.rel ? (a.rel < b.rel ? -1 : 1) : (a.line ?? 0) - (b.line ?? 0)))
    .forEach((f) => console.log(`[${f.muc}] ${f.rel}${f.line ? ` dòng ${f.line}` : ""}: ${LOAI[f.loai]}: ${f.mota}`));
  process.exitCode = cao ? 2 : xem ? 1 : 0;
}

main().catch((e) => {
  console.log(`LỖI CHẠY: ${e.message}`);
  process.exitCode = 3;
});
