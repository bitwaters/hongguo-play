import fs from "node:fs";
import path from "node:path";
import { randomBytes, scryptSync } from "node:crypto";
import { fileURLToPath } from "node:url";

export const validViewer = (id) => /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(id);
export function change(dir, op, user) {
  const root = path.resolve(dir),
    database = path.join(root, "tls", "users.json");
  function publish(file, data) {
    const tmp = file + "." + randomBytes(8).toString("hex");
    fs.writeFileSync(tmp, data, { mode: 0o600, flag: "wx" });
    // Only the owner can traverse the enclosing directory. Read-only container users need read access.
    fs.chmodSync(tmp, 0o444);
    fs.renameSync(tmp, file);
  }
  if (op === "init") {
    fs.mkdirSync(root, { mode: 0o700, recursive: true });
    fs.chmodSync(root, 0o700);
    for (const d of ["tls", "bridge"]) {
      fs.mkdirSync(path.join(root, d), { mode: 0o755 });
      fs.chmodSync(path.join(root, d), 0o755);
    }
    publish(path.join(root, "bridge", "key"), randomBytes(48).toString("hex"));
    publish(database, "{}");
    return;
  }
  if (!validViewer(user) || !["grant", "revoke", "rotate"].includes(op))
    throw Error("用法 init | grant 用户 | rotate 用户 | revoke 用户");
  if (fs.statSync(root).mode & 0o077) throw Error("凭据目录须限制为 0700");
  const lock = fs.openSync(path.join(root, "lock"), "wx");
  try {
    const users = new Map(
      Object.entries(JSON.parse(fs.readFileSync(database, "utf8"))),
    );
    if (users.has(user) === (op === "grant")) throw Error("请核对用户是否存在");
    let pass;
    if (op === "revoke") users.delete(user);
    else {
      pass = randomBytes(24).toString("base64url");
      const salt = randomBytes(16).toString("hex");
      users.set(user, salt + ":" + scryptSync(pass, salt, 32).toString("hex"));
    }
    publish(database, JSON.stringify(Object.fromEntries(users)));
    return pass;
  } finally {
    fs.closeSync(lock);
    fs.unlinkSync(path.join(root, "lock"));
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const pass = change(
    process.env.ACCESS_DIR || ".data/access",
    process.argv[2],
    process.argv[3],
  );
  if (pass) process.stdout.write(pass + "\n");
}
