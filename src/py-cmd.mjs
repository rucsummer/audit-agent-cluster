// Python 启动器单源：环境变量 AUDIT_PYTHON（如 "py -3.12" / "python3.12" / "python3"）> 平台默认。
// 全仓 spawn python 一律从这里取 { cmd, args }，不再各自写死启动器（跨平台部署单源）。
const raw = process.env.AUDIT_PYTHON ?? (process.platform === "win32" ? "py -3.12" : "python3");
const [cmd, ...args] = raw.trim().split(/\s+/);
export const PY = { cmd, args };
