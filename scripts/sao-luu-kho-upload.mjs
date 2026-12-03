// Tải bản nén kho lên Drive (G5-06, PLAN.md D59). Chạy trong container tạm do scripts/sao-luu-kho.sh gọi.
// Dùng OAuth của chủ (scope drive.file, cùng client và refresh token với khai-mcp-google), gắn chỉ đọc tại /run/secrets.
// Thư mục đích "Khải Phiên Bản Số/Sao lưu kho" (tạo nếu chưa có, không chia sẻ). Giữ N bản mới nhất, bản cũ hơn chuyển thùng rác.
// Dùng: node sao-luu-kho-upload.mjs --tep /bk/kho-tri-thuc-<yyyymmdd-HHMM>.tar.gz [--giu 8]. Mã thoát: 0 xong, 3 lỗi.
// Không in token, không chép nội dung phản hồi của Google vào lỗi.
// Phần lấy access token và tìm/tạo thư mục là bản chép tối giản của mcp-google/drive.mjs (hàm ở đó không export).
import { readFileSync, statSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";

const CLIENT_FILE = "/run/secrets/oauth-client.json";
const TOKEN_FILE = "/run/secrets/oauth-token.json";
const API = "https://www.googleapis.com/drive/v3/files";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const OWNER_MARK = "khai-pbs";
const ROOT_NAME = "Khải Phiên Bản Số";
const BACKUP_NAME = "Sao lưu kho";
const FOLDER_MIME = "application/vnd.google-apps.folder";
const BACKUP_FILE = /^kho-tri-thuc-\d{8}-\d{4}\.tar\.gz$/;
const MAX_MULTIPART = 5 * 1024 * 1024; // giới hạn của uploadType=multipart
const RETRY_MS = 2000;

class RunError extends Error {}
const fail = (msg) => {
  throw new RunError(msg);
};

function parseArgs(argv) {
  const out = { file: "", keep: 8 };
  for (let i = 0; i < argv.length; i += 2) {
    const [k, v] = [argv[i], argv[i + 1]];
    if (v === undefined) fail(`thiếu giá trị sau ${k}`);
    if (k === "--tep") out.file = v;
    else if (k === "--giu") {
      if (!/^[1-9][0-9]?$|^100$/.test(v)) fail("--giu phải là số nguyên từ 1 đến 100");
      out.keep = Number(v);
    } else fail(`tham số không hợp lệ: ${k} (chỉ nhận --tep, --giu)`);
  }
  if (!out.file) fail("thiếu --tep");
  return out;
}

function loadConfig() {
  let client, token;
  try {
    client = JSON.parse(readFileSync(CLIENT_FILE, "utf8"));
    token = JSON.parse(readFileSync(TOKEN_FILE, "utf8"));
  } catch {
    fail("không đọc được oauth-client.json hoặc oauth-token.json");
  }
  const c = client.installed ?? client.web ?? client;
  if (!c.client_id || !c.client_secret || !token.refresh_token) fail("oauth-client.json hoặc oauth-token.json thiếu trường cần thiết");
  return { clientId: c.client_id, clientSecret: c.client_secret, refreshToken: token.refresh_token };
}

// 429 và 5xx thử lại một lần sau RETRY_MS; trước khi thử lại, beforeRetry (nếu có) có thể trả kết quả thay cho lần gọi lại.
async function fetchRetry(url, init, beforeRetry) {
  let res = await fetch(url, init);
  if (res.status === 429 || res.status >= 500) {
    await new Promise((r) => setTimeout(r, RETRY_MS));
    if (beforeRetry) {
      const done = await beforeRetry();
      if (done) return done;
    }
    res = await fetch(url, init);
  }
  return res;
}

let token = "";
async function accessToken(config) {
  const res = await fetchRetry("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: config.clientId,
      client_secret: config.clientSecret,
      refresh_token: config.refreshToken,
    }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    if (err.error === "invalid_grant") fail("Drive cần đăng nhập lại: refresh token hết hạn hoặc bị thu hồi. Anh chạy lại lệnh đăng nhập Drive rồi chạy lại sao lưu.");
    fail(`Google từ chối làm mới token Drive (HTTP ${res.status})`);
  }
  const body = await res.json();
  if (!body.access_token) fail("Google không trả access token");
  token = body.access_token;
}

async function driveJson(method, url, { json, body, headers } = {}, beforeRetry) {
  const res = await fetchRetry(
    url,
    {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(json !== undefined ? { "Content-Type": "application/json" } : {}), ...headers },
      body: json !== undefined ? JSON.stringify(json) : body,
    },
    beforeRetry,
  );
  if (res.ok === undefined) return res; // kết quả do beforeRetry trả
  if (!res.ok) fail(`Drive API lỗi HTTP ${res.status} (${method} ${new URL(url).pathname})`);
  return res.json();
}

const qs = (s) => `'${String(s).replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;

async function list(q, fields) {
  const files = [];
  let pageToken = "";
  do {
    const r = await driveJson(
      "GET",
      `${API}?q=${encodeURIComponent(q)}&fields=${encodeURIComponent(`nextPageToken,files(${fields})`)}&pageSize=100&spaces=drive` +
        (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""),
    );
    files.push(...(r.files ?? []));
    pageToken = r.nextPageToken ?? "";
  } while (pageToken);
  return files;
}

async function ensureFolder(name, parentId) {
  const parentQ = parentId ? ` and ${qs(parentId)} in parents` : ` and 'root' in parents`;
  const found = await list(`mimeType=${qs(FOLDER_MIME)} and name=${qs(name)} and trashed=false${parentQ}`, "id,name");
  if (found.length) return { ...found[0], created: false };
  // Lần đầu lỗi 429/5xx nhưng Google có thể đã tạo thư mục: tìm lại trước khi thử lại để không tạo hai thư mục trùng tên.
  const made = await driveJson(
    "POST",
    `${API}?fields=id,name`,
    { json: { name, mimeType: FOLDER_MIME, ...(parentId ? { parents: [parentId] } : {}), appProperties: { owner: OWNER_MARK } } },
    async () => (await list(`mimeType=${qs(FOLDER_MIME)} and name=${qs(name)} and trashed=false${parentQ}`, "id,name"))[0],
  );
  return { ...made, created: true };
}

const backupsIn = async (folderId) =>
  (await list(`${qs(folderId)} in parents and trashed=false`, "id,name,appProperties")).filter(
    (f) => BACKUP_FILE.test(f.name) && f.appProperties?.owner === OWNER_MARK,
  );

async function main() {
  const { file, keep } = parseArgs(process.argv.slice(2));
  const name = path.basename(file);
  if (!BACKUP_FILE.test(name)) fail(`tên tệp không đúng mẫu kho-tri-thuc-<yyyymmdd-HHMM>.tar.gz: ${name}`);
  let size;
  try {
    size = statSync(file).size;
  } catch {
    fail(`không đọc được ${file}`);
  }
  if (size > MAX_MULTIPART) fail(`tệp nén ${size} byte vượt 5 MB, cách tải multipart không nhận; cần task bổ sung đường tải resumable (ghi Phát sinh)`);
  const data = readFileSync(file);

  await accessToken(loadConfig());
  const root = await ensureFolder(ROOT_NAME);
  const folder = await ensureFolder(BACKUP_NAME, root.id);
  console.log(`Thư mục Drive: ${ROOT_NAME}/${BACKUP_NAME} (${root.created || folder.created ? "vừa tạo" : "đã có"})`);

  const sameName = async () => (await list(`name=${qs(name)} and ${qs(folder.id)} in parents and trashed=false`, "id,name"))[0];
  if (await sameName()) fail(`trên Drive đã có ${name} (chạy hai lần trong một phút?); chờ sang phút sau rồi chạy lại`);

  const boundary = `sao-luu-kho-${randomBytes(12).toString("hex")}`;
  const meta = { name, parents: [folder.id], mimeType: "application/gzip", appProperties: { owner: OWNER_MARK } };
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}\r\nContent-Type: application/gzip\r\n\r\n`),
    data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  // Lần đầu lỗi 429/5xx nhưng Google có thể đã nhận tệp: kiểm trước khi thử lại để không tạo hai bản.
  const uploaded = await driveJson(
    "POST",
    `${UPLOAD}?uploadType=multipart&fields=id,name,size`,
    { body, headers: { "Content-Type": `multipart/related; boundary=${boundary}` } },
    sameName,
  );
  if (!uploaded.id) fail("Drive không trả mã tệp sau khi tải");

  const backups = await backupsIn(folder.id);
  // Danh sách Drive có thể chưa kịp thấy tệp vừa tải: tự thêm để đếm đúng số bản.
  if (!backups.some((f) => f.id === uploaded.id)) backups.push({ id: uploaded.id, name });
  backups.sort((a, b) => a.name.localeCompare(b.name));
  const old = backups.filter((f) => f.id !== uploaded.id).slice(0, Math.max(0, backups.length - keep));
  for (const f of old) await driveJson("PATCH", `${API}/${encodeURIComponent(f.id)}?fields=id,trashed`, { json: { trashed: true } });
  const kept = backups.length - old.length;
  console.log(
    `Drive: đã tải ${name} (${size} byte) vào ${ROOT_NAME}/${BACKUP_NAME}; đang giữ ${kept} bản (giữ tối đa ${keep}); chuyển thùng rác ${old.length} bản` +
      (old.length ? `: ${old.map((f) => f.name).join(", ")}` : ""),
  );
}

main().then(
  () => process.exit(0),
  (e) => {
    console.log(`LỖI CHẠY: ${e instanceof RunError ? e.message : `lỗi không mong đợi (${e?.name ?? "Error"}${e?.name === "TypeError" ? `: ${String(e?.message ?? "").slice(0, 120)}` : ""})`}`);
    process.exit(3);
  },
);
