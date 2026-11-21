import { useRef, type ReactNode } from "react";
import { IconButton } from "@mui/material";
import type { SxProps, Theme } from "@mui/material/styles";

/**
 * 加减按钮：单击走一步，按住 400ms 后连续走（70ms 一步，约 14 格/秒）。
 *
 * 为什么要按住：调高度时一格一格点太折磨，尤其要挪二三十格。
 * Shift 按住时每步 16 格（和原来的 Shift 单击语义一致）。
 */
export default function HoldButton(props: {
  /** 每次触发的步进值，正负代表方向。 */
  step: number;
  /** 每走一步回调，参数是「这一下实际走的格数」（已含 Shift 倍率）。 */
  onStep: (amount: number) => void;
  label: string;
  children: ReactNode;
  sx?: SxProps<Theme>;
}) {
  const { step, onStep, label, children, sx } = props;
  const timeoutRef = useRef<number | undefined>(undefined);
  const intervalRef = useRef<number | undefined>(undefined);
  /**
   * 连发时必须调用最新的回调。
   *
   * 直接闭包 `onStep` 会锁死按下那一刻的版本：调用方一般写成
   * `setValue(value + 1)`，闭包里的 `value` 永远是旧值，按住只会加一格。
   */
  const onStepRef = useRef(onStep);
  onStepRef.current = onStep;

  const stop = () => {
    if (timeoutRef.current !== undefined) {
      window.clearTimeout(timeoutRef.current);
      timeoutRef.current = undefined;
    }
    if (intervalRef.current !== undefined) {
      window.clearInterval(intervalRef.current);
      intervalRef.current = undefined;
    }
  };

  const start = (event: React.PointerEvent<HTMLButtonElement>) => {
    stop();
    const amount = event.shiftKey ? step * 16 : step;
    // 按下立刻走一格，手感才跟手；停留 400ms 后才开始连发。
    onStepRef.current(amount);
    timeoutRef.current = window.setTimeout(() => {
      intervalRef.current = window.setInterval(() => onStepRef.current(amount), 70);
    }, 400);
  };

  return (
    <IconButton
      size="small"
      aria-label={label}
      onPointerDown={start}
      onPointerUp={stop}
      onPointerLeave={stop}
      onPointerCancel={stop}
      sx={sx}
    >
      {children}
    </IconButton>
  );
}
