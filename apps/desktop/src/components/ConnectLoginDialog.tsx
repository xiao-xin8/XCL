import { type KeyboardEvent, useCallback, useEffect, useState } from "react";
import {
  Box,
  Button,
  Checkbox,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Link,
  Stack,
  TextField,
  Typography,
} from "@mui/material";
import { invoke } from "@tauri-apps/api/core";
import { toAppError } from "../lib/types";
import { BUTTON_SX } from "../lib/buttons";
import PillTabs from "./PillTabs";
import Reveal from "./settings/Reveal";
import LegalDialog from "./legal/LegalDialog";
import { PRIVACY_POLICY, USER_AGREEMENT } from "./legal/content";

/**
 * 联机账号的登录状态（后端 `connect_account::AccountView`）。
 *
 * 这是我们自己的账号，不是 Minecraft 账号 —— 用来进节点，和 `auth` 那套
 * （离线 / 第三方登录、进游戏）完全是两件事。
 */
export type ConnectAccount = {
  signedIn: boolean;
  username: string | null;
  userId: number | null;
  /** 令牌过期时间（Unix 秒）。0 = 未登录。 */
  expiresAt: number;
  /** 当前连的账号服务器，出错时用来确认「我到底连的是哪个」。 */
  server: string;
};

/** 打开弹窗时落在哪一档。 */
export type ConnectAuthMode = "login" | "register";

/** 登录 / 注册两档（胶囊 Tab 的数据源）。找回密码不占 Tab。 */
const MODE_TABS = [
  { value: "login", label: "登录" },
  { value: "register", label: "注册" },
] as const;

/** 重发验证码的间隔，和服务端的 60 秒冷却对齐。 */
const RESEND_SECONDS = 60;

/** 邮箱格式的轻校验：只挡明显不是邮箱的输入，真正的判定在服务端。 */
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * 联机账号登录 / 注册 / 找回密码弹窗。
 *
 * 可随地引用：不依赖连接页的任何状态，只要给 `open` 和回调就能用。
 * 页面负责「没登录时摆什么」，这里只负责「怎么登录」。
 *
 * 登录 / 注册靠顶部胶囊 Tab 切换；找回密码是登录档里的一个入口，
 * 进去以后把内容收成「邮箱 + 验证码 + 新密码」，不新增第三个 Tab ——
 * 它不是并列身份，是一次性的修补动作。
 *
 * 注册要邮箱验证码：没有邮箱的账号找不回密码，等于一次性账号。
 */
export default function ConnectLoginDialog({
  open,
  initialMode = "login",
  onClose,
  onSignedIn,
}: {
  open: boolean;
  /** 每次打开时落在哪一档；打开后由弹窗自己管。 */
  initialMode?: ConnectAuthMode;
  onClose: () => void;
  onSignedIn: (account: ConnectAccount) => void;
}) {
  const [mode, setMode] = useState<ConnectAuthMode>(initialMode);
  /** 找回密码子态：登录档里点进来，成功后回登录 */
  const [resetting, setResetting] = useState(false);
  const [username, setUsername] = useState(
    () => localStorage.getItem("xcl.connect.username") ?? "",
  );
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [agreed, setAgreed] = useState(false);
  /** 正在看哪一份法律文本；null = 都没打开 */
  const [legal, setLegal] = useState<"terms" | "privacy" | null>(null);
  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const [hint, setHint] = useState<string | null>(null);

  const registering = mode === "register" && !resetting;
  const emailOk = EMAIL_SHAPE.test(email.trim());
  const codeOk = /^\d{6}$/.test(code.trim());
  const mismatch = (registering || resetting) && confirm.length > 0 && confirm !== password;
  const passwordOk = password.length >= 8;
  // 注册多两道门：两次密码一致、须知勾上。少一道都能让人事后找上门。
  const canSubmit = resetting
    ? emailOk && codeOk && passwordOk && confirm === password && !busy
    : registering
      ? emailOk && codeOk && username.trim().length > 0 && passwordOk && confirm === password && agreed && !busy
      : username.trim().length > 0 && password.length > 0 && !busy;

  /*
   * 每次打开都从干净状态开始：密码、确认密码、勾选、错误提示全部清掉，
   * 档位回到调用方要的那一档。用户名留着 —— 下次打开少敲一次。
   */
  useEffect(() => {
    if (!open) return;
    setMode(initialMode);
    setResetting(false);
    setPassword("");
    setConfirm("");
    setAgreed(false);
    setHint(null);
    setCode("");
    setCooldown(0);
  }, [open, initialMode]);

  // 倒计时：用 setTimeout 串起来，不用 interval（窗口失焦时 interval 会被节流得更乱）
  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = window.setTimeout(() => setCooldown((left) => left - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [cooldown]);

  const sendCode = useCallback(async () => {
    if (!emailOk || cooldown > 0 || sending || busy) return;
    setSending(true);
    setHint(null);
    try {
      await invoke("connect_account_send_code", {
        email: email.trim(),
        purpose: resetting ? "reset" : "register",
      });
      setCooldown(RESEND_SECONDS);
      setHint("验证码已经发出，去邮箱看看（可能在垃圾箱里）");
    } catch (err) {
      setHint(toAppError(err, "发送验证码失败").message);
    } finally {
      setSending(false);
    }
  }, [busy, cooldown, email, emailOk, resetting, sending]);

  const submit = useCallback(async () => {
    if (!canSubmit) return;
    setBusy(true);
    setHint(null);
    try {
      if (resetting) {
        await invoke("connect_account_reset_password", {
          email: email.trim(),
          code: code.trim(),
          password,
        });
        // 重置完不自动登录：让他自己用新密码进一次，确认记得住
        setResetting(false);
        setMode("login");
        setUsername(email.trim());
        setPassword("");
        setConfirm("");
        setCode("");
        setHint("密码已重置，用新密码登录吧");
        return;
      }

      const view = await invoke<ConnectAccount>(
        registering ? "connect_account_register" : "connect_account_login",
        registering
          ? {
              username: username.trim(),
              password,
              email: email.trim(),
              code: code.trim(),
            }
          : { username: username.trim(), password },
      );
      // 只记用户名，绝不记密码：下次打开省一次输入，但密码永远自己敲。
      localStorage.setItem("xcl.connect.username", username.trim());
      // 密码清掉再交出去，别让弹窗关闭期间还挂在内存里
      setPassword("");
      setConfirm("");
      setCode("");
      onSignedIn(view);
    } catch (err) {
      setHint(
        toAppError(err, registering ? "注册失败" : resetting ? "重置失败" : "登录失败").message,
      );
    } finally {
      setBusy(false);
    }
  }, [canSubmit, code, email, password, registering, resetting, username, onSignedIn]);

  const switchMode = (next: ConnectAuthMode) => {
    setMode(next);
    setResetting(false);
    setHint(null);
    // 确认密码和勾选只对注册有意义，切走就清掉，免得切回来是个「已勾但没读」的状态
    setConfirm("");
    setAgreed(false);
  };

  const startReset = () => {
    setResetting(true);
    setMode("login");
    setHint(null);
    setConfirm("");
    setCode("");
    setCooldown(0);
  };

  const onEnter = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Enter" && canSubmit) void submit();
  };

  /** 发验证码按钮的文案：冷却中显示剩余秒数，不用转圈（行内不放 spinner）。 */
  const codeButtonLabel = sending
    ? "发送中…"
    : cooldown > 0
      ? `重新发送 ${cooldown}s`
      : "发送验证码";

  /** 三个档位共用的一段说明，只在档位真正需要解释时才出现。 */
  const intro = resetting
    ? "输入注册时用的邮箱，收一条验证码就能重设密码，不用旧密码。"
    : registering
      ? "注册要一个能收信的邮箱：验证码发到那里，以后忘记密码也靠它找回。"
      : "这是 XCL 自己的账号，只用来连联机节点 —— 和 Minecraft 账号无关。";

  return (
    <>
      <Dialog open={open} onClose={busy ? undefined : onClose} maxWidth="xs" fullWidth>
        <DialogTitle sx={{ fontSize: 16, fontWeight: 700, pb: 1 }}>XCL 账号</DialogTitle>
        <DialogContent sx={{ pt: "12px !important" }}>
          {resetting ? (
            <Stack direction="row" sx={{ alignItems: "center", mb: 0.5 }}>
              <Typography sx={{ fontSize: 13, fontWeight: 600 }}>找回密码</Typography>
              <Box sx={{ flex: 1 }} />
              <Button
                size="small"
                color="inherit"
                disabled={busy}
                onClick={() => {
                  setResetting(false);
                  setHint(null);
                }}
                sx={{ fontSize: 12 }}
              >
                返回登录
              </Button>
            </Stack>
          ) : (
            <PillTabs items={MODE_TABS} value={mode} onChange={switchMode} />
          )}

          <Typography sx={{ fontSize: 11.5, color: "text.secondary", lineHeight: 1.65, mt: 1.25 }}>
            {intro}
          </Typography>

          {/* 登录档：用户名或邮箱都行 —— 迁移来的老账号本来就是邮箱登录 */}
          <Reveal open={!registering && !resetting}>
            <Stack sx={{ gap: 1, mt: 1 }}>
              <TextField
                label="用户名 / 邮箱"
                size="small"
                fullWidth
                autoFocus={!registering && !resetting}
                value={username}
                disabled={busy || registering || resetting}
                onChange={(event) => setUsername(event.target.value)}
                onKeyDown={onEnter}
                slotProps={{ htmlInput: { maxLength: 254 } }}
              />
              <TextField
                label="密码"
                type="password"
                size="small"
                fullWidth
                value={password}
                disabled={busy || registering || resetting}
                onChange={(event) => setPassword(event.target.value)}
                onKeyDown={onEnter}
              />
              <Box sx={{ display: "flex", justifyContent: "flex-end", mt: -0.25 }}>
                <Link
                  component="button"
                  type="button"
                  underline="hover"
                  disabled={busy}
                  onClick={startReset}
                  sx={{ fontSize: 12 }}
                >
                  忘记密码？
                </Link>
              </Box>
            </Stack>
          </Reveal>

          {/* 注册档：邮箱 + 验证码 + 角色名 + 密码 */}
          <Reveal open={registering}>
            <Stack sx={{ gap: 1, mt: 1 }}>
              <TextField
                label="邮箱"
                size="small"
                fullWidth
                value={email}
                disabled={busy || !registering}
                onChange={(event) => setEmail(event.target.value)}
                error={email.length > 0 && !emailOk}
                helperText={
                  email.length > 0 && !emailOk ? "邮箱格式不对" : "用来收验证码，也是找回密码的凭据"
                }
                slotProps={{ htmlInput: { maxLength: 254 } }}
              />
              <Stack direction="row" spacing={1} sx={{ alignItems: "flex-start" }}>
                <TextField
                  label="邮箱验证码"
                  size="small"
                  fullWidth
                  value={code}
                  disabled={busy || !registering}
                  onChange={(event) => setCode(event.target.value)}
                  onKeyDown={onEnter}
                  slotProps={{ htmlInput: { maxLength: 6, inputMode: "numeric" } }}
                />
                <Button
                  size="small"
                  variant="outlined"
                  disabled={!registering || !emailOk || cooldown > 0 || sending || busy}
                  onClick={() => void sendCode()}
                  sx={{ minWidth: 104, height: 40, flexShrink: 0, textTransform: "none" }}
                >
                  {codeButtonLabel}
                </Button>
              </Stack>
              <TextField
                label="用户名"
                size="small"
                fullWidth
                value={username}
                disabled={busy || !registering}
                onChange={(event) => setUsername(event.target.value)}
                onKeyDown={onEnter}
                helperText="3–16 位字母、数字或下划线，进游戏的名字就是它"
                slotProps={{ htmlInput: { maxLength: 16 } }}
              />
              <TextField
                label="密码"
                type="password"
                size="small"
                fullWidth
                value={password}
                disabled={busy || !registering}
                onChange={(event) => setPassword(event.target.value)}
                onKeyDown={onEnter}
                helperText={
                  password.length > 0 && !passwordOk ? "至少 8 个字符" : "至少 8 个字符"
                }
              />
              <TextField
                label="确认密码"
                type="password"
                size="small"
                fullWidth
                value={confirm}
                disabled={busy || !registering}
                error={mismatch}
                onChange={(event) => setConfirm(event.target.value)}
                onKeyDown={onEnter}
                helperText={mismatch ? "两次输入不一致" : undefined}
              />
              <Box sx={{ display: "flex", alignItems: "center" }}>
                <Checkbox
                  size="small"
                  checked={agreed}
                  disabled={busy || !registering}
                  onChange={(event) => setAgreed(event.target.checked)}
                  sx={{ p: 0.5, ml: -0.5 }}
                />
                <Typography sx={{ fontSize: 12, color: "text.secondary", lineHeight: 1.6 }}>
                  我已阅读并同意
                  <Link
                    component="button"
                    type="button"
                    underline="hover"
                    onClick={() => setLegal("terms")}
                    sx={{ fontSize: 12, verticalAlign: "baseline" }}
                  >
                    《用户协议》
                  </Link>
                  与
                  <Link
                    component="button"
                    type="button"
                    underline="hover"
                    onClick={() => setLegal("privacy")}
                    sx={{ fontSize: 12, verticalAlign: "baseline" }}
                  >
                    《隐私政策》
                  </Link>
                </Typography>
              </Box>
            </Stack>
          </Reveal>

          {/* 找回密码：邮箱 + 验证码 + 新密码，走完回登录档 */}
          <Reveal open={resetting}>
            <Stack sx={{ gap: 1, mt: 1 }}>
              <TextField
                label="邮箱"
                size="small"
                fullWidth
                value={email}
                disabled={busy || !resetting}
                onChange={(event) => setEmail(event.target.value)}
                error={email.length > 0 && !emailOk}
                helperText={email.length > 0 && !emailOk ? "邮箱格式不对" : undefined}
                slotProps={{ htmlInput: { maxLength: 254 } }}
              />
              <Stack direction="row" spacing={1} sx={{ alignItems: "flex-start" }}>
                <TextField
                  label="邮箱验证码"
                  size="small"
                  fullWidth
                  value={code}
                  disabled={busy || !resetting}
                  onChange={(event) => setCode(event.target.value)}
                  onKeyDown={onEnter}
                  slotProps={{ htmlInput: { maxLength: 6, inputMode: "numeric" } }}
                />
                <Button
                  size="small"
                  variant="outlined"
                  disabled={!resetting || !emailOk || cooldown > 0 || sending || busy}
                  onClick={() => void sendCode()}
                  sx={{ minWidth: 104, height: 40, flexShrink: 0, textTransform: "none" }}
                >
                  {codeButtonLabel}
                </Button>
              </Stack>
              <TextField
                label="新密码"
                type="password"
                size="small"
                fullWidth
                value={password}
                disabled={busy || !resetting}
                onChange={(event) => setPassword(event.target.value)}
                onKeyDown={onEnter}
                helperText={password.length > 0 && !passwordOk ? "至少 8 个字符" : undefined}
              />
              <TextField
                label="确认新密码"
                type="password"
                size="small"
                fullWidth
                value={confirm}
                disabled={busy || !resetting}
                error={mismatch}
                onChange={(event) => setConfirm(event.target.value)}
                onKeyDown={onEnter}
                helperText={mismatch ? "两次输入不一致" : undefined}
              />
            </Stack>
          </Reveal>

          <Button
            fullWidth
            variant="contained"
            sx={{ ...BUTTON_SX, mt: 1.5 }}
            disabled={!canSubmit}
            onClick={() => void submit()}
          >
            {busy
              ? resetting
                ? "正在重置…"
                : registering
                  ? "正在注册…"
                  : "正在登录…"
              : resetting
                ? "重置密码"
                : registering
                  ? "注册并登录"
                  : "登录"}
          </Button>
          {hint && (
            <Typography sx={{ fontSize: 12, color: "text.secondary", lineHeight: 1.6, mt: 1 }}>
              {hint}
            </Typography>
          )}
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2, pt: 1 }}>
          <Button onClick={onClose} disabled={busy}>
            取消
          </Button>
        </DialogActions>
      </Dialog>

      <LegalDialog
        open={legal === "terms"}
        doc={USER_AGREEMENT}
        onClose={() => setLegal(null)}
      />
      <LegalDialog
        open={legal === "privacy"}
        doc={PRIVACY_POLICY}
        onClose={() => setLegal(null)}
      />
    </>
  );
}

