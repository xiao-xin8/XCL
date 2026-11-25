/**
 * 「填的是不是自家认证地址」的匹配测试。
 *
 * ```bash
 * node --test src/lib/xclServer.test.ts
 * ```
 *
 * 这个文件被 `tsconfig.json` 排除在外（没装 `@types/node`），不参与 `tsc --noEmit`。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { matchesXclServer } from "./xclServer.ts";

const OWN = "https://auth.example.com/mcapi";

test("三种常见填法都命中", () => {
  // API 根、站点根、老教程的 /authserver 一层
  assert.equal(matchesXclServer(OWN, OWN), true);
  assert.equal(matchesXclServer("https://auth.example.com", OWN), true);
  assert.equal(matchesXclServer(`${OWN}/authserver`, OWN), true);
  assert.equal(matchesXclServer("https://auth.example.com/authserver", OWN), true);
});

test("大小写、空白、尾斜杠都不影响", () => {
  assert.equal(matchesXclServer("  HTTPS://AUTH.Example.COM/mcapi/  ", OWN), true);
});

test("别的服务器不命中", () => {
  assert.equal(matchesXclServer("https://other.example.com/api/yggdrasil", OWN), false);
  // 只差一个字符的主机名也不行
  assert.equal(matchesXclServer("https://auth.example.com.evil.com/mcapi", OWN), false);
  // 同主机但别的路径
  assert.equal(matchesXclServer("https://auth.example.com/api/yggdrasil", OWN), false);
});

test("半截输入与空值不命中", () => {
  assert.equal(matchesXclServer("", OWN), false);
  assert.equal(matchesXclServer("auth.example.com", OWN), false);
  assert.equal(matchesXclServer("https://", OWN), false);
});

test("没注入账号服务时一律不命中", () => {
  assert.equal(matchesXclServer(OWN, null), false);
});
