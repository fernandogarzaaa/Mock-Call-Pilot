import { createHmac, timingSafeEqual } from "node:crypto";
import type { Context } from "hono";
import type { Reviewer } from "../config/reviewers.ts";

const ADMIN_COOKIE = "admin_session";
const ADMIN_TTL_SEC = 8 * 3600;
const REVIEWER_TTL_SEC = 7 * 24 * 3600;

export type Staff = { role: "admin" } | { role: "reviewer"; reviewer: Reviewer };

function mac(secret: string, purpose: string, value: string): string {
  return createHmac("sha256", secret).update(`${purpose}\n${value}`).digest("base64url");
}

function same(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function cookieValue(c: Context, name: string): string | null {
  for (const part of (c.req.header("cookie") ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return null;
}

export function isHttps(c: Context): boolean {
  const forwarded = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim();
  return (forwarded ?? new URL(c.req.url).protocol.replace(":", "")) === "https";
}

function setCookie(c: Context, name: string, value: string, path: string, maxAge: number): void {
  const secure = isHttps(c) ? "; Secure" : "";
  c.header(
    "set-cookie",
    `${name}=${value}; HttpOnly; SameSite=Lax; Path=${path}; Max-Age=${maxAge}${secure}`,
    { append: true },
  );
}

export function startAdminSession(c: Context, adminCode: string, nowMs: number): void {
  const expires = String(Math.floor(nowMs / 1000) + ADMIN_TTL_SEC);
  setCookie(c, ADMIN_COOKIE, `${expires}.${mac(adminCode, "admin", expires)}`, "/", ADMIN_TTL_SEC);
}

export function endAdminSession(c: Context): void {
  setCookie(c, ADMIN_COOKIE, "", "/", 0);
}

export function hasAdminSession(c: Context, adminCode: string, nowMs: number): boolean {
  const [expires, signature] = (cookieValue(c, ADMIN_COOKIE) ?? "").split(".");
  if (!adminCode || !expires || !signature || !/^\d+$/.test(expires)) return false;
  return Number(expires) * 1000 > nowMs && same(signature, mac(adminCode, "admin", expires));
}

export function startReviewerSession(c: Context, { name, code }: Reviewer, nowMs: number): void {
  const claim = `${Math.floor(nowMs / 1000) + REVIEWER_TTL_SEC}.${Buffer.from(name).toString("base64url")}`;
  setCookie(c, ADMIN_COOKIE, `${claim}.${mac(code, "reviewer", claim)}`, "/", REVIEWER_TTL_SEC);
}

export function reviewerSession(c: Context, reviewers: Reviewer[], nowMs: number): Reviewer | null {
  const [expires, encoded, signature] = (cookieValue(c, ADMIN_COOKIE) ?? "").split(".");
  if (!expires || !encoded || !signature || !/^\d+$/.test(expires)) return null;
  if (Number(expires) * 1000 <= nowMs) return null;
  const name = Buffer.from(encoded, "base64url").toString();
  const reviewer = reviewers.find((entry) => entry.name === name);
  return reviewer && same(signature, mac(reviewer.code, "reviewer", `${expires}.${encoded}`))
    ? reviewer
    : null;
}

export function sameOrigin(c: Context): boolean {
  const origin = c.req.header("origin");
  if (!origin || origin === "null") return c.req.header("sec-fetch-site") !== "cross-site";
  try {
    return new URL(origin).host === new URL(c.req.url).host;
  } catch {
    return false;
  }
}

const grantCookie = (id: string) => `grant_${id}`;

export function rememberGrant(c: Context, id: string, token: string, maxAgeSec: number): void {
  setCookie(c, grantCookie(id), token, `/r/${id}`, Math.max(0, Math.floor(maxAgeSec)));
}

export function rememberedGrant(c: Context, id: string): string | null {
  return cookieValue(c, grantCookie(id));
}
